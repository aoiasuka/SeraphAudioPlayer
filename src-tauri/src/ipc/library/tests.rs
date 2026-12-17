//! library 模块单元测试。已从 include! 迁出为独立 `mod tests`，
//! 共享项经 `super::prelude::*`（其 glob 汇聚各子模块 pub(crate) 项）引入。
#![cfg(test)]
use super::deletion::delete_selected_tracks;
use super::prelude::*;
use serde_json::json;
use std::fs;

mod deletion_tests;

#[test]
fn replay_gain_wav_import_backfill_and_snapshot_are_read_only() {
    use id3::TagLike as _;
    let dir = TestLibraryDir::new();
    let path = dir.0.join("gain.wav");
    let mut tag = id3::Tag::new();
    for (name, value) in [
        ("REPLAYGAIN_TRACK_GAIN", " +6.00 dB "),
        ("REPLAYGAIN_TRACK_PEAK", "0.750000"),
        ("replaygain_album_gain", "-3.25DB"),
        ("REPLAYGAIN_ALBUM_PEAK", "1.01"),
    ] {
        tag.add_frame(id3::frame::ExtendedText {
            description: name.into(),
            value: value.into(),
        });
    }
    let mut bytes = b"RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0".to_vec();
    bytes.extend(48000_u32.to_le_bytes());
    bytes.extend(96000_u32.to_le_bytes());
    bytes.extend(b"\x02\0\x10\0data");
    bytes.extend(96000_u32.to_le_bytes());
    for _ in 0..48000 {
        bytes.extend(24576_i16.to_le_bytes());
    }
    let mut id3 = vec![];
    tag.write_to(&mut id3, id3::Version::Id3v24).unwrap();
    bytes.extend(b"id3 ");
    bytes.extend((id3.len() as u32).to_le_bytes());
    bytes.extend(id3);
    let len = bytes.len() as u32 - 8;
    bytes[4..8].copy_from_slice(&len.to_le_bytes());
    fs::write(&path, &bytes).unwrap();
    let track = track_from_path(&path, None).unwrap();
    let tags = ReplayGainTags {
        track_gain: Some(6.),
        track_peak: Some(0.75),
        album_gain: Some(-3.25),
        album_peak: Some(1.01),
    };
    assert_eq!(track.replay_gain, Some(tags));
    assert_eq!(read_replay_gain(&path), Some(tags));
    let mut old = track.clone();
    old.replay_gain = None;
    dir.storage().save(&[old], None).unwrap();
    let old = dir.storage().load().unwrap();
    assert_eq!(old[0].replay_gain, None);
    dir.storage().save(&[track], Some(&old)).unwrap();
    assert_eq!(dir.storage().load().unwrap()[0].replay_gain, Some(tags));
    assert_eq!(fs::read(path).unwrap(), bytes);
}

fn import_batch(
    cached: Vec<ImportedTrack>,
    incoming: &[ImportedTrack],
) -> (Vec<ImportedTrack>, Vec<ImportedTrack>) {
    let mut keys = super::track_merge::ImportKeys::default();
    keys.prepare(&cached, incoming);
    super::track_merge::merge_import_batch(cached, incoming, &keys)
}

fn merge_cached_tracks(
    cached: Vec<ImportedTrack>,
    incoming: &[ImportedTrack],
) -> Vec<ImportedTrack> {
    import_batch(cached, incoming).0
}

#[test]
fn fingerprint_and_spec_only_writes_survive_cold_load_and_summary() {
    use super::snapshot::{LibrarySnapshot, PlaylistSnapshot};
    let dir = TestLibraryDir::new();
    let mut tracks = vec![test_imported_track("local-original", "old.wav", "Original")];
    dir.storage().save(&tracks, None).unwrap();
    let before = dir.storage().load().unwrap();
    tracks[0].content_fingerprint = Some("hash".into());
    let stats = dir.storage().save(&tracks, Some(&before)).unwrap();
    assert!(stats.metadata_bytes > 0);
    assert_eq!(stats.lyrics_bytes, 0);
    let before = dir.storage().load().unwrap();
    assert_eq!(before, tracks);
    tracks[0].audio_spec = Some(AudioSpec {
        sample_rate: Some(96_000),
        size_bytes: 123,
        ..Default::default()
    });
    let stats = dir.storage().save(&tracks, Some(&before)).unwrap();
    assert!(stats.metadata_bytes > 0);
    assert_eq!(stats.lyrics_bytes, 0);
    let loaded = dir.storage().load().unwrap();
    assert_eq!(loaded, tracks);
    assert!(!needs_backfill(&loaded[0]));
    assert_eq!(
        dir.storage()
            .save(&tracks, Some(&loaded))
            .unwrap()
            .metadata_bytes,
        0
    );
    let summary = PlaylistSnapshot {
        snapshot: std::sync::Arc::new(LibrarySnapshot::new(loaded)),
        include_lyrics: false,
    };
    assert_eq!(
        serde_json::to_value(summary).unwrap(),
        serde_json::to_value(tracks).unwrap()
    );
}

#[test]
fn added_time_survives_refresh_and_legacy_stays_unknown() {
    let old = test_imported_track("local-old", "old.flac", "Old");
    let new = test_imported_track("local-new", "new.flac", "New");
    let incoming = [old.clone(), new];
    let (tracks, returned) = import_batch(vec![old], &incoming);
    assert_eq!(tracks[0].added_at, None);
    assert!(tracks[1].added_at.is_some());
    assert_eq!(returned, tracks);
    let dir = TestLibraryDir::new();
    dir.storage().save(&tracks, None).unwrap();
    let loaded = dir.storage().load().unwrap();
    assert_eq!(loaded, tracks);
    assert_eq!(import_batch(loaded, &incoming).0, tracks);
}

#[test]
fn playlist_updates_skip_deleted_ids_and_lyrics() {
    let mut track = test_imported_track("a", "a.flac", "A");
    track.lyrics.lines.push(LyricLine::new(10, "pinned"));
    track.lyrics.sync = LyricSync::Word;
    let snapshot = std::sync::Arc::new(super::snapshot::LibrarySnapshot::new(vec![
        track,
        test_imported_track("b", "b.flac", "B"),
    ]));
    let json = serde_json::to_value(super::snapshot::PlaylistUpdates {
        snapshot,
        ids: vec!["deleted".into(), "a".into()],
    })
    .unwrap();
    assert_eq!(json.as_array().unwrap().len(), 1);
    assert_eq!(json[0]["id"], "a");
    assert_eq!(json[0]["hasWordLyrics"], true);
    assert_eq!(json[0]["lyrics"]["lines"], serde_json::json!([]));
}

#[test]
fn cold_reimport_renamed_file_returns_only_final_path_and_pinned_lyrics() {
    let dir = TestLibraryDir::new();
    let old = dir.0.join("old.wav");
    let new = dir.0.join("new.wav");
    fs::write(&old, b"audio bytes").unwrap();
    let mut track = track_from_path(&old, None).unwrap();
    track.lyrics.lines.push(LyricLine::new(1000, "pinned"));
    track.lyrics.source.pinned = true;
    dir.storage().save(&[track.clone()], None).unwrap();
    fs::rename(&old, &new).unwrap();
    let incoming = track_from_path(&new, None).unwrap();
    let cached = dir.storage().load().unwrap();
    let (merged, returned) = import_batch(cached.clone(), std::slice::from_ref(&incoming));
    assert_eq!(merged, returned);
    assert_eq!(merged.len(), 1);
    assert_eq!(merged[0].path, incoming.path);
    assert_eq!(merged[0].lyrics, track.lyrics);
    dir.storage().save(&merged, Some(&cached)).unwrap();
    assert_eq!(dir.storage().load().unwrap(), returned);
    // 0.6.8 的旧快照缺失指纹，但 ID 含有原始 SHA-256。
    track.content_fingerprint = None;
    track.audio_spec = None;
    assert_eq!(import_batch(vec![track], &[incoming]).0, merged);
}

#[test]
fn replaced_path_and_original_content_get_distinct_stable_ids_in_either_order() {
    let mut old = test_imported_track("local-a", "a.flac", "A");
    old.content_fingerprint = Some("a".into());
    let mut original = old.clone();
    original.path = "moved.flac".into();
    let mut replacement = test_imported_track("local-b", "a.flac", "B");
    replacement.content_fingerprint = Some("b".into());
    for incoming in [
        vec![original.clone(), replacement.clone()],
        vec![replacement.clone(), original.clone()],
    ] {
        let (merged, returned) = import_batch(vec![old.clone()], &incoming);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].id, "local-a");
        assert_ne!(merged[0].id, merged[1].id);
        assert_eq!(returned.len(), 2);
        assert_eq!(returned[0].path, incoming[0].path);
        assert_eq!(import_batch(merged.clone(), &incoming).0, merged);
    }
    let first = merge_cached_tracks(vec![old.clone()], &[replacement]);
    let (merged, returned) = import_batch(first, std::slice::from_ref(&original));
    assert_eq!(returned, merged[1..]);
    assert_ne!(merged[0].id, returned[0].id);
    let (merged, returned) = import_batch(vec![], &[old, original]);
    assert_eq!(merged.len(), 1);
    assert_eq!(returned, merged);
    assert_eq!(returned[0].path, "moved.flac");
}

#[test]
fn legacy_duplicate_ids_do_not_take_an_existing_suffix() {
    let mut tracks = vec![
        test_imported_track("local-a", "a.flac", "A"),
        test_imported_track("local-a", "b.flac", "B"),
        test_imported_track("local-a-2", "c.flac", "C"),
    ];
    assert!(super::track_merge::repair_duplicate_ids(&mut tracks));
    assert_eq!(tracks[0].id, "local-a");
    assert_eq!(tracks[1].id, "local-a-3");
    assert_eq!(tracks[2].id, "local-a-2");
    assert!(!super::track_merge::repair_duplicate_ids(&mut tracks));
}

#[test]
fn remote_cover_batch_updates_shared_urls_and_skips_user_changes() {
    let mut tracks: Vec<_> = ["url1", "url2", "url1", "manual.jpg"]
        .into_iter()
        .map(|cover| {
            let mut track = test_imported_track("t", "a.wav", "A");
            track.cover = cover.into();
            track
        })
        .collect();
    let covers = HashMap::from([
        ("url1".into(), "1.jpg".into()),
        ("url2".into(), "2.jpg".into()),
    ]);
    assert!(super::remote_covers::apply_covers(&mut tracks, &covers));
    assert_eq!(
        tracks.iter().map(|t| t.cover.as_str()).collect::<Vec<_>>(),
        ["1.jpg", "2.jpg", "1.jpg", "manual.jpg"]
    );
    assert!(!super::remote_covers::apply_covers(&mut tracks, &covers));
}

#[test]
fn reimport_renamed_local_track_keeps_existing_id_and_raw_spec() {
    let mut old = test_imported_track("local-legacy", "C:/old.wav", "A");
    old.content_fingerprint = Some("same-content".into());
    let mut new = test_imported_track("local-new-hash", "C:/renamed.wav", "A");
    new.content_fingerprint = old.content_fingerprint.clone();
    new.audio_spec = Some(AudioSpec {
        sample_rate: Some(96_000),
        bit_depth: Some(24),
        size_bytes: 123,
        ..Default::default()
    });
    let merged = merge_cached_tracks(vec![old], &[new]);
    assert_eq!(merged.len(), 1);
    assert_eq!(merged[0].id, "local-legacy");
    assert_eq!(merged[0].path, "C:/renamed.wav");
    assert_eq!(
        merged[0].audio_spec.as_ref().unwrap().sample_rate,
        Some(96_000)
    );
}

