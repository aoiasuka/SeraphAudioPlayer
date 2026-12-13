mod gapless;
mod output;
use gapless::*;
pub use gapless::{GaplessQueue, QueueChange};
mod render;
use output::*;
pub(crate) use render::*;

use crate::{
    backend::{BackendError, Result},
    device::{resolve_output_device, ResolvedOutputDevice},
    replay_gain::{AppliedGain, ReplayGainMode, ReplayGainTags},
    spectrum::SpectrumTap,
};
use cpal::{
    traits::{DeviceTrait, HostTrait, StreamTrait},
    BufferSize, SampleFormat, Stream, StreamConfig,
};
use parking_lot::Mutex;
use rtrb::{Consumer, Producer, RingBuffer};
use seraph_core::{event::OutputStats, EventBus, PlayerEvent};
use seraph_decoder::{is_dsd_file, open_decoder, Decoder, StreamInfo};
use seraph_dsp::{DspProcessor, DspSettings, StatefulSincResampler};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
        mpsc::{self, Sender},
        Arc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use tracing::{debug, warn};

const TARGET_BUFFER_SECONDS: usize = 3;
/// L-4（2026-08-16 审查）：极端合法参数（>192 kHz 或 >2ch）时预读秒数折减到 1s。
/// 768 kHz × 32ch × 3s ≈ 590 MB 的一次性分配，对「头部几 KB 的合法区间恶意文件」
/// 是内存压力型 DoS（分配发生在建流之前，设备不支持也已经付出代价）；
/// 常规立体声 ≤192 kHz 完全不受影响，1s @ 极端参数仍有充足预读余量。
const EXTREME_FORMAT_BUFFER_SECONDS: usize = 1;
const EXTREME_FORMAT_RATE_LIMIT: u32 = 192_000;
const EXTREME_FORMAT_CHANNEL_LIMIT: usize = 2;
/// 环形缓冲样本数硬上限,见 `PlaybackShared::new` 注释(R-01 纵深防线)。
/// 与上面的折减规则联动：极端参数只允许 1s ⇒ 24.58M 样本 × 8 字节 ≈ 196 MB。
const MAX_RING_BUFFER_SAMPLES: usize = 768_000 * 32 * EXTREME_FORMAT_BUFFER_SECONDS;

/// 输出流对应的环形缓冲预读秒数（L-4 折减规则的单一实现）。
fn ring_buffer_seconds(output_rate: u32, output_channels: usize) -> usize {
    if output_rate > EXTREME_FORMAT_RATE_LIMIT || output_channels > EXTREME_FORMAT_CHANNEL_LIMIT {
        EXTREME_FORMAT_BUFFER_SECONDS
    } else {
        TARGET_BUFFER_SECONDS
    }
}
const QUEUE_SLEEP: Duration = Duration::from_millis(5);
const PROGRESS_INTERVAL: Duration = Duration::from_millis(250);
const DEFAULT_EXCLUSIVE_PERIOD_FRAMES: u32 = 512;
/// v0.5.1：独占模式设备缓冲深度下限（100ms，100ns 单位）。16×period 在高采样率
/// 下只有 ~23ms（512 帧 @352.8k），睡眠抖动即可击穿产生 underrun。
pub(crate) const MIN_EXCLUSIVE_BUFFER_HNS: i64 = 1_000_000;
/// F-1：增益斜坡时长，暂停/恢复/seek/音量变化在 ~5ms 内平滑过渡，消除爆音。
const GAIN_RAMP_SECONDS: f32 = 0.005;
/// F-2：can_resume 路径中，请求位置与内部精确位置之差小于该阈值时跳过 seek。
const RESUME_SEEK_THRESHOLD_SECONDS: f64 = 1.0;
/// F-3：seek 上界钳制时距曲尾保留的余量（秒）。
const SEEK_END_MARGIN_SECONDS: f64 = 0.1;
/// 审2-5：stop/切歌前留给渲染端执行 ramp-out 的宽限（5ms 斜坡 + 共享模式 ~10ms 回调周期 + 余量）。
const STOP_RAMP_GRACE: Duration = Duration::from_millis(30);
/// 审2-5：独占模式退出前等待设备缓冲排空的上限（缓冲总深约 185ms，超时兜底防挂）。
const EXCLUSIVE_DRAIN_TIMEOUT: Duration = Duration::from_millis(300);
/// M-1：引擎命令回执的最大等待时长。正常操作（含独占初始化 8s 内部超时）远小于此，
/// 超时即判定引擎线程挂死，返回错误而非无限阻塞调用线程。
const ENGINE_REPLY_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone)]
pub struct PlaybackController {
    tx: Sender<PlaybackRequest>,
    gapless: Arc<Gapless>,
    /// 频谱可视化 tap（渲染线程写、IPC 层读），跨引擎线程共享
    spectrum: Arc<SpectrumTap>,
    /// DSP 链配置（EQ + crossfeed），跨曲目常驻，解码线程按版本号热更新
    dsp: Arc<DspControl>,
}

/// DSP 链的共享配置槽。
///
/// 上层（IPC）写 settings 并递增 version；解码线程每包检查 version，
/// 变化时才克隆一份 settings 重建系数（保留滤波器状态，实现无缝热更新）。
/// 用 Mutex 而非无锁——写极低频（用户拖动 slider），解码线程只在版本变化时取锁。
pub struct DspControl {
    settings: Mutex<DspSettings>,
    version: AtomicU64,
}

impl DspControl {
    fn new() -> Self {
        Self {
            settings: Mutex::new(DspSettings::default()),
            version: AtomicU64::new(0),
        }
    }

    /// 上层下发新配置：替换 settings 并递增版本号，通知解码线程重建。
    pub fn set(&self, settings: DspSettings) {
        *self.settings.lock() = settings;
        self.version.fetch_add(1, Ordering::AcqRel);
    }

    fn version(&self) -> u64 {
        self.version.load(Ordering::Acquire)
    }

    fn snapshot(&self) -> DspSettings {
        self.settings.lock().clone()
    }
}

struct PlaybackRequest {
    command: PlaybackCommand,
    reply: Sender<Result<()>>,
}

enum PlaybackCommand {
    StartNew(PathBuf, String, Box<dyn Fn() -> bool + Send>),
    PlayFile {
        path: PathBuf,
        track_id: String,
        /// F-16：`None` = 续播（不改变位置）；`Some(s)` = 指定位置播放（含 `Some(0.0)` 从头播）。
        start_seconds: Option<f64>,
        fallback_seconds: f64,
    },
    Resume,
    Pause,
    Stop,
    Seek(f64),
    SetOutputDevice(String),
    SetDriver(String),
    SetVolume(f32),
    /// 仅测试：模拟命令处理中的 panic（REL-01 回归闸）
    #[cfg(test)]
    PanicForTest,
    #[cfg(test)]
    AssertVolumeForTest(f32),
}

impl PlaybackController {
    pub fn new(event_bus: EventBus) -> Self {
        Self::with_queue(event_bus, None)
    }

    pub fn with_queue(event_bus: EventBus, queue: Option<Arc<dyn GaplessQueue>>) -> Self {
        let (tx, rx) = mpsc::channel::<PlaybackRequest>();
        let spectrum = SpectrumTap::new();
        let dsp = Arc::new(DspControl::new());
        let engine_spectrum = spectrum.clone();
        let engine_dsp = dsp.clone();
        let gapless = Arc::new(Gapless::new(queue));
        let engine_gapless = gapless.clone();
        let spawned = thread::Builder::new()
            .name("seraph-engine".into())
            .spawn(move || {
                let new_engine = || {
                    let mut engine = PlaybackEngine::with_spectrum_tap(
                        event_bus.clone(),
                        engine_spectrum.clone(),
                        engine_dsp.clone(),
                    );
                    engine.gapless = engine_gapless.clone();
                    engine
                };
                let mut engine = new_engine();
                while let Ok(request) = rx.recv() {
                    // REL-01：审2-2 只给 play_file 的打开段兜了 catch_unwind；seek / 切驱动 /
                    // 建流 / 独占初始化任何一处 panic 都会让本线程 unwind 死亡，此后所有命令
                    // 返回 "audio thread is not available"，只能重启。整个分发包一层，
                    // panic 后重建会话，但保留本条命令之前确认过的设备、驱动和音量。
                    // 系统媒体键可以绕过前端直接起播，不能依赖下一次 UI 操作重新下发配置。
                    let volume = engine.volume;
                    let driver = engine.driver;
                    let selected_device_id = engine.selected_device_id.clone();
                    let command = request.command;
                    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        dispatch_command(&mut engine, command)
                    }))
                    .unwrap_or_else(|payload| {
                        let reason = panic_message(payload.as_ref());
                        tracing::error!("audio engine command panicked: {reason}");
                        let mut restored = new_engine();
                        restored.volume = volume;
                        restored.driver = driver;
                        restored.selected_device_id = selected_device_id;
                        let broken = std::mem::replace(&mut engine, restored);
                        // 旧引擎的 Drop 会停会话、join 工作线程，同样可能 panic
                        let _ =
                            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| drop(broken)));
                        Err(BackendError::Internal(format!(
                            "audio engine panicked and was reset: {reason}"
                        )))
                    });

                    if let Err(err) = &result {
                        publish_command_failure(&event_bus, &engine, err);
                    }

                    let _ = request.reply.send(result);
                }
            });
        if let Err(err) = spawned {
            // 起不了线程时 tx 的接收端随闭包一起丢弃，之后每条命令都会得到明确的错误
            tracing::error!("failed to spawn audio engine thread: {err}");
        }

        Self {
            tx,
            spectrum,
            dsp,
            gapless,
        }
    }

    /// 解码会话的代次。暂停、恢复、跳转不换代，重新打开同一文件也要换代。
    pub fn session_id(&self) -> u64 {
        self.gapless.session_id.load(Ordering::Acquire)
    }

    /// 先结算已经输出的首帧，再撤销尚未输出的预读。必须先于队列写锁获取。
    pub fn queue_change(&self) -> QueueChange {
        self.gapless.suspend()
    }

    /// 排队切歌总是新会话。在慢速打开期间仍允许上层撤销，避免到期后出声。
    pub fn start_new(
        &self,
        path: PathBuf,
        track_id: String,
        cancelled: impl Fn() -> bool + Send + 'static,
    ) -> Result<()> {
        self.send(PlaybackCommand::StartNew(
            path,
            track_id,
            Box::new(cancelled),
        ))
    }

    /// 频谱可视化 tap：上层（Tauri IPC）定期 drain 后喂给 FFT。
    pub fn spectrum_tap(&self) -> Arc<SpectrumTap> {
        self.spectrum.clone()
    }

    /// 下发 DSP 链配置（EQ + crossfeed）。立即生效于正在播放的曲目（解码线程热更新）。
    pub fn set_dsp_settings(&self, settings: DspSettings) {
        self.dsp.set(settings);
    }

    pub fn set_replay_gain(&self, mode: ReplayGainMode) {
        // 撤销仍在等待首帧的预读，避免预读和后续解码采用不同模式。
        let _change = self.queue_change();
        self.gapless.set_mode(mode);
    }

    pub fn applied_gain(&self, track_id: &str) -> Option<AppliedGain> {
        self.gapless.applied_gain(track_id)
    }

    pub fn play_file(&self, path: PathBuf, track_id: String, start_seconds: f64) -> Result<()> {
        self.play_file_at(path, track_id, Some(start_seconds))
    }

    /// F-16：显式区分「续播」（`None`）与「从指定位置播放」（`Some`，含 `Some(0.0)` 从头播）。
    pub fn play_file_at(
        &self,
        path: PathBuf,
        track_id: String,
        start_seconds: Option<f64>,
    ) -> Result<()> {
        self.send(PlaybackCommand::PlayFile {
            path,
            track_id,
            start_seconds,
            fallback_seconds: 0.0,
        })
    }

    /// 系统播放入口只在新会话采用恢复值，暂停会话继续使用引擎精确时钟。
    pub fn resume_or_open_file(
        &self,
        path: PathBuf,
        track_id: String,
        fallback_seconds: f64,
    ) -> Result<()> {
        self.send(PlaybackCommand::PlayFile {
            path,
            track_id,
            start_seconds: None,
            fallback_seconds,
        })
    }

    pub fn resume(&self) -> Result<()> {
        self.send(PlaybackCommand::Resume)
    }

    pub fn pause(&self) -> Result<()> {
        self.send(PlaybackCommand::Pause)
    }

    pub fn stop(&self) -> Result<()> {
        self.send(PlaybackCommand::Stop)
    }

    pub fn seek(&self, seconds: f64) -> Result<()> {
        self.send(PlaybackCommand::Seek(seconds))
    }

    pub fn set_volume(&self, volume: f32) -> Result<()> {
        self.send(PlaybackCommand::SetVolume(volume))
    }

    pub fn set_output_device(&self, device_id: String) -> Result<()> {
        self.send(PlaybackCommand::SetOutputDevice(device_id))
    }

    pub fn set_driver(&self, driver: String) -> Result<()> {
        self.send(PlaybackCommand::SetDriver(driver))
    }

    fn send(&self, command: PlaybackCommand) -> Result<()> {
        let _change =
            (!matches!(command, PlaybackCommand::SetVolume(_))).then(|| self.queue_change());
        let (reply, rx) = mpsc::channel();
        self.tx
            .send(PlaybackRequest { command, reply })
            .map_err(|_| BackendError::Internal("audio thread is not available".into()))?;
        // M-1：有界等待引擎回执。正常操作（含 WASAPI 独占初始化的 8s 内部超时、
        // 打开慢速磁盘文件）远快于此；超时说明引擎线程真的挂死（解码 hang / 驱动死锁），
        // 返回错误而非无限等待，避免调用方（尤其经 spawn_blocking 的 IPC 命令）永久阻塞。
        match rx.recv_timeout(ENGINE_REPLY_TIMEOUT) {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => Err(BackendError::Internal(
                "audio engine did not respond in time".into(),
            )),
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(BackendError::Internal(
                "audio thread did not return a result".into(),
            )),
        }
    }
}

