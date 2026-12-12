use super::prelude::*;
use sha2::{Digest, Sha256};

pub(crate) fn content_fingerprint(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(|err| format!("读取音频指纹失败：{err}"))?;
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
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
    let mut values = HashMap::new();
    for track in &snapshot.tracks {
        if track.id.starts_with("local-")
            && (track.content_fingerprint.is_none() || track.audio_spec.is_none())
        {
            let fresh = track_from_path(Path::new(&track.path), None).ok();
            let fingerprint = fresh
                .as_ref()
                .and_then(|fresh| fresh.content_fingerprint.clone())
                .map(Ok)
                .unwrap_or_else(|| content_fingerprint(Path::new(&track.path)));
            if let Ok(fingerprint) = fingerprint {
                let spec = fresh.and_then(|fresh| fresh.audio_spec);
                values.insert(track.id.clone(), (track.path.clone(), fingerprint, spec));
            }
        }
    }
    if values.is_empty() {
        return false;
    }
    let _guard = LIBRARY_LOCK.lock();
    let Ok(mut tracks) = read_cached_tracks_for_update(app) else {
        return false;
    };
    let mut changed = false;
    for track in &mut tracks {
        if let Some((path, fingerprint, spec)) = values.get(&track.id) {
            if track.path == *path {
                if track.content_fingerprint.is_none() {
                    track.content_fingerprint = Some(fingerprint.clone());
                    changed = true;
                }
                if track.audio_spec.is_none() && spec.is_some() {
                    track.audio_spec = spec.clone();
                    changed = true;
                }
            }
        }
    }
    changed && write_cached_tracks(app, tracks).is_ok()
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