struct TestLibraryDir(PathBuf);

#[test]
fn playlist_summary_keeps_metadata_without_cloning_or_serializing_lyrics() {
    use super::snapshot::{LibrarySnapshot, PlaylistSnapshot};
    let mut track = test_imported_track("a", "C:/a.flac", "A");
    track
        .lyrics
        .lines
        .push(LyricLine::new(1000, "long lyric".repeat(1000)));
    let snapshot = std::sync::Arc::new(LibrarySnapshot::new(vec![track.clone()]));
    let summary = PlaylistSnapshot {
        snapshot: snapshot.clone(),
        include_lyrics: false,
    };
    let encoded = serde_json::to_vec(&summary).unwrap();
    let restored: Vec<ImportedTrack> = serde_json::from_slice(&encoded).unwrap();
    let mut expected = track.clone();
    expected.lyrics = LyricDocument::EMPTY;
    assert_eq!(restored, vec![expected]);
    assert!(encoded.len() < 1000);
    assert_eq!(snapshot.get("a").unwrap().lyrics, track.lyrics);
    let full = PlaylistSnapshot {
        snapshot,
        include_lyrics: true,
    };
    assert_eq!(
        serde_json::from_slice::<Vec<ImportedTrack>>(&serde_json::to_vec(&full).unwrap()).unwrap(),
        vec![track]
    );
}

impl TestLibraryDir {
    fn new() -> Self {
        let path = temp_audio_path("seraph-snapshot", "dir");
        fs::create_dir_all(&path).unwrap();
        Self(path)
    }
    fn storage(&self) -> super::storage::LibraryStorage {
        super::storage::LibraryStorage::new(&self.0)
    }
}

impl Drop for TestLibraryDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn snapshot_storage_reuses_unchanged_components_and_keeps_legacy_backup() {
    let dir = TestLibraryDir::new();
    let storage = dir.storage();
    let mut tracks = vec![test_imported_track("a", "C:/a.flac", "A")];
    tracks[0].lyrics.lines.push(LyricLine::new(1000, "第一行"));
    let legacy_bytes = serde_json::to_vec(&tracks).unwrap();
    fs::write(dir.0.join("library-cache.json"), &legacy_bytes).unwrap();
    assert_eq!(storage.load().unwrap(), tracks);
    storage.save(&tracks, None).unwrap();
    assert_eq!(storage.load().unwrap(), tracks);
    assert_eq!(
        fs::read(dir.0.join("library-cache.json")).unwrap(),
        legacy_bytes
    );

    let mut updated = tracks.clone();
    updated[0].cover = "C:/cover.jpg".into();
    let stats = storage.save(&updated, Some(&tracks)).unwrap();
    assert!(stats.metadata_bytes > 0);
    assert_eq!(stats.lyrics_bytes, 0, "只改封面不能重写歌词");
    assert_eq!(storage.load().unwrap(), updated);

    tracks = updated.clone();
    updated[0].lyrics.lines[0].text = "新的歌词".into();
    let stats = storage.save(&updated, Some(&tracks)).unwrap();
    assert_eq!(stats.metadata_bytes, 0, "只改歌词不能重写元数据");
    assert!(stats.lyrics_bytes > 0);
    assert_eq!(storage.load().unwrap(), updated);
    let manifest = fs::read(dir.0.join("library-snapshot.json")).unwrap();
    let stats = storage.save(&updated, Some(&updated)).unwrap();
    assert_eq!((stats.metadata_bytes, stats.lyrics_bytes), (0, 0));
    assert_eq!(
        fs::read(dir.0.join("library-snapshot.json")).unwrap(),
        manifest
    );

    let original = updated.clone();
    updated[0].lyrics = LyricDocument::EMPTY;
    storage.save(&updated, Some(&original)).unwrap();
    assert!(
        storage.load().unwrap()[0].lyrics.is_empty(),
        "清空歌词也必须提交"
    );
}

#[test]
fn snapshot_storage_survives_failure_at_every_commit_stage() {
    for fail_at in 1..=4 {
        let dir = TestLibraryDir::new();
        let storage = dir.storage();
        let mut old = vec![test_imported_track("a", "C:/a.flac", "old")];
        old[0].lyrics.lines.push(LyricLine::new(1000, "old lyric"));
        storage.save(&old, None).unwrap();
        let mut updated = old.clone();
        updated[0].title = "new".into();
        updated[0].lyrics.lines[0].text = "new lyric".into();
        let mut stage = 0;
        let result = storage.save_with(&updated, Some(&old), |path, bytes| {
            stage += 1;
            if stage == fail_at {
                return Err("模拟磁盘写入失败".into());
            }
            write_json_atomic(path, bytes)
        });
        assert!(result.is_err());
        assert_eq!(
            dir.storage().load().unwrap(),
            old,
            "第 {fail_at} 阶段失败不能读到混合版本"
        );
        storage.save(&updated, Some(&old)).unwrap();
        assert_eq!(dir.storage().load().unwrap(), updated);
        assert!(
            fs::read_dir(dir.0.join("library-snapshots"))
                .unwrap()
                .count()
                <= 4
        );
    }
}

#[test]
fn snapshot_storage_recovers_a_complete_previous_generation() {
    for corrupt_manifest in [false, true] {
        let dir = TestLibraryDir::new();
        let storage = dir.storage();
        let old = vec![test_imported_track("a", "C:/a.flac", "old")];
        storage.save(&old, None).unwrap();
        let mut updated = old.clone();
        updated[0].title = "new".into();
        updated[0]
            .lyrics
            .lines
            .push(LyricLine::new(1000, "new lyric"));
        storage.save(&updated, Some(&old)).unwrap();
        let manifest_path = dir.0.join("library-snapshot.json");
        let corrupt_path = if corrupt_manifest {
            manifest_path
        } else {
            let manifest: Value =
                serde_json::from_slice(&fs::read(&manifest_path).unwrap()).unwrap();
            dir.0
                .join("library-snapshots")
                .join(manifest["lyrics"].as_str().unwrap())
        };
        fs::write(&corrupt_path, b"{broken").unwrap();
        assert_eq!(storage.load().unwrap(), old);
        assert_eq!(dir.storage().load().unwrap(), old, "恢复结果需要跨重启保持");
        assert!(fs::read_dir(corrupt_path.parent().unwrap())
            .unwrap()
            .flatten()
            .any(|entry| entry.file_name().to_string_lossy().ends_with(".corrupt")));
    }
}

#[test]
fn legacy_corrupt_lyrics_are_reported_and_never_read_as_empty() {
    let dir = TestLibraryDir::new();
    let tracks = vec![test_imported_track("a", "C:/a.flac", "A")];
    fs::write(
        dir.0.join("library-cache.json"),
        serde_json::to_vec(&tracks).unwrap(),
    )
    .unwrap();
    let bad = dir.0.join("library-lyrics.json");
    fs::write(&bad, b"broken lyrics").unwrap();
    assert!(dir.storage().load().is_err());
    assert_eq!(fs::read(bad).unwrap(), b"broken lyrics");
    assert!(!dir.0.join("library-snapshot.json").exists());
}

#[test]
fn future_snapshot_version_never_rolls_back_or_overwrites_data() {
    let dir = TestLibraryDir::new();
    let storage = dir.storage();
    let old = vec![test_imported_track("a", "C:/a.flac", "old")];
    storage.save(&old, None).unwrap();
    let mut updated = old.clone();
    updated[0].title = "new".into();
    storage.save(&updated, Some(&old)).unwrap();
    let path = dir.0.join("library-snapshot.json");
    let mut manifest: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    manifest["version"] = json!(3);
    let future = serde_json::to_vec(&manifest).unwrap();
    fs::write(&path, &future).unwrap();
    assert!(storage.load().unwrap_err().contains("版本"));
    assert!(storage.save(&old, Some(&updated)).is_err());
    assert_eq!(fs::read(path).unwrap(), future);
}

#[test]
fn v1_manifest_with_legacy_lyrics_loads_and_upgrades_on_next_save() {
    let dir = TestLibraryDir::new();
    let snapshots = dir.0.join("library-snapshots");
    fs::create_dir_all(&snapshots).unwrap();
    // v0.6.1 落盘形态：tracks 文件带 `lyrics: []`，lyrics 文件是 `{id: [秒制行数组]}`
    let track = test_imported_track("a", "C:/a.flac", "A");
    let mut tracks_json = serde_json::to_value(vec![track.clone()]).unwrap();
    tracks_json[0]["lyrics"] = json!([]);
    fs::write(
        snapshots.join("1-2-3-tracks.json"),
        serde_json::to_vec(&tracks_json).unwrap(),
    )
    .unwrap();
    fs::write(
        snapshots.join("1-2-3-lyrics.json"),
        r#"{"a":[{"time":1.5,"text":"old","end":2.0,"words":[{"start":1.5,"end":1.5,"text":"old"}],"translation":"旧"}]}"#,
    )
    .unwrap();
    fs::write(
        dir.0.join("library-snapshot.json"),
        r#"{"version":1,"tracks":"1-2-3-tracks.json","lyrics":"1-2-3-lyrics.json"}"#,
    )
    .unwrap();

    let storage = dir.storage();
    let loaded = storage.load().unwrap();
    let lyrics = &loaded[0].lyrics;
    assert_eq!(lyrics.source.kind, LyricSourceKind::Legacy);
    assert_eq!(lyrics.sync, LyricSync::Word);
    assert_eq!(
        (lyrics.lines[0].start_ms, lyrics.lines[0].end_ms),
        (1500, Some(2000))
    );
    assert_eq!(lyrics.lines[0].words.as_ref().unwrap()[0].end_ms, None);
    assert_eq!(lyrics.lines[0].translation_text(), Some("旧"));

    // 内容没变也要提交一次：清单升到 2，歌词文件改成新格式
    let stats = storage.save(&loaded, Some(&loaded)).unwrap();
    assert!(stats.lyrics_bytes > 0 && stats.metadata_bytes > 0);
    let manifest: Value =
        serde_json::from_slice(&fs::read(dir.0.join("library-snapshot.json")).unwrap()).unwrap();
    assert_eq!(manifest["version"], 2);
    let lyrics_file: Value = serde_json::from_slice(
        &fs::read(snapshots.join(manifest["lyrics"].as_str().unwrap())).unwrap(),
    )
    .unwrap();
    assert_eq!(lyrics_file["a"]["schema"], 2);
    assert_eq!(lyrics_file["a"]["lines"][0]["startMs"], 1500);
    assert_eq!(dir.storage().load().unwrap(), loaded);
}

#[test]
fn snapshot_cleanup_only_removes_owned_unreferenced_generations() {
    let dir = TestLibraryDir::new();
    let storage = dir.storage();
    let old = vec![test_imported_track("a", "C:/a.flac", "old")];
    storage.save(&old, None).unwrap();
    let snapshots = dir.0.join("library-snapshots");
    let unrelated = [
        "notes-tracks.json",
        "1-2-tracks.json",
        "1-2-3-4-lyrics.json",
        "1-2-3-tracks.json.corrupt",
    ];
    for name in unrelated {
        fs::write(snapshots.join(name), b"preserve").unwrap();
    }
    let orphan = snapshots.join("1-2-3-tracks.json");
    fs::write(&orphan, b"uncommitted snapshot").unwrap();
    let mut updated = old.clone();
    updated[0].title = "new".into();
    storage.save(&updated, Some(&old)).unwrap();
    assert!(!orphan.exists());
    for name in unrelated {
        assert_eq!(fs::read(snapshots.join(name)).unwrap(), b"preserve");
    }
    assert_eq!(storage.load().unwrap(), updated);
    fs::remove_file(dir.0.join("library-snapshot.json")).unwrap();
    assert_eq!(
        storage.load().unwrap(),
        old,
        "当前清单缺失时仍能恢复完整上一版"
    );
}