/// 命令失败的统一上报（AUD-01）：`Error` 总是发；`PlaybackStopped` 只在会话确实不在播放时发。
///
/// 此前任何返回 `Err` 的命令都会补发 `PlaybackStopped`。但有些命令失败时播放并没有停：
/// 切换输出设备失败后引擎已回滚到旧设备继续出声、设备 ID 校验失败根本没动会话——
/// 这时再发「已停止」，事件桥把状态置为 Stopped、界面显示暂停态、曲终也不再自动切下一首，
/// 而声音其实还在。
fn publish_command_failure(event_bus: &EventBus, engine: &PlaybackEngine, err: &BackendError) {
    if matches!(err, BackendError::TransitionCancelled) {
        return;
    }
    event_bus.publish(PlayerEvent::Error {
        message: err.to_string(),
    });
    if !engine.has_live_session() {
        event_bus.publish(PlayerEvent::PlaybackStopped);
    }
}

fn dispatch_command(engine: &mut PlaybackEngine, command: PlaybackCommand) -> Result<()> {
    match command {
        PlaybackCommand::StartNew(path, track_id, cancelled) => {
            engine.play_file_with_fallback(path, track_id, Some(0.0), 0.0, Some(&cancelled))
        }
        PlaybackCommand::PlayFile {
            path,
            track_id,
            start_seconds,
            fallback_seconds,
        } => engine.play_file_with_fallback(path, track_id, start_seconds, fallback_seconds, None),
        PlaybackCommand::Resume => engine.resume(),
        PlaybackCommand::Pause => engine.pause(),
        PlaybackCommand::Stop => engine.stop(),
        PlaybackCommand::Seek(seconds) => engine.seek(seconds),
        PlaybackCommand::SetOutputDevice(device_id) => engine.set_output_device(device_id),
        PlaybackCommand::SetDriver(driver) => engine.set_driver(driver),
        PlaybackCommand::SetVolume(volume) => engine.set_volume(volume),
        #[cfg(test)]
        PlaybackCommand::PanicForTest => {
            engine.volume = 1.0;
            panic!("simulated engine panic");
        }
        #[cfg(test)]
        PlaybackCommand::AssertVolumeForTest(expected) => {
            assert_eq!(engine.volume, expected);
            Ok(())
        }
    }
}

/// panic 载荷转成可读文本（`panic!` 的字面量是 `&str`，格式化的是 `String`）。
fn panic_message(payload: &(dyn std::any::Any + Send)) -> String {
    payload
        .downcast_ref::<&str>()
        .map(|message| (*message).to_string())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "unknown panic".into())
}

pub struct PlaybackEngine {
    gapless: Arc<Gapless>,
    event_bus: EventBus,
    session: Option<PlaybackSession>,
    volume: f32,
    selected_device_id: Option<String>,
    /// DEV-01：切换设备这条命令里刚枚举到的设备。随后重建会话时直接用它，不再枚举一遍；
    /// 只在 `set_output_device` 执行期间有值，命令结束即清掉，不会被别的命令拿去用。
    device_hint: Option<ResolvedOutputDevice>,
    driver: OutputDriver,
    /// 频谱 tap：跨 session 常驻，渲染循环写、Controller 暴露给上层读
    spectrum: Arc<SpectrumTap>,
    /// DSP 链配置：跨 session 常驻，解码线程按版本热更新
    dsp: Arc<DspControl>,
}

struct PlaybackSession {
    active: Arc<Mutex<Playing>>,
    shared: Arc<PlaybackShared>,
    decode_worker: Option<JoinHandle<()>>,
    render_worker: Option<JoinHandle<Result<()>>>,
    _stream: Option<Stream>,
}

/// 审2-4：seek 请求携带发起时的播放位置。decoder.seek 失败时，
/// 解码线程用 prev_frames 把 frame_position 回滚到 seek 前的位置，
/// 避免进度停在从未到达的目标点、与实际声音持续错位。
#[derive(Debug, Clone, Copy)]
struct SeekRequest {
    seconds: f64,
    prev_frames: u64,
}

struct PlaybackShared {
    // 仅输出线程能把已预读的票号改为 CROSSED；控制线程可原子撤销。
    ticket: AtomicU32,
    boundary_position: AtomicU64,
    underruns: AtomicU64,
    missing_frames: AtomicU64,
    over_peak_frames: AtomicU64,
    // 共享模式下末次回调的长度。独占模式由 WASAPI 渲染线程自行排空。
    shared_callback_frames: AtomicU64,
    output_starved: AtomicBool,
    reported_buffering: AtomicBool,
    decode_complete: AtomicBool,
    seek_request: Mutex<Option<SeekRequest>>,
    paused: AtomicBool,
    stopped: AtomicBool,
    frame_position: AtomicU64,
    volume_bits: AtomicU32,
    buffer_generation: AtomicU32,
    /// 输出延迟（秒，f64 bits）：`frame_position` 按送入设备缓冲的帧数累加，比可听音频
    /// 领先「设备缓冲里尚未播出的量」。共享模式由 cpal 回调的时间戳给出，独占模式由
    /// 渲染循环按缓冲填充量算出；`Progress` 事件携带它，歌词定位据此回拨。
    output_latency_bits: AtomicU64,
    output_rate: u32,
    output_channels: usize,
    max_buffer_samples: usize,
    /// 频谱可视化 tap：渲染循环把最终输出样本旁路一份（实时安全，见 spectrum.rs）
    spectrum: Arc<SpectrumTap>,
}

/// [`PlaybackEngine::open_output`] 的产物：一条已经启动的输出通路。
struct OpenedOutput {
    shared: Arc<PlaybackShared>,
    producer: Producer<QueuedSample>,
    stream: Option<Stream>,
    render_worker: Option<JoinHandle<Result<()>>>,
    output_format: PlayerEvent,
    output_rate: u32,
    output_channels: usize,
}

/// 独占模式起播失败时是否值得退回共享模式重试；值得则返回失败原因。
/// 只认「独占不可用」这一类（格式不被支持、设备被占用、初始化超时），
/// 设备丢失、文件损坏之类换个模式也没用。
fn exclusive_fallback_reason(driver: OutputDriver, err: &BackendError) -> Option<&str> {
    match err {
        BackendError::ExclusiveModeUnavailable(reason)
            if driver == OutputDriver::WasapiExclusive =>
        {
            Some(reason.as_str())
        }
        _ => None,
    }
}

#[derive(Clone, Copy)]
struct QueuedSample {
    // L-4: generation 用 u32 而非 u64，配合 f32 value 后单样本 8 字节（vs 16 字节）。
    // 768kHz×2ch×3s 缓冲下，内存占用从 ~72MB 降到 ~36MB；普通 192kHz×2×3s 从 ~18MB → ~9MB。
    // 高位区分预读票号，低 31 位用于 seek 代次或队列版本。
    generation: u32,
    value: f32,
}

struct DecodeWorkerInput {
    active: Arc<Mutex<Playing>>,
    gapless: Arc<Gapless>,
    decoder: Box<dyn Decoder>,
    shared: Arc<PlaybackShared>,
    producer: Producer<QueuedSample>,
    event_bus: EventBus,
    start_seconds: f64,
    /// DSP 链共享配置 + 当前曲目是否为 DSD（决定 applyToDsd 开关是否放行）
    dsp: Arc<DspControl>,
    is_dsd: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OutputDriver {
    Shared,
    WasapiExclusive,
    Asio,
}

impl OutputDriver {
    fn from_frontend_value(value: &str) -> Result<Self> {
        match value {
            "wasapi" => Ok(Self::WasapiExclusive),
            "direct" => Ok(Self::Shared),
            "asio" => Ok(Self::Asio),
            other => Err(BackendError::UnsupportedFormat(format!(
                "unknown output driver: {other}"
            ))),
        }
    }
}

impl PlaybackEngine {
    pub fn new(event_bus: EventBus) -> Self {
        Self::with_spectrum_tap(event_bus, SpectrumTap::new(), Arc::new(DspControl::new()))
    }

    pub fn with_spectrum_tap(
        event_bus: EventBus,
        spectrum: Arc<SpectrumTap>,
        dsp: Arc<DspControl>,
    ) -> Self {
        Self {
            event_bus,
            gapless: Arc::new(Gapless::new(None)),
            session: None,
            // 前端恢复设置之前保持静音，系统媒体键也不能绕过启动音量同步。
            volume: 0.0,
            selected_device_id: None,
            device_hint: None,
            driver: OutputDriver::WasapiExclusive,
            spectrum,
            dsp,
        }
    }

    /// 是否有一个仍在工作的会话（播放中或暂停中，尚未宣告结束）。
    fn has_live_session(&self) -> bool {
        self.session
            .as_ref()
            .is_some_and(|session| !session.shared.stopped.load(Ordering::Acquire))
    }

    pub fn play_file(
        &mut self,
        path: PathBuf,
        track_id: String,
        start_seconds: Option<f64>,
    ) -> Result<()> {
        self.play_file_with_fallback(path, track_id, start_seconds, 0.0, None)
    }

