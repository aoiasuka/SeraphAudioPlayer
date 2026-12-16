//! 唯一的 tap 读侧。IPC 续租需求并读取已完成帧，FFT / 声学分析在专用线程执行。

use crate::ipc::error::{IpcError, IpcResult};
use crate::visualizer_wire::{encode_analysis_frame, encode_spectrum_frame};
use parking_lot::{Condvar, Mutex};
use seraph_audio::{SpectrumTap, TapMeta};
use seraph_visualizer::{AnalysisEngine, AnalysisFeatures, SimpleVisualizer, Visualizer};
use serde::Deserialize;
use std::{
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};

const FRAME_INTERVAL: Duration = Duration::from_millis(16);
const DEMAND_LEASE: Duration = Duration::from_millis(250);

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameRequest {
    pub session_id: String,
    pub request_id: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AnalysisDemand {
    pub spectrum: bool,
    pub loudness: bool,
    pub levels: bool,
    pub field: bool,
    pub scope: bool,
    /// 声场散点每帧要多少对样本。画布大时显示端会多要（480 / 960 / 1440 三档），
    /// 不给就是默认档；超出上限的值由分析引擎钳住。
    pub field_points: u16,
    /// 可视化计算周期；输出画质变化不重置连续音频分析。
    pub interval_ms: u16,
}

impl Default for AnalysisDemand {
    fn default() -> Self {
        Self {
            spectrum: true,
            loudness: true,
            levels: true,
            field: true,
            scope: true,
            field_points: seraph_visualizer::analysis::DEFAULT_SCATTER_PAIRS as u16,
            interval_ms: 16,
        }
    }
}

impl AnalysisDemand {
    fn features(self) -> AnalysisFeatures {
        AnalysisFeatures {
            loudness: self.loudness,
            levels: self.levels,
            stereo: self.field,
            waveform: self.scope,
            scatter_pairs: usize::from(self.field_points),
        }
    }

    pub fn is_empty(self) -> bool {
        !self.spectrum && !self.loudness && !self.levels && !self.field && !self.scope
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Demand {
    Sidebar,
    Analysis(AnalysisDemand),
}

impl Demand {
    fn interval(self) -> Duration {
        match self {
            Self::Sidebar => FRAME_INTERVAL,
            Self::Analysis(demand) => {
                Duration::from_millis(u64::from(demand.interval_ms.clamp(16, 100)))
            }
        }
    }
}

/// 侧栏频谱的一帧。经 `visualizer_wire` 编码成二进制后出 IPC（VIZ-01）。
#[derive(Debug, Clone)]
pub struct SpectrumFrameDto {
    pub bins: Vec<f32>,
    pub peak_left: f32,
    pub peak_right: f32,
    pub request_id: String,
    pub sequence: u64,
}

/// 分析页 / 沉浸页的一帧。经 `visualizer_wire` 编码成二进制后出 IPC（VIZ-01）。
#[derive(Debug, Clone)]
pub struct AnalysisFrameDto {
    pub spectrum: Vec<f32>,
    pub peak_left: f32,
    pub peak_right: f32,
    pub rms_left: f32,
    pub rms_right: f32,
    pub momentary_lufs: Option<f32>,
    pub short_term_lufs: Option<f32>,
    pub integrated_lufs: Option<f32>,
    pub loudness_range_lu: Option<f32>,
    pub true_peak_db: Option<f32>,
    pub true_peak_max_db: Option<f32>,
    pub correlation: f32,
    pub scatter: Vec<f32>,
    pub waveform: Vec<i16>,
    pub sample_rate: u32,
    pub request_id: String,
    pub sequence: u64,
}

#[derive(Default)]
struct Frames {
    spectrum: Option<SpectrumFrameDto>,
    analysis: Option<AnalysisFrameDto>,
}

#[derive(Clone)]
struct Subscription {
    request: FrameRequest,
    demand: Demand,
    renewed_at: Instant,
    revision: u64,
}

#[derive(Default)]
struct Control {
    started: bool,
    stopped: bool,
    revision: u64,
    reset: u64,
    subscription: Option<Subscription>,
    frames: Frames,
    error: Option<IpcError>,
}

struct VisualizerDiagnostics {
    enabled: bool,
    encode_count: AtomicU64,
    encode_total_us: AtomicU64,
    encode_max_us: AtomicU64,
}

impl Default for VisualizerDiagnostics {
    fn default() -> Self {
        Self {
            enabled: std::env::var_os("SERAPH_ANALYSIS_DIAGNOSTICS")
                .is_some_and(|value| value == "1"),
            encode_count: AtomicU64::new(0),
            encode_total_us: AtomicU64::new(0),
            encode_max_us: AtomicU64::new(0),
        }
    }
}

impl VisualizerDiagnostics {
    fn record_encode(&self, started: Option<Instant>) {
        if let Some(started) = started {
            let micros = started.elapsed().as_micros().min(u128::from(u64::MAX)) as u64;
            self.encode_count.fetch_add(1, Ordering::Relaxed);
            self.encode_total_us.fetch_add(micros, Ordering::Relaxed);
            self.encode_max_us.fetch_max(micros, Ordering::Relaxed);
        }
    }
}

#[derive(Default)]
struct Shared {
    control: Mutex<Control>,
    wake: Condvar,
    diagnostics: VisualizerDiagnostics,
}

pub(crate) struct VisualizerService {
    tap: Arc<SpectrumTap>,
    shared: Arc<Shared>,
}

impl VisualizerService {
    pub(crate) fn new(tap: Arc<SpectrumTap>) -> Self {
        Self {
            tap,
            shared: Arc::new(Shared::default()),
        }
    }

    fn touch(
        &self,
        request: FrameRequest,
        demand: Demand,
    ) -> IpcResult<parking_lot::MutexGuard<'_, Control>> {
        if request.session_id.len() > 256 || request.request_id.len() > 256 {
            return Err(IpcError::invalid_input("分析会话标识过长"));
        }
        let mut control = self.shared.control.lock();
        if !control.started {
            let shared = Arc::clone(&self.shared);
            let tap = Arc::clone(&self.tap);
            thread::Builder::new()
                .name("seraph-analysis".into())
                .spawn(move || run_worker(shared, tap))
                .map_err(|err| IpcError::from(format!("无法启动分析线程：{err}")))?;
            control.started = true;
        }
        let same = control
            .subscription
            .as_ref()
            .is_some_and(|previous| previous.request == request && previous.demand == demand);
        if same {
            control
                .subscription
                .as_mut()
                .expect("subscription exists")
                .renewed_at = Instant::now();
        } else {
            control.revision += 1;
            control.subscription = Some(Subscription {
                request,
                demand,
                renewed_at: Instant::now(),
                revision: control.revision,
            });
            control.frames = Frames::default();
            control.error = None;
        }
        self.shared.wake.notify_one();
        Ok(control)
    }

    /// 续租侧栏频谱需求并取最新一帧的二进制编码；还没有帧时返回空字节串。
    /// 在控制锁内直接从帧引用编码，不再先克隆一份 DTO。
    pub(crate) fn spectrum_bytes(&self, request: FrameRequest) -> IpcResult<Vec<u8>> {
        let control = self.touch(request, Demand::Sidebar)?;
        if let Some(error) = &control.error {
            return Err(error.clone());
        }
        let started = self.shared.diagnostics.enabled.then(Instant::now);
        let bytes = control
            .frames
            .spectrum
            .as_ref()
            .map(encode_spectrum_frame)
            .unwrap_or_default();
        self.shared.diagnostics.record_encode(started);
        Ok(bytes)
    }

    /// 续租分析需求并取最新一帧的二进制编码；需求为空或还没有帧时返回空字节串。
    pub(crate) fn analysis_bytes(
        &self,
        request: FrameRequest,
        demand: AnalysisDemand,
    ) -> IpcResult<Vec<u8>> {
        if demand.is_empty() {
            return Ok(Vec::new());
        }
        let control = self.touch(request, Demand::Analysis(demand))?;
        if let Some(error) = &control.error {
            return Err(error.clone());
        }
        let started = self.shared.diagnostics.enabled.then(Instant::now);
        let bytes = control
            .frames
            .analysis
            .as_ref()
            .map(encode_analysis_frame)
            .unwrap_or_default();
        self.shared.diagnostics.record_encode(started);
        Ok(bytes)
    }

    pub(crate) fn reset(&self) {
        let mut control = self.shared.control.lock();
        control.reset += 1;
        control.frames = Frames::default();
        self.shared.wake.notify_one();
    }
}

impl Drop for VisualizerService {
    fn drop(&mut self) {
        self.shared.control.lock().stopped = true;
        self.shared.wake.notify_one();
    }
}

struct AnalysisHub {
    meta: TapMeta,
    sidebar: Option<SimpleVisualizer>,
    spectrum: Option<SimpleVisualizer>,
    analysis: AnalysisEngine,
    loudness_session: Option<String>,
}

impl AnalysisHub {
    fn new(meta: TapMeta) -> Self {
        Self {
            meta,
            sidebar: None,
            spectrum: None,
            analysis: AnalysisEngine::new(meta.sample_rate, meta.channels),
            loudness_session: None,
        }
    }

    fn reset_continuity(&mut self) {
        if let Some(fft) = &self.sidebar {
            fft.reset();
        }
        if let Some(fft) = &self.spectrum {
            fft.reset();
        }
        self.analysis.reset_continuity();
    }

    /// 返回是否丢弃旧会话/隐藏期间积压的 PCM；同会话质量调整必须继续处理完整样本。
    fn prepare_subscription(
        &mut self,
        subscription: &Subscription,
        previous: Option<&Subscription>,
        reset: bool,
        idle: bool,
    ) -> bool {
        // 仅请求响度的页面拥有累计统计。沉浸分析和侧栏可借用工作线程，
        // 切换订阅时清滑窗，但保留原页面的积分、LRA 和真峰最大值。
        let measures_loudness = matches!(subscription.demand, Demand::Analysis(d) if d.loudness);
        let session = &subscription.request.session_id;
        let new_session = measures_loudness && self.loudness_session.as_ref() != Some(session);
        if reset || new_session {
            self.analysis.reset_session();
            self.loudness_session = measures_loudness.then(|| session.clone());
        }
        // SOLO 不改变轮询身份。只重置中断的仪表，避免丢弃响度的连续样本。
        if !idle && !reset {
            if let Some(old) = previous.filter(|old| old.request == subscription.request) {
                match (old.demand, subscription.demand) {
                    (Demand::Sidebar, Demand::Sidebar) => return false,
                    (Demand::Analysis(a), Demand::Analysis(b)) if a.loudness == b.loudness => {
                        if a.spectrum != b.spectrum {
                            if let Some(fft) = &self.spectrum {
                                fft.reset();
                            }
                        }
                        if a.scope != b.scope {
                            self.analysis.reset_waveform();
                        }
                        return false;
                    }
                    _ => {}
                }
            }
        }
        self.reset_continuity();
        true
    }

    fn compute(
        &mut self,
        samples: &[f32],
        subscription: &Subscription,
        sequence: u64,
    ) -> IpcResult<Frames> {
        let mut frames = Frames::default();
        if samples.is_empty() {
            return Ok(frames);
        }
        let request_id = subscription.request.request_id.clone();
        match subscription.demand {
            Demand::Sidebar => {
                let fft = get_fft(&mut self.sidebar, 2048, 48, self.meta)?;
                fft.push_samples(samples)
                    .map_err(|err| IpcError::from(err.to_string()))?;
                frames.spectrum = fft.latest_frame().map(|frame| SpectrumFrameDto {
                    bins: frame.bins,
                    peak_left: frame.peak_left,
                    peak_right: frame.peak_right,
                    request_id,
                    sequence,
                });
            }
            Demand::Analysis(demand) => {
                let spectrum = if demand.spectrum {
                    let fft = get_fft(&mut self.spectrum, 4096, 96, self.meta)?;
                    fft.push_samples(samples)
                        .map_err(|err| IpcError::from(err.to_string()))?;
                    fft.latest_frame()
                        .map(|frame| frame.bins)
                        .unwrap_or_default()
                } else {
                    Vec::new()
                };
                let features = demand.features();
                self.analysis.push_with_features(samples, features);
                let snapshot = self.analysis.snapshot_with_features(features);
                frames.analysis = Some(AnalysisFrameDto {
                    spectrum,
                    peak_left: snapshot.peak_left,
                    peak_right: snapshot.peak_right,
                    rms_left: snapshot.rms_left,
                    rms_right: snapshot.rms_right,
                    momentary_lufs: snapshot.momentary_lufs,
                    short_term_lufs: snapshot.short_term_lufs,
                    integrated_lufs: snapshot.integrated_lufs,
                    loudness_range_lu: snapshot.loudness_range_lu,
                    true_peak_db: snapshot.true_peak_db,
                    true_peak_max_db: snapshot.true_peak_max_db,
                    correlation: snapshot.correlation,
                    scatter: snapshot.scatter,
                    waveform: snapshot.waveform,
                    sample_rate: self.meta.sample_rate,
                    request_id,
                    sequence,
                });
            }
        }
        Ok(frames)
    }
}

fn get_fft(
    slot: &mut Option<SimpleVisualizer>,
    size: usize,
    bins: usize,
    meta: TapMeta,
) -> IpcResult<&SimpleVisualizer> {
    if slot.is_none() {
        *slot = Some(
            SimpleVisualizer::new(size, bins, meta.channels, meta.sample_rate)
                .map_err(|err| IpcError::from(format!("频谱初始化失败：{err}")))?,
        );
    }
    Ok(slot.as_ref().expect("FFT initialized"))
}

fn run_worker(shared: Arc<Shared>, tap: Arc<SpectrumTap>) {
    let mut hub: Option<AnalysisHub> = None;
    let mut samples = Vec::with_capacity(64 * 1024);
    let mut previous: Option<Subscription> = None;
    let mut last_reset = 0;
    let mut next_frame = Instant::now();
    let mut sequence = 0;
    let mut idle = true;
    let mut measured_at = Instant::now();
    let mut measured_frames = 0_u64;
    let mut compute_total_us = 0_u64;
    let mut compute_max_us = 0_u64;
    let mut scheduling_max_us = 0_u64;
    loop {
        let (subscription, reset) = {
            let mut control = shared.control.lock();
            loop {
                if control.stopped {
                    return;
                }
                if let Some(subscription) = &control.subscription {
                    if subscription.renewed_at.elapsed() < DEMAND_LEASE {
                        let now = Instant::now();
                        let remaining = next_frame.saturating_duration_since(now);
                        if remaining.is_zero() {
                            break (subscription.clone(), control.reset);
                        }
                        shared.wake.wait_for(&mut control, remaining);
                        continue;
                    }
                }
                idle = true;
                shared.wake.wait(&mut control);
                next_frame = Instant::now();
            }
        };
        samples.clear();
        let mut meta = tap.drain(&mut samples);
        meta.channels = meta.channels.max(1);
        meta.sample_rate = meta.sample_rate.max(8_000);
        if hub.as_ref().is_none_or(|hub| hub.meta != meta) {
            hub = Some(AnalysisHub::new(meta));
        }
        let current = hub.as_mut().expect("hub initialized");
        if current.prepare_subscription(&subscription, previous.as_ref(), reset != last_reset, idle)
        {
            // 旧曲目、隐藏期间和上一订阅积压的数据不进入新一轮分析。
            samples.clear();
        }
        idle = false;
        last_reset = reset;
        sequence += 1;
        let started = shared.diagnostics.enabled.then(Instant::now);
        if let Some(started) = started {
            scheduling_max_us = scheduling_max_us
                .max(started.saturating_duration_since(next_frame).as_micros() as u64);
        }
        let result = current.compute(&samples, &subscription, sequence);
        if let Some(started) = started {
            let micros = started.elapsed().as_micros() as u64;
            compute_total_us += micros;
            compute_max_us = compute_max_us.max(micros);
            measured_frames += 1;
            if measured_at.elapsed() >= Duration::from_secs(5) {
                let encode_count = shared.diagnostics.encode_count.swap(0, Ordering::Relaxed);
                let encode_total_us = shared
                    .diagnostics
                    .encode_total_us
                    .swap(0, Ordering::Relaxed);
                let encode_max_us = shared.diagnostics.encode_max_us.swap(0, Ordering::Relaxed);
                tracing::info!(target: "seraph_analysis_performance",
                    frames = measured_frames,
                    compute_avg_us = compute_total_us / measured_frames.max(1),
                    compute_max_us, scheduling_max_us, encode_count,
                    encode_avg_us = encode_total_us / encode_count.max(1), encode_max_us,
                    interval_ms = subscription.demand.interval().as_millis() as u64,
                    "声学分析后台性能（五秒汇总）");
                measured_at = Instant::now();
                measured_frames = 0;
                compute_total_us = 0;
                compute_max_us = 0;
                scheduling_max_us = 0;
            }
        }
        next_frame = (next_frame + subscription.demand.interval()).max(Instant::now());
        previous = Some(subscription.clone());
        let mut control = shared.control.lock();
        // IPC 在计算期间可能切换需求/曲目；旧结果绝不发布到新请求。
        if control.reset == reset
            && control
                .subscription
                .as_ref()
                .is_some_and(|active| active.revision == subscription.revision)
        {
            match result {
                Ok(frames) => {
                    if frames.spectrum.is_some() {
                        control.frames.spectrum = frames.spectrum;
                    }
                    if frames.analysis.is_some() {
                        control.frames.analysis = frames.analysis;
                    }
                    control.error = None;
                }
                Err(error) => {
                    control.error = Some(error);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_quality_change_preserves_fft_and_loudness_continuity() {
        let mut hub = AnalysisHub::new(TapMeta {
            channels: 2,
            sample_rate: 48_000,
        });
        let initial = Subscription {
            request: FrameRequest {
                session_id: "track".into(),
                request_id: "track:1".into(),
            },
            demand: Demand::Analysis(AnalysisDemand {
                field_points: 1440,
                ..AnalysisDemand::default()
            }),
            renewed_at: Instant::now(),
            revision: 1,
        };
        let samples: Vec<f32> = (0..48_000)
            .flat_map(|i| {
                let sample = (i as f32 * std::f32::consts::TAU * 440.0 / 48_000.0).sin() * 0.3;
                [sample, sample]
            })
            .collect();
        assert!(hub.prepare_subscription(&initial, None, false, true));
        let before = hub
            .compute(&samples, &initial, 1)
            .unwrap()
            .analysis
            .unwrap();
        assert!(before.integrated_lufs.is_some());
        let lower = Subscription {
            demand: Demand::Analysis(AnalysisDemand {
                field_points: 480,
                interval_ms: 32,
                ..AnalysisDemand::default()
            }),
            revision: 2,
            ..initial.clone()
        };
        assert!(!hub.prepare_subscription(&lower, Some(&initial), false, false));
        assert_eq!(
            hub.analysis.snapshot().integrated_lufs,
            before.integrated_lufs
        );
        let after = hub
            .compute(&samples[..3072], &lower, 2)
            .unwrap()
            .analysis
            .unwrap();
        assert_eq!(after.spectrum.len(), 96);
        assert!(!after.scatter.is_empty() && after.scatter.len() <= 480 * 2);
        assert!(after.integrated_lufs.is_some());
        assert_eq!(after.request_id, initial.request.request_id);
        assert_eq!(after.sequence, 2);
        let other = Subscription {
            request: FrameRequest {
                session_id: "other-track".into(),
                request_id: "other-track:1".into(),
            },
            ..lower.clone()
        };
        assert!(hub.prepare_subscription(&other, Some(&lower), false, false));
        assert!(hub.analysis.snapshot().integrated_lufs.is_none());
    }

    #[test]
    fn immersive_subscription_preserves_only_the_owning_pages_statistics() {
        let mut hub = AnalysisHub::new(TapMeta {
            channels: 2,
            sample_rate: 48_000,
        });
        let subscription = |id: &str, loudness| Subscription {
            request: FrameRequest {
                session_id: id.into(),
                request_id: id.into(),
            },
            demand: Demand::Analysis(AnalysisDemand {
                loudness,
                ..AnalysisDemand::default()
            }),
            renewed_at: Instant::now(),
            revision: 1,
        };
        let page = subscription("page", true);
        let immersive = subscription("immersive", false);
        let next = subscription("new-track", true);
        hub.prepare_subscription(&page, None, false, true);
        hub.analysis.push(&[0.5, -0.5].repeat(48_000));
        let before = hub.analysis.snapshot();
        assert!(before.integrated_lufs.is_some());
        assert!(hub.prepare_subscription(&immersive, Some(&page), false, false));
        hub.compute(&[0.9; 2048], &immersive, 1).unwrap();
        assert!(hub.prepare_subscription(&page, Some(&immersive), false, false));
        let after = hub.analysis.snapshot();
        assert_eq!(after.integrated_lufs, before.integrated_lufs);
        assert_eq!(after.true_peak_max_db, before.true_peak_max_db);
        assert!(after.momentary_lufs.is_none());
        hub.prepare_subscription(&immersive, Some(&page), false, false);
        hub.prepare_subscription(&next, Some(&immersive), false, false);
        assert!(hub.analysis.snapshot().integrated_lufs.is_none());
        assert!(hub.analysis.snapshot().true_peak_max_db.is_none());
    }

    #[test]
    fn solo_preserves_loudness_and_waterfall_and_drops_hidden_buffers() {
        let mut hub = AnalysisHub::new(TapMeta {
            channels: 2,
            sample_rate: 48_000,
        });
        let all = Subscription {
            request: FrameRequest::default(),
            demand: Demand::Analysis(AnalysisDemand::default()),
            renewed_at: Instant::now(),
            revision: 1,
        };
        let field = Subscription {
            demand: Demand::Analysis(AnalysisDemand {
                scope: false,
                levels: false,
                ..AnalysisDemand::default()
            }),
            ..all.clone()
        };
        let samples = [0.3, 0.3, -0.3, -0.3].repeat(96_000);
        hub.prepare_subscription(&all, None, false, true);
        let before = hub.compute(&samples, &all, 1).unwrap().analysis.unwrap();
        assert!(before.short_term_lufs.is_some());
        assert!(!hub.prepare_subscription(&field, Some(&all), false, false));
        let solo = hub
            .compute(&samples[..1024], &field, 2)
            .unwrap()
            .analysis
            .unwrap();
        assert!(solo.waveform.is_empty());
        assert!(solo.short_term_lufs.is_some() && solo.integrated_lufs.is_some());
        assert_eq!(solo.spectrum.len(), 96);
        assert!(!hub.prepare_subscription(&all, Some(&field), false, false));
        let after = hub
            .compute(&samples[..1024], &all, 3)
            .unwrap()
            .analysis
            .unwrap();
        assert!(after.short_term_lufs.is_some());
        assert_eq!(after.spectrum.len(), 96);
        assert_eq!(after.waveform.len(), 1024);
    }

    #[test]
    #[ignore = "手动测量同一段合成音频的分析计算和二进制帧大小"]
    fn measure_solo_frames() {
        let samples: Vec<_> = (0..768)
            .flat_map(|i| {
                let s = (i as f32 * std::f32::consts::TAU * 440.0 / 48_000.0).sin() * 0.3;
                [s, -s]
            })
            .collect();
        for (name, levels, field, scope) in [
            ("all", true, true, true),
            ("scope", false, false, true),
            ("field", false, true, false),
        ] {
            let mut hub = AnalysisHub::new(TapMeta {
                channels: 2,
                sample_rate: 48_000,
            });
            let sub = Subscription {
                request: FrameRequest {
                    session_id: "track".into(),
                    request_id: "track:1".into(),
                },
                demand: Demand::Analysis(AnalysisDemand {
                    levels,
                    field,
                    scope,
                    field_points: 960,
                    ..AnalysisDemand::default()
                }),
                renewed_at: Instant::now(),
                revision: 1,
            };
            let mut times = vec![];
            let mut bytes = 0;
            for i in 0..1100 {
                let start = Instant::now();
                let frame = hub.compute(&samples, &sub, i).unwrap().analysis.unwrap();
                if i >= 100 {
                    times.push(start.elapsed().as_nanos());
                    bytes = encode_analysis_frame(&frame).len();
                }
            }
            times.sort_unstable();
            println!(
                "{name} {bytes} bytes P50 {} ns P95 {} ns",
                times[499], times[949]
            );
        }
    }

    #[test]
    fn feature_change_and_resume_still_reset_continuity() {
        let mut hub = AnalysisHub::new(TapMeta {
            channels: 2,
            sample_rate: 48_000,
        });
        let previous = Subscription {
            request: FrameRequest::default(),
            demand: Demand::Analysis(AnalysisDemand::default()),
            renewed_at: Instant::now(),
            revision: 1,
        };
        let changed = Subscription {
            demand: Demand::Analysis(AnalysisDemand {
                loudness: false,
                ..AnalysisDemand::default()
            }),
            revision: 2,
            ..previous.clone()
        };
        assert!(hub.prepare_subscription(&changed, Some(&previous), false, false));
        assert!(hub.prepare_subscription(&previous, Some(&previous), false, true));
        assert!(hub.prepare_subscription(&previous, Some(&previous), true, false));
    }

    #[test]
    fn legacy_demand_defaults_to_16ms_and_interval_is_bounded() {
        let demand: AnalysisDemand = serde_json::from_str(r#"{"fieldPoints":960}"#).unwrap();
        assert_eq!(demand.interval_ms, 16);
        assert_eq!(
            Demand::Analysis(AnalysisDemand {
                interval_ms: 0,
                ..demand
            })
            .interval(),
            FRAME_INTERVAL
        );
        assert_eq!(
            Demand::Analysis(AnalysisDemand {
                interval_ms: u16::MAX,
                ..demand
            })
            .interval(),
            Duration::from_millis(100)
        );
    }

    #[test]
    fn sidebar_never_initializes_analysis_fft_or_loudness() {
        let mut hub = AnalysisHub::new(TapMeta {
            channels: 2,
            sample_rate: 48_000,
        });
        let subscription = Subscription {
            request: FrameRequest::default(),
            demand: Demand::Sidebar,
            renewed_at: Instant::now(),
            revision: 1,
        };
        let frames = hub.compute(&vec![0.2; 96_000], &subscription, 1).unwrap();
        assert!(frames.spectrum.is_some());
        assert!(hub.spectrum.is_none());
        assert!(hub.analysis.snapshot().integrated_lufs.is_none());
    }

    #[test]
    fn scope_only_does_not_compute_fft_loudness_or_scatter() {
        let mut hub = AnalysisHub::new(TapMeta {
            channels: 2,
            sample_rate: 48_000,
        });
        let demand = AnalysisDemand {
            spectrum: false,
            loudness: false,
            levels: false,
            field: false,
            scope: true,
            ..AnalysisDemand::default()
        };
        let subscription = Subscription {
            request: FrameRequest {
                session_id: "track-a".into(),
                request_id: "request-a".into(),
            },
            demand: Demand::Analysis(demand),
            renewed_at: Instant::now(),
            revision: 1,
        };
        let frame = hub
            .compute(&vec![0.2; 96_000], &subscription, 7)
            .unwrap()
            .analysis
            .unwrap();
        assert!(!frame.waveform.is_empty());
        assert!(frame.scatter.is_empty() && frame.spectrum.is_empty());
        assert!(frame.integrated_lufs.is_none() && frame.true_peak_db.is_none());
        assert_eq!(frame.request_id, "request-a");
        assert_eq!(frame.sequence, 7);
        assert!(hub.sidebar.is_none() && hub.spectrum.is_none());
    }
}