/// 目录里的 `.corrupt` 现场文件名（排序后）。
fn corrupt_backups(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .filter(|name| name.ends_with(".corrupt"))
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    names
}

#[test]
fn repeated_loads_of_an_unrecoverable_library_do_not_pile_up_backups() {
    // STO-01：当前一代和上一代都坏掉时没有可恢复的版本，内存快照一直是空的，
    // 之后每条曲库命令都会重走一遍冷读。此前每次冷读都把坏文件再复制一份。
    let dir = TestLibraryDir::new();
    let storage = dir.storage();
    let old = vec![test_imported_track("a", "C:/a.flac", "old")];
    storage.save(&old, None).unwrap();
    let mut updated = old.clone();
    updated[0].title = "new".into();
    storage.save(&updated, Some(&old)).unwrap();
    let snapshots = dir.0.join("library-snapshots");
    let mut broken = 0;
    for entry in fs::read_dir(&snapshots).unwrap().flatten() {
        if entry
            .file_name()
            .to_string_lossy()
            .ends_with("-tracks.json")
        {
            fs::write(entry.path(), b"{broken").unwrap();
            broken += 1;
        }
    }
    assert_eq!(broken, 2, "两代各有一份元数据文件");

    assert!(dir.storage().load().is_err());
    let after_first = (corrupt_backups(&dir.0), corrupt_backups(&snapshots));
    assert_eq!(after_first.1.len(), 2, "两个坏文件各留一份现场");
    for _ in 0..5 {
        assert!(dir.storage().load().is_err());
    }
    assert_eq!(
        (corrupt_backups(&dir.0), corrupt_backups(&snapshots)),
        after_first,
        "同一份坏内容不能每读一次就再备份一次"
    );
}

#[test]
fn daily_snapshot_recovers_when_current_and_previous_are_both_broken() {
    use super::storage::DAILY_INTERVAL;
    // STO-02：此前只有「上一版」一代可退。
    let dir = TestLibraryDir::new();
    let storage = dir.storage();
    let snapshots = dir.0.join("library-snapshots");
    let daily = dir.0.join("library-snapshot.daily.json");
    let version = |title: &str| vec![test_imported_track("a", "C:/a.flac", title)];
    let tracks_file = |manifest: &str| {
        let value: Value =
            serde_json::from_slice(&fs::read(dir.0.join(manifest)).unwrap()).unwrap();
        snapshots.join(value["tracks"].as_str().unwrap())
    };

    storage.save(&version("v1"), None).unwrap();
    assert!(!daily.exists(), "第一次提交之前没有可记的一代");
    storage.save(&version("v2"), Some(&version("v1"))).unwrap();
    let daily_bytes = fs::read(&daily).unwrap();
    storage.save(&version("v3"), Some(&version("v2"))).unwrap();
    assert_eq!(fs::read(&daily).unwrap(), daily_bytes, "一天之内不重复更新");
    // 三代的数据文件都留着：当前 v3、上一版 v2、每日 v1
    assert!(tracks_file("library-snapshot.daily.json").is_file());

    // 当前一代和上一版的数据文件都坏了
    fs::write(tracks_file("library-snapshot.json"), b"{broken").unwrap();
    fs::write(tracks_file("library-snapshot.previous.json"), b"{broken").unwrap();
    assert_eq!(dir.storage().load().unwrap(), version("v1"));
    assert_eq!(
        dir.storage().load().unwrap(),
        version("v1"),
        "恢复结果跨重启保持"
    );

    // 每日快照过期后，下一次提交把被替换下来的那一代记进去
    storage.save(&version("v4"), Some(&version("v1"))).unwrap();
    assert_eq!(fs::read(&daily).unwrap(), daily_bytes, "还没到期");
    let two_days_ago = std::time::SystemTime::now() - DAILY_INTERVAL * 2;
    fs::File::options()
        .write(true)
        .open(&daily)
        .unwrap()
        .set_modified(two_days_ago)
        .unwrap();
    storage.save(&version("v5"), Some(&version("v4"))).unwrap();
    assert_ne!(fs::read(&daily).unwrap(), daily_bytes);
    fs::write(tracks_file("library-snapshot.json"), b"{broken").unwrap();
    fs::remove_file(dir.0.join("library-snapshot.previous.json")).unwrap();
    assert_eq!(dir.storage().load().unwrap(), version("v4"));
}

#[test]
fn failing_to_write_the_daily_snapshot_does_not_fail_the_commit() {
    let dir = TestLibraryDir::new();
    let storage = dir.storage();
    let old = vec![test_imported_track("a", "C:/a.flac", "old")];
    storage.save(&old, None).unwrap();
    let mut updated = old.clone();
    updated[0].title = "new".into();
    storage
        .save_with(&updated, Some(&old), |path, bytes| {
            if path.ends_with("library-snapshot.daily.json") {
                return Err("模拟磁盘写入失败".into());
            }
            write_json_atomic(path, bytes)
        })
        .unwrap();
    assert_eq!(dir.storage().load().unwrap(), updated);
    assert!(!dir.0.join("library-snapshot.daily.json").exists());
}

#[test]
fn corrupt_backups_are_capped_per_directory_and_keep_the_newest() {
    use super::storage::MAX_CORRUPT_BACKUPS_PER_DIR;
    // STO-01：反复出现不同的坏内容时，现场数量也要有上限；不是本模块生成的 .corrupt 不动。
    let dir = TestLibraryDir::new();
    let manifest = dir.0.join("library-snapshot.json");
    let foreign = [
        "bilibili-session.json.corrupt",
        "library-snapshot.json.corrupt",
        "notes.txt.1-2-3.corrupt",
    ];
    for name in foreign {
        fs::write(dir.0.join(name), b"keep").unwrap();
    }
    let rounds = MAX_CORRUPT_BACKUPS_PER_DIR + 4;
    for round in 0..rounds {
        fs::write(&manifest, format!("{{broken {round}")).unwrap();
        assert!(dir.storage().load().is_err());
    }
    let owned: Vec<Vec<u8>> = corrupt_backups(&dir.0)
        .into_iter()
        .filter(|name| !foreign.contains(&name.as_str()))
        .map(|name| fs::read(dir.0.join(name)).unwrap())
        .collect();
    assert_eq!(owned.len(), MAX_CORRUPT_BACKUPS_PER_DIR);
    let newest = format!("{{broken {}", rounds - 1).into_bytes();
    assert!(owned.contains(&newest), "最近一次的现场必须留着");
    assert!(
        !owned.contains(&b"{broken 0".to_vec()),
        "超出上限时淘汰最早的"
    );
    for name in foreign {
        assert_eq!(fs::read(dir.0.join(name)).unwrap(), b"keep");
    }
}

#[test]
fn load_failure_is_remembered_until_the_storage_files_change() {
    use super::storage::LoadFailureMemo;
    // STO-01：存储文件没变就不再重读磁盘；用户换回好文件后下一次照常读取。
    let dir = TestLibraryDir::new();
    let manifest = dir.0.join("library-snapshot.json");
    fs::write(&manifest, b"{ broken").unwrap();
    let memo = LoadFailureMemo::new();
    let first = memo.load(&dir.storage()).unwrap_err();
    assert_eq!(corrupt_backups(&dir.0).len(), 1);
    // 把现场删掉：如果第二次真的重读了磁盘，就会再备份出一份
    for name in corrupt_backups(&dir.0) {
        fs::remove_file(dir.0.join(name)).unwrap();
    }
    let second = memo.load(&dir.storage()).unwrap_err();
    assert_eq!(second, first);
    assert!(
        corrupt_backups(&dir.0).is_empty(),
        "存储文件没变时不应再碰磁盘"
    );
    let ipc: crate::ipc::error::IpcError = second.into();
    assert_eq!(ipc.code, crate::ipc::error::IpcErrorCode::CacheCorrupt);

    // 换回一份好的曲库（另一个目录里正常提交出来的清单与数据文件）
    let good = TestLibraryDir::new();
    let tracks = vec![test_imported_track("a", "C:/a.flac", "A")];
    good.storage().save(&tracks, None).unwrap();
    fs::create_dir_all(dir.0.join("library-snapshots")).unwrap();
    for entry in fs::read_dir(good.0.join("library-snapshots"))
        .unwrap()
        .flatten()
    {
        fs::copy(
            entry.path(),
            dir.0.join("library-snapshots").join(entry.file_name()),
        )
        .unwrap();
    }
    fs::copy(good.0.join("library-snapshot.json"), &manifest).unwrap();
    assert_eq!(memo.load(&dir.storage()).unwrap(), tracks);
}

#[cfg(windows)]
#[test]
fn transient_read_failure_is_not_remembered() {
    use super::storage::LoadFailureMemo;
    use std::os::windows::fs::OpenOptionsExt;
    // STO-01：只记「文件不变就必然再失败」的那类错误。清单被别的进程（同步盘、备份软件）
    // 独占打开的那一瞬间读不出来，文件本身没变——放开之后必须立刻恢复，不能判死到重启。
    let dir = TestLibraryDir::new();
    let tracks = vec![test_imported_track("a", "C:/a.flac", "A")];
    dir.storage().save(&tracks, None).unwrap();
    let memo = LoadFailureMemo::new();
    let locked = {
        let _exclusive = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(dir.0.join("library-snapshot.json"))
            .unwrap();
        assert!(memo.load(&dir.storage()).is_err());
        dir.storage().fingerprint()
    };
    assert_eq!(
        locked,
        dir.storage().fingerprint(),
        "前后指纹相同，这条测试才是在考「瞬时失败不被记住」"
    );
    assert_eq!(memo.load(&dir.storage()).unwrap(), tracks);
}

#[test]
fn library_snapshot_keeps_first_duplicate_and_replaces_index_with_contents() {
    use super::snapshot::LibrarySnapshot;
    let original = LibrarySnapshot::new(vec![
        test_imported_track("a", "C:/a.flac", "first"),
        test_imported_track("a", "C:/duplicate.flac", "duplicate"),
        test_imported_track("b", "C:/b.flac", "B"),
    ]);
    assert_eq!(original.get("a").unwrap().title, "first");
    assert!(original.get("missing").is_none());
    let updated = LibrarySnapshot::new(vec![original.get("b").unwrap().clone()]);
    assert!(updated.get("a").is_none());
    assert_eq!(updated.get("b").unwrap().title, "B");
    assert_eq!(original.tracks.len(), 3);
}

#[test]
fn bug_audit_03_deleted_track_cannot_be_reinserted_by_recache() {
    let a = test_imported_track("a", "C:/cache/a.m4a", "A");
    let b = test_imported_track("b", "C:/cache/b.m4a", "B");
    let mut remaining = Vec::new();
    let result = delete_selected_tracks(vec![a.clone(), b], &["a".into()], |updated| {
        remaining = updated.to_vec();
        Ok(())
    })
    .unwrap();
    assert_eq!(result.deleted_ids, ["a"]);
    assert!(replace_cached_track(&mut remaining, "a", &a).is_err());
    assert_eq!(
        remaining
            .iter()
            .map(|track| track.id.as_str())
            .collect::<Vec<_>>(),
        vec!["b"]
    );
}