    fn play_file_with_fallback(
        &mut self,
        path: PathBuf,
        track_id: String,
        start_seconds: Option<f64>,
        fallback_seconds: f64,
        transition_cancelled: Option<&dyn Fn() -> bool>,
    ) -> Result<()> {
        // F-19-1：ASIO 未实现，检查放在最前——避免先 stop 掉当前曲目再报 NotImplemented。
        if self.driver == OutputDriver::Asio {
            return Err(BackendError::NotImplemented);
        }

        // 同一首歌「无缝」复用 session 的优化路径：
        // 仅当 worker 仍存活、track 未结束时才走 resume；否则一律重建 session，
        // 避免 H-3 描述的「UI 显示在播但 worker 已退出」假象。
        let can_resume = transition_cancelled.is_none()
            && self.session.as_ref().is_some_and(|session| {
                let active = session.active.lock();
                active.path == path
                    && active.track_id == track_id
                    && !session.shared.stopped.load(Ordering::Acquire)
                    && session
                        .decode_worker
                        .as_ref()
                        .is_some_and(|worker| !worker.is_finished())
            });
        if can_resume {
            // F-16：None = 续播，不动位置；Some(s) = 指定位置（含 0.0 从头播）。
            // F-2：请求位置与内部精确位置足够接近时跳过 seek，
            // 避免暂停→恢复因前端 250ms 粒度快照回跳并丢弃整个 3 秒缓冲。
            // 审2-12：Some(0.0) 是「从头播」的显式意图（前端点击曲目恒传 0），
            // 不参与就近豁免——否则开播 1 秒内重复点播同曲会被静默忽略。
            let mut pending_seek = None;
            if let Some(seconds) = start_seconds {
                let session = self.session.as_ref().expect("can_resume implies session");
                let seconds =
                    clamp_seek_seconds(seconds, session.active.lock().info.duration_seconds);
                let current = session.shared.progress_seconds();
                if seconds == 0.0 || (seconds - current).abs() >= RESUME_SEEK_THRESHOLD_SECONDS {
                    pending_seek = Some(seconds);
                }
            }
            if let Some(seconds) = pending_seek {
                self.seek(seconds)?;
            }
            self.resume()?;
            // 审2-9：can_resume 判定与 worker 自然收尾之间存在竞态窗口——
            // resume 后复查 stopped，若 worker 恰好已收尾（Ended 已发），
            // 落回下方完整重建路径，避免「UI 显示播放中但无声且不再有事件」的假死。
            let still_active = self
                .session
                .as_ref()
                .is_some_and(|session| !session.shared.stopped.load(Ordering::Acquire));
            if still_active {
                return Ok(());
            }
        }

        // 先停旧 session，再 open 解码器：
        // 即使 open 失败也保证旧的播放真的停了（否则前端 UI 已切歌但实际仍在播旧曲）。
        // F-6：失败分支不再手工 publish Error/PlaybackStopped，统一交给 controller 循环，
        // 避免同一失败被双重上报。
        self.stop_session();

        // 审2-2：open/probe 处理的是最不可信的文件头，解码栈对畸形文件可能 panic
        // （与 F-5 保护解码 worker 同理）。此处运行在引擎命令线程上——不兜底的话
        // 线程 unwind 死亡后所有播放命令永久失效（"audio thread is not available"），
        // 只能重启应用。
        let opened = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let decoder = open_decoder(&path)
                .map_err(|err| BackendError::UnsupportedFormat(err.to_string()))?;
            let info = decoder.info().cloned().ok_or_else(|| {
                BackendError::Internal("decoder opened without stream info".into())
            })?;
            Ok::<_, BackendError>((decoder, info))
        }))
        .unwrap_or_else(|_| {
            Err(BackendError::UnsupportedFormat(
                "decoder panicked while probing file".into(),
            ))
        });
        if transition_cancelled.is_some_and(|cancel| cancel()) {
            return Err(BackendError::TransitionCancelled);
        }
        let (decoder, info) = opened?;
        let duration_seconds = info.duration_seconds;
        // F-3：起播位置钳制到 [0, duration-0.1]，避免 seek 到曲尾之后导致解码失败/瞬间跳曲。
        let start_seconds =
            clamp_seek_seconds(start_seconds.unwrap_or(fallback_seconds), duration_seconds);

        // AUD-04：独占模式起不来（设备不支持源文件的声道数 / 采样率，或被别的程序独占）时，
        // 这一首自动退回共享模式——共享模式有声道重映射和重采样，基本都能放。
        // 用户选的驱动不变，下一首照旧先试独占；界面的输出格式卡片会显示实际走的模式。
        let mut driver = self.driver;
        let opened = match self.open_output(driver, &info, &track_id, start_seconds) {
            Err(err) if exclusive_fallback_reason(driver, &err).is_some() => {
                warn!("{err}; falling back to shared mode for this track");
                driver = OutputDriver::Shared;
                // 共享模式也起不来时，报最初的独占错误（那才是用户设置对应的原因）
                self.open_output(driver, &info, &track_id, start_seconds)
                    .map_err(|_| err)?
            }
            other => other?,
        };
        let OpenedOutput {
            shared,
            producer,
            stream,
            render_worker,
            output_format,
            output_rate,
            output_channels,
        } = opened;

        // 流已建立但生产端尚未写入任何样本，这是提交前最后的取消点。
        if transition_cancelled.is_some_and(|cancel| cancel()) {
            shared.stopped.store(true, Ordering::Release);
            if let Some(render) = render_worker {
                join_worker_bounded(render, "render");
            }
            return Err(BackendError::TransitionCancelled);
        }
        let active = Arc::new(Mutex::new(Playing {
            session_id: self.gapless.session_id.fetch_add(1, Ordering::AcqRel) + 1,
            path: path.clone(),
            track_id: track_id.clone(),
            info,
            output_format: output_format.clone(),
        }));
        let worker = match spawn_decode_worker(DecodeWorkerInput {
            active: active.clone(),
            gapless: self.gapless.clone(),
            decoder,
            shared: shared.clone(),
            producer,
            event_bus: self.event_bus.clone(),
            start_seconds,
            dsp: self.dsp.clone(),
            is_dsd: is_dsd_file(&path),
        }) {
            Ok(worker) => worker,
            Err(err) => {
                // 解码线程没起来：让已经启动的渲染线程退出，不留下一个空转的输出流
                shared.stopped.store(true, Ordering::Release);
                if let Some(render) = render_worker {
                    join_worker_bounded(render, "render");
                }
                return Err(err);
            }
        };

        debug!(
            "started playback: {} @ {} Hz / {} ch / {:?}",
            path.display(),
            output_rate,
            output_channels,
            driver
        );
        self.session = Some(PlaybackSession {
            active,
            shared,
            decode_worker: Some(worker),
            render_worker,
            _stream: stream,
        });
        self.event_bus.publish(PlayerEvent::TrackChanged {
            track_id: track_id.clone(),
        });
        self.event_bus.publish(PlayerEvent::PlaybackStarted {
            track_id: track_id.clone(),
        });
        // 排在 PlaybackStarted 之后：前端按曲目身份核对，先有曲目再有它的输出格式。
        self.event_bus.publish(output_format);
        Ok(())
    }

    /// 按指定驱动打开输出：选格式、建共享状态与环形缓冲、启动输出流或独占渲染线程。
    fn open_output(
        &self,
        driver: OutputDriver,
        info: &StreamInfo,
        track_id: &str,
        start_seconds: f64,
    ) -> Result<OpenedOutput> {
        // DEV-01：设备与端点 ID 一次取齐，下面的独占渲染线程直接用这个端点 ID
        let (device, endpoint_id) = self.selected_output()?;
        let (sample_format, config) = select_output_config(&device, info, driver)?;
        let exclusive_pref = (driver == OutputDriver::WasapiExclusive).then(|| {
            if info.bit_depth.0 == 16 && self.gapless.mode() != ReplayGainMode::Off {
                ExclusiveBitPreference::Prefer24BitWith16Fallback
            } else {
                exclusive_bit_preference(info, self.volume, &self.dsp.snapshot(), &config)
            }
        });
        let output_rate = config.sample_rate;
        let output_channels = usize::from(config.channels).max(1);
        let mut output_format = output_format_event(
            track_id,
            driver,
            sample_format,
            output_rate,
            output_channels,
            info,
        );
        let shared = Arc::new(PlaybackShared::new(
            output_rate,
            output_channels,
            self.volume,
            self.spectrum.clone(),
        ));
        let (producer, consumer) = RingBuffer::new(shared.max_buffer_samples);
        shared.frame_position.store(
            seconds_to_frames(start_seconds, output_rate),
            Ordering::Relaxed,
        );

        let (stream, render_worker) = match driver {
            OutputDriver::WasapiExclusive => {
                let preference =
                    exclusive_pref.unwrap_or(ExclusiveBitPreference::Require24BitOrHigher);
                let (worker, pcm_format) = spawn_wasapi_exclusive_render_worker(
                    endpoint_id,
                    config.clone(),
                    preference,
                    shared.clone(),
                    consumer,
                    self.event_bus.clone(),
                )?;
                // 渲染线程协商（含 Initialize）后才确定最终容器；报告设备实际接受的位深。
                if let PlayerEvent::OutputFormat { output_bits, .. } = &mut output_format {
                    *output_bits = pcm_format.valid_bits() as u16;
                }
                (None, Some(worker))
            }
            OutputDriver::Shared => {
                let stream = build_output_stream(
                    &device,
                    &config,
                    sample_format,
                    shared.clone(),
                    consumer,
                    self.event_bus.clone(),
                )?;
                stream
                    .play()
                    .map_err(|err| BackendError::DeviceLost(err.to_string()))?;
                (Some(stream), None)
            }
            OutputDriver::Asio => return Err(BackendError::NotImplemented),
        };

        Ok(OpenedOutput {
            shared,
            producer,
            stream,
            render_worker,
            output_format,
            output_rate,
            output_channels,
        })
    }

    pub fn set_driver(&mut self, driver: String) -> Result<()> {
        let next = OutputDriver::from_frontend_value(&driver)?;
        if self.driver == next {
            return Ok(());
        }

        // AUD-05：记住旧驱动，新驱动起播失败时还原（与 set_output_device 的回滚对称）。
        // 否则引擎停在起不来的新驱动上，之后每次播放都失败，而界面已回滚显示旧驱动。
        let previous = self.driver;
        self.driver = next;
        let Some(session) = self.session.as_ref() else {
            return Ok(());
        };

        let Playing { path, track_id, .. } = session.active.lock().clone();
        let seconds = session.shared.progress_seconds();
        let was_paused = session.shared.paused.load(Ordering::Acquire);
        if !self.stop_session() {
            return Ok(());
        }
        if let Err(err) = self.play_file(path.clone(), track_id.clone(), Some(seconds)) {
            self.driver = previous;
            // 用旧驱动恢复播放；旧驱动也起不来时保持停止态，原始错误仍然上抛。
            let _ = self.play_file(path, track_id, Some(seconds));
            if was_paused {
                let _ = self.pause();
            }
            return Err(err);
        }
        if was_paused {
            self.pause()?;
        }

        Ok(())
    }

    pub fn resume(&mut self) -> Result<()> {
        let Some(session) = self.session.as_ref() else {
            return Err(BackendError::Internal("no loaded track".into()));
        };
        // M-1：队列自然播完后 session 残留（stopped=true、线程已退出），
        // 此时置 paused=false 是假恢复——UI/SMTC 显示播放中但无声无进度。
        // 返回 Err 让调用方（smtc_play）落到重建会话的路径。
        if session.shared.stopped.load(Ordering::Acquire) {
            return Err(BackendError::Internal(
                "playback session already stopped".into(),
            ));
        }

        session.shared.paused.store(false, Ordering::Release);
        self.event_bus.publish(PlayerEvent::PlaybackResumed);
        Ok(())
    }

    pub fn pause(&mut self) -> Result<()> {
        let Some(session) = self.session.as_ref() else {
            return Ok(());
        };

        session.shared.paused.store(true, Ordering::Release);
        self.event_bus.publish(PlayerEvent::PlaybackPaused);
        Ok(())
    }

    pub fn stop(&mut self) -> Result<()> {
        self.stop_session();
        self.event_bus.publish(PlayerEvent::PlaybackStopped);
        Ok(())
    }

    pub fn seek(&mut self, seconds: f64) -> Result<()> {
        let Some(session) = self.session.as_ref() else {
            return Ok(());
        };

        // F-3：钳制到 [0, duration-0.1]，避免 seek 到曲尾之后触发 decoder 失败或瞬间跳曲。
        let active = session.active.lock();
        let seconds = clamp_seek_seconds(seconds, active.info.duration_seconds);
        // 与失败回滚共用锁。覆盖尚未执行的跳转时保留实际位置，不能回滚到中间目标。
        let mut pending = session.shared.seek_request.lock();
        let prev_frames = pending.map_or_else(
            || session.shared.frame_position.load(Ordering::Relaxed),
            |request| request.prev_frames,
        );
        session.shared.frame_position.store(
            seconds_to_frames(seconds, session.shared.output_rate),
            Ordering::Relaxed,
        );
        // 审2-8：写序必须是「先写 seek_request，再递增 generation」。
        // 解码线程按「先读 generation，再检查 seek_request」的相反顺序访问：
        // 任一交错下，旧位置样本要么被打上旧代（渲染端丢弃），要么让出写入——
        // 消除「旧位置样本被打上新代写入、seek 后闪回旧位置音频」的窗口。
        *pending = Some(SeekRequest {
            seconds,
            prev_frames,
        });
        session.shared.next_buffer_generation();
        self.event_bus.publish(PlayerEvent::Progress {
            track_id: active.track_id.clone(),
            seconds,
            total: active.info.duration_seconds,
            output_latency: session.shared.output_latency_seconds(),
            output_stats: Some(session.shared.output_stats()),
        });
        Ok(())
    }

    pub fn set_volume(&mut self, volume: f32) -> Result<()> {
        self.volume = volume.clamp(0.0, 1.0);
        if let Some(session) = self.session.as_ref() {
            session.shared.set_volume(self.volume);
        }
        self.event_bus.publish(PlayerEvent::VolumeChanged {
            volume: self.volume,
        });
        Ok(())
    }

    pub fn set_output_device(&mut self, device_id: String) -> Result<()> {
        self.set_output_device_with(&device_id, resolve_output_device)
    }

    fn set_output_device_with(
        &mut self,
        device_id: &str,
        resolve: impl FnOnce(&str) -> Result<ResolvedOutputDevice>,
    ) -> Result<()> {
        // DEV-01：校验 ID 与取设备是同一次枚举（此前两个函数各枚举一遍）
        let resolved = resolve(device_id)?;
        if self.selected_device_id.as_deref() == Some(resolved.id.as_str()) {
            return Ok(());
        }

        // L-2：先记住旧 id 再切换——新设备重建会话失败时回滚，
        // 否则坏设备 id 残留，后续播放持续失败直到手动再换设备。
        let previous_device_id = self.selected_device_id.clone();
        self.selected_device_id = Some(resolved.id.clone());
        let Some(session) = self.session.as_ref() else {
            return Ok(());
        };

        let Playing { path, track_id, .. } = session.active.lock().clone();
        let seconds = session.shared.progress_seconds();
        let was_paused = session.shared.paused.load(Ordering::Acquire);
        if !self.stop_session() {
            return Ok(());
        }
        // 重建会话直接用刚才枚举到的设备；这条命令之外不留着它（设备随时可能被拔掉）
        self.device_hint = Some(resolved);
        let rebuilt = self.play_file(path.clone(), track_id.clone(), Some(seconds));
        self.device_hint = None;
        if let Err(err) = rebuilt {
            self.selected_device_id = previous_device_id;
            // 回滚到旧设备恢复播放；旧设备也起不来（拔掉等）时保持停止态，
            // 原始错误仍然上抛。
            let _ = self.play_file(path, track_id, Some(seconds));
            if was_paused {
                let _ = self.pause();
            }
            return Err(err);
        }
        if was_paused {
            self.pause()?;
        }

        Ok(())
    }

    /// 当前选定的输出设备，以及它的端点 ID（跟随系统默认设备时没有）。
    ///
    /// DEV-01：一次枚举得到两样。此前取设备枚举一轮，独占模式下探测 24 位支持和启动渲染
    /// 线程前又各解析一遍端点 ID——每次起播最多三轮「cpal 枚举 + WASAPI 枚举」。
    /// 正处在切换设备的命令里时，直接用那条命令刚枚举到的结果。
    fn selected_output(&self) -> Result<(cpal::Device, Option<String>)> {
        let Some(selected) = self.selected_device_id.as_deref() else {
            let device = cpal::default_host()
                .default_output_device()
                .ok_or_else(|| BackendError::DeviceLost("no default output device".into()))?;
            return Ok((device, None));
        };
        let resolved = match self.device_hint.as_ref().filter(|hint| hint.id == selected) {
            Some(hint) => hint.clone(),
            None => resolve_output_device(selected)?,
        };
        Ok((resolved.device, Some(resolved.id)))
    }

    /// 仅当本次调用停止了活动会话时返回 true，避免在设备丢失或曲终后重新起播。
    fn stop_session(&mut self) -> bool {
        let _change = self.gapless.suspend();
        self.gapless.session_id.fetch_add(1, Ordering::AcqRel);
        let Some(mut session) = self.session.take() else {
            return false;
        };

        // 审2-5：stop/切歌先走一次 ramp-out 再置 stopped——
        // 正在出声时直接销毁流会在任意波形相位硬切，产生可闻爆音。
        // 置 paused 触发渲染端现有的 5ms 增益斜坡，留出约一个回调周期让其执行；
        // 已暂停/已停止的 session 无声可 ramp，直接跳过等待。
        let audible = !session.shared.paused.load(Ordering::Acquire)
            && !session.shared.stopped.load(Ordering::Acquire);
        if audible {
            session.shared.paused.store(true, Ordering::Release);
            thread::sleep(STOP_RAMP_GRACE);
        }

        let was_live = !session.shared.stopped.swap(true, Ordering::AcqRel);
        end_buffering(&session.shared, &self.event_bus);
        if let Some(worker) = session.decode_worker.take() {
            // R-03：解码 worker 可能卡在 ffmpeg 管道的阻塞 read 上（子进程挂死、
            // 网络盘断连）。裸 join 会把**引擎命令线程**一起钉死——之后所有播放
            // 命令永久返回 "audio thread is not available"，只能重启应用。
            // 改为有界等待：超时就 detach，让僵尸 worker 自生自灭（它写的是自己
            // 那份 RingBuffer，不会污染新 session），引擎线程照常继续。
            join_worker_bounded(worker, "decode");
        }
        if let Some(worker) = session.render_worker.take() {
            // AUD-08 / R-03：独占渲染线程可能卡在驱动调用里（设备拔出时个别驱动会这样），
            // 裸 join 会把引擎命令线程一起钉死。同样有界等待、超时 detach。
            if let Some(Ok(Err(err))) = join_worker_bounded_result(worker, "render") {
                warn!("audio render worker stopped with error: {err}");
            }
        }
        was_live
    }
}

