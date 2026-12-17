use super::super::track_merge::repair_duplicate_ids;
use super::*;
use std::time::SystemTime;

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq)]
struct Stamp {
    size: u64,
    modified: SystemTime,
    lyrics: Option<(PathBuf, SystemTime, u64)>,
}

fn stamp(meta: &fs::Metadata, sidecar: Option<PathBuf>) -> Result<Stamp, String> {
    let lyrics = if let Some(path) = sidecar {
        let m = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if linked(&m) {
            None
        } else {
            Some((path, m.modified().map_err(|e| e.to_string())?, m.len()))
        }
    } else {
        None
    };
    Ok(Stamp {
        size: meta.len(),
        modified: meta.modified().map_err(|e| e.to_string())?,
        lyrics,
    })
}

fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    if std::os::windows::fs::MetadataExt::file_attributes(meta) & 0x400 != 0 {
        return true;
    }
    meta.is_symlink()
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
struct Entry {
    stamp: Stamp,
    fingerprint: String,
}
type Index = HashMap<String, Entry>;

pub(super) struct Plan {
    revision: u64,
    folders: Folders,
    index: Index,
    updates: Vec<(Option<usize>, ImportedTrack)>,
    moves: Vec<String>,
    dirty: bool,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Kind {
    Added,
    Moved,
    Modified,
    Missing,
    Offline,
    Unreadable,
}

#[derive(Serialize)]
struct Change {
    kind: Kind,
    path: String,
    old: Option<String>,
}

#[derive(Default, Serialize)]
pub struct Report {
    rows: Vec<Change>,
    checked: usize,
    reused: usize,
}

impl Report {
    pub(super) fn len(&self) -> usize {
        self.rows.len()
    }
    fn add(&mut self, kind: Kind, path: &str, old: Option<String>) {
        self.rows.push(Change {
            kind,
            path: path.to_string(),
            old,
        });
    }
}

fn index_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(library_cache_path(app)?.with_file_name("music-scan-index.json"))
}

pub(super) fn prepare(app: &AppHandle, task: &Job) -> Result<(Report, Plan), String> {
    let folders: Folders = read_file(&config(app)?)?;
    if task.id == "auto" && !folders.automatic {
        return Err("自动监听已关闭".into());
    }
    let snapshot = read_library_snapshot(app)?;
    let index: Index = read_file(&index_path(app)?).unwrap_or_default();
    let mut plan = Plan {
        revision: snapshot.revision,
        folders,
        index,
        updates: vec![],
        moves: vec![],
        dirty: false,
    };
    let report = plan.scan(
        &snapshot.tracks,
        covers_dir_path(app).ok().as_deref(),
        task,
        |n, total| task.progress(app, n, total),
    )?;
    Ok((report, plan))
}

fn unavailable(dir: &Path, error: &std::io::Error) -> Kind {
    if error.kind() == std::io::ErrorKind::PermissionDenied {
        return Kind::Unreadable;
    }
    if dir.ancestors().last().is_some_and(|root| !root.exists()) {
        return Kind::Offline;
    }
    if error.kind() == std::io::ErrorKind::NotFound {
        Kind::Missing
    } else {
        Kind::Unreadable
    }
}

fn enumerate(
    root: &Path,
    task: &Job,
    files: &mut Vec<(PathBuf, fs::Metadata)>,
    progress: &impl Fn(usize, usize),
) -> Result<(), String> {
    let mut dirs = vec![(root.to_owned(), 0)];
    while let Some((dir, depth)) = dirs.pop() {
        task.check()?;
        if depth >= MAX_IMPORT_RECURSION_DEPTH {
            return Err("目录层级过深".into());
        }
        for item in fs::read_dir(&dir).map_err(|e| e.to_string())? {
            task.check()?;
            let entry = item.map_err(|e| e.to_string())?;
            let meta = entry.metadata().map_err(|e| e.to_string())?;
            if linked(&meta) {
                continue;
            }
            let path = entry.path();
            if meta.is_dir() {
                dirs.push((path, depth + 1));
            } else if meta.is_file() && is_audio_file(&path) {
                files.push((path, meta));
                if files.len().is_multiple_of(256) {
                    progress(files.len(), 0);
                }
            }
        }
    }
    Ok(())
}