#[test]
fn bug_audit_03_recache_preserves_identity_and_checks_source() {
    let mut existing = test_imported_track("stable-id", "C:/cache/old.m4a", "A");
    existing.source_id = Some("BV1234567890".into());
    existing.cache_missing = true;
    let mut incoming = test_imported_track("new-id", "C:/cache/new.flac", "A");
    incoming.source_id = existing.source_id.clone();
    let mut cached = vec![existing];
    let updated = replace_cached_track(&mut cached, "stable-id", &incoming).unwrap();
    assert_eq!(updated.id, "stable-id");
    assert_eq!(updated.path, "C:/cache/new.flac");
    assert!(!updated.cache_missing);
    incoming.source_id = Some("BV0987654321".into());
    assert!(replace_cached_track(&mut cached, "stable-id", &incoming).is_err());
    assert_eq!(cached[0].source_id.as_deref(), Some("BV1234567890"));
}

#[test]
fn parses_artist_and_title_from_filename() {
    let parsed = parse_filename_metadata("01 - 宇多田ヒカル - First Love");

    assert_eq!(parsed.artist.as_deref(), Some("宇多田ヒカル"));
    assert_eq!(parsed.title.as_deref(), Some("First Love"));
    assert_eq!(parsed.album, None);
}

#[test]
fn parses_artist_album_and_title_from_filename() {
    let parsed = parse_filename_metadata("Radiohead - OK Computer - No Surprises");

    assert_eq!(parsed.artist.as_deref(), Some("Radiohead"));
    assert_eq!(parsed.album.as_deref(), Some("OK Computer"));
    assert_eq!(parsed.title.as_deref(), Some("No Surprises"));
}

#[test]
fn keeps_plain_filename_as_title() {
    let parsed = parse_filename_metadata("Track Without Tags");

    assert_eq!(parsed.title.as_deref(), Some("Track Without Tags"));
    assert_eq!(parsed.artist, None);
    assert_eq!(parsed.album, None);
}

#[test]
fn strips_track_number_only_with_separator() {
    // M-10：数字前缀必须带分隔符才当曲号剥离
    assert_eq!(strip_track_number_prefix("01 - Song"), "Song");
    assert_eq!(strip_track_number_prefix("01. Song"), "Song");
    assert_eq!(strip_track_number_prefix("01_Song"), "Song");
    assert_eq!(strip_track_number_prefix("01 Song"), "Song");
    // 数字直接连标题：不是曲号，保持原样
    assert_eq!(strip_track_number_prefix("365天的思念"), "365天的思念");
    assert_eq!(strip_track_number_prefix("24K Magic"), "24K Magic");
    // 4 位以上数字（年份等）不剥
    assert_eq!(strip_track_number_prefix("1999 - Party"), "1999 - Party");
}

#[test]
fn parses_colon_centisecond_lrc_variant() {
    // M-11：千千静听时代 [mm:ss:cc] 冒号百分秒变体（[00:29:26] = 29.26s）
    let time = parse_lrc_time_token("00:29:26").expect("colon centiseconds");
    assert!((time - 29.26).abs() < 1e-6, "got {time}");
    // 标准逗号/点分变体不受影响
    let dot = parse_lrc_time_token("00:29.26").expect("dot variant");
    assert!((dot - 29.26).abs() < 1e-6);
    // 第三段含小数点 → 真 hh:mm:ss
    let hms = parse_lrc_time_token("01:02:03.5").expect("hh:mm:ss");
    assert!((hms - 3723.5).abs() < 1e-6, "got {hms}");
}

#[test]
fn ranked_provider_items_keeps_api_order_without_duration() {
    // M-13：本地时长未知（0）时不能按候选时长升序（30 秒试听会排第一）
    let items = vec![
        json!({ "duration": 240_000 }),
        json!({ "duration": 30_000 }),
        json!({ "duration": 180_000 }),
    ];
    let ranked = ranked_provider_items(&items, 0);
    let durations: Vec<u64> = ranked
        .iter()
        .filter_map(|item| item.get("duration").and_then(serde_json::Value::as_u64))
        .collect();
    assert_eq!(durations, vec![240_000, 30_000, 180_000], "保持接口原序");

    // 有时长时仍按接近度排序
    let ranked = ranked_provider_items(&items, 179);
    let first = ranked[0]
        .get("duration")
        .and_then(serde_json::Value::as_u64);
    assert_eq!(first, Some(180_000));
}

#[test]
fn enriches_dsd_metadata_from_decoder_probe() {
    let path = temp_audio_path("seraph-import-dsd", "dsf");
    write_test_dsf(&path);

    let metadata = parse_audio_metadata(&path);
    assert_eq!(metadata.duration, Some(1));
    assert_eq!(metadata.bit_depth, Some(24));
    assert_eq!(metadata.sample_rate, Some(88_200));
    assert_eq!(metadata.channels, Some(2));

    let _ = fs::remove_file(path);
}

#[test]
fn extracts_dsd_id3_tags_and_cover() {
    use id3::TagLike as _;
    use std::io::{Seek as _, SeekFrom, Write as _};

    let path = temp_audio_path("seraph-dsf-id3", "dsf");
    write_test_dsf(&path);

    // v0.5.1：在文件尾部追加 ID3v2 标签（DSF 规范位置），并把头部
    // offset 20 的 metadata 指针指向它——lofty 不支持 DSD 容器，
    // 这条链路由 dsd_tags 手动解析。
    let id3_offset = fs::metadata(&path).unwrap().len();
    let mut tag = id3::Tag::new();
    tag.set_title("鳥の詩");
    tag.set_artist("Lia");
    tag.set_album("AIR");
    tag.add_frame(id3::frame::ExtendedText {
        description: "replaygain_track_gain".into(),
        value: "-4.25 dB".into(),
    });
    // DEC4-02：内嵌歌词（USLT，内容是 LRC 文本）
    tag.add_frame(id3::frame::Lyrics {
        lang: "jpn".into(),
        description: String::new(),
        text: "[00:01.00]消える飛行機雲
[00:05.00]僕たちは見送った"
            .into(),
    });
    tag.add_frame(id3::frame::Picture {
        mime_type: "image/png".into(),
        picture_type: id3::frame::PictureType::CoverFront,
        description: String::new(),
        data: vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4],
    });
    let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
    tag.write_to(&mut file, id3::Version::Id3v24).unwrap();
    drop(file);
    let mut file = fs::OpenOptions::new().write(true).open(&path).unwrap();
    file.seek(SeekFrom::Start(20)).unwrap();
    file.write_all(&id3_offset.to_le_bytes()).unwrap();
    drop(file);

    let tags = dsd_tags_from_path(&path).expect("dsd id3 tags");
    assert_eq!(tags.replay_gain.track_gain, Some(-4.25));
    assert_eq!(tags.title.as_deref(), Some("鳥の詩"));
    assert_eq!(tags.artist.as_deref(), Some("Lia"));
    assert_eq!(tags.album.as_deref(), Some("AIR"));
    let cover = tags.cover.expect("cover art from APIC");
    assert_eq!(cover.ext, "png", "扩展名按图片魔数推断");
    assert_eq!(tags.lyrics.lines.len(), 2, "USLT 内嵌歌词应被读取");
    assert_eq!(tags.lyrics.lines[1].start_ms, 5000);
    assert_eq!(tags.lyrics.source.kind, LyricSourceKind::Embedded);

    // 全链路：parse_audio_metadata 的 lofty 失败分支应带出标题与封面
    let metadata = parse_audio_metadata(&path);
    assert_eq!(metadata.title.as_deref(), Some("鳥の詩"));
    assert!(metadata.cover.is_some(), "DSD 曲目应提取到内嵌封面");
    assert_eq!(
        metadata.lyrics.lines.len(),
        2,
        "DSD 内嵌歌词应进入曲目元数据"
    );
    assert_eq!(metadata.sample_rate, Some(88_200), "解码探测仍然生效");

    let _ = fs::remove_file(path);
}

#[test]
fn detects_dsd_by_magic_when_extension_differs() {
    let path = temp_audio_path("seraph-import-dsd-magic", "bin");
    write_test_dsf(&path);

    assert!(is_audio_file(&path));
    assert_eq!(audio_format_label(&path), "DSF");

    let track = track_from_path(&path, None).expect("track from dsf magic");
    assert_eq!(track.format, "DSF");
    assert_eq!(track.bitdepth, "DSF 24-bit / 88.2 kHz PCM");
    assert_eq!(track.sample_rate, "88.2 kHz PCM");
    assert_eq!(track.channels, "Stereo");
    assert_eq!(track.duration, 1);

    let _ = fs::remove_file(path);
}

#[test]
fn trusts_riff_magic_over_dsf_extension() {
    let path = temp_audio_path("seraph-import-fake-dsf", "dsf");
    fs::write(&path, b"RIFF\0\0\0\0WAVE").expect("write fake dsf");

    assert_eq!(audio_format_label(&path), "WAV");
    assert!(!is_dsd_file(&path));

    let _ = fs::remove_file(path);
}

#[test]
fn library_path_lookup_ignores_case_and_separators_without_touching_disk() {
    // SEC3-01：网络共享路径能不能交给资源管理器，取决于曲库里有没有这首曲目。
    // 比较是纯字符串的——用 `.invalid` 主机也瞬间返回，说明没有去探测它。
    let tracks = vec![
        test_imported_track("a", r"\\Media-NAS.invalid\Music\Album\01.flac", "NAS"),
        test_imported_track("b", "D:/Music/b.flac", "Local"),
    ];
    for known in [
        r"\\media-nas.invalid\music\album\01.FLAC",
        "//MEDIA-NAS.invalid/Music/Album/01.flac",
        r"d:\music\B.flac",
    ] {
        assert!(tracks_reference_path(&tracks, Path::new(known)), "{known}");
    }
    for unknown in [
        r"\\media-nas.invalid\music\album\02.flac",
        r"\\other-host.invalid\Music\Album\01.flac",
        r"\\media-nas.invalid\music\album",
        "",
    ] {
        assert!(
            !tracks_reference_path(&tracks, Path::new(unknown)),
            "{unknown}"
        );
    }
    assert!(!tracks_reference_path(&[], Path::new(r"D:\Music\b.flac")));

    // PL-01：清单里的网络共享条目只认这些主机（小写、去重；设备路径与本机路径不算）
    let mut library = tracks;
    library.push(test_imported_track(
        "c",
        r"\\media-nas.invalid\other\c.flac",
        "C",
    ));
    library.push(test_imported_track(
        "d",
        r"\\?\UNC\Second.invalid\m\d.flac",
        "D",
    ));
    library.push(test_imported_track("e", r"\\.\PhysicalDrive0", "E"));
    library.push(test_imported_track("f", r"\\\empty-host\share\f.flac", "F"));
    let mut servers: Vec<String> = network_servers_of(&library).into_iter().collect();
    servers.sort();
    assert_eq!(servers, ["media-nas.invalid", "second.invalid"]);
}

