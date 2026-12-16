#[cfg(all(test, windows))]
mod playback_smoke;
mod sleep;
use parking_lot::{Mutex, RwLock};
use seraph_audio::{GaplessQueue, PlaybackController};
use seraph_core::{EventBus, PlayerEvent, PlayerState};
use serde::{Deserialize, Serialize};
use sleep::{Sleep, SleepView};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

/// Tauri 全局应用状态。
///
/// 持有音频引擎句柄、播放队列、播放状态与播控门闩。
///
/// 所有字段都是 `Arc`/可克隆句柄，共享同一份底层状态；`Clone` 只复制句柄，
/// 便于把 AppState 移入 `spawn_blocking`（H-1：让阻塞的播放命令离开主线程）。
#[derive(Clone)]
pub struct AppState {
    pub event_bus: EventBus,
    pub player_state: Arc<RwLock<PlayerState>>,
    playback_queue: Arc<RwLock<PlaybackQueue>>,
    // 手动播控与自动续播共用串行门闩；bool 记录用户允许继续播放的意图，
    // 不受迟到的界面事件改写。门闩覆盖状态检查、选曲、命令提交及回执。
    playback_control: Arc<Mutex<bool>>,
    stopping: Arc<AtomicUsize>,
    pub audio: PlaybackController,
    pub visualizer: Arc<crate::visualizer_service::VisualizerService>,
}

