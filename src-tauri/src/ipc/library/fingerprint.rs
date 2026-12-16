use super::prelude::*;
use sha2::{Digest, Sha256};

pub(crate) fn content_fingerprint(path: &Path) -> Result<String, String> {
    fingerprint_while(path, || true)
}

pub(super) fn fingerprint_while(path: &Path, active: impl Fn() -> bool) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(|err| format!("读取音频指纹失败：{err}"))?;
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        if !active() {
            return Err("已取消检查".into());
        }
        let count = file.read(&mut buffer).map_err(|err| err.to_string())?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
    }
    Ok(format!("{:x}", hash.finalize()))
}

pub(crate) fn backfill_content_fingerprints(app: &AppHandle) -> bool {
    let snapshot = match read_library_snapshot(app) {
        Ok(snapshot) => snapshot,
        Err(_) => return false,
    };
    // 只保留候选项，锁外读文件，每批提交一次。中途退出后已完成的批次无需重扫。
    let candidates: Vec<_> = snapshot
        .tracks
        .iter()
        .filter(|track| needs_backfill(track) || needs_gain(track))
        .map(|track| (track.id.clone(), track.path.clone(), needs_backfill(track)))
        .collect();
    drop(snapshot);
    let mut changed = false;
    let mut processed = 0;
    for batch in candidates.chunks(512) {
        let mut values = HashMap::new();
        for (id, path, need_fingerprint) in batch {
            if !need_fingerprint {
                if let Some(tags) = read_replay_gain(Path::new(path)) {
                    values.insert(id.as_str(), (path, None, None, Some(tags)));
                }
            } else if let Ok(fresh) = track_from_path(Path::new(path), None) {
                values.insert(
                    id.as_str(),
                    (
                        path,
                        fresh.content_fingerprint,
                        fresh.audio_spec,
                        fresh.replay_gain,
                    ),
                );
            }
        }
        processed += batch.len();
        tracing::debug!(
            processed,
            total = candidates.len(),
            read = values.len(),
            "曲目指纹和 ReplayGain 标签补读"
        );
        if values.is_empty() {
            continue;
        }
        let _guard = LIBRARY_LOCK.lock();
        let Ok(mut tracks) = read_cached_tracks_for_update(app) else {
            break;
        };
        let mut dirty = false;
        for track in &mut tracks {
            let Some((path, fingerprint, spec, gain)) = values.get(track.id.as_str()) else {
                continue;
            };
            if &track.path != *path {
                continue;
            }
            if needs_gain(track) && gain.is_some() {
                track.replay_gain = *gain;
                dirty = true;
            }
            if !needs_backfill(track) || fingerprint.is_none() {
                continue;
            }
            if track.content_fingerprint.is_none() {
                track.content_fingerprint.clone_from(fingerprint);
                dirty = true;
            }
            if track.audio_spec.is_none() && track.content_fingerprint == *fingerprint {
                track.audio_spec.clone_from(spec);
                dirty = true;
            }
        }
        if dirty {
            if let Err(err) = write_library_updates(app, tracks) {
                tracing::warn!("指纹补扫保存失败：{err}");
                break;
            }
            changed = true;
        }
    }
    changed
}

fn needs_gain(track: &ImportedTrack) -> bool {
    !track.cache_missing && !track.path.is_empty() && track.replay_gain.is_none()
}

pub(super) fn needs_backfill(track: &ImportedTrack) -> bool {
    track.id.starts_with("local-")
        && (track.content_fingerprint.is_none() || track.audio_spec.is_none())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fingerprint_survives_rename_and_detects_content_changes() {
        let dir = std::env::temp_dir().join(format!("seraph-fingerprint-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let a = dir.join("a.wav");
        let b = dir.join("renamed.wav");
        fs::write(&a, b"audio bytes").unwrap();
        let hash = content_fingerprint(&a).unwrap();
        fs::rename(a, &b).unwrap();
        assert_eq!(hash, content_fingerprint(&b).unwrap());
        fs::write(&b, b"changed audio").unwrap();
        assert_ne!(hash, content_fingerprint(&b).unwrap());
        fs::remove_dir_all(&dir).unwrap();
    }
}