impl Plan {
    fn scan(
        &mut self,
        tracks: &[ImportedTrack],
        covers: Option<&Path>,
        task: &Job,
        progress: impl Fn(usize, usize),
    ) -> Result<Report, String> {
        let mut report = Report::default();
        let mut files = vec![];
        let mut roots = vec![];
        for root in self.folders.roots.iter().filter(|r| !r.paused) {
            let dir = Path::new(&root.path);
            if !local(dir) {
                return Err("仅支持本地音乐目录".into());
            }
            match fs::symlink_metadata(dir) {
                Err(e) => {
                    let kind = unavailable(dir, &e);
                    if kind == Kind::Missing {
                        roots.push(key(&root.path));
                    }
                    report.add(kind, &root.path, None);
                }
                Ok(m) if linked(&m) || !m.is_dir() => {
                    report.add(Kind::Unreadable, &root.path, None)
                }
                Ok(_) => {
                    let start = files.len();
                    if enumerate(dir, task, &mut files, &progress).is_err() {
                        task.check()?;
                        files.truncate(start);
                        report.add(
                            if dir.exists() {
                                Kind::Unreadable
                            } else {
                                Kind::Offline
                            },
                            &root.path,
                            None,
                        );
                    } else {
                        roots.push(key(&root.path));
                    }
                }
            }
        }
        let by_path: HashMap<_, _> = tracks
            .iter()
            .enumerate()
            .filter(|(_, t)| t.id.starts_with("local-") && source_key(t).is_none())
            .map(|(i, t)| (key(&t.path), i))
            .collect();
        let mut seen = HashSet::new();
        let mut fresh = Vec::new();
        let mut sidecars = SidecarLyricsIndex::default();
        let total = files.len();
        progress(0, total);
        for (path, meta) in files {
            task.check()?;
            report.checked += 1;
            progress(report.checked, total);
            let name = path.to_string_lossy();
            let k = key(&name);
            if !seen.insert(k.clone()) {
                continue;
            }
            let old = by_path.get(&k).copied();
            let Ok(state) = stamp(&meta, sidecars.find(&path)) else {
                report.add(Kind::Unreadable, &name, None);
                continue;
            };
            if let (Some(i), Some(entry)) = (old, self.index.get(&k)) {
                if entry.stamp == state
                    && tracks[i].content_fingerprint.as_ref() == Some(&entry.fingerprint)
                    && tracks[i].path == name
                {
                    report.reused += 1;
                    continue;
                }
            }
            let parsed = fingerprint_while(&path, || task.active()).and_then(|hash| {
                let lyrics = state
                    .lyrics
                    .as_ref()
                    .and_then(|(p, _, _)| read_sidecar_lyrics(p));
                read_audio_track(&path, covers, lyrics, hash)
            });
            task.check()?;
            let Ok(track) = parsed else {
                report.add(Kind::Unreadable, &name, None);
                continue;
            };
            self.index.insert(
                k,
                Entry {
                    stamp: state,
                    fingerprint: track.content_fingerprint.clone().unwrap_or_default(),
                },
            );
            self.dirty = true;
            fresh.push((old, track));
        }
        // 只在已完成枚举且原文件确实缺失的目录内认领移动。重名副本和离线盘保持独立。
        let mut missing = Vec::new();
        let mut lost: HashMap<&str, Vec<usize>> = HashMap::new();
        for (k, &i) in &by_path {
            if seen.contains(k) || !roots.iter().any(|r| within(k, r)) {
                continue;
            }
            let old = &tracks[i];
            let path = Path::new(&old.path);
            if let Err(e) = fs::metadata(path) {
                let kind = unavailable(path, &e);
                if kind == Kind::Missing {
                    missing.push(i);
                    if let Some(hash) = old
                        .content_fingerprint
                        .as_deref()
                        .or_else(|| old.id.strip_prefix("local-").filter(|v| v.len() == 64))
                    {
                        lost.entry(hash).or_default().push(i);
                    }
                } else {
                    report.add(kind, &old.path, None);
                }
            }
        }
        let mut count = HashMap::new();
        for (old, t) in &fresh {
            if old.is_none() {
                *count.entry(t.content_fingerprint.clone()).or_insert(0usize) += 1;
            }
        }
        let mut moved = HashSet::new();
        for (old, mut track) in fresh {
            let found = old.or_else(|| {
                if count.get(&track.content_fingerprint) != Some(&1) {
                    return None;
                }
                let candidates = lost.get(track.content_fingerprint.as_deref()?)?;
                (candidates.len() == 1).then_some(candidates[0])
            });
            if let Some(i) = found {
                let prior = &tracks[i];
                track = merge_imported_track(prior, &track);
                if !prior.cover.is_empty() {
                    track.cover.clone_from(&prior.cover);
                }
                if prior == &track {
                    continue;
                }
                if prior.path != track.path {
                    if old.is_none() {
                        self.moves.push(prior.path.clone());
                    }
                    moved.insert(i);
                    report.add(Kind::Moved, &track.path, Some(prior.path.clone()));
                } else {
                    report.add(Kind::Modified, &track.path, None);
                }
            } else {
                report.add(Kind::Added, &track.path, None);
            }
            self.updates.push((found, track));
        }
        for i in missing {
            let path = &tracks[i].path;
            self.dirty |= self.index.remove(&key(path)).is_some();
            if !moved.contains(&i) {
                report.add(Kind::Missing, path, None);
            }
        }
        task.check()?;
        Ok(report)
    }

