//! 真实解码、共享输出与曲终事件。仅播放静音 WAV，手动运行以免依赖 CI 声卡。
use super::*;
use std::{fs, time::Duration};

struct Silence(PathBuf);

impl Silence {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "seraph-silent-{}-{}.wav",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let len = 48_000_u32; // 250 ms，48 kHz、双声道 16 位 PCM
        let mut bytes = b"RIFF".to_vec();
        bytes.extend((36 + len).to_le_bytes());
        bytes.extend(b"WAVEfmt \x10\0\0\0\x01\0\x02\0");
        bytes.extend(48_000_u32.to_le_bytes());
        bytes.extend(192_000_u32.to_le_bytes());
        bytes.extend(b"\x04\0\x10\0data");
        bytes.extend(len.to_le_bytes());
        bytes.resize(44 + len as usize, 0);
        fs::write(&path, bytes).unwrap();
        Self(path)
    }

    fn tracks(&self, ids: &str) -> Vec<PlaybackQueueTrack> {
        ids.chars()
            .map(|id| PlaybackQueueTrack {
                id: id.to_string(),
                path: self.0.to_string_lossy().into_owned(),
                title: id.to_string(),
                artist: String::new(),
                album: String::new(),
                cover: String::new(),
                duration: 1,
            })
            .collect()
    }
}