/// R-03：带时限的 join。超时返回 false 并 detach 线程。
///
/// 时限取 5 s：正常 worker 在置 `stopped` 后一个解码循环内即退出（毫秒级），
/// 拖到秒级只可能是卡在子进程 I/O 上，此时保住引擎线程比回收该线程重要得多。
fn join_worker_bounded<T>(worker: thread::JoinHandle<T>, label: &str) -> bool {
    join_worker_bounded_result(worker, label).is_some()
}

/// 同 [`join_worker_bounded`]，但把线程的返回值带回来；超时 detach 时返回 `None`。
fn join_worker_bounded_result<T>(
    worker: thread::JoinHandle<T>,
    label: &str,
) -> Option<thread::Result<T>> {
    join_worker_within(worker, label, WORKER_JOIN_TIMEOUT)
}

const WORKER_JOIN_TIMEOUT: Duration = Duration::from_secs(5);

fn join_worker_within<T>(
    worker: thread::JoinHandle<T>,
    label: &str,
    timeout: Duration,
) -> Option<thread::Result<T>> {
    const JOIN_POLL: Duration = Duration::from_millis(10);

    let deadline = Instant::now() + timeout;
    while !worker.is_finished() {
        if Instant::now() >= deadline {
            warn!("{label} worker did not stop within {timeout:?}; detaching it");
            return None;
        }
        thread::sleep(JOIN_POLL);
    }
    Some(worker.join())
}

impl Drop for PlaybackEngine {
    fn drop(&mut self) {
        self.stop_session();
    }
}

impl PlaybackShared {
    fn new(
        output_rate: u32,
        output_channels: usize,
        volume: f32,
        spectrum: Arc<SpectrumTap>,
    ) -> Self {
        // R-01 纵深防线：解码层（decoder::validate_stream_info）已把采样率钳在
        // 768 kHz 内，但 output_rate 也可能来自设备配置。环形缓冲是在建流**之前**
        // 分配的，rtrb 的 RingBuffer::new 内部就是裸 Vec::with_capacity，无任何断言——
        // 容量失控时 handle_alloc_error 直接 abort 进程，catch_unwind 兜不住。
        // L-4：秒数按 ring_buffer_seconds 折减，最坏合法情形从 590 MB 压到
        // 768 kHz × 32ch × 1s = 24.58M 样本（×8 字节 ≈ 196 MB）。
        let seconds = ring_buffer_seconds(output_rate, output_channels);
        let max_buffer_samples = (output_rate as usize)
            .saturating_mul(output_channels)
            .saturating_mul(seconds)
            .min(MAX_RING_BUFFER_SAMPLES);
        Self {
            ticket: AtomicU32::new(0),
            boundary_position: AtomicU64::new(0),
            underruns: AtomicU64::new(0),
            missing_frames: AtomicU64::new(0),
            over_peak_frames: AtomicU64::new(0),
            shared_callback_frames: AtomicU64::new(0),
            output_starved: AtomicBool::new(false),
            reported_buffering: AtomicBool::new(false),
            decode_complete: AtomicBool::new(false),
            seek_request: Mutex::new(None),
            paused: AtomicBool::new(false),
            stopped: AtomicBool::new(false),
            frame_position: AtomicU64::new(0),
            volume_bits: AtomicU32::new(volume.clamp(0.0, 1.0).to_bits()),
            buffer_generation: AtomicU32::new(0),
            output_latency_bits: AtomicU64::new(0.0_f64.to_bits()),
            output_rate,
            output_channels,
            max_buffer_samples,
            spectrum,
        }
    }

    fn volume(&self) -> f32 {
        f32::from_bits(self.volume_bits.load(Ordering::Relaxed)).clamp(0.0, 1.0)
    }

    fn set_volume(&self, volume: f32) {
        self.volume_bits
            .store(volume.clamp(0.0, 1.0).to_bits(), Ordering::Relaxed);
    }

    fn output_stats(&self) -> OutputStats {
        OutputStats {
            underruns: self.underruns.load(Ordering::Relaxed),
            missing_frames: self.missing_frames.load(Ordering::Relaxed),
            over_peak_frames: self.over_peak_frames.load(Ordering::Relaxed),
            gain: self.volume(),
        }
    }

    fn shared_tail_wait(&self) -> Duration {
        let frames = self.shared_callback_frames.load(Ordering::Acquire);
        if frames == 0 {
            return Duration::ZERO;
        }
        // CPAL 时间戳对应回调的第一帧，最后一帧还需一个回调周期。限制异常驱动值。
        let seconds =
            self.output_latency_seconds() + frames as f64 / f64::from(self.output_rate.max(1));
        Duration::from_secs_f64(seconds.min(0.3))
    }

    fn output_latency_seconds(&self) -> f64 {
        f64::from_bits(self.output_latency_bits.load(Ordering::Relaxed))
    }

    /// 渲染侧写入；非有限或负值一律按 0（不让坏时间戳污染歌词定位）。
    fn set_output_latency_seconds(&self, seconds: f64) {
        let seconds = if seconds.is_finite() {
            seconds.max(0.0)
        } else {
            0.0
        };
        self.output_latency_bits
            .store(seconds.to_bits(), Ordering::Relaxed);
    }

    /// 独占模式：设备缓冲里尚未播出的帧数 → 秒。
    fn set_output_latency_frames(&self, queued_frames: u64) {
        self.set_output_latency_seconds(queued_frames as f64 / f64::from(self.output_rate.max(1)));
    }

    fn buffer_generation(&self) -> u32 {
        self.buffer_generation.load(Ordering::Acquire)
    }