#[test]
fn local_track_ids_are_pinned() {
    // LIB-01：本地曲目 ID 是「路径 ASCII 小写」的稳定哈希。收藏、歌单、歌词都按它关联，
    // 这里的值变了就等于所有用户的本地曲目一次全部换了身份。
    assert_eq!(
        local_track_id(r"D:\Music\Song.flac"),
        "local-ee633971b3d09441"
    );
    assert_eq!(
        local_track_id(r"d:\music\song.flac"),
        local_track_id(r"D:\MUSIC\SONG.FLAC"),
        "只做 ASCII 小写"
    );
    assert_ne!(
        local_track_id(r"D:\Music\Ä.flac"),
        local_track_id(r"D:\Music\ä.flac"),
        "非 ASCII 字母不折叠大小写（与历史行为一致）"
    );

    // 新导入使用内容指纹；上述旧路径 ID 仍固定，重导入迁移保留旧 ID。
    let dir = TestLibraryDir::new();
    let path = dir.0.join("Pinned.dsf");
    write_test_dsf(&path);
    let track = track_from_path(&path, None).unwrap();
    assert_eq!(
        track.id,
        format!("local-{}", content_fingerprint(&path).unwrap())
    );

    // 封面文件名是内容的稳定哈希
    let art = CoverArt {
        data: b"\x89PNG\r\n\x1a\n".to_vec(),
        ext: "png",
    };
    let saved = save_cover_art(&dir.0.join("covers"), &art).unwrap();
    assert!(saved.ends_with("86b322c8dde2bcc0.png"), "{saved}");
}

