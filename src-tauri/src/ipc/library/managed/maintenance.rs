use super::*;

#[derive(Serialize, Deserialize, PartialEq, Copy, Clone)]
#[serde(rename_all = "camelCase")]
pub enum Filter {
    Duplicates,
    Cover,
    Lyrics,
    Metadata,
}

fn absent(text: &str, default: &str) -> bool {
    text.trim().is_empty() || text.eq_ignore_ascii_case(default)
}

fn eligible(t: &ImportedTrack) -> bool {
    t.id.starts_with("local-") && source_key(t).is_none() && local(Path::new(&t.path))
}

fn missing(t: &ImportedTrack, filter: Filter) -> bool {
    match filter {
        Filter::Cover => t.cover.trim().is_empty(),
        Filter::Lyrics => t.lyrics.is_empty() && !t.lyrics.source.pinned,
        Filter::Metadata => {
            absent(&t.title, "Unknown Track")
                || absent(&t.artist, "Unknown Artist")
                || absent(&t.album, "Local Files")
                || t.album_year.is_none()
                || t.track_number.is_none()
        }
        Filter::Duplicates => false,
    }
}

#[derive(Serialize)]
pub struct Item {
    id: String,
    title: String,
    path: String,
    group: Option<String>,
}

fn inspect(tracks: &[ImportedTrack], filter: Filter) -> Vec<Item> {
    let mut groups = HashMap::new();
    if filter == Filter::Duplicates {
        for track in tracks.iter().filter(|t| eligible(t)) {
            if let Some(hash) = track
                .content_fingerprint
                .as_deref()
                .filter(|h| h.len() == 64)
            {
                *groups.entry(hash).or_insert(0usize) += 1;
            }
        }
    }
    let mut items: Vec<_> = tracks
        .iter()
        .filter(|t| eligible(t))
        .filter_map(|t| {
            let group = if filter == Filter::Duplicates {
                let hash = t.content_fingerprint.as_deref()?;
                if groups.get(hash).copied().unwrap_or_default() < 2 {
                    return None;
                }
                Some(hash.to_string())
            } else {
                if !missing(t, filter) {
                    return None;
                }
                None
            };
            Some(Item {
                id: t.id.clone(),
                title: t.title.clone(),
                path: t.path.clone(),
                group,
            })
        })
        .collect();
    if filter == Filter::Duplicates {
        items.sort_by(|a, b| a.group.cmp(&b.group));
    }
    items
}

#[tauri::command]
pub async fn inspect_library(app: AppHandle, filter: Filter) -> Result<Vec<Item>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        read_library_snapshot(&app).map(|s| inspect(&s.tracks, filter))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn groups_duplicates_and_only_supplements_missing_values() {
        let root = temp_audio_path("seraph-maintenance", "dir");
        fs::create_dir_all(&root).unwrap();
        let path = root.join("Artist - Song.dsf");
        write_test_dsf(&path);
        let mut track = track_from_path(&path, None).unwrap();
        let mut copy = track.clone();
        copy.path = root.join("other.dsf").display().to_string();
        copy.id.push_str("-2");
        let rows = inspect(&[track.clone(), copy], Filter::Duplicates);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].group, rows[1].group);
        fs::write(path.with_extension("lrc"), "[00:01.00]Lyrics").unwrap();
        fs::write(root.join("cover.jpg"), [0xff, 0xd8, 0xff, 0x11]).unwrap();
        track.artist = "Unknown Artist".into();
        track.title = "Keep".into();
        supplement(&mut track, Filter::Metadata, None, None);
        assert_eq!(track.title, "Keep");
        assert_eq!(track.artist, "Artist");
        supplement(&mut track, Filter::Cover, Some(&root), None);
        assert!(!track.cover.is_empty());
        supplement(&mut track, Filter::Lyrics, None, None);
        assert!(!track.lyrics.is_empty());
        track.lyrics.source.pinned = true;
        let saved = track.lyrics.clone();
        fs::write(path.with_extension("lrc"), "[00:01.00]Replacement").unwrap();
        supplement(&mut track, Filter::Lyrics, None, None);
        assert_eq!(track.lyrics, saved);
        fs::remove_dir_all(root).unwrap();
    }
}

