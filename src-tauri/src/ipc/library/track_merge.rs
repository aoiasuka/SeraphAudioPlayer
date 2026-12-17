//! 导入时先按位置或流媒体来源更新，再用本地内容指纹识别移动。只返回最终入库的记录。
use super::prelude::*;

#[derive(Default)]
pub(super) struct ImportKeys {
    paths: HashMap<String, String>,
    missing: HashSet<String>,
}

impl ImportKeys {
    pub(super) fn path_key(&mut self, path: &Path) -> String {
        let raw = path.to_string_lossy();
        if let Some(key) = self.paths.get(raw.as_ref()) {
            return key.clone();
        }
        let key = match path.canonicalize() {
            Ok(real) => normalize_cover_key(&real.to_string_lossy()),
            Err(err) => {
                if err.kind() == std::io::ErrorKind::NotFound {
                    self.missing.insert(raw.to_string());
                }
                normalize_cover_key(&raw)
            }
        };
        self.paths.insert(raw.into_owned(), key.clone());
        key
    }

    pub(super) fn prepare(&mut self, cached: &[ImportedTrack], incoming: &[ImportedTrack]) {
        // 只导入流媒体时无需访问已有本地文件。
        if incoming.iter().any(|track| source_key(track).is_none()) {
            for track in cached.iter().chain(incoming) {
                if source_key(track).is_none() {
                    self.path_key(Path::new(&track.path));
                }
            }
        }
    }

    fn key(&self, track: &ImportedTrack) -> String {
        source_key(track).unwrap_or_else(|| {
            self.paths
                .get(&track.path)
                .cloned()
                .unwrap_or_else(|| normalize_cover_key(&track.path))
        })
    }

    pub(super) fn fingerprint<'a>(&self, track: &'a ImportedTrack) -> Option<&'a str> {
        let original = track.id.strip_prefix("local-")?;
        // 0.6.8 未落盘指纹。旧文件确实已消失时，允许用当时生成的 SHA-256 ID 找回改名文件。
        track.content_fingerprint.as_deref().or_else(|| {
            (original.len() == 64
                && original.bytes().all(|b| b.is_ascii_hexdigit())
                && self.missing.contains(&track.path))
            .then_some(original)
        })
    }
}

pub(super) fn repair_duplicate_ids(tracks: &mut [ImportedTrack]) -> bool {
    let mut seen = HashSet::with_capacity(tracks.len());
    let mut reserved = None;
    for track in tracks.iter() {
        if !seen.insert(track.id.as_str()) {
            reserved = Some(tracks.iter().map(|t| t.id.clone()).collect::<HashSet<_>>());
            break;
        }
    }
    let Some(mut reserved) = reserved else {
        return false;
    };
    let mut first = HashSet::new();
    for track in tracks {
        if !first.insert(track.id.clone()) {
            let mut suffix = 2;
            loop {
                let id = format!("{}-{suffix}", track.id);
                if reserved.insert(id.clone()) {
                    track.id = id;
                    break;
                }
                suffix += 1;
            }
        }
    }
    true
}

pub(super) fn merge_import_batch(
    cached: Vec<ImportedTrack>,
    incoming: &[ImportedTrack],
    keys: &ImportKeys,
) -> (Vec<ImportedTrack>, Vec<ImportedTrack>) {
    let mut tracks: Vec<ImportedTrack> = Vec::with_capacity(cached.len() + incoming.len());
    let mut positions = HashMap::with_capacity(cached.len());
    for track in cached {
        let key = keys.key(&track);
        if let Some(&index) = positions.get(&key) {
            let existing: &ImportedTrack = &tracks[index];
            let mut merged = if existing.cache_missing && !track.cache_missing {
                merge_imported_track(existing, &track)
            } else {
                merge_imported_track(&track, existing)
            };
            merged.id.clone_from(&existing.id);
            merged.added_at = existing.added_at;
            tracks[index] = merged;
        } else {
            positions.insert(key, tracks.len());
            tracks.push(track);
        }
    }

    let mut by_content = HashMap::new();
    for (index, track) in tracks.iter().enumerate() {
        if let Some(hash) = keys.fingerprint(track) {
            by_content.entry(hash.to_owned()).or_insert(index);
        }
    }
    // 同一批既有原路径的新内容，又有别处的旧内容时，先处理原路径，不依赖目录枚举顺序。
    let mut pending: Vec<_> = incoming
        .iter()
        .enumerate()
        .map(|(i, t)| (i, t, keys.key(t)))
        .collect();
    pending.sort_by_key(|(_, _, key)| !positions.contains_key(key));
    let mut results = vec![0; incoming.len()];
    let added_at = library_timestamp();
    for (order, track, key) in pending {
        let hash = keys.fingerprint(track);
        let index = if let Some(index) = positions
            .get(&key)
            .copied()
            .or_else(|| hash.and_then(|h| by_content.get(h).copied()))
        {
            let old = &tracks[index];
            positions.remove(&keys.key(old));
            if let Some(previous) = keys.fingerprint(old) {
                if by_content.get(previous) == Some(&index) {
                    by_content.remove(previous);
                }
            }
            tracks[index] = merge_imported_track(old, track);
            index
        } else {
            let mut new_track = track.clone();
            new_track.added_at = added_at;
            tracks.push(new_track);
            tracks.len() - 1
        };
        positions.insert(key, index);
        if let Some(hash) = keys.fingerprint(&tracks[index]) {
            by_content.insert(hash.to_owned(), index);
        }
        results[order] = index;
    }
    // 同路径换内容时旧 ID 继续归原记录。再导入原始内容时为新记录分配未用过的 ID。
    repair_duplicate_ids(&mut tracks);
    let mut returned = HashSet::new();
    let imported = results
        .into_iter()
        .filter(|index| returned.insert(*index))
        .map(|index| tracks[index].clone())
        .collect();
    (tracks, imported)
}