#[test]
fn known_non_audio_extensions_are_skipped_without_sniffing() {
    // LIB-03：内容故意写成 FLAC 文件头——如果还去打开嗅探，就会被认成音频。
    let dir = TestLibraryDir::new();
    let flac_header = b"fLaC\0\0\0\x22 not really audio";
    for name in [
        "cover.jpg",
        "rip.LOG",
        "album.cue",
        "booklet.pdf",
        "clip.mkv",
        "bonus.zip",
        "song.lrc",
    ] {
        let path = dir.0.join(name);
        fs::write(&path, flac_header).unwrap();
        assert!(!is_audio_file(&path), "{name}");
    }
    // 不在表里的扩展名、没有扩展名的文件照旧按文件头识别
    for name in ["track.bin", "track", "track.dat"] {
        let path = dir.0.join(name);
        fs::write(&path, flac_header).unwrap();
        assert!(is_audio_file(&path), "{name}");
    }
    // MP4 家族一直按 M4A 导入，不能被这张表挡掉
    let mp4 = dir.0.join("audiobook.mp4");
    fs::write(&mp4, b"\0\0\0\x18ftypmp42\0\0\0\0mp42isom").unwrap();
    assert!(is_audio_file(&mp4));
    assert_eq!(audio_format_label(&mp4), "M4A");
    // 音频扩展名不看内容
    let empty = dir.0.join("song.flac");
    fs::write(&empty, b"").unwrap();
    assert!(is_audio_file(&empty));

    let mut scan = ImportScan::new(None);
    scan.collect(dir.0.clone());
    let mut imported: Vec<String> = scan
        .tracks
        .iter()
        .map(|track| {
            Path::new(&track.path)
                .file_name()
                .unwrap()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    imported.sort();
    assert_eq!(
        imported,
        [
            "audiobook.mp4",
            "song.flac",
            "track",
            "track.bin",
            "track.dat"
        ]
    );
}

#[test]
fn mpeg_and_adts_sniffing_rejects_reserved_header_fields() {
    // 真实帧头：MPEG-1 Layer III 128k / 44.1k、MPEG-2 Layer III、MPEG-1 Layer II
    for header in [
        [0xff, 0xfb, 0x90, 0x64],
        [0xff, 0xf3, 0x84, 0xc4],
        [0xff, 0xfd, 0xa4, 0x00],
    ] {
        assert!(is_mpeg_audio_header(&header), "{header:02x?}");
        assert_eq!(audio_format_from_header(&header), Some("MP3"));
    }
    // ADTS：MPEG-4 AAC-LC 44.1k、MPEG-2 AAC 48k
    for header in [[0xff, 0xf1, 0x50, 0x80], [0xff, 0xf9, 0x4c, 0x80]] {
        assert!(is_adts_header(&header), "{header:02x?}");
        assert_eq!(audio_format_from_header(&header), Some("AAC"));
    }

    // LIB-03：此前只看 11 位同步字，下面这些都会被当成 MP3（或落到 ADTS 被当成 AAC）
    for header in [
        [0xff, 0xeb, 0x90, 0x64], // 版本 01（保留）
        [0xff, 0xfb, 0xf0, 0x64], // 比特率索引 1111（非法）
        [0xff, 0xfb, 0x00, 0x64], // 比特率索引 0000（自由格式，不认）
        [0xff, 0xfb, 0x9c, 0x64], // 采样率索引 11（保留）
        [0xff, 0xfb, 0x90, 0x66], // 预加重 10（保留）
        [0xff, 0xfe, 0x45, 0x00], // UTF-16 LE 的 BOM 加字母 E
        [0xff, 0xff, 0xff, 0xff], // 全 FF 填充
        [0xff, 0xf1, 0x34, 0x80], // ADTS 采样率索引 13（保留）
        [0xff, 0xf1, 0x7c, 0x80], // ADTS 采样率索引 15（禁用）
    ] {
        assert!(!is_mpeg_audio_header(&header), "{header:02x?}");
        assert!(!is_adts_header(&header), "{header:02x?}");
        assert_eq!(audio_format_from_header(&header), None, "{header:02x?}");
    }
    assert!(!is_mpeg_audio_header(&[0xff, 0xfb]), "不足 4 字节");

    // 实际病例形态：UTF-16 LE 文本（EAC 抓轨日志、注册表导出）用了不在跳过表里的扩展名
    let dir = TestLibraryDir::new();
    let path = dir.0.join("settings.reg");
    let mut bytes = vec![0xff, 0xfe];
    for unit in "Exact Audio Copy V1.6".encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    fs::write(&path, bytes).unwrap();
    assert!(!is_audio_file(&path));
}

/// 手工拼一个尾部带 ID3v2.4 APIC 封面的最小 WAV。
/// `u32_frame_size` 复刻违反规范的打标签工具：帧大小写普通 u32
/// （v2.4 规范要求 syncsafe），封面超过 127 字节时两种解读不同，
/// 按规范解析会把图片拦腰截断——用户库中 WAV 封面显示不全的病灶。
/// 布局按真实病例：RIFF 声明大小止于 data，`id3 ` chunk 追加在其后。
fn write_test_wav_with_apic(path: &Path, image: &[u8], u32_frame_size: bool) {
    // APIC 内容：encoding=0(latin1) + MIME + pic_type=3(CoverFront) + 空描述 + 图片
    let mut apic = vec![0u8];
    apic.extend_from_slice(b"image/jpeg\0");
    apic.push(3);
    apic.push(0);
    apic.extend_from_slice(image);

    let frame_size = apic.len() as u32;
    let size_bytes = if u32_frame_size {
        frame_size.to_be_bytes()
    } else {
        test_syncsafe_bytes(frame_size)
    };
    let mut id3 = Vec::new();
    id3.extend_from_slice(b"ID3\x04\x00\x00");
    // header 里的 tag size 真实病例中仍是正确的 syncsafe
    id3.extend_from_slice(&test_syncsafe_bytes(10 + frame_size));
    id3.extend_from_slice(b"APIC");
    id3.extend_from_slice(&size_bytes);
    id3.extend_from_slice(&[0, 0]);
    id3.extend_from_slice(&apic);

    let mut wav = Vec::new();
    wav.extend_from_slice(b"RIFF");
    // "WAVE"(4) + fmt(8+16) + data(8+32) = 68，不含尾部 id3
    wav.extend_from_slice(&68u32.to_le_bytes());
    wav.extend_from_slice(b"WAVE");
    wav.extend_from_slice(b"fmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&44_100u32.to_le_bytes());
    wav.extend_from_slice(&(44_100u32 * 4).to_le_bytes());
    wav.extend_from_slice(&4u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&32u32.to_le_bytes());
    wav.extend_from_slice(&[0u8; 32]);
    wav.extend_from_slice(b"id3 ");
    wav.extend_from_slice(&(id3.len() as u32).to_le_bytes());
    wav.extend_from_slice(&id3);

    fs::write(path, wav).expect("write test wav");
}

fn test_syncsafe_bytes(value: u32) -> [u8; 4] {
    [
        ((value >> 21) & 0x7f) as u8,
        ((value >> 14) & 0x7f) as u8,
        ((value >> 7) & 0x7f) as u8,
        (value & 0x7f) as u8,
    ]
}

fn test_jpeg_bytes(len: usize, fill: u8) -> Vec<u8> {
    let mut jpeg = vec![0xff, 0xd8, 0xff, 0xe0];
    jpeg.resize(len - 2, fill);
    jpeg.extend_from_slice(&[0xff, 0xd9]);
    jpeg
}

#[test]
fn extracts_full_cover_from_wav_with_nonstandard_u32_apic_size() {
    let path = temp_audio_path("seraph-wav-u32-apic", "wav");
    let jpeg = test_jpeg_bytes(300, 0xaa);
    write_test_wav_with_apic(&path, &jpeg, true);

    let metadata = parse_audio_metadata_with_dsd_hint(&path, false);
    let _ = fs::remove_file(&path);
    let cover = metadata
        .cover
        .expect("非规范 u32 帧大小的 WAV 封面应被完整提取");
    assert_eq!(cover.ext, "jpg");
    assert_eq!(cover.data, jpeg, "封面不应被 syncsafe 误读截断");
}

#[test]
fn extracts_cover_from_spec_compliant_wav_id3() {
    let path = temp_audio_path("seraph-wav-syncsafe-apic", "wav");
    let jpeg = test_jpeg_bytes(300, 0xbb);
    write_test_wav_with_apic(&path, &jpeg, false);

    let metadata = parse_audio_metadata_with_dsd_hint(&path, false);
    let _ = fs::remove_file(&path);
    let cover = metadata.cover.expect("规范 syncsafe WAV 封面应正常提取");
    assert_eq!(cover.data, jpeg);
}

#[test]
fn detects_truncated_saved_cover_files() {
    let dir = std::env::temp_dir();
    let truncated = dir.join("seraph-test-truncated-cover.jpg");
    let complete = dir.join("seraph-test-complete-cover.jpg");
    fs::write(&truncated, [0xff, 0xd8, 0xff, 0xe0, 0xaa]).unwrap();
    fs::write(&complete, [0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]).unwrap();

    assert!(cover_file_looks_truncated(&truncated.to_string_lossy()));
    assert!(!cover_file_looks_truncated(&complete.to_string_lossy()));
    assert!(!cover_file_looks_truncated(""), "空 cover 交给缺失补扫分支");
    assert!(
        !cover_file_looks_truncated("https://example.com/x.jpg"),
        "在线封面不参与"
    );
    assert!(
        !cover_file_looks_truncated(r"C:\seraph-nonexistent\cover.jpg"),
        "文件读不到不触发重提取"
    );

    let _ = fs::remove_file(truncated);
    let _ = fs::remove_file(complete);
}

#[test]
fn backfill_reextracts_full_cover_from_u32_wav() {
    // 存量用户升级路径：backfill 用 extract_embedded_cover 重提取
    // 截断封面，该函数必须与导入路径同样挂 WAV 兜底。
    let path = temp_audio_path("seraph-wav-backfill", "wav");
    let jpeg = test_jpeg_bytes(300, 0xcc);
    write_test_wav_with_apic(&path, &jpeg, true);
    let covers_dir = std::env::temp_dir().join("seraph-test-covers-backfill");
    let _ = fs::remove_dir_all(&covers_dir);

    let cover = extract_embedded_cover(&path, &covers_dir).expect("cover saved");
    let saved = fs::read(&cover).expect("read saved cover");
    assert_eq!(saved, jpeg, "backfill 重提取应得到完整封面");

    let _ = fs::remove_file(&path);
    let _ = fs::remove_dir_all(&covers_dir);
}

#[test]
fn formats_quality_with_sample_rate() {
    assert_eq!(
        format_audio_quality("FLAC", Some(24), Some(96_000)),
        "FLAC 24-bit / 96 kHz"
    );
    assert_eq!(
        format_audio_quality("WAV", Some(16), Some(44_100)),
        "WAV 16-bit / 44.1 kHz"
    );
    assert_eq!(
        format_audio_quality("DSF", Some(24), Some(44_100)),
        "DSF 24-bit / 44.1 kHz PCM"
    );
}

#[test]
fn merges_cached_tracks_by_path() {
    let cached = vec![test_imported_track("old", "C:/Music/a.flac", "Old")];
    let imported = vec![
        test_imported_track("new", "c:/music/a.flac", "Updated"),
        test_imported_track("b", "C:/Music/b.flac", "Added"),
    ];

    let merged = merge_cached_tracks(cached, &imported);
    assert_eq!(merged.len(), 2);
    assert_eq!(merged[0].id, "new");
    assert_eq!(merged[0].title, "Updated");
    assert_eq!(merged[1].id, "b");
}

#[test]
fn merge_preserves_cached_lyrics_when_reimport_has_none() {
    let mut cached_track = test_imported_track("old", "C:/Music/a.flac", "Old");
    cached_track.lyrics = LyricDocument::from_lines(
        vec![LyricLine::new(1500, "cached line")],
        LyricSource::default(),
    );
    let imported = vec![test_imported_track("new", "c:/music/a.flac", "Updated")];

    let merged = merge_cached_tracks(vec![cached_track], &imported);

    assert_eq!(merged.len(), 1);
    assert_eq!(merged[0].id, "new");
    assert_eq!(merged[0].title, "Updated");
    assert_eq!(merged[0].lyrics.len(), 1);
    assert_eq!(merged[0].lyrics.lines[0].start_ms, 1500);
    assert_eq!(merged[0].lyrics.lines[0].text, "cached line");
}

#[test]
fn reimport_replaces_unpinned_lyrics_but_keeps_pinned_ones() {
    let sidecar = LyricDocument::from_lines(
        vec![LyricLine::new(1000, "fresh sidecar")],
        LyricSource::of(LyricSourceKind::Sidecar),
    );
    let mut imported = test_imported_track("new", "c:/music/a.flac", "Updated");
    imported.lyrics = sidecar.clone();

    // 未固定（之前扫到的内嵌歌词）→ 本次扫出的 sidecar 替换
    let mut cached = test_imported_track("old", "C:/Music/a.flac", "Old");
    cached.lyrics = LyricDocument::from_lines(
        vec![LyricLine::new(1500, "embedded")],
        LyricSource::of(LyricSourceKind::Embedded),
    );
    let merged = merge_cached_tracks(vec![cached.clone()], std::slice::from_ref(&imported));
    assert_eq!(merged[0].lyrics, sidecar);

    // 用户手动导入 / 明确应用过（pinned）→ 重新导入不得覆盖
    let mut manual = LyricSource::of(LyricSourceKind::Manual);
    manual.pinned = true;
    cached.lyrics = LyricDocument::from_lines(vec![LyricLine::new(1500, "user's choice")], manual);
    let merged = merge_cached_tracks(vec![cached.clone()], std::slice::from_ref(&imported));
    assert_eq!(merged[0].lyrics, cached.lyrics);
    assert_eq!(merged[0].title, "Updated", "其余元数据照常更新");
    assert!(!lyrics_replaceable_by_auto(&cached.lyrics));
    assert!(lyrics_replaceable_by_auto(&LyricDocument::EMPTY));
}

#[test]
fn removes_cached_track_by_id() {
    let tracks = vec![
        test_imported_track("a", "C:/Music/a.flac", "A"),
        test_imported_track("b", "C:/Music/b.flac", "B"),
    ];

    let result = delete_selected_tracks(tracks, &["a".into()], |updated| {
        assert_eq!(updated.len(), 1);
        assert_eq!(updated[0].id, "b");
        Ok(())
    })
    .unwrap();
    assert_eq!(result.deleted_ids, ["a"]);
}

#[test]
fn matches_legacy_delete_request_by_streaming_source_key() {
    let mut track = test_imported_track("old-id", "C:/Cache/BV1xx-1.flac", "Stream");
    track.source_id = Some("BV1xx".into());
    let request = DeleteTrackRequest {
        id: "new-id".into(),
        path: "C:/Cache/BV1xx-1.flac".into(),
        source_url: None,
        source_id: Some("bv1XX".into()),
    };
    let key = delete_track_request_key(&request);

    assert!(cached_track_matches_delete(
        &track,
        &request.id,
        key.as_deref()
    ));
}

#[test]
fn imported_tracks_from_cache_returns_preserved_lyrics() {
    let mut cached_track = test_imported_track("new", "c:/music/a.flac", "Updated");
    cached_track.lyrics = LyricDocument::from_lines(
        vec![LyricLine::new(1500, "cached line")],
        LyricSource::default(),
    );
    let imported = vec![test_imported_track("new", "C:/Music/a.flac", "Updated")];

    let (_, returned) = import_batch(vec![cached_track], &imported);

    assert_eq!(returned.len(), 1);
    assert_eq!(returned[0].id, "new");
    assert_eq!(returned[0].lyrics.len(), 1);
    assert_eq!(returned[0].lyrics.lines[0].text, "cached line");
}

#[test]
fn applies_track_lyrics_by_id() {
    let mut tracks = vec![
        test_imported_track("a", "C:/Music/a.flac", "A"),
        test_imported_track("b", "C:/Music/b.flac", "B"),
    ];
    // 曲目原有的查找键并入新文档的来源
    tracks[1].lyrics.source.lookup_keys = vec!["ncm-lyrics/1".into()];
    let lyrics = LyricDocument::from_lines(
        vec![LyricLine::new(2000, "imported line")],
        LyricSource::of(LyricSourceKind::Manual).with_lookup_keys(vec!["qq-lyrics/2".into()]),
    );

    apply_track_lyrics(&mut tracks, "b", lyrics, None, None).expect("apply lyrics");

    assert!(tracks[0].lyrics.is_empty());
    assert_eq!(tracks[1].lyrics.len(), 1);
    assert_eq!(tracks[1].lyrics.lines[0].text, "imported line");
    assert_eq!(tracks[1].lyrics.source.kind, LyricSourceKind::Manual);
    assert_eq!(
        tracks[1].lyrics.source.lookup_keys,
        ["qq-lyrics/2", "ncm-lyrics/1"]
    );
}

#[test]
fn errors_when_applying_lyrics_to_missing_track() {
    let mut tracks = vec![test_imported_track("a", "C:/Music/a.flac", "A")];
    let lyrics = LyricDocument::from_lines(vec![LyricLine::new(0, "line")], LyricSource::default());

    let err =
        apply_track_lyrics(&mut tracks, "missing", lyrics, None, None).expect_err("missing track");

    assert!(err.contains("track was not found"));
    assert!(tracks[0].lyrics.is_empty());
}

fn test_imported_track(id: &str, path: &str, title: &str) -> ImportedTrack {
    ImportedTrack {
        added_at: None,
        content_fingerprint: None,
        audio_spec: None,
        replay_gain: None,
        id: id.into(),
        title: title.into(),
        artist: "Artist".into(),
        album: "Album".into(),
        album_year: None,
        track_number: None,
        disc_number: None,
        album_artist: None,
        cover: String::new(),
        format: "FLAC".into(),
        bitdepth: "FLAC 24-bit / 96 kHz".into(),
        sample_rate: "96 kHz".into(),
        bitrate: "Unknown".into(),
        channels: "Stereo".into(),
        size: "1.0 MB".into(),
        path: path.into(),
        source_url: None,
        source_id: None,
        cache_missing: false,
        duration: 1,
        glow_color: "#fff".into(),
        glow1: "#fff".into(),
        glow2: "#000".into(),
        lyrics: LyricDocument::EMPTY,
    }
}

#[test]
fn parses_timestamped_lrc_lines() {
    let lyrics = parse_lyrics_text("[ti:Test]\n[00:01.20]第一句\n[00:03.40][00:05.00]重复一句");

    assert_eq!(lyrics.len(), 3);
    assert_eq!(lyrics[0].start_ms, 1200);
    assert_eq!(lyrics[0].text, "第一句");
    assert_eq!(lyrics[1].start_ms, 3400);
    assert_eq!(lyrics[1].text, "重复一句");
    assert_eq!(lyrics[2].start_ms, 5000);
}

#[test]
fn decodes_gbk_lrc_bytes() {
    let bytes = vec![
        b'[', b'0', b'0', b':', b'0', b'1', b'.', b'0', b'0', b']', 0xd6, 0xd0, 0xce, 0xc4,
    ];

    let lyrics = parse_lyrics_text(&decode_lyric_bytes(&bytes));

    assert_eq!(lyrics.len(), 1);
    assert_eq!(lyrics[0].text, "\u{4e2d}\u{6587}");
}

#[test]
fn decodes_utf16_le_without_bom() {
    let bytes = "[00:01.00]hello"
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect::<Vec<_>>();

    let lyrics = parse_lyrics_text(&decode_lyric_bytes(&bytes));

    assert_eq!(lyrics.len(), 1);
    assert_eq!(lyrics[0].text, "hello");
}

#[test]
fn parses_common_lrc_time_variants() {
    let lyrics = parse_lyrics_text(
        "[OFFSET:-500]\n[00:01,20]comma\n[1234,567]krc\n[00:02.00]a <00:02.10>b [00:02.20]c",
    );

    assert_eq!(lyrics.len(), 3);
    // L-9：OFFSET:-500（负 offset）让歌词延后 0.5s（time - offset = time + 0.5）。
    assert_eq!(lyrics[0].start_ms, 1700);
    assert_eq!(lyrics[0].text, "comma");
    assert_eq!(lyrics[1].start_ms, 1734);
    assert_eq!(lyrics[1].text, "krc");
    assert_eq!(lyrics[2].start_ms, 2500);
    assert_eq!(lyrics[2].text, "a b c");
}

#[test]
fn parses_qq_qrc_lyric_content() {
    let text = r#"<Lyric_1 LyricType="1" LyricContent="[1000,2000]he(1000,500)llo(1500,500)&#10;[3000,1000]world(3000,1000)"/>"#;

    let lyrics = parse_lyrics_bytes(text.as_bytes());

    assert_eq!(lyrics.len(), 2);
    assert_eq!(lyrics[0].start_ms, 1000);
    assert_eq!(lyrics[0].text, "hello");
    assert_eq!(lyrics[1].start_ms, 3000);
    assert_eq!(lyrics[1].text, "world");

    // QRC 逐字：`(start,dur)` 绝对毫秒、标签在文本后；行 end = start + dur
    assert_eq!(lyrics[0].end_ms, Some(3000));
    let words = lyrics[0].words.as_ref().expect("qrc words");
    assert_eq!(
        words
            .iter()
            .map(|w| (w.text.as_str(), w.start_ms, w.end_ms))
            .collect::<Vec<_>>(),
        [("he", 1000, Some(1500)), ("llo", 1500, Some(2000))]
    );
    // 只有一个音节且等于整行也保留
    let words = lyrics[1].words.as_ref().expect("single word");
    assert_eq!(words.len(), 1);
    assert_eq!(
        (words[0].text.as_str(), words[0].start_ms, words[0].end_ms),
        ("world", 3000, Some(4000))
    );
    assert_eq!(lyrics[1].end_ms, Some(4000));
}

#[test]
fn qrc_words_merge_whitespace_syllables_and_keep_plain_lines_line_level() {
    // 空白音节并入前一音节（词间空格属前一音节）；没有标签的行按行级输出
    let text = "[1000,2000]he(1000,500) (1500,100)llo(1600,400)\n[3000,1000]plain line";
    let lyrics = parse_lyrics_bytes(text.as_bytes());
    assert_eq!(lyrics.len(), 2);
    assert_eq!(lyrics[0].text, "he llo");
    let words = lyrics[0].words.as_ref().expect("words");
    assert_eq!(
        words
            .iter()
            .map(|w| (w.text.as_str(), w.start_ms, w.end_ms))
            .collect::<Vec<_>>(),
        [("he ", 1000, Some(1600)), ("llo", 1600, Some(2000))]
    );
    assert_eq!(lyrics[1].text, "plain line");
    assert!(lyrics[1].words.is_none());
    assert_eq!(lyrics[1].end_ms, Some(4000));
}

#[test]
fn parses_netease_yrc_word_lines() {
    let lyrics =
        parse_lyrics_bytes(b"[1200,800](1200,200,0)he(1400,200,0)llo\n[2500,500](2500,500,0)world");

    assert_eq!(lyrics.len(), 2);
    assert_eq!(lyrics[0].start_ms, 1200);
    assert_eq!(lyrics[0].text, "hello");
    assert_eq!(lyrics[1].start_ms, 2500);
    assert_eq!(lyrics[1].text, "world");

    // YRC 逐字：`(start,dur,0)` 绝对毫秒、标签在文本前
    assert_eq!(lyrics[0].end_ms, Some(2000));
    let words = lyrics[0].words.as_ref().expect("yrc words");
    assert_eq!(
        words
            .iter()
            .map(|w| (w.text.as_str(), w.start_ms, w.end_ms))
            .collect::<Vec<_>>(),
        [("he", 1200, Some(1400)), ("llo", 1400, Some(1600))]
    );
    let words = lyrics[1].words.as_ref().expect("single yrc word");
    assert_eq!(
        (words[0].text.as_str(), words[0].start_ms, words[0].end_ms),
        ("world", 2500, Some(3000))
    );
}

#[test]
fn parses_kugou_krc_word_lines_and_translation() {
    let language = BASE64_STANDARD
        .encode(r#"{"content":[{"type":1,"lyricContent":[["greeting"],["planet"]]}]}"#);
    let text = format!(
        "[language:{language}]\n[1000,2000]<0,500,0>he<500,500,0>llo\n[3000,1000]<0,1000,0>world"
    );

    let lyrics = parse_lyrics_bytes(text.as_bytes());

    assert_eq!(lyrics.len(), 2);
    assert_eq!(lyrics[0].start_ms, 1000);
    assert_eq!(lyrics[0].text, "hello");
    assert_eq!(lyrics[0].translation_text(), Some("greeting"));
    assert_eq!(lyrics[1].start_ms, 3000);
    assert_eq!(lyrics[1].text, "world");
    assert_eq!(lyrics[1].translation_text(), Some("planet"));

    // KRC 逐字：`<offset,dur,0>` offset 相对行 start；译文进原文行的字段
    assert_eq!(lyrics[0].end_ms, Some(3000));
    let words = lyrics[0].words.as_ref().expect("krc words");
    assert_eq!(
        words
            .iter()
            .map(|w| (w.text.as_str(), w.start_ms, w.end_ms))
            .collect::<Vec<_>>(),
        [("he", 1000, Some(1500)), ("llo", 1500, Some(2000))]
    );
    let words = lyrics[1].words.as_ref().expect("single krc word");
    assert_eq!(
        (words[0].text.as_str(), words[0].start_ms, words[0].end_ms),
        ("world", 3000, Some(4000))
    );
}

#[test]
fn krc_language_type0_becomes_line_level_roman_skipping_empty_lines() {
    // 酷狗 [language:] 的 type 0 是逐字罗马音，表项只覆盖非空原文行（空占位行被跳过）；
    // 按顺序对回原文，拼成行级 roman；type 1 译文照旧成相邻行
    let language = BASE64_STANDARD.encode(
        r#"{"content":[{"type":0,"language":0,"lyricContent":[["he ","llo "],["wo ","rld "]]},{"type":1,"language":0,"lyricContent":[["greeting"],[""],["planet"]]}]}"#,
    );
    let text = format!(
        "[language:{language}]
[1000,2000]<0,500,0>he<500,500,0>llo
[2000,500]<0,500,0>
[3000,1000]<0,1000,0>world"
    );
    let lyrics = parse_lyrics_bytes(text.as_bytes());
    let texts: Vec<&str> = lyrics.iter().map(|l| l.text.as_str()).collect();
    assert_eq!(texts, ["hello", "world"]);
    assert_eq!(lyrics[0].translation_text(), Some("greeting"));
    assert_eq!(lyrics[1].translation_text(), Some("planet"));
    assert_eq!(lyrics[0].roman_text(), Some("he llo"));
    assert_eq!(lyrics[1].roman_text(), Some("wo rld"));
    // 罗马音表比原文行少时不 panic、多余原文行没有 roman
    let language =
        BASE64_STANDARD.encode(r#"{"content":[{"type":0,"lyricContent":[["he ","llo "]]}]}"#);
    let text = format!(
        "[language:{language}]
[1000,2000]<0,500,0>he<500,500,0>llo
[3000,1000]<0,1000,0>world"
    );
    let lyrics = parse_lyrics_bytes(text.as_bytes());
    assert_eq!(lyrics[0].roman_text(), Some("he llo"));
    assert!(lyrics[1].roman.is_none());
}

#[test]
fn parses_ttml_bytes_without_extension_by_content_sniffing() {
    // 手动导入只有裸字节：以 `<?xml`/`<tt` 开头且含 `<tt` 即走 TTML 解析
    let ttml = "\u{feff}  <?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<tt xmlns=\"http://www.w3.org/ns/ttml\"><body><div><p begin=\"00:01.000\" end=\"00:03.000\"><span begin=\"00:01.000\" end=\"00:01.500\">Hel</span><span begin=\"00:01.500\" end=\"00:03.000\">lo</span></p></div></body></tt>";
    let lyrics = parse_lyrics_bytes(ttml.as_bytes());
    assert_eq!(lyrics.len(), 1);
    assert_eq!(lyrics[0].text, "Hello");
    assert_eq!(lyrics[0].end_ms, Some(3000));
    let words = lyrics[0].words.as_ref().expect("ttml words");
    assert_eq!(
        words
            .iter()
            .map(|w| (w.text.as_str(), w.start_ms, w.end_ms))
            .collect::<Vec<_>>(),
        [("Hel", 1000, Some(1500)), ("lo", 1500, Some(3000))]
    );

    // 大小写不敏感的 `<TT`；不是 TTML 的 XML 走后续解析而不是返回空
    assert!(looks_like_ttml("<TT xmlns=\"x\"></TT>"));
    assert!(!looks_like_ttml("[00:01.00]<tt>"));
    let not_ttml = "<?xml version=\"1.0\"?><root>x</root>";
    assert!(!looks_like_ttml(not_ttml));
}

#[test]
fn detects_unsynced_plain_text_lyrics() {
    // 纯文本兜底：index * 4s 等差、无 words/end
    let plain = parse_lyrics_bytes("first line\nsecond line\nthird line".as_bytes());
    assert_eq!(plain.len(), 3);
    assert!(lyrics_are_unsynced(&plain));

    let timed = parse_lyrics_bytes(b"[00:00.00]a\n[00:04.00]b\n[00:09.00]c");
    assert!(!lyrics_are_unsynced(&timed));
    assert!(!lyrics_are_unsynced(&[]));

    // 恰好 4 秒等差但带 words → 是真时间轴
    let mut karaoke = LyricLine::new(0, "a");
    karaoke.words = Some(vec![LyricWord::new(0, Some(1000), "a")]);
    assert!(!lyrics_are_unsynced(&[karaoke]));
}

#[test]
fn sidecar_lookup_prefers_ttml_over_lrc() {
    let dir = std::env::temp_dir().join(format!("seraph-sidecar-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let audio = dir.join("song.flac");
    fs::write(&audio, b"").unwrap();
    fs::write(dir.join("song.lrc"), "[00:01.00]line level").unwrap();
    assert!(find_lyrics_file(&audio).unwrap().ends_with("song.lrc"));

    fs::write(
        dir.join("song.ttml"),
        "<tt xmlns=\"http://www.w3.org/ns/ttml\"><body><div><p begin=\"00:01.000\" end=\"00:02.000\"><span begin=\"00:01.000\" end=\"00:02.000\">word</span></p></div></body></tt>",
    )
    .unwrap();
    assert!(find_lyrics_file(&audio).unwrap().ends_with("song.ttml"));
    let lyrics = external_lrc_lyrics(&audio).expect("ttml sidecar");
    assert_eq!(lyrics.lines[0].text, "word");
    assert!(lyrics.lines[0].words.is_some());
    assert_eq!(lyrics.source.kind, LyricSourceKind::Sidecar);
    assert_eq!(lyrics.offset_ms, 0);
    assert_eq!(lyrics.sync, LyricSync::Word);

    // 大小写不同的 stem（Windows 上精确分支即命中，返回 `SONG.ttml`）同样按 ttml 优先
    let mixed = dir.join("SONG.mp3");
    fs::write(&mixed, b"").unwrap();
    let found = find_lyrics_file(&mixed).unwrap();
    assert!(found
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("ttml")));

    // LRC sidecar 的 [offset:] 记进文档（时间已折进去）
    fs::remove_file(dir.join("song.ttml")).unwrap();
    fs::write(dir.join("song.lrc"), "[offset:-250]\n[00:01.00]line level").unwrap();
    let lyrics = external_lrc_lyrics(&audio).expect("lrc sidecar");
    assert_eq!(lyrics.offset_ms, -250);
    assert_eq!(lyrics.lines[0].start_ms, 1250);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn sidecar_index_agrees_with_per_track_lookup() {
    // LIB-02：按目录缓存的索引必须与逐首查找给出同一个结果。
    let dir = TestLibraryDir::new();
    let with_lyrics = dir.0.join("with");
    let without_lyrics = dir.0.join("without");
    fs::create_dir_all(&with_lyrics).unwrap();
    fs::create_dir_all(&without_lyrics).unwrap();
    for name in ["a.flac", "b.flac", "c.flac", "d.flac", "E.flac"] {
        fs::write(with_lyrics.join(name), b"").unwrap();
        fs::write(without_lyrics.join(name), b"").unwrap();
    }
    // a：两种扩展名都有，取优先级高的 ttml；b：只有 lrc；c：扩展名大写；
    // d：没有歌词；E：歌词文件名大小写不同。另有不相干的文件。
    for name in [
        "a.lrc",
        "a.ttml",
        "b.lrc",
        "c.LRC",
        "e.krc",
        "cover.jpg",
        "notes.txt",
    ] {
        fs::write(with_lyrics.join(name), b"[00:01.00]x").unwrap();
    }
    fs::write(without_lyrics.join("cover.jpg"), b"x").unwrap();

    let mut index = SidecarLyricsIndex::default();
    for folder in [&with_lyrics, &without_lyrics] {
        for name in [
            "a.flac",
            "b.flac",
            "c.flac",
            "d.flac",
            "E.flac",
            "missing.flac",
        ] {
            let audio = folder.join(name);
            let key =
                |found: Option<PathBuf>| found.map(|path| path.to_string_lossy().to_lowercase());
            assert_eq!(
                key(index.find(&audio)),
                key(find_lyrics_file(&audio)),
                "{}",
                audio.display()
            );
        }
    }
    let mut lower = |name: &str| {
        index
            .find(&with_lyrics.join(name))
            .map(|path| path.file_name().unwrap().to_string_lossy().to_lowercase())
    };
    assert_eq!(lower("a.flac").as_deref(), Some("a.ttml"));
    assert_eq!(lower("b.flac").as_deref(), Some("b.lrc"));
    assert_eq!(lower("c.flac").as_deref(), Some("c.lrc"));
    assert_eq!(lower("d.flac"), None);
    assert_eq!(lower("E.flac").as_deref(), Some("e.krc"));
    assert_eq!(index.find(&without_lyrics.join("a.flac")), None);
}

#[test]
fn import_scan_enumerates_each_directory_once_for_sidecar_lyrics() {
    // LIB-02：此前没有歌词文件的曲目每首都把所在目录枚举一遍（平方级）。
    let dir = TestLibraryDir::new();
    let album = dir.0.join("album");
    let nested = album.join("disc2");
    fs::create_dir_all(&nested).unwrap();
    for index in 0..6 {
        write_test_dsf(&album.join(format!("track{index}.dsf")));
    }
    write_test_dsf(&nested.join("bonus.dsf"));
    fs::write(album.join("track3.lrc"), "[00:01.00]第三首").unwrap();

    let mut scan = ImportScan::new(None);
    scan.collect(dir.0.clone());
    assert!(scan.warnings.is_empty(), "{:?}", scan.warnings);
    assert_eq!(scan.tracks.len(), 7);
    assert_eq!(scan.sidecar_dirs_scanned(), 2, "album 与 disc2 各一次");
    for track in &scan.tracks {
        let has_sidecar = track.path.ends_with("track3.dsf");
        assert_eq!(!track.lyrics.is_empty(), has_sidecar, "{}", track.path);
        if has_sidecar {
            assert_eq!(track.lyrics.source.kind, LyricSourceKind::Sidecar);
            assert_eq!(track.lyrics.lines[0].text, "第三首");
        }
    }
    // 同一个文件被重复传入（直接选中的文件 + 所在文件夹）只导入一次
    scan.collect(album.join("track0.dsf"));
    assert_eq!(scan.tracks.len(), 7);
}

#[test]
fn krc_translation_stays_aligned_when_original_line_is_cleaned_away() {
    // 审2-S6：第二行原文清洗后为空（纯 word 标记无文本），主歌词不展示它，
    // 但后续行的译文必须仍按原始行号对齐到各自时间点，不整体前移错位。
    let language = BASE64_STANDARD.encode(
        r#"{"content":[{"type":1,"lyricContent":[["greeting"],["interlude"],["planet"]]}]}"#,
    );
    let text = format!(
            "[language:{language}]\n[1000,2000]<0,500,0>he<500,500,0>llo\n[2000,500]<0,500,0>\n[3000,1000]<0,1000,0>world"
        );

    let lyrics = parse_lyrics_bytes(text.as_bytes());

    assert_eq!(lyrics.len(), 3);
    assert_eq!(lyrics[0].start_ms, 1000);
    assert_eq!(lyrics[0].text, "hello");
    assert_eq!(lyrics[0].translation_text(), Some("greeting"));
    // 空原文行本身被过滤，它的译文没有宿主行，按原始行的时间点作为独立行保留
    assert_eq!(lyrics[1].start_ms, 2000);
    assert_eq!(lyrics[1].text, "interlude");
    assert!(lyrics[1].words.is_none());
    assert_eq!(lyrics[2].start_ms, 3000);
    assert_eq!(lyrics[2].text, "world");
    assert_eq!(lyrics[2].translation_text(), Some("planet"));
}

#[test]
fn provider_duration_skips_unparsable_string_keys() {
    // 审2-S7：单个候选键是无法解析的字符串（如 "N/A"）时，
    // 应继续尝试后续候选键，而不是放弃全部候选。
    assert_eq!(
        provider_duration_ms(&json!({"duration": "N/A", "interval": 200})),
        Some(200_000)
    );
    assert_eq!(provider_duration_ms(&json!({"duration": "N/A"})), None);
    assert_eq!(
        provider_duration_ms(&json!({"interval": "185"})),
        Some(185_000)
    );
    assert_eq!(provider_duration_ms(&json!({"dt": 240_000})), Some(240_000));
}

#[test]
fn applies_lrc_offset() {
    // L-9：正 offset 让歌词提前显示 → 1.00s 标签 - 0.5s offset = 0.5s
    let lyrics = parse_lyrics_text("[offset:500]\n[00:01.00]提前半秒");

    assert_eq!(lyrics.len(), 1);
    assert_eq!(lyrics[0].start_ms, 500);
}

#[test]
fn converts_unsynced_lyrics_to_display_lines() {
    let lyrics = parse_lyrics_text("第一行\n\n第二行");

    assert_eq!(lyrics.len(), 2);
    assert_eq!(lyrics[0].start_ms, 0);
    assert_eq!(lyrics[0].text, "第一行");
    assert_eq!(lyrics[1].start_ms, 4000);
    assert_eq!(lyrics[1].text, "第二行");
}

#[test]
fn atomic_write_replaces_existing_file_and_leaves_no_temp() {
    let path = temp_audio_path("seraph-atomic-write", "json");
    fs::write(&path, b"old-content").unwrap();

    write_json_atomic(&path, b"[]").expect("atomic write should succeed");

    assert_eq!(fs::read(&path).unwrap(), b"[]");
    assert!(
        !PathBuf::from(format!("{}.tmp", path.display())).exists(),
        "临时文件必须被 rename 消耗掉"
    );
    let _ = fs::remove_file(&path);
}

#[test]
fn unrecoverable_snapshot_maps_to_cache_corrupt_code() {
    // BUG-05：清单损坏且上一版不可用时，命令边界必须得到 cache_corrupt 码，
    // 前端才能给出区别于普通失败的「曲库损坏」提示。
    let dir = TestLibraryDir::new();
    fs::write(dir.0.join("library-snapshot.json"), b"{ broken").unwrap();
    let err = dir.storage().load().unwrap_err();
    let ipc: crate::ipc::error::IpcError = err.into();
    assert_eq!(ipc.code, crate::ipc::error::IpcErrorCode::CacheCorrupt);
}

#[test]
fn corrupt_library_cache_is_reported_and_backed_up_not_emptied() {
    let path = temp_audio_path("seraph-corrupt-cache", "json");
    fs::write(&path, b"{ this is not valid json").unwrap();

    // P0-2：解析失败必须报错，绝不能当成空库。
    let result = read_tracks_from_file(&path);
    assert!(result.is_err(), "损坏缓存必须返回 Err 而不是空列表");

    let backup = backup_corrupt_file(&path).unwrap();
    assert!(backup.is_file(), "坏文件应被备份为 .corrupt");
    assert_eq!(fs::read(&backup).unwrap(), b"{ this is not valid json");
    assert!(path.is_file(), "原始坏文件保留现场，不被移动");

    let _ = fs::remove_file(&path);
    let _ = fs::remove_file(&backup);
}

#[test]
fn missing_library_cache_reads_as_empty() {
    let path = temp_audio_path("seraph-missing-cache", "json");
    assert_eq!(read_tracks_from_file(&path).unwrap().len(), 0);
}

#[test]
fn splits_and_merges_lyrics_round_trip() {
    let mut with_lyrics = test_imported_track("a", "C:/Music/a.flac", "A");
    with_lyrics.lyrics = LyricDocument::from_lines(
        vec![LyricLine::new(1000, "line one")],
        LyricSource::default(),
    );
    let without = test_imported_track("b", "C:/Music/b.flac", "B");

    let (stripped, sidecar) = split_lyrics_for_storage(&[with_lyrics.clone(), without.clone()]);

    // 主记录歌词被清空，只有带歌词的曲目进边车
    assert!(stripped[0].lyrics.is_empty());
    assert!(stripped[1].lyrics.is_empty());
    assert_eq!(sidecar.len(), 1);
    assert_eq!(sidecar.get("a").unwrap().lines[0].text, "line one");
    assert!(!sidecar.contains_key("b"));

    // 合并回来后与原始曲目完全一致
    let restored = merge_lyrics_from_storage(stripped, &sidecar);
    assert_eq!(restored[0].lyrics.len(), 1);
    assert_eq!(restored[0].lyrics.lines[0].text, "line one");
    assert!(restored[1].lyrics.is_empty());
}

#[test]
fn merge_lyrics_keeps_inline_when_sidecar_absent() {
    // 旧格式迁移：主文件内联歌词、边车缺失时，内联歌词必须保留
    let mut inline = test_imported_track("a", "C:/Music/a.flac", "A");
    inline.lyrics = LyricDocument::from_lines(
        vec![LyricLine::new(2000, "legacy inline")],
        LyricSource::default(),
    );

    let restored = merge_lyrics_from_storage(vec![inline], &std::collections::HashMap::new());
    assert_eq!(restored[0].lyrics.len(), 1);
    assert_eq!(restored[0].lyrics.lines[0].text, "legacy inline");
}

#[test]
fn cover_key_normalizes_case_and_separators() {
    assert_eq!(
        normalize_cover_key(r"C:\Users\X\covers\ABC.jpg"),
        normalize_cover_key("c:/users/x/COVERS/abc.JPG")
    );
}

#[test]
fn cover_art_from_tags_skips_oversized_pictures() {
    use lofty::picture::Picture;
    use lofty::tag::TagType;

    // S-07：恶意音频可内嵌超大「封面」，超过上限必须按无封面处理
    let mut tag = Tag::new(TagType::Id3v2);
    tag.push_picture(
        Picture::unchecked(vec![0u8; MAX_EMBEDDED_COVER_BYTES + 1])
            .pic_type(PictureType::CoverFront)
            .mime_type(MimeType::Jpeg)
            .build(),
    );
    assert!(
        cover_art_from_tags(std::slice::from_ref(&tag)).is_none(),
        "超限内嵌图必须被跳过"
    );

    // 合规大小的图片不受影响
    let mut ok_tag = Tag::new(TagType::Id3v2);
    ok_tag.push_picture(
        Picture::unchecked(vec![0xff, 0xd8, 0xff, 0x00])
            .pic_type(PictureType::CoverFront)
            .mime_type(MimeType::Jpeg)
            .build(),
    );
    assert!(cover_art_from_tags(std::slice::from_ref(&ok_tag)).is_some());
}

#[test]
fn save_cover_art_rejects_oversized_data() {
    // S-07：落盘入口的兜底体积校验
    let dir = std::env::temp_dir().join(format!("seraph-cover-limit-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);

    let oversized = CoverArt {
        data: vec![0u8; MAX_EMBEDDED_COVER_BYTES + 1],
        ext: "jpg",
    };
    assert!(
        save_cover_art(&dir, &oversized).is_none(),
        "超限封面不得落盘"
    );

    let within = CoverArt {
        data: vec![0xff, 0xd8, 0xff, 0x00],
        ext: "jpg",
    };
    assert!(save_cover_art(&dir, &within).is_some());

    let _ = fs::remove_dir_all(&dir);
}