    fn next_buffer_generation(&self) {
        self.buffer_generation
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| {
                Some(n.wrapping_add(1) & !PREFETCH)
            })
            .unwrap();
    }

    fn progress_seconds(&self) -> f64 {
        self.frame_position.load(Ordering::Relaxed) as f64 / self.output_rate.max(1) as f64
    }
}

/// 运行期渲染失败统一上报：置 stopped + 发 Error/PlaybackStopped（只发一次），
/// 让解码线程退出，避免设备丢失（拔出/被独占抢占）后 UI 永久假死（H-2）。
/// F-18：设备丢失额外发布 `PlayerEvent::DeviceLost`，让前端能区分「文件坏了」与「设备拔了」。
fn report_render_failure(event_bus: &EventBus, shared: &PlaybackShared, err: &BackendError) {
    if !shared.stopped.swap(true, Ordering::AcqRel) {
        if let BackendError::DeviceLost(reason) = err {
            event_bus.publish(PlayerEvent::DeviceLost {
                reason: reason.clone(),
            });
        }
        event_bus.publish(PlayerEvent::Error {
            message: err.to_string(),
        });
        event_bus.publish(PlayerEvent::PlaybackStopped);
    }
}

/// 共享模式输出延迟：cpal 给出的 `playback − callback`（本次回调写入的音频预计何时发声）。
/// 每次回调刷新一次，Progress 事件读取最近值；时间戳倒挂（None）时保持上一次的值。
fn record_output_latency(shared: &PlaybackShared, info: &cpal::OutputCallbackInfo, samples: usize) {
    shared
        .shared_callback_frames
        .store((samples / shared.output_channels) as u64, Ordering::Release);
    let timestamp = info.timestamp();
    if let Some(latency) = timestamp.playback.duration_since(&timestamp.callback) {
        shared.set_output_latency_seconds(latency.as_secs_f64());
    }
}

fn spawn_decode_worker(input: DecodeWorkerInput) -> Result<JoinHandle<()>> {
    let spawned = thread::Builder::new()
        .name("seraph-decode".into())
        .spawn(move || {
            let shared = input.shared.clone();
            let event_bus = input.event_bus.clone();
            let active = input.active.clone();
            // F-5：解码栈（symphonia/ffmpeg 等）对畸形文件可能 panic；catch_unwind 兜底，
            // panic 时同 Err 分支处理，避免 stopped 不置位导致 UI 永久停在「播放中」假状态。
            let result =
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run_decode_worker(input)))
                    .unwrap_or_else(|_| {
                        Err(BackendError::Internal("decode worker panicked".into()))
                    });
            let Playing {
                session_id,
                path,
                track_id,
                info,
                ..
            } = active.lock().clone();
            shared.decode_complete.store(true, Ordering::Release);
            end_buffering(&shared, &event_bus);
            if let Err(err) = result {
                // L-1：用 swap 而非 store，与 stop_session/report_render_failure 并发时
                // 保证“宣告结束”全局只发生一次。若渲染线程已因设备丢失先 swap→true 并发过
                // Error/PlaybackStopped，这里不再重复补发。
                if !shared.stopped.swap(true, Ordering::AcqRel) {
                    event_bus.publish(PlayerEvent::Error {
                        message: format!("{}: {err}", path.display()),
                    });
                    event_bus.publish(PlayerEvent::PlaybackStopped);
                }
                return;
            }

            // 审2-7：swap 而非 load-then-store——与 stop_session/report_render_failure
            // 并发时保证「宣告结束」全局只发生一次，避免用户刚按停止/切歌，
            // 这里又补发 PlaybackEnded 触发自动切下一曲，覆盖用户意图。
            if !shared.stopped.swap(true, Ordering::AcqRel) {
                event_bus.publish(PlayerEvent::Progress {
                    track_id: track_id.clone(),
                    seconds: info.duration_seconds,
                    total: info.duration_seconds,
                    output_latency: shared.output_latency_seconds(),
                    output_stats: Some(shared.output_stats()),
                });
                event_bus.publish(PlayerEvent::PlaybackEnded {
                    session_id,
                    track_id: track_id.clone(),
                });
                debug!("finished playback: {track_id}");
            }
        });
    spawned.map_err(|err| BackendError::Internal(format!("failed to spawn decode thread: {err}")))
}

/// 解码线程侧的 DSP 会话：按版本号轮询共享配置，变化时重建系数（保留滤波状态，
/// 实现播放中的无缝热更新）。
struct DspWorkerSession {
    processor: DspProcessor,
    observed_version: u64,
    /// 坑 6：DSD 曲目（已解码为 PCM）在 applyToDsd=false 时整条链被门禁
    is_dsd: bool,
    sample_rate: f32,
    channels: usize,
    gated: bool,
}

impl DspWorkerSession {
    fn new(control: &DspControl, is_dsd: bool, output_rate: u32, channels: usize) -> Self {
        let mut session = Self {
            processor: DspProcessor::default(),
            observed_version: 0,
            is_dsd,
            sample_rate: output_rate.max(1) as f32,
            channels: channels.max(1),
            gated: false,
        };
        session.sync(control, true);
        session
    }

    /// 轮询共享版本号；变化（或 force）时快照配置并重建系数。
    fn sync(&mut self, control: &DspControl, force: bool) {
        let version = control.version();
        if !force && version == self.observed_version {
            return;
        }
        self.observed_version = version;
        let settings = control.snapshot();
        self.gated = self.is_dsd && !settings.apply_to_dsd;
        self.processor
            .configure(&settings, self.sample_rate, self.channels);
    }

    /// 就地处理一包样本。链不活跃 / 被 DSD 门禁时零成本返回（坑 5/6）。
    fn process(&mut self, control: &DspControl, samples: &mut [f32]) {
        self.sync(control, false);
        if self.gated || !self.processor.is_active() {
            return;
        }
        self.processor.process(samples, self.channels);
    }

    /// 坑 1：seek 后与重采样器一起清零滤波状态。
    fn reset(&mut self) {
        self.processor.reset();
    }
}

fn run_decode_worker(mut input: DecodeWorkerInput) -> Result<()> {
    let shared = &input.shared.clone();
    let event_bus = &input.event_bus.clone();
    let dsp = &input.dsp.clone();
    let start_seconds = input.start_seconds;
    if start_seconds > 0.0 {
        // F-3：seek 失败降级为忽略（从头播放）+ warning，而非终止整曲。
        if let Err(err) = input.decoder.seek(start_seconds) {
            warn!("initial seek to {start_seconds:.3}s failed, starting from 0: {err}");
            let mut pending = shared.seek_request.lock();
            if let Some(newer) = pending.as_mut() {
                newer.prev_frames = 0;
            } else {
                shared.frame_position.store(0, Ordering::Relaxed);
            }
        }
    }

    let mut current = input.active.lock().clone();
    let mut gain = input.gapless.gain_for(&current.track_id, &current.path);
    input.gapless.note_gain(&current, gain);
    let input_rate = current.info.sample_rate.0.max(1);
    let input_channels = usize::from(current.info.channels.0).max(1);
    // 持久化 sinc 重采样器：跨包保留 history，
    // 消除"每包独立计算 → 包边界 click"的旧 bug，并复用一份内存。
    let mut resampler =
        StatefulSincResampler::new(input_rate, shared.output_rate, shared.output_channels)
            .map_err(|err| BackendError::Internal(err.to_string()))?;
    // DSP 链会话：EQ + crossfeed，运行在解码线程，样本重采样到输出率/声道后就地处理。
    let mut dsp_session = DspWorkerSession::new(
        dsp,
        input.is_dsd,
        shared.output_rate,
        shared.output_channels,
    );
    let mut progress = ProgressTracker::new();
    let mut remap_scratch: Vec<f32> = Vec::new();
    let mut output_scratch: Vec<f32> = Vec::new();

    // 外层 session 循环：解码到 EOF 后进入 drain；drain 期间若收到 seek 请求，
    // 回主循环重新 seek 并继续解码（H-3：避免曲尾回拖被误判为播放结束）。
    'session: loop {
        let track_id = current.track_id.as_str();
        let info = &current.info;
        shared.decode_complete.store(false, Ordering::Release);
        // ---- 主解码循环 ----
        loop {
            if shared.stopped.load(Ordering::Acquire) {
                return Ok(());
            }

            // 中-8：先 take() 释放锁，再执行可能很慢的 decoder.seek()（ffmpeg 远距 seek
            // 会重启进程，50-100ms）。Rust 2021 下 `if let Some(x) = m.lock().take()` 的
            // MutexGuard 生命周期会延长到整个 if-let 块尾，导致持锁跨越慢调用，阻塞
            // engine.seek() 背后的命令线程。分两步即可把锁作用域收窄到 take()。
            let seek_request = shared.seek_request.lock().take();
            if let Some(request) = seek_request {
                shared.decode_complete.store(false, Ordering::Release);
                match input.decoder.seek(request.seconds) {
                    // seek 后 resampler 内部 history 已属过去时间段，必须 reset
                    // 坑 1：DSP 滤波器状态同样跨越了时间断点，一并清零避免跳转点杂音。
                    Ok(()) => {
                        resampler.reset();
                        dsp_session.reset();
                    }
                    // F-3：seek 失败降级为忽略该次 seek + warning，而非终止整曲。
                    // 审2-4：engine.seek() 已前置更新 frame_position / generation，
                    // 失败时把进度回滚到 seek 前的位置并告知前端，
                    // 避免进度条停在从未到达的目标点、与实际声音持续错位到曲终。
                    // （generation 已递增导致最多 3 秒缓冲被丢，属不可逆的既成事实，
                    // 解码从原位置继续，声音前跳的量级即被丢的缓冲量。）
                    Err(err) => {
                        // 唯一的解码线程正在处理本次 seek，槽内的请求必然更新。
                        // 旧失败只修正新请求的回滚基准，不能改写新时钟或发出旧事件。
                        let mut pending = shared.seek_request.lock();
                        if let Some(newer) = pending.as_mut() {
                            newer.prev_frames = request.prev_frames;
                            continue;
                        }
                        warn!(
                            "seek to {:.3}s failed, restoring position: {err}",
                            request.seconds
                        );
                        shared
                            .frame_position
                            .store(request.prev_frames, Ordering::Relaxed);
                        event_bus.publish(PlayerEvent::SeekFailed {
                            track_id: track_id.to_owned(),
                            seconds: shared.progress_seconds(),
                            message: format!("当前音频流不支持跳转: {err}"),
                        });
                    }
                }
            }

            if shared.paused.load(Ordering::Acquire) {
                publish_progress_if_due(
                    track_id,
                    shared,
                    event_bus,
                    info.duration_seconds,
                    &mut progress,
                );
                thread::sleep(QUEUE_SLEEP);
                continue;
            }

            if input.producer.slots() == 0 {
                publish_progress_if_due(
                    track_id,
                    shared,
                    event_bus,
                    info.duration_seconds,
                    &mut progress,
                );
                thread::sleep(QUEUE_SLEEP);
                continue;
            }

            let Some(mut packet) = input
                .decoder
                .next_packet()
                .map_err(|err| BackendError::UnsupportedFormat(err.to_string()))?
            else {
                break; // EOF → 进入 drain
            };

            if gain.mode != input.gapless.mode() {
                gain = input.gapless.gain_for(track_id, &current.path);
                input.gapless.note_gain(&current, gain);
            }
            // 在声道转换和重采样前处理，滤波器尾部保留原样本的增益。
            gain.apply(&mut packet.samples);
            adapt_samples_into(
                &packet.samples,
                input_channels,
                shared.output_channels,
                &mut resampler,
                &mut remap_scratch,
                &mut output_scratch,
            )?;
            // AUD-12：把这一包的缓冲还给解码器复用，不必每包重新分配
            input.decoder.recycle(packet.samples);
            // DSP 链：样本已是输出率/声道的 f32 交错，就地 EQ + crossfeed。
            dsp_session.process(dsp, &mut output_scratch);
            push_samples(
                &output_scratch,
                shared,
                event_bus,
                track_id,
                info.duration_seconds,
                &mut progress,
                &mut input.producer,
            );
        }

        // F-15：EOF 后向重采样器喂零，把仍卡在滤波窗口里的尾部输入帧冲出来，
        // 否则重采样路径每曲结尾丢掉半个核宽的帧（gapless 场景累积可闻）。
        // 帧数由重采样器给出：核宽随降采样比变化，不能写死。
        let flush_frames = resampler.flush_input_frames();
        if flush_frames > 0 {
            let flush_input = vec![0.0_f32; flush_frames * input_channels];
            if adapt_samples_into(
                &flush_input,
                input_channels,
                shared.output_channels,
                &mut resampler,
                &mut remap_scratch,
                &mut output_scratch,
            )
            .is_ok()
            {
                // 坑 2：EOF flush 的样本同样过 DSP 链（含 biquad 的自然拖尾），
                // 保持曲尾能量连续、gapless 接缝无跳变。
                dsp_session.process(dsp, &mut output_scratch);
                push_samples(
                    &output_scratch,
                    shared,
                    event_bus,
                    track_id,
                    info.duration_seconds,
                    &mut progress,
                    &mut input.producer,
                );
            }
        }

        shared.decode_complete.store(true, Ordering::Release);
        // 共享流回调取走最后一帧时，设备可能尚未播放。等到预计播完再允许自动切歌销毁流。
        let mut tail_deadline = None;
        let mut tail = Tail::default();
        // 注意：paused 时不 break（旧 bug #5：暂停 EOF 会把 ring 剩余样本吞掉），
        // 等用户 resume 或 stop 再前进。drain 期间命中 seek 请求则回主循环（H-3）。
        loop {
            if shared.stopped.load(Ordering::Acquire) {
                return Ok(());
            }
            if let Some(head) = tail.poll(&mut input, &current) {
                current = input.active.lock().clone();
                gain = head.gain;
                input.gapless.note_gain(&current, gain);
                input.decoder = head.decoder;
                dsp_session = head.dsp;
                progress = ProgressTracker::new();
                shared.decode_complete.store(false, Ordering::Release);
                push_samples(
                    &head.samples[head.offset..],
                    shared,
                    event_bus,
                    &current.track_id,
                    current.info.duration_seconds,
                    &mut progress,
                    &mut input.producer,
                );
                continue 'session;
            }
            if shared.seek_request.lock().is_some() {
                // 首帧刚被认领，控制线程在 poll 后结算并发起了新曲的 seek。
                // 必须先接管已预读的解码器，不能把这次跳转发给旧曲。
                if input.active.lock().session_id != current.session_id {
                    continue;
                }
                // 留给主循环统一 take + decoder.seek + resampler.reset
                continue 'session;
            }
            if input.producer.slots() >= shared.max_buffer_samples {
                if shared.ticket.load(Ordering::Acquire) == CROSSED
                    || input.active.lock().session_id != current.session_id
                {
                    continue;
                }
                let now = Instant::now();
                let deadline = tail_deadline.get_or_insert_with(|| now + shared.shared_tail_wait());
                if now >= *deadline && !shared.paused.load(Ordering::Acquire) {
                    return Ok(());
                }
            }
            {
                let active = input.active.lock();
                if active.session_id == current.session_id
                    && shared.ticket.load(Ordering::Acquire) != CROSSED
                {
                    publish_progress_if_due(
                        track_id,
                        shared,
                        event_bus,
                        info.duration_seconds,
                        &mut progress,
                    );
                }
            }
            thread::sleep(QUEUE_SLEEP);
        }
    }
}

