use super::*;
use std::time::Duration;

#[derive(Debug, Clone)]
pub(super) enum Sleep {
    Deadline(u64),
    End {
        id: String,
        title: String,
        session: u64,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SleepView {
    remaining_ms: Option<u64>,
    title: Option<String>,
}

// Windows 的启动时钟包含待机时间，且不受用户修改系统日期影响。
#[cfg(windows)]
pub(super) fn now_ms() -> u64 {
    // SAFETY: 此 API 不接收参数。
    unsafe { windows_sys::Win32::System::SystemInformation::GetTickCount64() }
}

#[cfg(not(windows))]
pub(super) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

impl Sleep {
    pub(super) fn due(&self, now: u64, ending: Option<(&str, u64)>) -> bool {
        match self {
            Self::Deadline(at) => now >= *at,
            Self::End { id, session, .. } => ending == Some((id.as_str(), *session)),
        }
    }

    pub(super) fn view(&self) -> SleepView {
        match self {
            Self::Deadline(at) => SleepView {
                remaining_ms: Some(at.saturating_sub(now_ms())),
                title: None,
            },
            Self::End { title, .. } => SleepView {
                title: Some(title.clone()),
                remaining_ms: None,
            },
        }
    }
}

impl AppState {
    pub fn set_sleep(
        &self,
        minutes: Option<u32>,
        end: bool,
    ) -> Result<PlaybackQueuePreview, String> {
        let _gate = self.playback_control.lock();
        let _change = self.audio.queue_change();
        let mut queue = self.playback_queue.write();
        queue.sleep = match (minutes, end) {
            (None, true) => {
                if !matches!(
                    *self.player_state.read(),
                    PlayerState::Playing | PlayerState::Paused
                ) {
                    return Err("请先播放一首曲目".into());
                }
                let track = queue.current_track().ok_or("没有正在播放的曲目")?;
                Some(Sleep::End {
                    id: track.id.clone(),
                    title: track.title.clone(),
                    session: self.audio.session_id(),
                })
            }
            (Some(m @ 1..=1440), false) => Some(Sleep::Deadline(now_ms() + u64::from(m) * 60_000)),
            (None, false) => None,
            _ => return Err("请输入 1 到 1440 分钟".into()),
        };
        Ok(queue.preview())
    }

    pub fn start_sleep_clock(&self) {
        let state = self.clone();
        std::thread::Builder::new()
            .name("seraph-sleep".into())
            .spawn(move || loop {
                std::thread::sleep(Duration::from_millis(250));
                state.check_deadline();
            })
            .expect("无法启动睡眠定时器");
    }

    pub(super) fn check_deadline(&self) {
        if !self.sleep_due(None) {
            return;
        }
        let mut intent = self.playback_control.lock();
        if self.sleep_due(None) {
            if let Err(message) = self.stop_locked(&mut intent, Some("睡眠定时已到，播放已停止"))
            {
                self.event_bus.publish(PlayerEvent::Error { message });
            }
        }
    }

    // 新开的会话不能继承上一次的“播完停止”，包括重开同一首。
    pub(super) fn check_sleep_session(&self) {
        let mut queue = self.playback_queue.write();
        if matches!(&queue.sleep, Some(Sleep::End { session, .. }) if *session != self.audio.session_id())
        {
            queue.sleep = None;
            self.plan_changed(Some("已切换曲目，播完停止已取消"));
        }
    }

    pub(super) fn sleep_due(&self, ending: Option<&str>) -> bool {
        self.playback_queue
            .read()
            .sleep
            .as_ref()
            .is_some_and(|s| s.due(now_ms(), ending.map(|id| (id, self.audio.session_id()))))
    }
}
