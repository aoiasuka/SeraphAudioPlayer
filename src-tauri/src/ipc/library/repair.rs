//! 只读检查与修复分开。搜索只返回匹配路径，确认时才读取标签并提交整批更新。
use super::{prelude::*, track_merge::ImportKeys};
use crate::ipc::path_guard::{path_location, PathLocation};
use std::{io::ErrorKind, sync::Arc};
use tauri::Emitter;

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Issue {
    Missing,
    Offline,
    Denied,
    Unreadable,
}

fn local(path: &Path) -> bool {
    path.is_absolute() && matches!(path_location(path), PathLocation::Local)
}

fn eligible(track: &ImportedTrack) -> bool {
    track.id.starts_with("local-") && source_key(track).is_none() && local(Path::new(&track.path))
}

fn classify(err: &std::io::Error, root: impl FnOnce() -> std::io::Result<()>) -> Issue {
    #[cfg(windows)]
    if matches!(err.raw_os_error(), Some(15 | 21 | 55 | 1112 | 1167)) {
        return Issue::Offline;
    }
    match err.kind() {
        ErrorKind::PermissionDenied => Issue::Denied,
        ErrorKind::NotFound => match root() {
            Ok(()) => Issue::Missing,
            Err(e) if e.kind() == ErrorKind::PermissionDenied => Issue::Denied,
            Err(_) => Issue::Offline,
        },
        _ => Issue::Unreadable,
    }
}

fn issue(path: &Path) -> Option<Issue> {
    let err = fs::File::open(path)
        .and_then(|mut f| f.read(&mut [0]))
        .err()?;
    Some(classify(&err, || {
        let root = path.ancestors().last().ok_or(ErrorKind::InvalidInput)?;
        fs::metadata(root).map(|_| ())
    }))
}