fn push_samples(
    samples: &[f32],
    shared: &Arc<PlaybackShared>,
    event_bus: &EventBus,
    track_id: &str,
    total_seconds: f64,
    progress: &mut ProgressTracker,
    producer: &mut Producer<QueuedSample>,
) {
    let mut offset = 0;
    while offset < samples.len() && !shared.stopped.load(Ordering::Acquire) {
        // 审2-8：读序必须是「先读 generation，再检查 seek_request」，
        // 与 engine.seek() 的「先写 request，再增 generation」互为镜像：
        // 若本轮读到的是 seek 后的新代，检查时必能看到未消费的请求并让出；
        // 若检查时请求为空，则读到的代一定早于任何未见的 seek——旧位置样本
        // 只会被打上旧代标记，由渲染端的代际过滤丢弃。
        let generation = shared.buffer_generation();
        // H-1：检测到 seek 请求立即让出本包，但**不消费**请求——
        // 交由主解码循环统一执行 decoder.seek + resampler.reset。
        // frame_position 已在 engine.seek() 中更新，这里无需重设。
        if shared.seek_request.lock().is_some() {
            return;
        }

        let count = producer.slots().min(samples.len() - offset);
        // F-13：write_chunk_uninit 批量提交，替代逐样本 push（每次一组原子操作）。
        let written = match producer.write_chunk_uninit(count) {
            Ok(chunk) => chunk.fill_from_iter(
                samples[offset..offset + count]
                    .iter()
                    .map(|&value| QueuedSample { generation, value }),
            ),
            Err(_) => 0,
        };

        offset += written;
        if written == 0 {
            publish_progress_if_due(track_id, shared, event_bus, total_seconds, progress);
            thread::sleep(QUEUE_SLEEP);
        }
    }
}

/// F-19-2：进度事件去重——除按时间间隔节流外，frame_position 未变化（典型为暂停）时
/// 不再重复发布内容完全相同的 Progress 事件。
struct ProgressTracker {
    last_publish: Instant,
    last_frames: u64,
    last_stats: Option<OutputStats>,
}

impl ProgressTracker {
    fn new() -> Self {
        Self {
            last_publish: Instant::now(),
            last_frames: u64::MAX,
            last_stats: None,
        }
    }
}

fn publish_progress_if_due(
    track_id: &str,
    shared: &PlaybackShared,
    event_bus: &EventBus,
    total_seconds: f64,
    tracker: &mut ProgressTracker,
) {
    let buffering = shared.output_starved.load(Ordering::Acquire)
        && !shared.decode_complete.load(Ordering::Acquire)
        && !shared.paused.load(Ordering::Acquire)
        && !shared.stopped.load(Ordering::Acquire);
    if shared.reported_buffering.swap(buffering, Ordering::AcqRel) != buffering {
        event_bus.publish(if buffering {
            PlayerEvent::BufferingStart
        } else {
            PlayerEvent::BufferingEnd
        });
    }
    if tracker.last_publish.elapsed() < PROGRESS_INTERVAL {
        return;
    }

    let frames = shared.frame_position.load(Ordering::Relaxed);
    let stats = shared.output_stats();
    if frames == tracker.last_frames && tracker.last_stats == Some(stats) {
        return;
    }

    tracker.last_publish = Instant::now();
    tracker.last_frames = frames;
    tracker.last_stats = Some(stats);
    let progress = shared.progress_seconds();
    event_bus.publish(PlayerEvent::Progress {
        track_id: track_id.to_string(),
        // M-7：仅在已知总时长(>0)时才钳制，否则透传真实进度，
        // 避免 duration 探测失败的曲目进度永远停在 0:00。
        seconds: if total_seconds > 0.0 {
            progress.min(total_seconds)
        } else {
            progress
        },
        total: total_seconds,
        output_latency: shared.output_latency_seconds(),
        output_stats: Some(stats),
    });
}

fn end_buffering(shared: &PlaybackShared, event_bus: &EventBus) {
    if shared.reported_buffering.swap(false, Ordering::AcqRel) {
        event_bus.publish(PlayerEvent::BufferingEnd);
    }
}

/// 已知 16 位、原采样率与声道、单位增益且无处理时保留 I16；其余路径优先 24 位。
fn prefer_unprocessed_i16(
    info: &StreamInfo,
    volume: f32,
    dsp: &DspSettings,
    config: &StreamConfig,
) -> bool {
    info.bit_depth.0 == 16
        && volume == 1.0
        && info.sample_rate.0 == config.sample_rate
        && info.channels.0 == config.channels
        && (!dsp.enabled
            || (dsp.preamp == 0.0
                && !dsp.bands.iter().any(|band| band.enabled)
                && !dsp.crossfeed.enabled))
}

fn exclusive_bit_preference(
    info: &StreamInfo,
    volume: f32,
    dsp: &DspSettings,
    config: &StreamConfig,
) -> ExclusiveBitPreference {
    if info.bit_depth.0 == 0 || info.bit_depth.0 > 16 {
        ExclusiveBitPreference::Require24BitOrHigher
    } else if prefer_unprocessed_i16(info, volume, dsp, config) {
        ExclusiveBitPreference::Prefer16BitPassthrough
    } else {
        ExclusiveBitPreference::Prefer24BitWith16Fallback
    }
}

/// 把单包样本走完：channel remap → 跨包 sinc 重采样 → 写入 output scratch。
/// 用持久化 `StatefulSincResampler` 避免每包独立计算（旧 #7 包边界 click）+ 减少分配。
fn adapt_samples_into(
    input: &[f32],
    input_channels: usize,
    output_channels: usize,
    resampler: &mut StatefulSincResampler,
    remap_scratch: &mut Vec<f32>,
    output_scratch: &mut Vec<f32>,
) -> Result<()> {
    let input_channels = input_channels.max(1);
    let output_channels = output_channels.max(1);
    output_scratch.clear();

    if input.is_empty() {
        return Ok(());
    }
    if !input.len().is_multiple_of(input_channels) {
        return Err(BackendError::Internal(format!(
            "decoder packet length {} not multiple of {input_channels} channels",
            input.len()
        )));
    }

    remap_scratch.clear();
    remap_channels_into(input, input_channels, output_channels, remap_scratch);

    if resampler.input_rate() == resampler.output_rate() {
        output_scratch.extend_from_slice(remap_scratch);
        return Ok(());
    }

    // 重采样唯一可能的错误是输入长度不整除声道数，上面已经校验过；
    // 此前这里有一个「退回线性重采样」的分支，但线性重采样遇到同样的输入也会失败（AUD-13）。
    resampler
        .process(remap_scratch, output_scratch)
        .map_err(|err| {
            BackendError::Internal(format!(
                "resampler failed ({} Hz -> {} Hz, {} ch): {err}",
                resampler.input_rate(),
                resampler.output_rate(),
                output_channels
            ))
        })
}

/// F-17：多声道→立体声下混系数（ITU-R BS.775 风格）。
/// 审2-6：按输入声道数选择 WAVE 默认布局，不再统一假定 5.1——
/// 此前 4.0 quad 的 BR（index 3）被当 LFE 整声道丢弃、5.0 的 BL 丢失。
/// 返回 (left_coef, right_coef)。LFE 不参与下混。
fn stereo_downmix_coefficient(input_channels: usize, channel: usize) -> (f32, f32) {
    const C: f32 = std::f32::consts::FRAC_1_SQRT_2; // 0.7071
    const HALF: f32 = 0.5;
    match (input_channels, channel) {
        // 3.0: FL FR FC
        (3, 2) => (C, C),
        // 4.0 quad: FL FR BL BR（无中置、无 LFE）
        (4, 2) => (C, 0.0),
        (4, 3) => (0.0, C),
        // 5.0: FL FR FC BL BR（无 LFE）
        (5, 2) => (C, C),
        (5, 3) => (C, 0.0),
        (5, 4) => (0.0, C),
        // 6.1: FL FR FC LFE BC SL SR——BC（后中置）均分两边
        (7, 4) => (HALF, HALF),
        (7, 5) => (C, 0.0),
        (7, 6) => (0.0, C),
        // 通用（含 5.1/7.1 的标准 WAVE 布局）：FL FR FC LFE 后接成对环绕
        (_, 0) => (1.0, 0.0),               // FL
        (_, 1) => (0.0, 1.0),               // FR
        (_, 2) => (C, C),                   // FC（人声）
        (_, 3) => (0.0, 0.0),               // LFE
        (_, ch) if ch % 2 == 0 => (C, 0.0), // BL/SL
        _ => (0.0, C),                      // BR/SR
    }
}