impl Drop for Silence {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

#[test]
#[ignore = "需要 Windows 共享音频输出设备"]
fn seek_and_device_reopen_revalidate_the_preloaded_track() {
    let file = Silence::new();
    let state = AppState::new();
    let device = seraph_audio::list_output_devices()
        .unwrap()
        .into_iter()
        .find(|d| d.is_default)
        .unwrap();
    state.audio.set_driver("direct".into()).unwrap();
    state.sync_playback_queue(file.tracks("ABC"), 0, vec![], false, false);
    state.play_current_track().unwrap();
    let previous = state.audio.session_id();
    std::thread::sleep(Duration::from_millis(60));
    state.audio.seek(0.02).unwrap();
    state
        .run_playback_control(None, || {
            state
                .audio
                .set_output_device(device.id)
                .map_err(|e| e.to_string())
        })
        .unwrap();
    assert_ne!(state.audio.session_id(), previous);
    state.handle_playback_ended("A", previous).unwrap();
    let events = state.event_bus.subscribe();
    state.edit_queue(QueueEdit::Prepend {
        tracks: file.tracks("X"),
    });
    loop {
        match events.recv_timeout(Duration::from_secs(4)).unwrap() {
            PlayerEvent::PlaybackStarted { track_id } => {
                assert_eq!(track_id, "X");
                break;
            }
            PlayerEvent::PlaybackEnded { .. } => panic!("设备重建后应重新预读"),
            _ => {}
        }
    }
    state.stop_playback().unwrap();
    assert_eq!(state.preview().next_track_id.as_deref(), Some("B"));
    assert!(!events
        .try_iter()
        .any(|e| matches!(e, PlayerEvent::PlaybackStarted { .. })));
}

#[test]
#[ignore = "需要 Windows 共享音频输出设备"]
fn shared_stream_commits_once_and_timer_can_cancel_next_head() {
    let file = Silence::new();
    let state = AppState::new();
    state.audio.set_driver("direct".into()).unwrap();
    state.sync_playback_queue(file.tracks("ABC"), 0, vec![], false, false);
    let events = state.event_bus.subscribe();
    state.play_current_track().unwrap();
    let previous = state.audio.session_id();
    loop {
        match events.recv_timeout(Duration::from_secs(4)).unwrap() {
            PlayerEvent::PlaybackEnded { .. } => panic!("衔接成功时不应发布旧曲终事件"),
            PlayerEvent::PlaybackStarted { track_id } if track_id == "B" => break,
            _ => {}
        }
    }
    assert_eq!(state.audio.session_id(), previous + 1);
    state.handle_playback_ended("A", previous).unwrap();
    assert_eq!(state.preview().current_track_id.as_deref(), Some("B"));
    assert_eq!(state.playback_queue.read().history, ["A", "B"]);
    std::thread::sleep(Duration::from_millis(75));
    state.set_sleep(None, true).unwrap();
    loop {
        match events.recv_timeout(Duration::from_secs(4)).unwrap() {
            PlayerEvent::PlaybackStarted { .. } => panic!("定时停止不应启动 C"),
            PlayerEvent::PlaybackEnded {
                track_id,
                session_id,
            } => {
                assert_eq!(track_id, "B");
                state.handle_playback_ended(&track_id, session_id).unwrap();
                break;
            }
            _ => {}
        }
    }
    assert_eq!(*state.player_state.read(), PlayerState::Stopped);
    assert_eq!(state.preview().next_track_id.as_deref(), Some("C"));
}

#[test]
#[ignore = "需要 Windows 共享音频输出设备"]
fn silent_transitions_through_decoder_buttons_and_smtc() {
    let file = Silence::new();
    for source in ["natural", "button", "smtc"] {
        let restore = {
            let previous = AppState::new();
            previous.audio.set_driver("direct".into()).unwrap();
            previous.sync_playback_queue(file.tracks("ABC"), 0, vec![], false, false);
            previous.play_current_track().unwrap();
            let saved = tests::edited_session(|edit| previous.edit_queue(edit), file.tracks("XYX"));
            previous.stop_playback().unwrap();
            saved
        };
        let state = AppState::new();
        state.audio.set_driver("direct".into()).unwrap();
        state
            .update_playback_queue(
                Some(file.tracks("ABC")),
                0,
                vec![],
                false,
                false,
                Some(QueueSyncToken {
                    selection: Some(0),
                    extras: file.tracks("XY"),
                    restore: Some(restore),
                    ..tests::sync_token("v1", 1)
                }),
            )
            .unwrap();
        assert_eq!(state.current_queue_track().unwrap().id, "A");
        assert_ne!(*state.player_state.read(), PlayerState::Playing);
        let events = state.event_bus.subscribe();
        let finish = || loop {
            match events.recv_timeout(Duration::from_secs(5)).unwrap() {
                PlayerEvent::PlaybackEnded {
                    track_id,
                    session_id,
                } => {
                    state.handle_playback_ended(&track_id, session_id).unwrap();
                }
                PlayerEvent::PlaybackStarted { track_id } if track_id != "A" => break,
                _ => {}
            }
        };
        state.play_current_track().unwrap();
        for id in ["X", "Y", "B", "C"] {
            assert_eq!(state.preview().next_track_id.as_deref(), Some(id));
            match source {
                "natural" => finish(),
                "button" => state.advance_manual(TrackAdvance::Next, false).unwrap(),
                _ => crate::smtc::dispatch_media_event(&state, souvlaki::MediaControlEvent::Next)
                    .unwrap(),
            }
            assert_eq!(state.current_queue_track().unwrap().id, id);
        }
        eprintln!("{source}: A → X → Y → B → C");
        state.stop_playback().unwrap();
    }

    let state = AppState::new();
    state.audio.set_driver("direct".into()).unwrap();
    let reserved = state
        .sync_playback_queue(file.tracks("ABC"), 0, vec![], true, true)
        .next_track_id;
    state.play_current_track().unwrap();
    state.edit_queue(QueueEdit::Append {
        tracks: file.tracks("X"),
    });
    state.set_sleep(None, true).unwrap();
    state.pause_playback().unwrap();
    state.audio.seek(0.05).unwrap();
    let events = state.event_bus.subscribe();
    state.play_current_track().unwrap();
    loop {
        if let PlayerEvent::PlaybackEnded {
            track_id,
            session_id,
        } = events.recv_timeout(Duration::from_secs(5)).unwrap()
        {
            state.handle_playback_ended(&track_id, session_id).unwrap();
            break;
        }
    }
    assert_eq!(*state.player_state.read(), PlayerState::Stopped);
    assert_eq!(state.preview().next_track_id.as_deref(), Some("X"));
    assert!(!events
        .try_iter()
        .any(|e| matches!(e, PlayerEvent::PlaybackStarted { .. })));

    state.play_current_track().unwrap();
    state.set_sleep(None, true).unwrap();
    state.advance_track(TrackAdvance::Next).unwrap();
    assert!(state.preview().sleep.is_none());
    assert_eq!(state.current_queue_track().unwrap().id, "X");
    assert_eq!(state.preview().next_track_id, reserved);
    state.advance_track(TrackAdvance::Next).unwrap();
    assert_eq!(state.preview().current_track_id, reserved);
    state.pause_playback().unwrap();
    state.set_sleep(Some(15), false).unwrap();
    // 模拟在暂停期间越过截止时间后唤醒，走与后台时钟相同的检查函数。
    state.playback_queue.write().sleep = Some(Sleep::Deadline(sleep::now_ms()));
    state.check_deadline();
    assert_eq!(*state.player_state.read(), PlayerState::Stopped);
    assert!(state.preview().sleep.is_none());
    assert_eq!(state.preview().current_track_id, reserved);
}