    fn verify(&self, task: &Job) -> Result<(), String> {
        let mut sidecars = SidecarLyricsIndex::default();
        for (_, t) in &self.updates {
            task.check()?;
            let p = Path::new(&t.path);
            let m = fs::symlink_metadata(p).map_err(|e| e.to_string())?;
            if linked(&m) || stamp(&m, sidecars.find(p))? != self.index[&key(&t.path)].stamp {
                return Err("预览中的文件已变化，请重新扫描".into());
            }
        }
        for old in &self.moves {
            let p = Path::new(old);
            if !fs::metadata(p).is_err_and(|e| unavailable(p, &e) == Kind::Missing) {
                return Err("移动来源已变化，请重新扫描".into());
            }
        }
        Ok(())
    }
}

fn apply(tracks: &mut Vec<ImportedTrack>, updates: Vec<(Option<usize>, ImportedTrack)>) {
    let added_at = library_timestamp();
    for (i, mut t) in updates {
        if let Some(index) = i {
            tracks[index] = t;
        } else {
            t.added_at = added_at;
            tracks.push(t);
        }
    }
    repair_duplicate_ids(tracks);
}

pub(super) fn commit(app: &AppHandle, task: &Job, plan: Plan) -> Result<usize, String> {
    plan.verify(task)?;
    let _config = CONFIG.lock();
    task.check()?;
    if plan.folders != read_file(&config(app)?)? {
        return Err("目录设置已变化，请重新扫描".into());
    }
    let count = plan.updates.len();
    if count > 0 {
        let _guard = LIBRARY_LOCK.lock();
        let snapshot = read_library_snapshot_for_update(app)?;
        if snapshot.revision != plan.revision {
            return Err("曲库已变化，请重新扫描".into());
        }
        let mut tracks = snapshot.tracks.clone();
        apply(&mut tracks, plan.updates);
        write_library_updates(app, tracks)?;
    }
    if plan.dirty {
        if let Err(err) = save_file(&index_path(app)?, &plan.index) {
            let _ = app.emit(
                "seraph://library-import-warning",
                format!("扫描索引写入失败，下次会重新检查：{err}"),
            );
        }
    }
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn setup() -> (PathBuf, Job, Plan) {
        let root = temp_audio_path("seraph-managed", "dir");
        fs::create_dir_all(&root).unwrap();
        let task = Job {
            id: "test".into(),
            cancelled: Arc::new(AtomicBool::new(false)),
        };
        let plan = Plan {
            revision: 1,
            folders: Folders {
                automatic: false,
                roots: vec![Root {
                    path: root.to_string_lossy().into_owned(),
                    paused: false,
                }],
            },
            index: Index::new(),
            updates: vec![],
            moves: vec![],
            dirty: false,
        };
        (root, task, plan)
    }

    #[test]
    fn reuse_move_copy_modify_and_missing() {
        let (root, task, mut plan) = setup();
        let mut tracks = vec![];
        let a = root.join("a.dsf");
        let b = root.join("b.dsf");
        write_test_dsf(&a);
        let scan = |plan: &mut Plan, tracks: &mut Vec<ImportedTrack>| {
            let report = plan.scan(tracks, None, &task, |_, _| {}).unwrap();
            plan.verify(&task).unwrap();
            apply(tracks, std::mem::take(&mut plan.updates));
            plan.moves.clear();
            report
        };
        assert_eq!(scan(&mut plan, &mut tracks).rows[0].kind, Kind::Added);
        let id = tracks[0].id.clone();
        let added_at = tracks[0].added_at;
        assert!(added_at.is_some());
        tracks[0]
            .lyrics
            .lines
            .push(LyricLine::new(1000, "固定歌词"));
        tracks[0].lyrics.source.pinned = true;
        let serialized = serde_json::to_vec(&plan.index).unwrap();
        plan.index = serde_json::from_slice(&serialized).unwrap();
        assert_eq!(scan(&mut plan, &mut tracks).reused, 1);
        fs::rename(&a, &b).unwrap();
        fs::write(b.with_extension("lrc"), "[00:01.00]自动歌词").unwrap();
        assert_eq!(scan(&mut plan, &mut tracks).rows[0].kind, Kind::Moved);
        assert_eq!(tracks[0].id, id);
        assert_eq!(tracks[0].added_at, added_at);
        assert!(tracks[0].lyrics.source.pinned);
        fs::copy(&b, &a).unwrap();
        assert_eq!(scan(&mut plan, &mut tracks).rows[0].kind, Kind::Added);
        assert_ne!(tracks[0].id, tracks[1].id);
        fs::write(a.with_extension("lrc"), "[00:01.00]新增歌词").unwrap();
        assert_eq!(scan(&mut plan, &mut tracks).rows[0].kind, Kind::Modified);
        fs::remove_file(&a).unwrap();
        assert_eq!(scan(&mut plan, &mut tracks).rows[0].kind, Kind::Missing);
        assert_eq!(tracks.len(), 2);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn cancelled_paused_and_changed_preview_do_not_commit() {
        let (root, task, mut plan) = setup();
        let a = root.join("a.dsf");
        write_test_dsf(&a);
        plan.folders.roots[0].paused = true;
        let scan = |plan: &mut Plan| plan.scan(&[], None, &task, |_, _| {});
        assert_eq!(scan(&mut plan).unwrap().checked, 0);
        plan.folders.roots[0].paused = false;
        assert_eq!(scan(&mut plan).unwrap().checked, 1);
        fs::write(&a, b"changed").unwrap();
        assert!(plan.verify(&task).is_err());
        task.cancelled.store(true, Ordering::Release);
        assert!(scan(&mut plan).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn ambiguous_moves_never_claim_a_favourite() {
        let (root, task, mut plan) = setup();
        let a = root.join("a.dsf");
        write_test_dsf(&a);
        let original = track_from_path(&a, None).unwrap();
        fs::rename(&a, root.join("b.dsf")).unwrap();
        fs::copy(root.join("b.dsf"), root.join("c.dsf")).unwrap();
        let report = plan.scan(&[original], None, &task, |_, _| {}).unwrap();
        assert_eq!(
            report.rows.iter().filter(|r| r.kind == Kind::Added).count(),
            2
        );
        assert!(report.rows.iter().any(|r| r.kind == Kind::Missing));
        assert!(plan.moves.is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn disconnected_drive_is_not_a_missing_file() {
        let Some(drive) = ('D'..='Z')
            .map(|letter| PathBuf::from(format!("{letter}:/")))
            .find(|p| !p.exists())
        else {
            return;
        };
        let (root, task, mut plan) = setup();
        plan.folders.roots[0].path = drive.join("music").display().to_string();
        let report = plan.scan(&[], None, &task, |_, _| {}).unwrap();
        assert_eq!(report.rows[0].kind, Kind::Offline);
        assert!(plan.updates.is_empty());
        fs::remove_dir_all(root).unwrap();
    }
}