/// F-17：单帧多声道 → 立体声下混（含归一化防削波）。
/// 5.1 时 L = (FL + 0.7071·FC + 0.7071·BL) / (1 + 2×0.7071)，R 对称。
fn downmix_frame_to_stereo(frame: &[f32]) -> (f32, f32) {
    let mut left = 0.0_f32;
    let mut right = 0.0_f32;
    let mut left_sum = 0.0_f32;
    let mut right_sum = 0.0_f32;
    for (channel, &sample) in frame.iter().enumerate() {
        let (cl, cr) = stereo_downmix_coefficient(frame.len(), channel);
        left += cl * sample;
        right += cr * sample;
        left_sum += cl;
        right_sum += cr;
    }
    let norm = 1.0 / left_sum.max(right_sum).max(1.0);
    (left * norm, right * norm)
}

/// 按与立体声下混相同的 WAVE 默认布局转换 3.0 至 7.1。
/// 同向环绕合并时留出余量，无低频输出时不把 LFE 送入其他声道。
fn remap_surround_frame(frame: &[f32], channels: usize, output: &mut Vec<f32>) {
    const C: f32 = std::f32::consts::FRAC_1_SQRT_2;
    let (fl, fr) = (frame[0], frame[1]);
    let (fc, lfe, bl, br, bc, sl, sr) = match frame[2..] {
        [fc] => (fc, 0., 0., 0., 0., 0., 0.),
        [bl, br] => (0., 0., bl, br, 0., 0., 0.),
        [fc, bl, br] => (fc, 0., bl, br, 0., 0., 0.),
        [fc, lfe, bl, br] => (fc, lfe, bl, br, 0., 0., 0.),
        [fc, lfe, bc, sl, sr] => (fc, lfe, 0., 0., bc, sl, sr),
        [fc, lfe, bl, br, sl, sr] => (fc, lfe, bl, br, 0., sl, sr),
        _ => unreachable!(),
    };
    let (left, right) = match frame.len() {
        7 => ((sl + C * bc) / (1. + C), (sr + C * bc) / (1. + C)),
        8 => ((bl + sl) * 0.5, (br + sr) * 0.5),
        _ => (bl, br),
    };
    match channels {
        3 if frame.len() >= 4 => {
            output.extend_from_slice(&[(fl + C * left) / (1. + C), (fr + C * right) / (1. + C), fc])
        }
        4 => output.extend_from_slice(&[
            (fl + C * fc) / (1. + C),
            (fr + C * fc) / (1. + C),
            left,
            right,
        ]),
        5 => output.extend_from_slice(&[fl, fr, fc, left, right]),
        6 => output.extend_from_slice(&[fl, fr, fc, lfe, left, right]),
        7 => output.extend_from_slice(&[fl, fr, fc, lfe, bc, left, right]),
        8 => output.extend_from_slice(&[fl, fr, fc, lfe, bl + C * bc, br + C * bc, sl, sr]),
        _ => unreachable!(),
    }
}

fn remap_channels_into(
    input: &[f32],
    input_channels: usize,
    output_channels: usize,
    output: &mut Vec<f32>,
) {
    let input_frames = input.len() / input_channels;
    if input_channels == output_channels {
        output.extend_from_slice(&input[..input_frames * input_channels]);
        return;
    }
    output.reserve(input_frames * output_channels);

    for frame in 0..input_frames {
        let offset = frame * input_channels;
        let frame_samples = &input[offset..offset + input_channels];

        if output_channels == 1 {
            let sum: f32 = frame_samples.iter().sum();
            output.push(sum / input_channels as f32);
            continue;
        }

        // F-17：≥3 声道下混到立体声用 ITU 系数，保住中置（人声）与环绕内容。
        if output_channels == 2 && input_channels >= 3 {
            let (left, right) = downmix_frame_to_stereo(frame_samples);
            output.push(left);
            output.push(right);
            continue;
        }

        if (3..=8).contains(&input_channels) && (3..=8).contains(&output_channels) {
            remap_surround_frame(frame_samples, output_channels, output);
            continue;
        }

        for channel in 0..output_channels {
            let value = if input_channels == 1 {
                // 单声道广播到所有输出声道
                frame_samples[0]
            } else if channel < input_channels {
                frame_samples[channel]
            } else {
                // F-17：上混时附加声道填 0，而非复制最后一个输入声道
                0.0
            };
            output.push(value);
        }
    }
}

/// F-3：seek/起播位置钳制到 [0, duration - 0.1]（duration 已知时），
/// 避免 seek 到曲尾之后导致 decoder 失败或「点播放却瞬间跳曲」。
fn clamp_seek_seconds(seconds: f64, duration_seconds: f64) -> f64 {
    let seconds = seconds.max(0.0);
    if duration_seconds > 0.0 {
        seconds.min((duration_seconds - SEEK_END_MARGIN_SECONDS).max(0.0))
    } else {
        seconds
    }
}

fn seconds_to_frames(seconds: f64, sample_rate: u32) -> u64 {
    (seconds.max(0.0) * f64::from(sample_rate.max(1))).round() as u64
}

fn map_build_stream_error(err: cpal::BuildStreamError) -> BackendError {
    BackendError::DeviceLost(err.to_string())
}