fn reliable_hash(keys: &ImportKeys, track: &ImportedTrack) -> Option<String> {
    keys.fingerprint(track)
        .filter(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(str::to_ascii_lowercase)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Broken {
    id: String,
    title: String,
    old_path: String,
    issue: Issue,
    fingerprint: Option<String>,
    candidates: Vec<String>,
    ambiguous: bool,
}

#[derive(Serialize)]
pub struct CheckReport {
    revision: u64,
    rows: Vec<Broken>,
    skipped: usize,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress<'a> {
    job: &'a str,
    checked: usize,
    total: usize,
    scanned: usize,
    matched: usize,
}

fn check(
    tracks: &[ImportedTrack],
    directory: Option<&Path>,
    job: &str,
    active: impl Fn() -> bool,
    report: impl Fn(&Progress<'_>),
) -> Result<CheckReport, String> {
    let mut keys = ImportKeys::default();
    let mut rows = Vec::new();
    let mut wanted = HashMap::<String, Vec<usize>>::new();
    let mut sizes = HashSet::new();
    let mut unknown_size = false;
    let mut progress = Progress {
        job,
        checked: 0,
        total: tracks.iter().filter(|t| eligible(t)).count(),
        scanned: 0,
        matched: 0,
    };
    let mut skipped = 0;
    let guard = || {
        if active() {
            Ok(())
        } else {
            Err("检查已取消".to_string())
        }
    };
    for track in tracks.iter().filter(|t| eligible(t)) {
        guard()?;
        progress.checked += 1;
        if progress.checked.is_multiple_of(64) {
            report(&progress);
        }
        let path = Path::new(&track.path);
        let Some(issue) = issue(path) else { continue };
        let fingerprint = if issue == Issue::Missing {
            keys.path_key(path);
            reliable_hash(&keys, track)
        } else {
            None
        };
        if let Some(hash) = &fingerprint {
            wanted.entry(hash.clone()).or_default().push(rows.len());
            match track.audio_spec.as_ref().map(|s| s.size_bytes) {
                Some(size) if size > 0 => {
                    sizes.insert(size);
                }
                _ => unknown_size = true,
            }
        }
        rows.push(Broken {
            id: track.id.clone(),
            title: track.title.clone(),
            old_path: track.path.clone(),
            issue,
            fingerprint,
            candidates: vec![],
            ambiguous: false,
        });
    }
    report(&progress);
    if let Some(dir) = directory.filter(|_| !wanted.is_empty()) {
        if !local(dir) {
            return Err("请选择本地目录".into());
        }
        let mut stack = vec![fs::read_dir(dir).map_err(|e| format!("无法打开搜索目录：{e}"))?];
        // 深度优先、流式遍历。只为大小可能相同的音频计算完整哈希，不解析无关文件的标签。
        while let Some(entries) = stack.last_mut() {
            guard()?;
            let Some(entry) = entries.next() else {
                stack.pop();
                continue;
            };
            let Ok(entry) = entry else {
                skipped += 1;
                continue;
            };
            let Ok(meta) = entry.metadata() else {
                skipped += 1;
                continue;
            };
            #[cfg(windows)]
            if std::os::windows::fs::MetadataExt::file_attributes(&meta) & 0x400 != 0 {
                continue;
            }
            let path = entry.path();
            if meta.is_dir() {
                match fs::read_dir(path) {
                    Ok(children) => stack.push(children),
                    Err(_) => skipped += 1,
                }
                continue;
            }
            if !meta.is_file() {
                continue;
            }
            progress.scanned += 1;
            if progress.scanned.is_multiple_of(32) {
                report(&progress);
            }
            if (!unknown_size && !sizes.contains(&meta.len())) || !is_audio_file(&path) {
                continue;
            }
            let Ok(hash) = fingerprint_while(&path, &active) else {
                guard()?;
                skipped += 1;
                continue;
            };
            if let Some(indices) = wanted.get(&hash) {
                progress.matched += 1;
                for &i in indices {
                    rows[i].ambiguous = indices.len() > 1;
                    rows[i].candidates.push(path.to_string_lossy().into_owned());
                }
                report(&progress);
            }
        }
    }
    guard()?;
    report(&progress);
    Ok(CheckReport {
        revision: 0,
        rows,
        skipped,
    })
}

// 主窗口一次只显示一个检查任务。取消或重试令旧任务失效，包括大文件哈希循环。
static ACTIVE_JOB: parking_lot::Mutex<Option<String>> = parking_lot::Mutex::new(None);

#[tauri::command]
pub fn cancel_library_check(job: String) {
    let mut slot = ACTIVE_JOB.lock();
    if slot.as_ref() == Some(&job) {
        *slot = None;
    }
}

#[tauri::command]
pub async fn check_library_files(
    app: AppHandle,
    job: String,
    directory: Option<PathBuf>,
) -> Result<CheckReport, String> {
    *ACTIVE_JOB.lock() = Some(job.clone());
    tauri::async_runtime::spawn_blocking(move || {
        let result = read_library_snapshot(&app).and_then(|snapshot| {
            let mut report = check(
                &snapshot.tracks,
                directory.as_deref(),
                &job,
                || ACTIVE_JOB.lock().as_ref() == Some(&job),
                |progress| {
                    let _ = app.emit("seraph://repair-progress", progress);
                },
            )?;
            report.revision = snapshot.revision;
            Ok(report)
        });
        cancel_library_check(job);
        result
    })
    .await
    .map_err(|e| e.to_string())?
}

fn validate_audio(path: &Path) -> Result<(), String> {
    if !local(path) || !path.is_file() || !is_audio_file(path) {
        return Err("请选择可读取的本地音频文件".into());
    }
    probe_stream_info(path).map_err(|e| format!("无法读取音频：{e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn inspect_replacement(path: PathBuf) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        validate_audio(&path)?;
        content_fingerprint(&path)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Replacement {
    id: String,
    old_path: String,
    path: String,
    fingerprint: String,
    manual: bool,
}

fn prepare(
    tracks: &[ImportedTrack],
    changes: &[Replacement],
    covers: Option<&Path>,
) -> Result<Vec<ImportedTrack>, String> {
    if changes.is_empty() {
        return Err("请先选择要修复的曲目".into());
    }
    let mut keys = ImportKeys::default();
    let mut occupied = HashSet::new();
    let mut owners = HashMap::new();
    let mut indices = HashMap::new();
    for (i, track) in tracks.iter().enumerate() {
        indices.insert(&track.id, i);
        if local(Path::new(&track.path)) {
            occupied.insert(keys.path_key(Path::new(&track.path)));
        }
        if let Some(hash) = reliable_hash(&keys, track) {
            owners.entry(hash).or_insert_with(Vec::new).push(&track.id);
        }
    }
    let mut updated = tracks.to_vec();
    let mut selected = HashSet::new();
    let mut used_hashes = HashSet::new();
    for change in changes {
        let &index = indices.get(&change.id).ok_or("曲目已移除，请重新检查")?;
        let old = &tracks[index];
        if !selected.insert(&change.id)
            || !eligible(old)
            || old.path != change.old_path
            || issue(Path::new(&old.path)) != Some(Issue::Missing)
        {
            return Err(format!("《{}》原路径状态已变化，请重新检查", old.title));
        }
        let path = Path::new(&change.path);
        validate_audio(path)?;
        if !occupied.insert(keys.path_key(path))
            || !used_hashes.insert(&change.fingerprint)
            || owners
                .get(&change.fingerprint)
                .is_some_and(|ids| ids.iter().any(|id| **id != old.id))
        {
            return Err(format!("《{}》的候选文件或内容已被其他曲目占用", old.title));
        }
        let fresh = track_from_path(path, covers)?;
        if fresh.content_fingerprint.as_ref() != Some(&change.fingerprint)
            || (!change.manual && reliable_hash(&keys, old).as_ref() != Some(&change.fingerprint))
        {
            return Err(format!(
                "《{}》的文件内容已变化，请重新定位并确认",
                old.title
            ));
        }
        updated[index] = merge_imported_track(old, &fresh);
    }
    Ok(updated)
}

// Windows 下在解析（含完整 SHA-256）之前打开候选，只共享读取，直到原子提交结束。
// 保持句柄存活并复核文件身份，目录改名或链接重定向也不能替换已校验的文件。
struct CandidateFile {
    handle: same_file::Handle,
    #[cfg(not(windows))]
    modified: std::time::SystemTime,
}

impl CandidateFile {
    fn open(path: &Path) -> Result<Self, String> {
        if !local(path) || !path.is_file() || !is_audio_file(path) {
            return Err("请选择可读取的本地音频文件".into());
        }
        let mut options = fs::File::options();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.share_mode(1); // FILE_SHARE_READ
        }
        let file = options
            .open(path)
            .map_err(|e| format!("候选文件已被占用或不可读：{e}"))?;
        Ok(Self {
            #[cfg(not(windows))]
            modified: file
                .metadata()
                .and_then(|m| m.modified())
                .map_err(|e| e.to_string())?,
            handle: same_file::Handle::from_file(file).map_err(|e| e.to_string())?,
        })
    }

    fn verify(&self, change: &Replacement) -> Result<(), String> {
        let path = Path::new(&change.path);
        let current = same_file::Handle::from_path(path).map_err(|e| e.to_string())?;
        if issue(Path::new(&change.old_path)) != Some(Issue::Missing) || self.handle != current {
            return Err("原路径或候选文件发生变化，请重新检查".into());
        }
        #[cfg(not(windows))]
        if fs::metadata(path).and_then(|m| m.modified()).ok() != Some(self.modified) {
            return Err("候选文件发生变化，请重新检查".into());
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn repair_library_files(
    app: AppHandle,
    revision: u64,
    changes: Vec<Replacement>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let snapshot = read_library_snapshot(&app)?;
        if revision != snapshot.revision {
            return Err("曲库已发生变化，请重新检查".into());
        }
        let candidates = changes
            .iter()
            .map(|change| CandidateFile::open(Path::new(&change.path)))
            .collect::<Result<Vec<_>, _>>()?;
        let updated = prepare(
            &snapshot.tracks,
            &changes,
            covers_dir_path(&app).ok().as_deref(),
        )?;
        {
            let _guard = LIBRARY_LOCK.lock();
            if !Arc::ptr_eq(&snapshot, &read_library_snapshot_for_update(&app)?) {
                return Err("曲库已发生变化，请重新检查".to_string());
            }
            for (candidate, change) in candidates.iter().zip(&changes) {
                candidate.verify(change)?;
            }
            write_cached_tracks(&app, updated)?;
        }
        drop(candidates);
        for change in changes {
            let _ = app.emit(super::commands::LYRICS_UPDATED_EVENT, &change.id);
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipc::library::storage::LibraryStorage;

    #[test]
    fn moved_album_only_repairs_checked_files_and_survives_restart() {
        let dir = temp_audio_path("seraph-repair", "dir");
        let old = dir.join("album");
        let new = dir.join("moved");
        fs::create_dir_all(&old).unwrap();
        let mut original = Vec::new();
        for n in 1..=2 {
            let path = old.join(format!("{n}.dsf"));
            write_test_dsf(&path);
            let mut bytes = fs::read(&path).unwrap();
            *bytes.last_mut().unwrap() = n;
            fs::write(&path, bytes).unwrap();
            let mut track = track_from_path(&path, None).unwrap();
            track.lyrics.lines.push(LyricLine::new(1000, "固定歌词"));
            track.lyrics.source.pinned = true;
            track.lyrics.source.provider_track_id = Some(n.to_string());
            original.push(track);
        }
        original[0].content_fingerprint = None; // 旧版完整 SHA-256 ID
        let storage = LibraryStorage::new(&dir);
        storage.save(&original, None).unwrap();
        fs::rename(&old, &new).unwrap();
        fs::copy(new.join("1.dsf"), new.join("copy.dsf")).unwrap();
        fs::rename(new.join("2.dsf"), new.join("renamed.dsf")).unwrap();
        write_test_dsf(&new.join("2.dsf")); // 同名异曲
        let scan = check(&original, Some(&new), "1", || true, |_| {}).unwrap();
        assert_eq!(scan.rows.len(), 2);
        assert_eq!(scan.rows[0].candidates.len(), 2);
        assert_eq!(scan.rows[1].candidates.len(), 1);
        assert!(scan.rows[1].candidates[0].ends_with("renamed.dsf"));
        let changes = scan
            .rows
            .iter()
            .map(|row| Replacement {
                id: row.id.clone(),
                old_path: row.old_path.clone(),
                path: row.candidates[0].clone(),
                fingerprint: row.fingerprint.clone().unwrap(),
                manual: false,
            })
            .collect::<Vec<_>>();
        let candidate = CandidateFile::open(Path::new(&changes[0].path)).unwrap();
        let repaired = prepare(&original, &changes, None).unwrap();
        candidate.verify(&changes[0]).unwrap();
        assert!(candidate.verify(&changes[1]).is_err());
        #[cfg(windows)]
        assert!(fs::OpenOptions::new()
            .write(true)
            .open(&changes[0].path)
            .is_err());
        drop(candidate);
        let failed = storage.save_with(&repaired, Some(&original), |path, bytes| {
            if path.ends_with("library-snapshot.json") {
                Err("模拟快照写入失败".into())
            } else {
                write_json_atomic(path, bytes)
            }
        });
        assert!(failed.is_err());
        assert_eq!(storage.load().unwrap(), original);
        storage.save(&repaired, Some(&original)).unwrap();
        let loaded = LibraryStorage::new(&dir).load().unwrap();
        assert_eq!(loaded.len(), original.len());
        for (a, b) in loaded.iter().zip(&original) {
            assert_eq!(a.id, b.id);
            assert_eq!(a.lyrics, b.lyrics);
            probe_stream_info(Path::new(&a.path)).unwrap();
        }
        let mut occupied = original.clone();
        let mut owner = repaired[0].clone();
        owner.id = "local-other".into();
        occupied.push(owner);
        assert!(prepare(&occupied, &changes, None).is_err());
        fs::create_dir(&old).unwrap();
        fs::copy(&changes[0].path, &changes[0].old_path).unwrap();
        assert!(prepare(&original, &changes, None).is_err());
        fs::remove_file(&changes[0].old_path).unwrap();
        write_test_dsf(Path::new(&changes[1].path));
        assert!(prepare(&original, &changes, None).is_err());
        let mut change = changes.into_iter().last().unwrap();
        change.fingerprint = content_fingerprint(Path::new(&change.path)).unwrap();
        assert!(prepare(&original, std::slice::from_ref(&change), None).is_err());
        change.manual = true;
        assert!(prepare(&original, &[change], None).is_ok());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn offline_denied_non_local_and_cancellation() {
        assert_eq!(
            classify(&ErrorKind::NotFound.into(), || Err(
                ErrorKind::NotFound.into()
            )),
            Issue::Offline
        );
        assert_eq!(
            classify(&ErrorKind::PermissionDenied.into(), || Ok(())),
            Issue::Denied
        );
        let path = temp_audio_path("seraph-cancel", "dsf");
        write_test_dsf(&path);
        let mut track = track_from_path(&path, None).unwrap();
        track.path = temp_audio_path("missing", "dsf")
            .to_string_lossy()
            .into_owned();
        track.source_id = Some("streaming".into());
        assert!(check(&[track.clone()], None, "", || true, |_| {})
            .unwrap()
            .rows
            .is_empty());
        track.source_id = None;
        track.id = "local-legacy".into();
        track.content_fingerprint = None;
        assert!(check(&[track], None, "", || true, |_| {}).unwrap().rows[0]
            .fingerprint
            .is_none());
        let calls = std::cell::Cell::new(0);
        assert!(fingerprint_while(&path, || {
            calls.set(calls.get() + 1);
            calls.get() < 3
        })
        .is_err());
        assert_eq!(calls.get(), 3);
        fs::remove_file(path).unwrap();
    }
}