impl AppState {
    pub fn new() -> Self {
        let event_bus = EventBus::new();
        let playback_queue = Arc::new(RwLock::new(PlaybackQueue::default()));
        let audio = PlaybackController::with_queue(
            event_bus.clone(),
            Some(Arc::new(QueueSource(playback_queue.clone()))),
        );
        let visualizer = Arc::new(crate::visualizer_service::VisualizerService::new(
            audio.spectrum_tap(),
        ));
        Self {
            audio,
            visualizer,
            event_bus,
            player_state: Arc::new(RwLock::new(PlayerState::Stopped)),
            playback_queue,
            playback_control: Arc::new(Mutex::new(false)),
            stopping: Arc::new(AtomicUsize::new(0)),
        }
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackQueueTrack {
    pub id: String,
    pub path: String,
    // SMTC 系统媒体浮窗展示用元数据（旧队列快照缺省为空，不影响播放）
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub album: String,
    #[serde(default)]
    pub cover: String,
    #[serde(default)]
    pub duration: u64,
}

#[derive(Debug, Clone, Default)]
struct PlaybackQueue {
    // 插队播放期间不移动原游标、随机历史和 next_index。
    pending: VecDeque<TemporaryEntry>,
    active: Option<PlaybackQueueTrack>,
    entry_sequence: u64,
    preview_sequence: u64,
    sleep: Option<Sleep>,
    tracks: Vec<PlaybackQueueTrack>,
    index_by_id: HashMap<String, usize>,
    sync_token: Option<QueueSyncToken>,
    consumed_resume_client: Option<String>,
    restored_client: Option<String>,
    current_index: usize,
    recent_track_ids: Vec<String>,
    shuffle_mode: bool,
    loop_mode: bool,
    next_index: Option<usize>,
    // 随机去重仍用 recent_track_ids；回退/前进使用独立的有序历史与游标。
    history: Vec<String>,
    history_cursor: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueSyncToken {
    #[serde(default)]
    patch: Option<QueuePatch>,
    #[serde(default)]
    scope: Option<String>,
    #[serde(default)]
    selection: Option<u64>,
    #[serde(default)]
    extras: Vec<PlaybackQueueTrack>,
    pub client_id: String,
    pub revision: String,
    pub sequence: u64,
    #[serde(default)]
    resume: Option<QueueResume>,
    #[serde(default)]
    restore: Option<QueueRestore>,
}

/// 下标指向已确认的旧队列，新增或修改的曲目紧接在旧队列之后。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueuePatch {
    base_revision: String,
    order: Vec<usize>,
    changes: Vec<PlaybackQueueTrack>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TemporaryEntry {
    entry_id: u64,
    track: PlaybackQueueTrack,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum QueueEdit {
    Prepend { tracks: Vec<PlaybackQueueTrack> },
    Append { tracks: Vec<PlaybackQueueTrack> },
    Remove { id: u64 },
    Move { id: u64, before: Option<u64> },
    Clear,
}

// 只保存曲目身份。重启后必须从新队列或曲库的 extras 中取回元数据与路径。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueueCursor {
    anchor_id: String,
    next_id: Option<String>,
    history: Vec<String>,
    history_cursor: usize,
    recent_track_ids: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedEntry {
    entry_id: u64,
    track_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueueRestore {
    cursor: QueueCursor,
    shuffle_mode: bool,
    temporary: Vec<SavedEntry>,
    active_temporary_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueueResume {
    track_id: String,
    seconds: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackQueuePreview {
    version: u64,
    cursor: Option<QueueCursor>,
    temporary: Vec<TemporaryEntry>,
    active_temporary_id: Option<String>,
    sleep: Option<SleepView>,
    pub current_track_id: Option<String>,
    pub next_track_id: Option<String>,
    pub shuffle_mode: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpectedNext {
    current_id: String,
    next_id: String,
    entries: Vec<u64>,
}

#[derive(Debug, Clone, Copy)]
pub enum TrackAdvance {
    Next,
    Previous,
}

// 不持有 AppState/控制器，避免与解码线程形成强引用环。预读与普通续播共用同一预选结果。
struct QueueSource(Arc<RwLock<PlaybackQueue>>);

impl GaplessQueue for QueueSource {
    fn replay_gain(
        &self,
        id: &str,
        path: &std::path::Path,
    ) -> seraph_audio::replay_gain::ReplayGainTags {
        crate::ipc::library::playback_replay_gain(id, path)
    }

    fn candidate(&self, current: &str, path: &std::path::Path) -> Option<(String, PathBuf)> {
        let mut queue = self.0.write();
        let playing = queue.current_track()?;
        if playing.id != current || std::path::Path::new(&playing.path) != path {
            return None;
        }
        // 最长 3 秒的尾部缓冲内可能到期时，交回原有定时停止路径。
        match queue.sleep {
            Some(Sleep::End { .. }) => return None,
            Some(Sleep::Deadline(at)) if at <= sleep::now_ms() + 5_000 => return None,
            _ => {}
        }
        let track = match queue.candidate(TrackAdvance::Next, true) {
            Candidate::Stop => return None,
            Candidate::Temporary(entry) => entry.track,
            Candidate::Repeat(track) => track,
            Candidate::Regular => {
                let index = queue.resolve_advance_index(TrackAdvance::Next)?;
                queue.tracks[index].clone()
            }
        };
        Some((track.id, track.path.into()))
    }

    fn commit(&self, path: &std::path::Path) {
        let mut queue = self.0.write();
        match queue.candidate(TrackAdvance::Next, true) {
            Candidate::Temporary(_) => queue.start_temporary(),
            Candidate::Regular => {
                queue.advance(TrackAdvance::Next);
            }
            Candidate::Repeat(_) => {}
            Candidate::Stop => unreachable!("预留的队列在提交前应保持不变"),
        }
        drop(queue);
        crate::ipc::cache::note_playback_started(path);
    }
}

impl AppState {
    pub fn sync_playback_queue(
        &self,
        tracks: Vec<PlaybackQueueTrack>,
        current_track_index: usize,
        recent_track_ids: Vec<String>,
        shuffle_mode: bool,
        loop_mode: bool,
    ) -> PlaybackQueuePreview {
        let _change = self.audio.queue_change();
        let mut queue = self.playback_queue.write();
        queue.sync(
            tracks,
            current_track_index,
            recent_track_ids,
            shuffle_mode,
            loop_mode,
        );
        queue.preview()
    }

    pub fn update_playback_queue(
        &self,
        tracks: Option<Vec<PlaybackQueueTrack>>,
        current_track_index: usize,
        recent_track_ids: Vec<String>,
        shuffle_mode: bool,
        loop_mode: bool,
        sync: Option<QueueSyncToken>,
    ) -> Result<PlaybackQueuePreview, String> {
        let _gate = self.playback_control.lock();
        if let Some(sync) = sync {
            let _change = self.audio.queue_change();
            let mut queue = self.playback_queue.write();
            let before = queue.sleep.is_some();
            let preview = queue.sync_update(
                tracks,
                current_track_index,
                recent_track_ids,
                shuffle_mode,
                loop_mode,
                sync,
            )?;
            if before && queue.sleep.is_none() {
                self.plan_changed(Some("已切换曲目，播完停止已取消"));
            }
            Ok(preview)
        } else {
            Ok(self.sync_playback_queue(
                tracks.ok_or(crate::ipc::error::QUEUE_REVISION_MISMATCH)?,
                current_track_index,
                recent_track_ids,
                shuffle_mode,
                loop_mode,
            ))
        }
    }

    pub fn set_playback_modes(&self, shuffle_mode: bool, loop_mode: bool) -> PlaybackQueuePreview {
        let _gate = self.playback_control.lock();
        let _change = self.audio.queue_change();
        let mut queue = self.playback_queue.write();
        if queue.shuffle_mode != shuffle_mode {
            queue.next_index = None;
        }
        queue.shuffle_mode = shuffle_mode;
        queue.loop_mode = loop_mode;
        queue.preview()
    }

    pub fn preview(&self) -> PlaybackQueuePreview {
        self.playback_queue.write().preview()
    }

    pub fn edit_queue(&self, edit: QueueEdit) -> PlaybackQueuePreview {
        let _gate = self.playback_control.lock();
        let _change = self.audio.queue_change();
        let mut queue = self.playback_queue.write();
        queue.edit(edit);
        queue.preview()
    }

    // 曲库提交成功后才清理，调用方已释放曲库锁。先撤销尚未输出的无缝预读。
    pub fn remove_deleted_tracks(&self, ids: &[String]) -> Option<PlaybackQueuePreview> {
        if ids.is_empty() {
            return None;
        }
        let deleted = ids.iter().map(String::as_str).collect::<HashSet<_>>();
        let mut intent = self.playback_control.lock();
        let _change = self.audio.queue_change();
        let current_removed = self
            .playback_queue
            .read()
            .current_track()
            .is_some_and(|track| deleted.contains(track.id.as_str()));
        if current_removed {
            if let Err(err) = self.stop_locked(&mut intent, None) {
                tracing::warn!("移除当前曲目时停止播放失败: {err}");
            }
        }
        let mut queue = self.playback_queue.write();
        queue.remove_deleted(&deleted);
        let preview = queue.preview();
        drop(queue);
        if current_removed {
            if let Some(track_id) = preview.current_track_id.clone() {
                self.event_bus
                    .publish(PlayerEvent::TrackChanged { track_id });
            }
        }
        self.plan_changed(None);
        Some(preview)
    }

    fn plan_changed(&self, message: Option<&str>) {
        self.event_bus.publish(PlayerEvent::PlaybackPlanChanged {
            message: message.map(str::to_owned),
        });
    }

    pub fn run_playback_control<T>(
        &self,
        allow_auto: Option<bool>,
        job: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let mut intent = self.playback_control.lock();
        let _change = self.audio.queue_change();
        if let Some(allowed) = allow_auto {
            *intent = allowed;
        }
        let result = job();
        if allow_auto == Some(true) {
            self.check_sleep_session();
        }
        if allow_auto == Some(true) && result.is_err() {
            *intent = false;
        }
        result
    }

    pub fn pause_playback(&self) -> Result<(), String> {
        self.run_playback_control(Some(false), || {
            self.audio.pause().map_err(|err| err.to_string())?;
            *self.player_state.write() = PlayerState::Paused;
            Ok(())
        })
    }

    pub fn stop_playback(&self) -> Result<(), String> {
        // 先通知引擎取消正在打开的候选，再等待串行门闩。
        self.stopping.fetch_add(1, Ordering::AcqRel);
        let _change = self.audio.queue_change();
        let mut intent = self.playback_control.lock();
        let result = self.stop_locked(&mut intent, None);
        self.stopping.fetch_sub(1, Ordering::AcqRel);
        result
    }

    fn stop_locked(&self, intent: &mut bool, message: Option<&str>) -> Result<(), String> {
        let _change = self.audio.queue_change();
        *intent = false;
        let had_timer = self.playback_queue.write().sleep.take().is_some();
        let result = self.audio.stop().map_err(|err| err.to_string());
        *self.player_state.write() = PlayerState::Stopped;
        if had_timer {
            self.plan_changed(message);
        }
        result
    }

    pub fn advance_track(&self, direction: TrackAdvance) -> Result<(), String> {
        self.advance_manual(direction, false)
    }

    pub fn advance_manual(&self, direction: TrackAdvance, force: bool) -> Result<(), String> {
        self.advance_checked(direction, force, None)
    }

    pub fn advance_checked(
        &self,
        direction: TrackAdvance,
        force: bool,
        expected: Option<ExpectedNext>,
    ) -> Result<(), String> {
        let mut intent = self.playback_control.lock();
        let _change = self.audio.queue_change();
        if self.sleep_due(None) {
            return self.stop_locked(&mut intent, Some("睡眠定时已到，播放已停止"));
        }
        let mut queue = self.playback_queue.write();
        // 在与系统媒体键、自动续播和插队共用的锁内复查，读取预览本身不会使请求过期。
        if expected.is_some_and(|plan| !queue.matches_plan(&plan)) {
            return Ok(());
        }
        if queue.cancel_end() {
            self.plan_changed(Some("已切换曲目，播完停止已取消"));
        }
        let play = force
            || (*intent && *self.player_state.read() == PlayerState::Playing)
            || (matches!(direction, TrackAdvance::Next) && !queue.pending.is_empty());
        drop(queue);
        *intent = play;
        self.advance_locked(direction, false, &mut intent)
    }

    /// 系统入口恢复所选曲目：同一会话保留位置，选曲改变或会话结束则重新加载。
    pub fn play_current_track(&self) -> Result<(), String> {
        self.run_playback_control(Some(true), || {
            let (track, start) = {
                let mut queue = self.playback_queue.write();
                let Some(track) = queue.current_track().cloned() else {
                    return Ok(());
                };
                (track, queue.take_resume())
            };
            let result =
                self.audio
                    .resume_or_open_file(PathBuf::from(&track.path), track.id, start);
            *self.player_state.write() = if result.is_ok() {
                PlayerState::Playing
            } else {
                PlayerState::Stopped
            };
            result.map_err(|err| err.to_string())
        })
    }

    /// 按 id 查询队列内曲目（SMTC 元数据展示用）。
    pub fn queue_track_by_id(&self, track_id: &str) -> Option<PlaybackQueueTrack> {
        let queue = self.playback_queue.read();
        if let Some(track) = queue
            .active
            .iter()
            .chain(queue.pending.iter().map(|e| &e.track))
            .find(|t| t.id == track_id)
        {
            return Some(track.clone());
        }
        queue
            .index_by_id
            .get(track_id)
            .map(|index| queue.tracks[*index].clone())
    }

    /// 队列当前曲目（任务栏歌词条播放快照用）。
    pub fn current_queue_track(&self) -> Option<PlaybackQueueTrack> {
        self.playback_queue.read().current_track().cloned()
    }

    pub fn handle_playback_ended(&self, track_id: &str, session_id: u64) -> Result<(), String> {
        let mut intent = self.playback_control.lock();
        if session_id != self.audio.session_id() {
            return Ok(());
        }
        let _change = self.audio.queue_change();
        if !*intent
            || session_id != self.audio.session_id()
            || *self.player_state.read() != PlayerState::Playing
            || !self.playback_queue.read().is_current_track(track_id)
        {
            return Ok(());
        }
        if self.sleep_due(Some(track_id)) {
            return self.stop_locked(&mut intent, Some("睡眠定时已到，播放已停止"));
        }
        self.advance_locked(TrackAdvance::Next, true, &mut intent)
    }

    // 所有入口均已持有 playback_control。等待音频回执时释放队列锁，
    // 预览和 SMTC 仍能读取预留条目。只有确认切换后才改变游标。
    fn advance_locked(
        &self,
        direction: TrackAdvance,
        natural: bool,
        intent: &mut bool,
    ) -> Result<(), String> {
        loop {
            if self.stopping.load(Ordering::Acquire) != 0 {
                return Ok(());
            }
            if self.sleep_due(None) {
                return self.stop_locked(intent, Some("睡眠定时已到，播放已停止"));
            }
            let mut queue = self.playback_queue.write();
            let candidate = queue.candidate(direction, natural);
            let track = match &candidate {
                Candidate::Repeat(track) => track.clone(),
                Candidate::Temporary(entry) => entry.track.clone(),
                Candidate::Regular => {
                    let Some(index) = queue.resolve_advance_index(direction) else {
                        break;
                    };
                    queue.tracks[index].clone()
                }
                Candidate::Stop => break,
            };
            let deadline = match queue.sleep {
                Some(Sleep::Deadline(at)) => Some(at),
                _ => None,
            };
            drop(queue);

            let stopping = self.stopping.clone();
            let path = PathBuf::from(&track.path);
            let result = if *intent {
                self.audio
                    .start_new(path.clone(), track.id.clone(), move || {
                        stopping.load(Ordering::Acquire) != 0
                            || deadline.is_some_and(|at| sleep::now_ms() >= at)
                    })
            } else {
                Ok(())
            };
            if matches!(result, Err(seraph_audio::BackendError::TransitionCancelled)) {
                if self.sleep_due(None) {
                    return self.stop_locked(intent, Some("睡眠定时已到，播放已停止"));
                }
                return Ok(());
            }

            let mut queue = self.playback_queue.write();
            match candidate {
                Candidate::Temporary(_) => match &result {
                    Ok(()) => queue.start_temporary(),
                    Err(error @ seraph_audio::BackendError::UnsupportedFormat(_)) => {
                        queue.pending.pop_front();
                        self.plan_changed(Some(&format!("已跳过《{}》：{error}", track.title)));
                        continue;
                    }
                    // 输出设备故障不代表条目失效，保留队首供用户重试。
                    Err(_) => {}
                },
                Candidate::Regular => {
                    // 普通队列保留原有失败选曲语义，用户可再次按下一首跳过坏文件。
                    queue.advance(direction);
                    if !*intent || result.is_err() {
                        self.event_bus.publish(PlayerEvent::TrackChanged {
                            track_id: track.id.clone(),
                        });
                        self.event_bus.publish(PlayerEvent::Progress {
                            track_id: track.id.clone(),
                            seconds: 0.0,
                            total: track.duration as f64,
                            output_latency: 0.0,
                            output_stats: None,
                        });
                    }
                }
                Candidate::Repeat(_) => {}
                Candidate::Stop => unreachable!(),
            }
            drop(queue);
            self.plan_changed(None);
            if let Err(error) = result {
                *intent = false;
                *self.player_state.write() = PlayerState::Stopped;
                return Err(error.to_string());
            }
            if *intent {
                *self.player_state.write() = PlayerState::Playing;
                crate::ipc::cache::note_playback_started(&path);
            }
            return Ok(());
        }
        *intent = false;
        *self.player_state.write() = PlayerState::Stopped;
        self.event_bus.publish(PlayerEvent::PlaybackStopped);
        Ok(())
    }
}

enum Candidate {
    Stop,
    Repeat(PlaybackQueueTrack),
    Temporary(TemporaryEntry),
    Regular,
}

impl PlaybackQueue {
    fn cancel_end(&mut self) -> bool {
        if matches!(self.sleep, Some(Sleep::End { .. })) {
            self.sleep = None;
            return true;
        }
        false
    }

    fn matches_plan(&mut self, expected: &ExpectedNext) -> bool {
        self.is_current_track(&expected.current_id)
            && self
                .pending
                .iter()
                .map(|entry| entry.entry_id)
                .eq(expected.entries.iter().copied())
            && self.preview().next_track_id.as_ref() == Some(&expected.next_id)
    }

    fn remove_deleted(&mut self, deleted: &HashSet<&str>) {
        let keep = |track: &PlaybackQueueTrack| !deleted.contains(track.id.as_str());
        self.pending.retain(|entry| keep(&entry.track));
        self.active = self.active.take().filter(&keep);
        self.recent_track_ids
            .retain(|id| !deleted.contains(id.as_str()));
        let old_len = self.tracks.len();
        let index = self
            .tracks
            .iter()
            .take(self.current_index)
            .filter(|t| keep(t))
            .count();
        let next_id = self.next_index.map(|index| self.tracks[index].id.clone());
        self.tracks.retain(keep);
        if self.tracks.len() != old_len {
            self.index_by_id = self
                .tracks
                .iter()
                .enumerate()
                .map(|(i, t)| (t.id.clone(), i))
                .collect();
            self.current_index = clamp_index(index, self.tracks.len());
            self.next_index = next_id
                .and_then(|id| self.index_by_id.get(&id).copied())
                .filter(|&i| i != self.current_index);
            self.retain_history();
            // 后续旧内容版本的增量同步必须改发完整队列。
            if let Some(token) = &mut self.sync_token {
                token.revision.clear();
            }
        }
    }

    fn edit(&mut self, edit: QueueEdit) {
        let front = matches!(edit, QueueEdit::Prepend { .. });
        match edit {
            QueueEdit::Append { tracks } | QueueEdit::Prepend { tracks } => {
                // 插第一项之前先确定原列表的续播位置。
                self.resolve_advance_index(TrackAdvance::Next);
                let mut entries = tracks
                    .into_iter()
                    .map(|track| {
                        self.entry_sequence += 1;
                        TemporaryEntry {
                            track,
                            entry_id: self.entry_sequence,
                        }
                    })
                    .collect::<VecDeque<_>>();
                if front {
                    entries.append(&mut self.pending);
                    self.pending = entries;
                } else {
                    self.pending.append(&mut entries);
                }
            }
            QueueEdit::Remove { id } => self.pending.retain(|e| e.entry_id != id),
            QueueEdit::Move { id, before } => {
                // 拖动期间可能已自动切歌。源或目标被消费时不移动其他条目。
                let position = |id| self.pending.iter().position(|e| e.entry_id == id);
                let Some(from) = position(id) else { return };
                let to = match before {
                    Some(target) => match position(target) {
                        Some(i) => i,
                        None => return,
                    },
                    None => self.pending.len(),
                };
                if let Some(entry) = self.pending.remove(from) {
                    self.pending.insert(to - usize::from(from < to), entry);
                }
            }
            QueueEdit::Clear => self.pending.clear(),
        }
    }

    fn candidate(&self, direction: TrackAdvance, natural: bool) -> Candidate {
        if natural && self.loop_mode {
            return self
                .current_track()
                .cloned()
                .map_or(Candidate::Stop, Candidate::Repeat);
        }
        if matches!(direction, TrackAdvance::Next) {
            if let Some(entry) = self.pending.front() {
                return Candidate::Temporary(entry.clone());
            }
        }
        if natural && self.tracks.len() <= 1 && self.active.is_none() {
            Candidate::Stop
        } else {
            Candidate::Regular
        }
    }

    fn start_temporary(&mut self) {
        self.take_resume();
        self.active = self.pending.pop_front().map(|e| e.track);
    }

    fn sync_update(
        &mut self,
        tracks: Option<Vec<PlaybackQueueTrack>>,
        current_track_index: usize,
        recent_track_ids: Vec<String>,
        shuffle_mode: bool,
        loop_mode: bool,
        mut sync: QueueSyncToken,
    ) -> Result<PlaybackQueuePreview, String> {
        if self.sync_token.as_ref().is_some_and(|previous| {
            previous.client_id == sync.client_id && previous.sequence >= sync.sequence
        }) {
            return Ok(self.preview());
        }
        // 先完整校验基准版本与下标，失败时不修改播放计划，前端会重发完整快照。
        let tracks = if let Some(patch) = sync.patch.take() {
            let mismatch = crate::ipc::error::QUEUE_REVISION_MISMATCH;
            if !self.sync_token.as_ref().is_some_and(|previous| {
                previous.client_id == sync.client_id && previous.revision == patch.base_revision
            }) {
                return Err(mismatch.into());
            }
            let base = self.tracks.len();
            let mut seen = vec![false; base + patch.changes.len()];
            let mut next = Vec::with_capacity(patch.order.len().min(seen.len()));
            for i in patch.order {
                let used = seen.get_mut(i).ok_or(mismatch)?;
                if *used {
                    return Err(mismatch.into());
                }
                *used = true;
                next.push(if i < base {
                    self.tracks[i].clone()
                } else {
                    patch.changes[i - base].clone()
                });
            }
            Some(next)
        } else {
            tracks
        };
        if tracks.is_none()
            && !self.sync_token.as_ref().is_some_and(|previous| {
                previous.client_id == sync.client_id && previous.revision == sync.revision
            })
        {
            return Err(crate::ipc::error::QUEUE_REVISION_MISMATCH.into());
        }
        let scope_changed = self
            .sync_token
            .as_ref()
            .is_some_and(|old| old.scope != sync.scope);
        let explicit = scope_changed
            || self
                .sync_token
                .as_ref()
                .is_some_and(|old| old.selection != sync.selection);
        if scope_changed {
            self.pending.clear();
        }
        if explicit {
            self.active = None;
            self.cancel_end();
        }
        // 元数据与播放事件的回传不能反向选曲，也不能把临时条目的下标写进原队列。
        // 首次同步可能只有空曲库。恢复与正常队列更新在同一把锁下完成，
        // 即使多个请求都带着启动快照，也不能重新插入已播放的条目。
        let restore = sync
            .restore
            .take()
            .filter(|_| self.restored_client.as_ref() != Some(&sync.client_id));
        let follow =
            !explicit && restore.is_none() && sync.selection.is_some() && self.sync_token.is_some();
        let anchor = self.tracks.get(self.current_index).map(|t| t.id.as_str());
        let current_track_index = if follow {
            tracks.as_ref().map_or(self.current_index, |items| {
                items
                    .iter()
                    .position(|t| Some(t.id.as_str()) == anchor)
                    .unwrap_or(current_track_index)
            })
        } else {
            current_track_index
        };
        let recent_track_ids = if follow {
            self.recent_track_ids.clone()
        } else {
            recent_track_ids
        };
        let extras = std::mem::take(&mut sync.extras)
            .into_iter()
            .map(|t| (t.id.clone(), t))
            .collect::<HashMap<_, _>>();
        if let Some(tracks) = tracks {
            self.sync(
                tracks,
                current_track_index,
                recent_track_ids,
                shuffle_mode,
                loop_mode,
            );
        } else {
            self.sync_selection(
                current_track_index,
                recent_track_ids,
                shuffle_mode,
                loop_mode,
                false,
            );
        }
        if let Some(saved) = restore {
            self.restore_session(saved, &extras);
            self.restored_client = Some(sync.client_id.clone());
        }
        for track in self
            .active
            .iter_mut()
            .chain(self.pending.iter_mut().map(|e| &mut e.track))
        {
            if let Some(fresh) = self
                .index_by_id
                .get(&track.id)
                .map(|&i| &self.tracks[i])
                .or_else(|| extras.get(&track.id))
            {
                track.clone_from(fresh);
            }
        }
        self.sync_token = Some(sync);
        Ok(self.preview())
    }

    fn restore_session(
        &mut self,
        saved: QueueRestore,
        extras: &HashMap<String, PlaybackQueueTrack>,
    ) {
        let cursor = saved.cursor;
        let Some(&anchor) = self.index_by_id.get(&cursor.anchor_id) else {
            return;
        };
        self.current_index = anchor;
        let lookup = |id: &str| {
            self.index_by_id
                .get(id)
                .map(|&i| &self.tracks[i])
                .or_else(|| extras.get(id))
                .cloned()
        };
        self.active = saved.active_temporary_id.as_deref().and_then(lookup);
        let mut seen = HashSet::new();
        self.pending.clear();
        for entry in saved.temporary {
            let entry_id = entry.entry_id;
            if entry_id == 0 || entry_id > 9_007_199_254_740_991 || !seen.insert(entry_id) {
                continue;
            }
            if let Some(track) = lookup(&entry.track_id) {
                self.entry_sequence = self.entry_sequence.max(entry_id);
                self.pending.push_back(TemporaryEntry { entry_id, track });
            }
        }
        self.recent_track_ids = with_recent_track(&cursor.recent_track_ids, &cursor.anchor_id);
        if cursor.history.len() <= 256
            && cursor.history.get(cursor.history_cursor) == Some(&cursor.anchor_id)
        {
            self.history = cursor.history;
            self.history_cursor = cursor.history_cursor;
            self.retain_history();
        } else {
            self.history = vec![cursor.anchor_id];
            self.history_cursor = 0;
        }
        // 顺序播放按本次有效队列计算，随机播放优先沿用已确认的预选。
        self.next_index = if self.shuffle_mode && saved.shuffle_mode {
            cursor
                .next_id
                .and_then(|id| self.index_by_id.get(&id).copied())
                .filter(|&i| i != anchor)
        } else {
            None
        };
    }

    fn sync(
        &mut self,
        tracks: Vec<PlaybackQueueTrack>,
        current_track_index: usize,
        recent_track_ids: Vec<String>,
        shuffle_mode: bool,
        loop_mode: bool,
    ) {
        let changed = !self
            .tracks
            .iter()
            .map(|track| &track.id)
            .eq(tracks.iter().map(|track| &track.id));
        if changed {
            self.index_by_id.clear();
            for (index, track) in tracks.iter().enumerate() {
                self.index_by_id.entry(track.id.clone()).or_insert(index);
            }
        }
        self.tracks = tracks;
        self.sync_token = None;
        if changed {
            self.retain_history();
        }
        self.sync_selection(
            current_track_index,
            recent_track_ids,
            shuffle_mode,
            loop_mode,
            changed,
        );
    }

    fn sync_selection(
        &mut self,
        current_track_index: usize,
        recent_track_ids: Vec<String>,
        shuffle_mode: bool,
        loop_mode: bool,
        changed: bool,
    ) {
        let current_index = clamp_index(current_track_index, self.tracks.len());
        let recent_track_ids = self
            .tracks
            .get(current_index)
            .map(|track| with_recent_track(&recent_track_ids, &track.id))
            .unwrap_or_default();
        // 重复同步和封面/歌词等元数据更新不能重新随机，否则预览会在切歌前改变。
        let keep_next = !changed
            && self.current_index == current_index
            && self.shuffle_mode == shuffle_mode
            && self.recent_track_ids == recent_track_ids;
        if !keep_next {
            self.next_index = None;
        }
        self.current_index = current_index;
        self.recent_track_ids = recent_track_ids;
        self.shuffle_mode = shuffle_mode;
        self.loop_mode = loop_mode;
        if self.history.is_empty() {
            self.history = self
                .recent_track_ids
                .iter()
                .rev()
                .filter(|id| self.index_by_id.contains_key(*id))
                .cloned()
                .collect();
            self.history_cursor = self.history.len().saturating_sub(1);
        }
        if let Some(id) = self
            .tracks
            .get(self.current_index)
            .map(|track| track.id.clone())
        {
            self.record_history(&id);
        }
    }

    // 同一前端会话的元数据刷新不能重新激活已使用的启动位置。
    fn take_resume(&mut self) -> f64 {
        let Some(sync) = self.sync_token.as_mut() else {
            return 0.0;
        };
        let Some(resume) = sync.resume.take() else {
            return 0.0;
        };
        if self.consumed_resume_client.as_ref() == Some(&sync.client_id) {
            return 0.0;
        }
        self.consumed_resume_client = Some(sync.client_id.clone());
        if self.is_current_track(&resume.track_id)
            && resume.seconds.is_finite()
            && resume.seconds > 0.0
        {
            resume.seconds
        } else {
            0.0
        }
    }

    fn select_track(&mut self, index: usize) {
        self.take_resume();
        let id = self.tracks[index].id.clone();
        let recent_track_ids = with_recent_track(&self.recent_track_ids, &id);
        if self.current_index != index || self.recent_track_ids != recent_track_ids {
            self.next_index = None;
        }
        self.current_index = index;
        self.recent_track_ids = recent_track_ids;
        self.record_history(&id);
    }

    fn record_history(&mut self, id: &str) {
        if self
            .history
            .get(self.history_cursor)
            .is_some_and(|current| current == id)
        {
            return;
        }
        self.history.truncate(self.history_cursor + 1);
        self.history.push(id.to_owned());
        const MAX_HISTORY: usize = 256;
        if self.history.len() > MAX_HISTORY {
            self.history.drain(..self.history.len() - MAX_HISTORY);
        }
        self.history_cursor = self.history.len() - 1;
    }

    fn retain_history(&mut self) {
        let valid_ids = &self.index_by_id;
        let cursor = self.history_cursor;
        let mut index = 0;
        let mut retained_before_cursor = 0usize;
        self.history.retain(|id| {
            let keep = valid_ids.contains_key(id.as_str());
            if keep && index <= cursor {
                retained_before_cursor += 1;
            }
            index += 1;
            keep
        });
        self.history_cursor = retained_before_cursor.saturating_sub(1);
    }

    fn preview(&mut self) -> PlaybackQueuePreview {
        let next_index = self.resolve_advance_index(TrackAdvance::Next);
        self.preview_sequence += 1;
        PlaybackQueuePreview {
            version: self.preview_sequence,
            cursor: self
                .tracks
                .get(self.current_index)
                .map(|track| QueueCursor {
                    anchor_id: track.id.clone(),
                    next_id: next_index.map(|index| self.tracks[index].id.clone()),
                    history: self.history.clone(),
                    history_cursor: self.history_cursor,
                    recent_track_ids: self.recent_track_ids.clone(),
                }),
            temporary: self.pending.iter().cloned().collect(),
            active_temporary_id: self.active.as_ref().map(|t| t.id.clone()),
            sleep: self.sleep.as_ref().map(Sleep::view),
            current_track_id: self.current_track().map(|track| track.id.clone()),
            next_track_id: self
                .pending
                .front()
                .map(|e| e.track.id.clone())
                .or_else(|| next_index.map(|index| self.tracks[index].id.clone())),
            shuffle_mode: self.shuffle_mode,
        }
    }

    // 自动续播、按钮和系统媒体键都从这里消费同一份预选结果。
    fn advance(&mut self, direction: TrackAdvance) -> Option<PlaybackQueueTrack> {
        let index = self.resolve_advance_index(direction)?;
        if self.shuffle_mode {
            let cursor = match direction {
                TrackAdvance::Next => self.history_cursor + 1,
                TrackAdvance::Previous => self.history_cursor.saturating_sub(1),
            };
            if self.history.get(cursor) == Some(&self.tracks[index].id) {
                self.history_cursor = cursor;
            }
        }
        self.active = None;
        self.select_track(index);
        self.current_track().cloned()
    }

    fn current_track(&self) -> Option<&PlaybackQueueTrack> {
        self.active
            .as_ref()
            .or_else(|| self.tracks.get(self.current_index))
    }

    fn is_current_track(&self, track_id: &str) -> bool {
        self.current_track()
            .is_some_and(|track| track.id.as_str() == track_id)
    }

    fn resolve_advance_index(&mut self, direction: TrackAdvance) -> Option<usize> {
        if self.tracks.is_empty() {
            return None;
        }

        Some(match direction {
            TrackAdvance::Next => self.resolve_next_index(),
            TrackAdvance::Previous => self.resolve_previous_index(),
        })
    }

    fn resolve_next_index(&mut self) -> usize {
        if let Some(index) = self.next_index {
            return index;
        }
        let index = if self.shuffle_mode {
            self.history
                .get(self.history_cursor + 1)
                .and_then(|id| self.index_by_id.get(id).copied())
                .unwrap_or_else(|| self.resolve_shuffle_next_index())
        } else {
            (self.current_index + 1) % self.tracks.len()
        };
        self.next_index = Some(index);
        index
    }

    fn resolve_previous_index(&self) -> usize {
        if !self.shuffle_mode {
            return (self.current_index + self.tracks.len() - 1) % self.tracks.len();
        }

        self.history
            .get(self.history_cursor.saturating_sub(1))
            .and_then(|id| self.index_by_id.get(id).copied())
            .unwrap_or(self.current_index)
    }

    fn resolve_shuffle_next_index(&self) -> usize {
        if self.tracks.len() <= 1 {
            return 0;
        }

        let recent: HashSet<&str> = self.recent_track_ids.iter().map(String::as_str).collect();
        let mut candidates = (0..self.tracks.len()).filter(|index| *index != self.current_index);
        let mut fresh = candidates
            .clone()
            .filter(|index| !recent.contains(self.tracks[*index].id.as_str()));
        let count = fresh.clone().count();
        if count > 0 {
            fresh
                .nth(pseudo_random_index(count))
                .unwrap_or(self.current_index)
        } else {
            candidates
                .nth(pseudo_random_index(self.tracks.len() - 1))
                .unwrap_or(self.current_index)
        }
    }
}

fn clamp_index(index: usize, len: usize) -> usize {
    if len == 0 {
        0
    } else {
        index.min(len - 1)
    }
}

fn with_recent_track(ids: &[String], track_id: &str) -> Vec<String> {
    let mut next = Vec::with_capacity(ids.len().min(11) + 1);
    next.push(track_id.to_string());
    for id in ids {
        if id != track_id && next.len() < 12 {
            next.push(id.clone());
        }
    }
    next
}

fn pseudo_random_index(len: usize) -> usize {
    if len <= 1 {
        return 0;
    }
    // P3-8：简单 xorshift 状态机替代"纳秒取模"——快速连点"下一首"时
    // 纳秒接近会反复选中相同索引。首次用时间纳秒做种子，之后每次推进状态。
    use std::sync::atomic::{AtomicU64, Ordering};
    static SHUFFLE_STATE: AtomicU64 = AtomicU64::new(0);

    let mut state = SHUFFLE_STATE.load(Ordering::Relaxed);
    if state == 0 {
        state = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos() as u64)
            .unwrap_or(0x9E37_79B9_7F4A_7C15)
            | 1;
    }
    // xorshift64
    state ^= state << 13;
    state ^= state >> 7;
    state ^= state << 17;
    SHUFFLE_STATE.store(state, Ordering::Relaxed);
    (state % len as u64) as usize
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tracks(ids: &[&str]) -> Vec<PlaybackQueueTrack> {
        ids.iter()
            .map(|id| PlaybackQueueTrack {
                id: (*id).into(),
                path: format!("C:/Music/{id}.flac"),
                title: (*id).into(),
                artist: String::new(),
                album: String::new(),
                cover: String::new(),
                duration: 180,
            })
            .collect()
    }

    fn shuffled_queue() -> PlaybackQueue {
        let mut queue = PlaybackQueue::default();
        queue.sync(tracks(&["a", "b", "c", "d"]), 0, vec![], true, false);
        queue
    }

    pub(super) fn sync_token(revision: &str, sequence: u64) -> QueueSyncToken {
        QueueSyncToken {
            patch: None,
            scope: None,
            selection: None,
            extras: vec![],
            client_id: "main".into(),
            revision: revision.into(),
            sequence,
            resume: None,
            restore: None,
        }
    }

    #[test]
    fn compact_queue_and_revision_bound_patch_preserve_paths_and_order() {
        // 与前端紧凑快照字段顺序一致。Tauri 命令参数由 JSON Value 反序列化。
        let items: Vec<PlaybackQueueTrack> = serde_json::from_value(serde_json::json!([
            ["a", "a.flac", "Title", "Artist", "Album", "cover", 185],
            ["b", "b.flac", "", "", "", "", 60],
            ["c", "c.flac", "", "", "", "", 90]
        ]))
        .unwrap();
        let mut queue = PlaybackQueue::default();
        queue
            .sync_update(Some(items), 0, vec![], false, false, sync_token("v1", 1))
            .unwrap();
        let patch = |base: &str, order| {
            let mut changes = tracks(&["c"]);
            changes[0].path = "new.flac".into();
            QueueSyncToken {
                patch: Some(QueuePatch {
                    base_revision: base.into(),
                    order,
                    changes,
                }),
                ..sync_token("v2", 2)
            }
        };
        for invalid in [
            patch("old", vec![0]),
            patch("v1", vec![4]),
            patch("v1", vec![1, 1]),
        ] {
            assert!(queue
                .sync_update(None, 0, vec![], false, false, invalid)
                .is_err());
            assert_eq!(queue.tracks.len(), 3);
        }
        queue
            .sync_update(None, 0, vec![], false, false, patch("v1", vec![3, 0]))
            .unwrap();
        assert_eq!(queue.tracks.len(), 2);
        assert_eq!(queue.tracks[0].path, "new.flac");
        assert_eq!(queue.tracks[1].title, "Title");
        assert_eq!(queue.tracks[1].duration, 185);
        assert_eq!(queue.index_by_id["a"], 1);
    }

    #[test]
    fn system_resume_matches_once_and_is_cancelled_by_selection() {
        let token = |sequence| QueueSyncToken {
            resume: Some(QueueResume {
                track_id: "a".into(),
                seconds: 85.0,
            }),
            ..sync_token("v1", sequence)
        };
        let mut queue = PlaybackQueue::default();
        queue
            .sync_update(Some(tracks(&["a", "b"])), 0, vec![], false, false, token(1))
            .unwrap();
        assert_eq!(queue.take_resume(), 85.0);
        queue
            .sync_update(None, 0, vec![], false, false, token(2))
            .unwrap();
        assert_eq!(queue.take_resume(), 0.0);
        let mut other = PlaybackQueue::default();
        other
            .sync_update(Some(tracks(&["a", "b"])), 1, vec![], false, false, token(1))
            .unwrap();
        assert_eq!(other.take_resume(), 0.0);
        let mut changed = PlaybackQueue::default();
        changed
            .sync_update(Some(tracks(&["a", "b"])), 0, vec![], false, false, token(1))
            .unwrap();
        changed.select_track(1);
        changed.select_track(0);
        assert_eq!(changed.take_resume(), 0.0);
    }

    #[test]
    fn queue_delta_preserves_tracks_and_reserved_shuffle_preview() {
        let mut queue = PlaybackQueue::default();
        let first = queue
            .sync_update(
                Some(tracks(&["a", "b", "c"])),
                0,
                vec![],
                true,
                false,
                sync_token("v1", 1),
            )
            .unwrap();
        let tracks_pointer = queue.tracks.as_ptr();
        let next = queue
            .sync_update(None, 0, vec![], true, true, sync_token("v1", 2))
            .unwrap();
        assert_eq!(first.next_track_id, next.next_track_id);
        assert_eq!(queue.tracks.as_ptr(), tracks_pointer);
        assert!(queue.loop_mode);
        queue
            .sync_update(None, 1, vec![], true, true, sync_token("v1", 3))
            .unwrap();
        assert_eq!(queue.current_track().unwrap().id, "b");
        assert_eq!(queue.resolve_previous_index(), 0);
    }

    #[test]
    fn queue_delta_mismatch_is_atomic_and_accepts_full_retry() {
        let mut queue = PlaybackQueue::default();
        queue
            .sync_update(
                Some(tracks(&["a", "b"])),
                0,
                vec![],
                false,
                false,
                sync_token("v1", 1),
            )
            .unwrap();
        assert_eq!(
            queue
                .sync_update(None, 1, vec![], true, true, sync_token("v2", 2))
                .unwrap_err(),
            "queue_revision_mismatch"
        );
        assert_eq!(queue.current_track().unwrap().id, "a");
        assert!(!queue.shuffle_mode && !queue.loop_mode);
        queue
            .sync_update(
                Some(tracks(&["c", "d"])),
                1,
                vec![],
                true,
                false,
                sync_token("v2", 2),
            )
            .unwrap();
        assert_eq!(queue.current_track().unwrap().id, "d");
    }

    #[test]
    fn late_queue_snapshot_cannot_undo_newer_selection_or_library() {
        let mut queue = PlaybackQueue::default();
        queue
            .sync_update(
                Some(tracks(&["c", "d"])),
                1,
                vec![],
                false,
                false,
                sync_token("v2", 2),
            )
            .unwrap();
        let late = queue
            .sync_update(
                Some(tracks(&["a", "b"])),
                0,
                vec![],
                true,
                true,
                sync_token("v1", 1),
            )
            .unwrap();
        assert_eq!(late.current_track_id.as_deref(), Some("d"));
        assert_eq!(queue.tracks[0].id, "c");
        assert!(!queue.shuffle_mode);
    }

    #[test]
    fn delayed_end_event_does_not_restart_a_stopped_or_paused_queue() {
        let state = AppState::new();
        state.sync_playback_queue(tracks(&["a", "b"]), 0, vec![], false, false);
        for stopped in [
            PlayerState::Stopped,
            PlayerState::Paused,
            PlayerState::DeviceLost,
        ] {
            *state.player_state.write() = stopped;
            state.handle_playback_ended("a", 0).unwrap();
            assert_eq!(state.current_queue_track().unwrap().id, "a");
        }
    }

    #[test]
    fn completed_stop_wins_even_if_an_older_started_event_arrives_late() {
        let state = AppState::new();
        state.sync_playback_queue(tracks(&["a", "b"]), 0, vec![], false, false);
        *state.playback_control.lock() = true;
        state.stop_playback().unwrap();
        // 模拟较早的 PlaybackStarted 事件晚于停止回执才被转发；不能改变停止意图。
        *state.player_state.write() = PlayerState::Playing;
        state.handle_playback_ended("a", 0).unwrap();
        assert_eq!(state.current_queue_track().unwrap().id, "a");
    }

    #[test]
    fn waiting_auto_advance_checks_stop_intent_after_acquiring_control_gate() {
        let state = AppState::new();
        state.sync_playback_queue(tracks(&["a", "b"]), 0, vec![], false, false);
        *state.player_state.write() = PlayerState::Playing;
        let mut gate = state.playback_control.lock();
        *gate = true;
        let worker_state = state.clone();
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            started_tx.send(()).unwrap();
            let result = worker_state.handle_playback_ended("a", 0);
            done_tx.send(result).unwrap();
        });
        started_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .unwrap();
        *gate = false;
        drop(gate);
        done_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .unwrap()
            .unwrap();
        worker.join().unwrap();
        assert_eq!(state.current_queue_track().unwrap().id, "a");
    }

    #[test]
    fn bug_audit_09_failed_advance_publishes_selection_and_allows_skipping() {
        let state = AppState::new();
        let mut items = tracks(&["a", "b", "c"]);
        let missing =
            std::env::temp_dir().join(format!("seraph-queue-audit-{}.flac", std::process::id()));
        assert!(!missing.exists());
        items[1].path = missing.to_string_lossy().into_owned();
        state.sync_playback_queue(items, 0, vec![], false, false);
        *state.player_state.write() = PlayerState::Playing;
        *state.playback_control.lock() = true;
        let rx = state.event_bus.subscribe();
        assert!(state.handle_playback_ended("a", 0).is_err());
        let events = rx.try_iter().collect::<Vec<_>>();
        let frontend = events
            .iter()
            .rev()
            .find_map(|event| match event {
                PlayerEvent::TrackChanged { track_id }
                | PlayerEvent::PlaybackStarted { track_id } => Some(track_id.as_str()),
                _ => None,
            })
            .unwrap_or("a");
        assert_eq!(frontend, "b");
        assert_eq!(state.current_queue_track().unwrap().id, frontend);
        assert_eq!(*state.player_state.read(), PlayerState::Stopped);
        state.advance_track(TrackAdvance::Next).unwrap();
        assert_eq!(state.current_queue_track().unwrap().id, "c");
    }

    #[test]
    fn bug_audit_10_history_goes_back_and_forward_across_frontend_resync() {
        let mut queue = shuffled_queue();
        queue.select_track(1);
        queue.select_track(2);
        assert_eq!(queue.advance(TrackAdvance::Previous).unwrap().id, "b");
        queue.sync(
            queue.tracks.clone(),
            1,
            vec!["b".into(), "c".into(), "a".into()],
            true,
            false,
        );
        assert_eq!(queue.advance(TrackAdvance::Previous).unwrap().id, "a");
        assert_eq!(queue.advance(TrackAdvance::Previous).unwrap().id, "a");
        assert_eq!(queue.preview().next_track_id.as_deref(), Some("b"));
        assert_eq!(queue.advance(TrackAdvance::Next).unwrap().id, "b");
        assert_eq!(queue.advance(TrackAdvance::Next).unwrap().id, "c");
        assert_eq!(queue.preview().next_track_id.as_deref(), Some("d"));
    }

    #[test]
    fn bug_audit_10_history_survives_deletion_and_branches_after_manual_selection() {
        let mut queue = shuffled_queue();
        queue.select_track(1);
        queue.select_track(2);
        queue.sync(
            tracks(&["a", "c", "d"]),
            1,
            vec!["c".into(), "b".into(), "a".into()],
            true,
            false,
        );
        assert_eq!(queue.advance(TrackAdvance::Previous).unwrap().id, "a");
        assert_eq!(queue.preview().next_track_id.as_deref(), Some("c"));
        queue.select_track(2);
        assert_eq!(queue.advance(TrackAdvance::Previous).unwrap().id, "a");
        assert_eq!(queue.advance(TrackAdvance::Next).unwrap().id, "d");
        assert_eq!(queue.history, vec!["a", "d"]);
    }

    #[test]
    fn shuffle_preview_is_stable_and_matches_every_advance() {
        let mut queue = shuffled_queue();
        for _ in 0..64 {
            let preview = queue.preview();
            assert_ne!(preview.current_track_id, preview.next_track_id);
            for _ in 0..4 {
                assert_eq!(queue.preview().next_track_id, preview.next_track_id);
            }
            let next = queue.advance(TrackAdvance::Next).unwrap();
            assert_eq!(Some(next.id.clone()), preview.next_track_id);
            assert_eq!(queue.current_track().unwrap().id, next.id);
        }
    }

    #[test]
    fn resync_and_metadata_updates_preserve_the_reserved_track() {
        let mut queue = shuffled_queue();
        let expected = queue.preview().next_track_id;
        for i in 0..16 {
            let mut updated = queue.tracks.clone();
            updated[1].title = format!("Updated title {i}");
            updated[2].cover = format!("C:/covers/{i}.png");
            queue.sync(updated, 0, vec!["a".into()], true, false);
            assert_eq!(queue.preview().next_track_id, expected);
        }
        assert_eq!(
            Some(queue.advance(TrackAdvance::Next).unwrap().id),
            expected
        );
    }

    #[test]
    fn duplicate_track_events_do_not_change_the_preview() {
        let mut queue = shuffled_queue();
        let expected = queue.preview().next_track_id;
        queue.select_track(0);
        queue.select_track(0);
        assert_eq!(queue.preview().next_track_id, expected);
    }

    #[test]
    fn shuffle_excludes_current_and_recent_tracks_when_fresh_tracks_exist() {
        let mut queue = shuffled_queue();
        queue.sync(
            queue.tracks.clone(),
            0,
            vec!["a".into(), "b".into(), "c".into()],
            true,
            false,
        );
        assert_eq!(queue.preview().next_track_id.as_deref(), Some("d"));
        assert_eq!(queue.advance(TrackAdvance::Next).unwrap().id, "d");
    }

    #[test]
    fn replacing_or_reordering_a_queue_refreshes_the_preview() {
        let mut queue = shuffled_queue();
        queue.preview();
        queue.sync(tracks(&["a", "e"]), 0, vec![], true, false);
        assert_eq!(queue.preview().next_track_id.as_deref(), Some("e"));
        queue.sync(tracks(&["e", "a"]), 1, vec![], true, false);
        assert_eq!(queue.advance(TrackAdvance::Next).unwrap().id, "e");
    }

    #[test]
    fn disabling_shuffle_uses_sequential_order_and_wraps() {
        let mut queue = shuffled_queue();
        queue.preview();
        queue.sync(queue.tracks.clone(), 0, vec![], false, false);
        for expected in ["b", "c", "d", "a"] {
            assert_eq!(queue.preview().next_track_id.as_deref(), Some(expected));
            assert_eq!(queue.advance(TrackAdvance::Next).unwrap().id, expected);
        }
    }

    #[test]
    fn previous_in_shuffle_follows_history_and_refreshes_next() {
        let mut queue = shuffled_queue();
        queue.advance(TrackAdvance::Next);
        queue.preview();
        assert_eq!(queue.advance(TrackAdvance::Previous).unwrap().id, "a");
        let preview = queue.preview();
        assert_ne!(preview.next_track_id.as_deref(), Some("a"));
        assert_eq!(
            Some(queue.advance(TrackAdvance::Next).unwrap().id),
            preview.next_track_id
        );
    }

    #[test]
    fn deletion_preserves_other_entries_and_reserved_successor() {
        let mut q = PlaybackQueue::default();
        q.sync(tracks(&["a", "b", "c", "d"]), 0, vec![], true, false);
        q.next_index = Some(2);
        q.edit(QueueEdit::Append {
            tracks: tracks(&["x", "b", "y", "b", "z"]),
        });
        q.start_temporary();
        let old = ExpectedNext {
            current_id: "x".into(),
            next_id: "b".into(),
            entries: vec![2, 3, 4, 5],
        };
        assert!(q.matches_plan(&old));
        q.remove_deleted(&HashSet::from(["b", "x"]));
        assert!(!q.matches_plan(&old));
        assert!(q.matches_plan(&ExpectedNext {
            current_id: "a".into(),
            next_id: "y".into(),
            entries: vec![3, 5]
        }));
        q.remove_deleted(&HashSet::from(["y", "z"]));
        assert_eq!(q.preview().next_track_id.as_deref(), Some("c"));
        assert!(!q.index_by_id.contains_key("b"));
    }

    #[test]
    fn restore_duplicate_queue_and_consume_only_once() {
        for natural in [true, false] {
            let mut q = PlaybackQueue::default();
            q.sync(tracks(&["A", "B", "C"]), 0, vec![], false, false);
            let saved = edited_session(
                |edit| {
                    q.edit(edit);
                    q.preview()
                },
                tracks(&["X", "Y", "X"]),
            );
            let mut q = PlaybackQueue::default();
            let sync = |sequence| QueueSyncToken {
                selection: Some(0),
                extras: tracks(&["X", "Y"]),
                restore: Some(saved.clone()),
                ..sync_token("v1", sequence)
            };
            q.sync_update(
                Some(tracks(&["A", "B", "C"])),
                0,
                vec![],
                false,
                false,
                sync(1),
            )
            .unwrap();
            assert_eq!(q.current_track().unwrap().id, "A");
            for (i, id) in ["X", "Y", "B", "C"].into_iter().enumerate() {
                assert_eq!(q.preview().next_track_id.as_deref(), Some(id));
                match q.candidate(TrackAdvance::Next, natural) {
                    Candidate::Temporary(_) => q.start_temporary(),
                    Candidate::Regular => {
                        q.advance(TrackAdvance::Next);
                    }
                    _ => panic!(),
                }
                let preview = q
                    .sync_update(None, 0, vec![], false, false, sync(i as u64 + 2))
                    .unwrap();
                assert_eq!(preview.current_track_id.as_deref(), Some(id));
            }
            q.edit(QueueEdit::Append {
                tracks: tracks(&["X"]),
            });
            assert_eq!(q.pending[0].entry_id, 4);
        }
    }

    pub(super) fn edited_session(
        mut edit: impl FnMut(QueueEdit) -> PlaybackQueuePreview,
        items: Vec<PlaybackQueueTrack>,
    ) -> QueueRestore {
        edit(QueueEdit::Append { tracks: items });
        edit(QueueEdit::Move {
            id: 3,
            before: Some(1),
        });
        edit(QueueEdit::Remove { id: 1 });
        // 已移除的目标不能被误当成队尾。
        let preview = edit(QueueEdit::Move {
            id: 3,
            before: Some(1),
        });
        assert_eq!(preview.current_track_id.as_deref(), Some("A"));
        assert_eq!(preview.temporary[0].entry_id, 3);
        assert_eq!(preview.temporary[1].entry_id, 2);
        serde_json::from_value(serde_json::json!({
            "cursor": preview.cursor, "shuffleMode": preview.shuffle_mode,
            "temporary": preview.temporary.iter().map(|e| serde_json::json!({
                "entryId": e.entry_id, "trackId": e.track.id
            })).collect::<Vec<_>>(),
            "activeTemporaryId": preview.active_temporary_id
        }))
        .unwrap()
    }

    #[test]
    fn restore_active_temporary_with_shuffle_history_and_reserved_next() {
        let mut q = shuffled_queue();
        q.select_track(2);
        q.select_track(3);
        q.advance(TrackAdvance::Previous);
        q.edit(QueueEdit::Append {
            tracks: tracks(&["x"]),
        });
        q.start_temporary();
        let mut saved = QueueRestore {
            cursor: q.preview().cursor.unwrap(),
            shuffle_mode: true,
            active_temporary_id: Some("x".into()),
            temporary: vec![SavedEntry {
                entry_id: 7,
                track_id: "gone".into(),
            }],
        };
        let mut restored = shuffled_queue();
        let extra = HashMap::from([("x".into(), tracks(&["x"]).remove(0))]);
        restored.restore_session(saved.clone(), &extra);
        assert_eq!(restored.current_track().unwrap().id, "x");
        assert_eq!(restored.advance(TrackAdvance::Next).unwrap().id, "d");
        assert_eq!(restored.advance(TrackAdvance::Previous).unwrap().id, "c");
        assert_eq!(restored.advance(TrackAdvance::Previous).unwrap().id, "a");
        saved.cursor.history.truncate(2);
        saved.cursor.next_id = Some("b".into());
        restored.restore_session(saved, &extra);
        assert_eq!(restored.preview().next_track_id.as_deref(), Some("b"));
    }

    #[test]
    fn temporary_order_resume_shuffle_and_duplicate_ids() {
        for shuffle in [false, true] {
            for natural in [false, true] {
                let mut q = PlaybackQueue::default();
                let token = |n| QueueSyncToken {
                    selection: Some(1),
                    scope: Some("p".into()),
                    ..sync_token("v1", n)
                };
                let preview = q
                    .sync_update(
                        Some(tracks(&["a", "b", "c"])),
                        0,
                        vec![],
                        shuffle,
                        false,
                        token(1),
                    )
                    .unwrap();
                let reserved = preview.next_track_id.unwrap();
                q.edit(QueueEdit::Append {
                    tracks: tracks(&["x", "y", "y"]),
                });
                q.edit(QueueEdit::Prepend {
                    tracks: tracks(&["z"]),
                });
                let pending = q.preview().temporary;
                assert_ne!(pending[2].entry_id, pending[3].entry_id);
                q.edit(QueueEdit::Remove {
                    id: pending[2].entry_id,
                });
                assert_eq!(q.pending.back().unwrap().entry_id, pending[3].entry_id);
                for (i, expected) in ["z", "x", "y"].iter().enumerate() {
                    assert_eq!(q.preview().next_track_id.as_deref(), Some(*expected));
                    let Candidate::Temporary(entry) = q.candidate(TrackAdvance::Next, natural)
                    else {
                        panic!()
                    };
                    assert_eq!(&entry.track.id, expected);
                    assert_eq!(q.pending.len(), 3 - i);
                    q.start_temporary();
                    let preview = q
                        .sync_update(
                            Some(tracks(&["a", "b", "c"])),
                            0,
                            vec![expected.to_string()],
                            shuffle,
                            false,
                            token(i as u64 + 2),
                        )
                        .unwrap();
                    assert_eq!(preview.current_track_id.as_deref(), Some(*expected));
                }
                assert_eq!(q.preview().next_track_id.as_ref(), Some(&reserved));
                assert_eq!(q.advance(TrackAdvance::Next).unwrap().id, reserved);
                if !shuffle {
                    assert_eq!(reserved, "b");
                    assert_eq!(q.advance(TrackAdvance::Next).unwrap().id, "c");
                }
            }
        }
    }

    #[test]
    fn loop_only_overrides_natural_advance_and_scope_change_clears_entries() {
        let mut q = PlaybackQueue::default();
        q.sync_update(
            Some(tracks(&["a", "b"])),
            0,
            vec![],
            false,
            true,
            sync_token("v1", 1),
        )
        .unwrap();
        q.edit(QueueEdit::Append {
            tracks: tracks(&["x", "y"]),
        });
        assert!(
            matches!(q.candidate(TrackAdvance::Next, true), Candidate::Repeat(t) if t.id == "a")
        );
        assert!(
            matches!(q.candidate(TrackAdvance::Next, false), Candidate::Temporary(e) if e.track.id == "x")
        );
        let changed = QueueSyncToken {
            scope: Some("second".into()),
            ..sync_token("v1", 2)
        };
        q.sync_update(None, 0, vec![], false, false, changed)
            .unwrap();
        assert!(q.pending.is_empty());
    }

    #[test]
    fn end_timer_beats_loop_and_interruption_and_ignores_stale_end() {
        let state = AppState::new();
        state.sync_playback_queue(tracks(&["a", "b"]), 0, vec![], false, true);
        state.edit_queue(QueueEdit::Append {
            tracks: tracks(&["x"]),
        });
        *state.player_state.write() = PlayerState::Playing;
        *state.playback_control.lock() = true;
        state.set_sleep(None, true).unwrap();
        let rx = state.event_bus.subscribe();
        state.handle_playback_ended("a", 99).unwrap();
        assert!(state.preview().sleep.is_some());
        state.handle_playback_ended("a", 0).unwrap();
        state.handle_playback_ended("a", 0).unwrap();
        assert_eq!(
            rx.try_iter()
                .filter(|e| matches!(e, PlayerEvent::PlaybackStopped))
                .count(),
            1
        );
        assert_eq!(*state.player_state.read(), PlayerState::Stopped);
        assert!(state.preview().sleep.is_none());
        assert_eq!(state.preview().next_track_id.as_deref(), Some("x"));
    }

    #[test]
    fn timer_replaces_cancels_and_expires_even_paused() {
        let state = AppState::new();
        state.sync_playback_queue(tracks(&["a", "b"]), 0, vec![], false, false);
        *state.player_state.write() = PlayerState::Paused;
        state.set_sleep(None, true).unwrap();
        assert!(state.sleep_due(Some("a")));
        state.set_sleep(Some(60), false).unwrap();
        assert!(!state.sleep_due(Some("a")));
        assert!(state
            .playback_queue
            .read()
            .sleep
            .as_ref()
            .unwrap()
            .due(sleep::now_ms() + 3_600_000, None));
        assert!(state.set_sleep(None, false).unwrap().sleep.is_none());
        state.playback_queue.write().sleep = Some(Sleep::Deadline(0));
        state.advance_track(TrackAdvance::Next).unwrap();
        assert_eq!(state.current_queue_track().unwrap().id, "a");
        assert!(state.preview().sleep.is_none());
        assert_eq!(*state.player_state.read(), PlayerState::Stopped);
    }

    #[test]
    fn missing_temporary_is_skipped_once_with_reason() {
        let state = AppState::new();
        state.sync_playback_queue(tracks(&["a"]), 0, vec![], false, false);
        state.edit_queue(QueueEdit::Append {
            tracks: tracks(&["missing"]),
        });
        *state.player_state.write() = PlayerState::Playing;
        *state.playback_control.lock() = true;
        let rx = state.event_bus.subscribe();
        state.handle_playback_ended("a", 0).unwrap();
        assert!(state.preview().temporary.is_empty());
        assert!(rx.try_iter().any(|event| matches!(event, PlayerEvent::PlaybackPlanChanged {message: Some(m)} if m.contains("已跳过"))));
    }

    #[test]
    fn empty_and_single_track_queues_have_valid_previews() {
        let mut queue = PlaybackQueue::default();
        assert!(queue.preview().next_track_id.is_none());
        assert!(queue.advance(TrackAdvance::Next).is_none());
        queue.sync(tracks(&["only"]), 99, vec![], true, false);
        assert_eq!(queue.preview().next_track_id.as_deref(), Some("only"));
        assert_eq!(queue.advance(TrackAdvance::Next).unwrap().id, "only");
        queue.sync(vec![], 0, vec![], true, false);
        assert!(queue.preview().next_track_id.is_none());
    }
}