fn folder_cover(path: &Path, dir: &Path) -> Option<String> {
    for name in [
        "cover.jpg",
        "cover.png",
        "folder.jpg",
        "folder.png",
        "front.jpg",
        "front.png",
    ] {
        let file = path.parent()?.join(name);
        let Ok(meta) = fs::symlink_metadata(&file) else {
            continue;
        };
        if !meta.is_file() || meta.len() > MAX_EMBEDDED_COVER_BYTES as u64 {
            continue;
        }
        let mut data = vec![];
        let Ok(file) = fs::File::open(file) else {
            continue;
        };
        if file
            .take(MAX_EMBEDDED_COVER_BYTES as u64 + 1)
            .read_to_end(&mut data)
            .is_err()
        {
            continue;
        }
        if let Some(ext) = cover_image_extension(None, &data) {
            return save_cover_art(dir, &CoverArt { data, ext });
        }
    }
    None
}

fn supplement(
    track: &mut ImportedTrack,
    filter: Filter,
    covers: Option<&Path>,
    folder: Option<&Path>,
) {
    if !missing(track, filter) {
        return;
    }
    let path = Path::new(&track.path);
    if !path.is_file() {
        return;
    }
    match filter {
        Filter::Duplicates => (),
        Filter::Cover => {
            if let Some(cover) = covers.and_then(|dir| {
                extract_embedded_cover(path, dir).or_else(|| folder_cover(path, dir))
            }) {
                track.cover = cover;
            }
        }
        Filter::Lyrics => {
            let lyrics = external_lrc_lyrics(path)
                .or_else(|| {
                    let tags =
                        parse_audio_metadata_with_dsd_hint(path, is_dsd_format(&track.format));
                    (!tags.lyrics.is_empty()).then_some(tags.lyrics)
                })
                .or_else(|| {
                    let (file, keys) = find_in_folder(folder?, &track.title, &track.artist)?;
                    let mut lyrics = read_local_lyrics(&file)?;
                    lyrics.source = lyrics.source.with_lookup_keys(keys);
                    Some(lyrics)
                });
            if let Some(lyrics) = lyrics {
                track.lyrics = lyrics;
            }
        }
        Filter::Metadata => {
            let tags = parse_audio_metadata_with_dsd_hint(path, is_dsd_format(&track.format));
            let filename = parse_filename_metadata(
                path.file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or_default(),
            );
            for (field, default, value) in [
                (
                    &mut track.title,
                    "Unknown Track",
                    tags.title.or(filename.title),
                ),
                (
                    &mut track.artist,
                    "Unknown Artist",
                    tags.artist.or(filename.artist),
                ),
                (
                    &mut track.album,
                    "Local Files",
                    tags.album.or(filename.album),
                ),
            ] {
                if let Some(value) = value.filter(|_| absent(field, default)) {
                    *field = value;
                }
            }
            track.album_year = track.album_year.take().or(tags.album_year);
            track.track_number = track.track_number.or(tags.track_number);
            track.disc_number = track.disc_number.or(tags.disc_number);
            track.album_artist = track.album_artist.take().or(tags.album_artist);
        }
    }
}

#[tauri::command]
pub async fn complete_library(
    app: AppHandle,
    job: String,
    filter: Filter,
    ids: Vec<String>,
    lyrics_folder: Option<String>,
) -> Result<usize, String> {
    if filter == Filter::Duplicates {
        return Err("重复项仅供核对".into());
    }
    let task = Job::start(job)?;
    tauri::async_runtime::spawn_blocking(move || {
        let folder = lyrics_folder
            .filter(|s| filter == Filter::Lyrics && !s.trim().is_empty())
            .map(|folder| validate_lyrics_folder(&folder))
            .transpose()?;
        let snapshot = read_library_snapshot(&app)?;
        let covers = covers_dir_path(&app).ok();
        let mut updates = HashMap::new();
        for (n, id) in ids.iter().enumerate() {
            task.check()?;
            task.progress(&app, n, ids.len());
            let Some(track) = snapshot.get(id).filter(|t| eligible(t)) else {
                continue;
            };
            let mut next = track.clone();
            supplement(&mut next, filter, covers.as_deref(), folder.as_deref());
            if next != *track {
                updates.insert(id.as_str(), next);
            }
        }
        task.check()?;
        let count = updates.len();
        if count == 0 {
            return Ok(0);
        }
        let _guard = LIBRARY_LOCK.lock();
        if read_library_snapshot_for_update(&app)?.revision != snapshot.revision {
            return Err("曲库已发生变化，请重新检查后补全".into());
        }
        let mut tracks = snapshot.tracks.clone();
        for t in &mut tracks {
            if let Some(updated) = updates.remove(t.id.as_str()) {
                *t = updated;
            }
        }
        task.check()?;
        write_library_updates(&app, tracks)?;
        Ok(count)
    })
    .await
    .map_err(|e| e.to_string())?
}