#[cfg(test)]
#[path = "engine_regressions.rs"]
mod regressions;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn buffering_events_pair_on_recovery_pause_and_eof() {
        let bus = EventBus::new();
        let rx = bus.subscribe();
        let shared = PlaybackShared::new(48_000, 2, 1.0, SpectrumTap::new());
        let mut progress = ProgressTracker::new();
        for end in 0..3 {
            shared.paused.store(false, Ordering::Release);
            shared.decode_complete.store(false, Ordering::Release);
            shared.output_starved.store(true, Ordering::Release);
            publish_progress_if_due("a", &shared, &bus, 1.0, &mut progress);
            publish_progress_if_due("a", &shared, &bus, 1.0, &mut progress);
            assert!(matches!(
                rx.try_recv().unwrap(),
                PlayerEvent::BufferingStart
            ));
            assert!(rx.try_recv().is_err());
            match end {
                0 => shared.output_starved.store(false, Ordering::Release),
                1 => shared.paused.store(true, Ordering::Release),
                _ => shared.decode_complete.store(true, Ordering::Release),
            }
            publish_progress_if_due("a", &shared, &bus, 1.0, &mut progress);
            assert!(matches!(rx.try_recv().unwrap(), PlayerEvent::BufferingEnd));
            assert!(rx.try_recv().is_err());
        }
    }

    #[test]
    fn i16_passthrough_requires_unprocessed_unity_gain_and_exact_format() {
        let info = stream_info(48_000, 16, 2);
        let config = StreamConfig {
            channels: 2,
            sample_rate: 48_000,
            buffer_size: BufferSize::Default,
        };
        let mut dsp = DspSettings::default();
        assert!(prefer_unprocessed_i16(&info, 1.0, &dsp, &config));
        assert!(!prefer_unprocessed_i16(&info, 0.9, &dsp, &config));
        dsp.enabled = true;
        dsp.preamp = -1.0;
        assert!(!prefer_unprocessed_i16(&info, 1.0, &dsp, &config));
        assert_eq!(
            exclusive_bit_preference(
                &stream_info(48_000, 16, 2),
                1.0,
                &DspSettings::default(),
                &config
            ),
            ExclusiveBitPreference::Prefer16BitPassthrough
        );
        assert_eq!(
            exclusive_bit_preference(
                &stream_info(48_000, 16, 2),
                0.9,
                &DspSettings::default(),
                &config
            ),
            ExclusiveBitPreference::Prefer24BitWith16Fallback
        );
        assert_eq!(
            exclusive_bit_preference(
                &stream_info(48_000, 0, 2),
                1.0,
                &DspSettings::default(),
                &config
            ),
            ExclusiveBitPreference::Require24BitOrHigher
        );
        assert_eq!(
            exclusive_bit_preference(
                &stream_info(48_000, 24, 2),
                1.0,
                &DspSettings::default(),
                &config
            ),
            ExclusiveBitPreference::Require24BitOrHigher
        );
        let mut dither = TpdfDither::default();
        for input in i16::MIN..=i16::MAX {
            assert_eq!(
                quantize_i16_tpdf(f32::from(input) / 32_768.0, &mut dither),
                input
            );
        }
    }

    fn stream_info(rate: u32, bits: u16, channels: u16) -> StreamInfo {
        StreamInfo {
            sample_rate: seraph_core::SampleRate(rate),
            bit_depth: seraph_core::BitDepth(bits),
            channels: seraph_core::Channels(channels),
            duration_seconds: 1.0,
        }
    }

    #[test]
    fn output_format_event_reports_exclusive_24_in_32_as_24_bit() {
        let event = output_format_event(
            "t",
            OutputDriver::WasapiExclusive,
            SampleFormat::I32,
            96_000,
            2,
            &stream_info(96_000, 24, 2),
        );
        match event {
            PlayerEvent::OutputFormat {
                track_id,
                mode,
                source_bits,
                output_rate,
                output_bits,
                output_float,
                output_channels,
                ..
            } => {
                assert_eq!(track_id, "t");
                assert_eq!(mode, "exclusive");
                assert_eq!(source_bits, 24);
                assert_eq!((output_rate, output_bits, output_channels), (96_000, 24, 2));
                assert!(!output_float);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn output_format_event_reports_shared_float_and_rate_change() {
        // 设备不支持源采样率时退回默认配置：源 5.1 / 96 kHz → 立体声 48 kHz float
        let event = output_format_event(
            "t",
            OutputDriver::Shared,
            SampleFormat::F32,
            48_000,
            2,
            &stream_info(96_000, 0, 6),
        );
        match event {
            PlayerEvent::OutputFormat {
                mode,
                source_rate,
                source_bits,
                source_channels,
                output_rate,
                output_bits,
                output_float,
                output_channels,
                ..
            } => {
                assert_eq!(mode, "shared");
                assert_eq!((source_rate, source_bits, source_channels), (96_000, 0, 6));
                assert_eq!((output_rate, output_bits, output_channels), (48_000, 32, 2));
                assert!(output_float);
            }
            other => panic!("unexpected {other:?}"),
        }
        // 共享模式的 I32 是满 32 位，不套用独占的 24-in-32 约定
        let shared_i32 = output_format_event(
            "t",
            OutputDriver::Shared,
            SampleFormat::I32,
            44_100,
            2,
            &stream_info(44_100, 16, 2),
        );
        assert!(matches!(
            shared_i32,
            PlayerEvent::OutputFormat {
                output_bits: 32,
                output_float: false,
                ..
            }
        ));
    }

    fn adapt(input: &[f32], in_rate: u32, in_ch: usize, out_rate: u32, out_ch: usize) -> Vec<f32> {
        let mut resampler =
            StatefulSincResampler::new(in_rate.max(1), out_rate.max(1), out_ch.max(1))
                .expect("resampler");
        let mut remap = Vec::new();
        let mut out = Vec::new();
        adapt_samples_into(input, in_ch, out_ch, &mut resampler, &mut remap, &mut out)
            .expect("adapt");
        out
    }

    #[test]
    fn ring_buffer_capacity_is_capped_for_hostile_rates() {
        // R-01 纵深防线：即使越界采样率绕过解码层闸门流到这里，
        // 环形缓冲容量也不得随之爆炸（rtrb 的 Vec::with_capacity 分配失败 = 进程 abort）。
        let hostile = PlaybackShared::new(u32::MAX, 2, 0.7, SpectrumTap::new());
        assert_eq!(hostile.max_buffer_samples, MAX_RING_BUFFER_SAMPLES);
        // L-4 后上限收紧到 ≈196 MB（远低于旧 590 MB 与 rtrb 无上限时的 192 GiB）
        assert!(hostile.max_buffer_samples * std::mem::size_of::<QueuedSample>() < 256 << 20);

        // 常规配置不受影响
        let normal = PlaybackShared::new(48_000, 2, 0.7, SpectrumTap::new());
        assert_eq!(
            normal.max_buffer_samples,
            48_000 * 2 * TARGET_BUFFER_SECONDS
        );
    }

    /// L-4：>192 kHz 或 >2ch 的极端合法格式折减到 1s 预读；
    /// 常规立体声（含 192 kHz 顶格）仍 3s 不变。
    #[test]
    fn ring_buffer_shrinks_for_extreme_but_legal_formats() {
        assert_eq!(ring_buffer_seconds(192_000, 2), TARGET_BUFFER_SECONDS);
        assert_eq!(ring_buffer_seconds(44_100, 2), TARGET_BUFFER_SECONDS);
        assert_eq!(
            ring_buffer_seconds(384_000, 2),
            EXTREME_FORMAT_BUFFER_SECONDS
        );
        assert_eq!(
            ring_buffer_seconds(48_000, 6),
            EXTREME_FORMAT_BUFFER_SECONDS
        );

        // 最坏合法参数（768 kHz × 32ch）：24.58M 样本 ≈ 196 MB，且恰为硬上限
        let worst = PlaybackShared::new(768_000, 32, 0.7, SpectrumTap::new());
        assert_eq!(worst.max_buffer_samples, 768_000 * 32);
        assert_eq!(worst.max_buffer_samples, MAX_RING_BUFFER_SAMPLES);
    }

    #[test]
    fn output_latency_is_clamped_and_converted_from_frames() {
        let shared = PlaybackShared::new(48_000, 2, 0.7, SpectrumTap::new());
        assert_eq!(shared.output_latency_seconds(), 0.0);
        // 独占模式：设备缓冲里尚未播出的帧数 → 秒
        shared.set_output_latency_frames(4_800);
        assert!((shared.output_latency_seconds() - 0.1).abs() < 1e-9);
        // 坏值（NaN / 负数）一律归零，不让歌词定位被污染
        shared.set_output_latency_seconds(f64::NAN);
        assert_eq!(shared.output_latency_seconds(), 0.0);
        shared.set_output_latency_seconds(-0.5);
        assert_eq!(shared.output_latency_seconds(), 0.0);
        shared.set_output_latency_seconds(0.25);
        assert_eq!(shared.output_latency_seconds(), 0.25);
    }

    #[test]
    fn adapts_mono_to_stereo_without_resampling() {
        let output = adapt(&[0.25, -0.5], 44_100, 1, 44_100, 2);
        assert_eq!(output, vec![0.25, 0.25, -0.5, -0.5]);
    }

    #[test]
    fn adapts_stereo_to_mono_by_averaging_channels() {
        let output = adapt(&[0.25, 0.75, -0.5, 0.5], 44_100, 2, 44_100, 1);
        assert_eq!(output, vec![0.5, 0.0]);
    }

    #[test]
    fn resamples_to_target_rate() {
        let output = adapt(&[0.0, 1.0, 0.0, -1.0, 0.0, 1.0, 0.0, -1.0], 4, 1, 2, 1);
        assert!(output.iter().all(|sample| sample.is_finite()));
        assert!(output.iter().all(|sample| sample.abs() <= 1.0));
    }

    #[test]
    fn engine_thread_survives_a_panicking_command() {
        // REL-01：命令处理中任一处 panic 都不能让引擎线程死掉——否则此后所有命令
        // 都返回 "audio thread is not available"，只能重启应用。
        let bus = EventBus::new();
        let events = bus.subscribe();
        let controller = PlaybackController::new(bus);
        controller.set_volume(0.14).unwrap();
        let err = controller
            .send(PlaybackCommand::PanicForTest)
            .expect_err("panicking command must report an error");
        assert!(err.to_string().contains("panicked"), "{err}");
        controller
            .send(PlaybackCommand::AssertVolumeForTest(0.14))
            .unwrap();
        controller
            .set_volume(0.5)
            .expect("engine thread must still serve commands after a panic");
        let mut saw_error = false;
        while let Ok(event) = events.try_recv() {
            saw_error |= matches!(event, PlayerEvent::Error { .. });
        }
        assert!(
            saw_error,
            "panic must be reported to the frontend as an Error event"
        );
    }

    #[test]
    fn playback_controller_returns_audio_thread_errors() {
        let controller = PlaybackController::new(EventBus::new());
        let missing = std::env::temp_dir().join("seraph-audio-missing-fixture.flac");
        let _ = std::fs::remove_file(&missing);

        let err = controller
            .play_file(missing, "missing-track".into(), 0.0)
            .expect_err("missing file should fail in the audio thread");

        assert!(err.to_string().contains("unsupported format"));
    }

    // ---- F-17：下混 ----

    #[test]
    fn downmix_5_1_to_stereo_uses_itu_coefficients() {
        const C: f32 = std::f32::consts::FRAC_1_SQRT_2;
        // FL FR FC LFE BL BR
        let frame = [1.0, 0.0, 1.0, 1.0, 1.0, 0.0];
        let (l, r) = downmix_frame_to_stereo(&frame);
        let norm = 1.0 / (1.0 + 2.0 * C);
        assert!((l - (1.0 + C + C) * norm).abs() < 1e-6);
        // 右声道只应收到 FC 的 0.7071（FR/BR 为 0；LFE 不参与）
        assert!((r - C * norm).abs() < 1e-6);
    }

    #[test]
    fn downmix_quad_keeps_all_four_channels() {
        // 审2-6：4.0 quad = FL FR BL BR，此前 BR（index 3）被当 LFE 丢弃。
        let frame = [0.0, 0.0, 0.0, 1.0];
        let (l, r) = downmix_frame_to_stereo(&frame);
        assert!(l.abs() < 1e-6, "BR 不应进入左声道");
        assert!(r > 0.2, "BR 必须保留在右声道，而不是被当 LFE 丢弃");
        // 对称验证 BL
        let frame = [0.0, 0.0, 1.0, 0.0];
        let (l, r) = downmix_frame_to_stereo(&frame);
        assert!(l > 0.2 && r.abs() < 1e-6);
    }

    #[test]
    fn downmix_5_0_keeps_back_pair() {
        // 审2-6：5.0 = FL FR FC BL BR，此前 BL（index 3）被当 LFE 丢弃。
        let frame = [0.0, 0.0, 0.0, 1.0, 0.0];
        let (l, r) = downmix_frame_to_stereo(&frame);
        assert!(l > 0.2, "5.0 的 BL 必须保留在左声道");
        assert!(r.abs() < 1e-6);
        let frame = [0.0, 0.0, 0.0, 0.0, 1.0];
        let (l, r) = downmix_frame_to_stereo(&frame);
        assert!(r > 0.2, "5.0 的 BR 必须保留在右声道");
        assert!(l.abs() < 1e-6);
    }

    #[test]
    fn downmix_preserves_center_channel() {
        // 只有中置有信号（人声场景），下混后左右均应保留能量
        let frame = [0.0, 0.0, 1.0, 0.0, 0.0, 0.0];
        let (l, r) = downmix_frame_to_stereo(&frame);
        assert!(l > 0.2 && (l - r).abs() < 1e-6);
    }

    #[test]
    fn downmix_full_scale_does_not_clip() {
        let frame = [1.0_f32; 6];
        let (l, r) = downmix_frame_to_stereo(&frame);
        assert!(l <= 1.0 + 1e-6 && r <= 1.0 + 1e-6);
    }

    #[test]
    fn upmix_stereo_fills_extra_channels_with_silence() {
        let mut out = Vec::new();
        remap_channels_into(&[0.3, -0.3], 2, 6, &mut out);
        assert_eq!(out, vec![0.3, -0.3, 0.0, 0.0, 0.0, 0.0]);
    }

    #[test]
    fn remap_5_1_to_stereo_goes_through_downmix() {
        let mut out = Vec::new();
        remap_channels_into(&[0.0, 0.5, 0.0, 0.9, 0.0, 0.0], 6, 2, &mut out);
        assert_eq!(out.len(), 2);
        assert!(out[0].abs() < 1e-6, "左声道不应包含 FR/LFE");
        assert!(out[1] > 0.0, "FR 应保留在右声道");
    }

    // ---- F-14：量化 ----

    #[test]
    fn quantize_i16_rounds_and_clamps() {
        assert_eq!(quantize_i16(0.0), 0);
        assert_eq!(quantize_i16(1.0), 32_767); // +1.0 被 clamp
        assert_eq!(quantize_i16(-1.0), -32_768);
        assert_eq!(quantize_i16(2.0), 32_767);
        assert_eq!(quantize_i16(-2.0), -32_768);
        // round 而非截尾：0.6 LSB → 1
        assert_eq!(quantize_i16(0.6 / 32_768.0), 1);
        assert_eq!(quantize_i16(-0.6 / 32_768.0), -1);
    }

    #[test]
    fn quantize_unsigned_silence_is_half_scale() {
        assert_eq!(quantize_u16(0.0), 32_768);
        assert_eq!(quantize_u8(0.0), 128);
        assert_eq!(quantize_u16(-1.0), 0);
        assert_eq!(quantize_u16(1.0), 65_535);
        assert_eq!(quantize_u8(1.0), 255);
    }

    #[test]
    fn quantize_i24_and_i32_full_scale() {
        assert_eq!(quantize_i24(0.0), 0);
        assert_eq!(quantize_i24(-1.0), -8_388_608);
        assert_eq!(quantize_i24(1.0), 8_388_607);
        assert_eq!(quantize_i32(-1.0), i32::MIN);
        assert_eq!(quantize_i32(1.0), i32::MAX);
    }

    #[test]
    fn tpdf_dither_stays_within_one_lsb() {
        let mut dither = TpdfDither::default();
        for _ in 0..10_000 {
            let noise = dither.next_tpdf();
            assert!(noise > -1.0 && noise < 1.0);
        }
    }

    // ---- F-1：增益斜坡 ----

    #[test]
    fn ramp_gain_reaches_target_within_window() {
        let rate = 48_000_u32;
        let step = gain_ramp_step(rate);
        let mut gain = 0.0_f32;
        let samples_needed = (GAIN_RAMP_SECONDS * rate as f32).ceil() as usize + 1;
        for _ in 0..samples_needed {
            gain = ramp_gain(gain, 1.0, step);
        }
        assert!((gain - 1.0).abs() < 1e-6);
        // ramp-out 回到精确 0（静音快路径依赖 gain <= 0.0）
        for _ in 0..samples_needed {
            gain = ramp_gain(gain, 0.0, step);
        }
        assert_eq!(gain, 0.0);
    }

    #[test]
    fn ramp_gain_moves_monotonically() {
        let step = gain_ramp_step(44_100);
        let g1 = ramp_gain(0.0, 0.7, step);
        let g2 = ramp_gain(g1, 0.7, step);
        assert!(g1 > 0.0 && g2 > g1 && g2 <= 0.7);
    }

    // ---- F-11：代际比较 ----

    #[test]
    fn generation_comparison_accepts_current_and_newer() {
        assert!(generation_is_current(5, 5));
        assert!(generation_is_current(6, 5), "更新代必须被接受");
        assert!(!generation_is_current(4, 5), "旧代必须被丢弃");
        // wrapping 边界
        assert!(generation_is_current(0, u32::MAX));
        assert!(!generation_is_current(u32::MAX, 0));
    }

    // ---- F-3：seek 钳制 ----

    #[test]
    fn clamp_seek_respects_duration_margin() {
        assert_eq!(clamp_seek_seconds(-5.0, 100.0), 0.0);
        assert_eq!(clamp_seek_seconds(50.0, 100.0), 50.0);
        assert!((clamp_seek_seconds(100.0, 100.0) - 99.9).abs() < 1e-9);
        assert!((clamp_seek_seconds(500.0, 100.0) - 99.9).abs() < 1e-9);
        // duration 未知时透传
        assert_eq!(clamp_seek_seconds(42.0, 0.0), 42.0);
        // 极短曲目不会钳成负数
        assert_eq!(clamp_seek_seconds(1.0, 0.05), 0.0);
    }
}
