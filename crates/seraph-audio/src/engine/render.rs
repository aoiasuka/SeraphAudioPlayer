//! 实时回调、增益过渡与各 PCM 格式量化。
use super::*;

/// 回调本地渲染状态（F-1/F-11）：不含锁与分配，随输出流生存。
pub(super) struct RenderState {
    accepted: Option<u32>,
    pub(super) observed_generation: u32,
    /// F-1：当前增益，每帧向目标增益（volume 或 0）以固定步长逼近。
    pub(super) gain: f32,
    // 收到本代第一帧才开始统计。连续缺帧跨回调只算一次。
    started: bool,
    starved: bool,
}

impl RenderState {
    pub(super) fn new(observed_generation: u32) -> Self {
        Self {
            accepted: None,
            observed_generation,
            started: false,
            starved: false,
            gain: 0.0, // 起播从 0 ramp-in
        }
    }
}

/// F-14：TPDF dither 噪声源（两个 LCG 均匀噪声之差 → 三角分布，±1 LSB）。
#[derive(Clone)]
pub(crate) struct TpdfDither {
    rng: u32,
}

impl Default for TpdfDither {
    fn default() -> Self {
        Self { rng: 0x1234_5678 }
    }
}

impl TpdfDither {
    fn next_uniform(&mut self) -> f32 {
        self.rng = self.rng.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        (self.rng >> 8) as f32 / 16_777_216.0 // [0, 1)
    }

    /// 三角分布噪声，范围 (-1, 1)（单位：目标格式的 LSB）。
    pub(crate) fn next_tpdf(&mut self) -> f32 {
        self.next_uniform() - self.next_uniform()
    }
}

/// F-1：每帧增益斜坡步长（~5ms 内走完全程 0→1）。
pub(super) fn gain_ramp_step(output_rate: u32) -> f32 {
    1.0 / (GAIN_RAMP_SECONDS * output_rate.max(1) as f32)
}

/// F-1：当前增益向目标增益逼近一步（纯函数，可测）。
pub(super) fn ramp_gain(current: f32, target: f32, step: f32) -> f32 {
    current + (target - current).clamp(-step, step)
}

/// F-11：wrapping 代际比较——`generation` 等于或新于 `observed` 时为 true。
pub(super) fn generation_is_current(generation: u32, observed: u32) -> bool {
    (generation.wrapping_sub(observed) & !PREFETCH) < PREFETCH / 2
}

impl RenderState {
    /// 整帧写入、整帧认领。按包跳过已撤销的预读或旧代样本，不占用输出帧。
    fn prepare_frame(
        &mut self,
        shared: &PlaybackShared,
        consumer: &mut Consumer<QueuedSample>,
        silenced: bool,
        consumed: &mut usize,
    ) -> bool {
        while consumer.slots() >= shared.output_channels {
            let Ok(first) = consumer.peek() else { break };
            let tag = first.generation;
            if tag == self.observed_generation || self.accepted == Some(tag) {
                return true;
            }
            if tag & PREFETCH == 0 {
                // 回调期间 seek 落地。只有硬切才重置增益。
                if generation_is_current(tag, self.observed_generation) {
                    self.observed_generation = tag;
                    self.accepted = None;
                    self.gain = 0.0;
                    *consumed = 0;
                    return true;
                }
            } else if shared.ticket.load(Ordering::Acquire) == tag {
                // 暂停淡出期间若已收到恢复命令，保留新预读，下一次回调再认领。
                if silenced {
                    return false;
                }
                shared.boundary_position.store(
                    shared.frame_position.load(Ordering::Relaxed),
                    Ordering::Relaxed,
                );
                if shared
                    .ticket
                    .compare_exchange(tag, CROSSED, Ordering::AcqRel, Ordering::Acquire)
                    .is_ok()
                {
                    // 旧曲在本回调中的帧不累计到新曲。此前回调的累计值由结算方扣除。
                    *consumed = 0;
                    self.accepted = Some(tag);
                    return true;
                }
            }
            let Ok(chunk) = consumer.read_chunk(consumer.slots()) else {
                break;
            };
            let (a, b) = chunk.as_slices();
            let stale = a
                .iter()
                .chain(b)
                .take_while(|s| s.generation == tag)
                .count();
            chunk.commit(stale);
        }
        false
    }
}

// ---- F-14：统一整数量化（×2^(bits-1) + round + clamp；unsigned 静音点为半量程）----

/// 无 dither 版 i16 量化（基准实现，dither 版在其上叠加 TPDF 噪声；单测用）。
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn quantize_i16(value: f32) -> i16 {
    (value * 32_768.0).round().clamp(-32_768.0, 32_767.0) as i16
}

/// 16bit 输出叠加 TPDF dither（HiFi：消除量化失真的信号相关性）。
///
/// AUD-06：样本本来就落在 16 位格点上时不加 dither——量化误差为零，没有失真需要打散。
/// 16 位源在音量 100%、没开 EQ、没重采样时每个样本都在格点上，于是原样输出（位精确）；
/// 信号一旦被改动过（音量、DSP、重采样、更高位深的源），样本几乎都不在格点上，照常 dither。
pub(crate) fn quantize_i16_tpdf(value: f32, dither: &mut TpdfDither) -> i16 {
    let scaled = value * 32_768.0;
    let dithered = if scaled.fract() == 0.0 {
        scaled
    } else {
        scaled + dither.next_tpdf()
    };
    dithered.round().clamp(-32_768.0, 32_767.0) as i16
}

pub(super) fn quantize_u16(value: f32) -> u16 {
    (value * 32_768.0 + 32_768.0).round().clamp(0.0, 65_535.0) as u16
}

pub(super) fn quantize_i8(value: f32) -> i8 {
    (value * 128.0).round().clamp(-128.0, 127.0) as i8
}

pub(super) fn quantize_u8(value: f32) -> u8 {
    (value * 128.0 + 128.0).round().clamp(0.0, 255.0) as u8
}

pub(crate) fn quantize_i32(value: f32) -> i32 {
    // f64 → i32 的 `as` 转换饱和，天然处理 +2^31 溢出。
    (f64::from(value) * 2_147_483_648.0).round() as i32
}

pub(super) fn quantize_u32(value: f32) -> u32 {
    (f64::from(value) * 2_147_483_648.0 + 2_147_483_648.0).round() as u32
}

pub(super) fn quantize_i64(value: f32) -> i64 {
    (f64::from(value) * 9.223_372_036_854_776e18) as i64
}

pub(super) fn quantize_u64(value: f32) -> u64 {
    (f64::from(value) * 9.223_372_036_854_776e18 + 9.223_372_036_854_776e18) as u64
}

/// 24-in-32 有效位量化（独占模式 I32 容器）。
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn quantize_i24(value: f32) -> i32 {
    (value * 8_388_608.0)
        .round()
        .clamp(-8_388_608.0, 8_388_607.0) as i32
}

/// 24 位量化 + 按需 TPDF dither（AUD-07）。与 16 位同理：落在 24 位格点上的样本原样输出，
/// 其余（浮点解码输出、乘过音量 / DSP 的信号）加 dither 再舍入，不再是无 dither 的硬截断。
/// 用 f64 计算：f32 乘 2^23 之后已经没有小数位可言。
pub(crate) fn quantize_i24_tpdf(value: f32, dither: &mut TpdfDither) -> i32 {
    let scaled = f64::from(value) * 8_388_608.0;
    let dithered = if scaled.fract() == 0.0 {
        scaled
    } else {
        scaled + f64::from(dither.next_tpdf())
    };
    dithered.round().clamp(-8_388_608.0, 8_388_607.0) as i32
}

pub(super) fn render_output_f32(
    data: &mut [f32],
    shared: &PlaybackShared,
    consumer: &mut Consumer<QueuedSample>,
    state: &mut RenderState,
) {
    render_output(data, shared, consumer, state, |sample, value| {
        *sample = value
    });
}

pub(super) fn render_output_f64(
    data: &mut [f64],
    shared: &PlaybackShared,
    consumer: &mut Consumer<QueuedSample>,
    state: &mut RenderState,
) {
    render_output(data, shared, consumer, state, |sample, value| {
        *sample = f64::from(value)
    });
}

pub(super) fn render_output_i16(
    data: &mut [i16],
    shared: &PlaybackShared,
    consumer: &mut Consumer<QueuedSample>,
    state: &mut RenderState,
    dither: &mut TpdfDither,
) {
    render_output(data, shared, consumer, state, |sample, value| {
        *sample = quantize_i16_tpdf(value, dither);
    });
}

pub(super) fn render_output_u16(
    data: &mut [u16],
    shared: &PlaybackShared,
    consumer: &mut Consumer<QueuedSample>,
    state: &mut RenderState,
) {
    render_output(data, shared, consumer, state, |sample, value| {
        *sample = quantize_u16(value.clamp(-1.0, 1.0));
    });
}

pub(super) fn render_output_i8(
    data: &mut [i8],
    shared: &PlaybackShared,
    consumer: &mut Consumer<QueuedSample>,
    state: &mut RenderState,
) {
    render_output(data, shared, consumer, state, |sample, value| {
        *sample = quantize_i8(value.clamp(-1.0, 1.0));
    });
}

pub(super) fn render_output_u8(
    data: &mut [u8],
    shared: &PlaybackShared,
    consumer: &mut Consumer<QueuedSample>,
    state: &mut RenderState,
) {
    render_output(data, shared, consumer, state, |sample, value| {
        *sample = quantize_u8(value.clamp(-1.0, 1.0));
    });
}

pub(super) fn render_output_i32(
    data: &mut [i32],
    shared: &PlaybackShared,
    consumer: &mut Consumer<QueuedSample>,
    state: &mut RenderState,
) {
    render_output(data, shared, consumer, state, |sample, value| {
        *sample = quantize_i32(value.clamp(-1.0, 1.0));
    });
}

pub(super) fn render_output_u32(
    data: &mut [u32],
    shared: &PlaybackShared,
    consumer: &mut Consumer<QueuedSample>,
    state: &mut RenderState,
) {
    render_output(data, shared, consumer, state, |sample, value| {
        *sample = quantize_u32(value.clamp(-1.0, 1.0));
    });
}

pub(super) fn render_output_i64(
    data: &mut [i64],
    shared: &PlaybackShared,
    consumer: &mut Consumer<QueuedSample>,
    state: &mut RenderState,
) {
    render_output(data, shared, consumer, state, |sample, value| {
        *sample = quantize_i64(value.clamp(-1.0, 1.0));
    });
}

pub(super) fn render_output_u64(
    data: &mut [u64],
    shared: &PlaybackShared,
    consumer: &mut Consumer<QueuedSample>,
    state: &mut RenderState,
) {
    render_output(data, shared, consumer, state, |sample, value| {
        *sample = quantize_u64(value.clamp(-1.0, 1.0));
    });
}

/// 实时音频回调核心：无锁、无分配、无 IO。
/// F-1：每帧增益斜坡——暂停/停止先 ramp 到 0 再静音（期间继续消费样本），
/// 恢复/起播/seek 后从 0 ramp-in，音量变化按步长逼近，消除硬切爆音与 zipper noise。
/// 审2-1：消费严格按帧（output_channels 个样本）对齐——ramp-out 停止消费、
/// 缓冲濒空等任何中断都只发生在帧边界。此前逐样本中断会让 ring 停在半帧位置，
/// 暂停→恢复后左右声道持续互换。
pub(super) fn render_output<T>(
    data: &mut [T],
    shared: &PlaybackShared,
    consumer: &mut Consumer<QueuedSample>,
    state: &mut RenderState,
    mut write_sample: impl FnMut(&mut T, f32),
) {
    let silenced = shared.stopped.load(Ordering::Acquire) || shared.paused.load(Ordering::Acquire);
    if silenced {
        state.starved = false;
        state.started = false;
        shared.output_starved.store(false, Ordering::Release);
    }
    // 已经 ramp 到 0：纯静音快路径，不消费样本（暂停期间保住缓冲与进度）。
    if silenced && state.gain <= 0.0 {
        for sample in data {
            write_sample(sample, 0.0);
        }
        return;
    }

    let target = if silenced { 0.0 } else { shared.volume() };
    let step = gain_ramp_step(shared.output_rate);
    let channels = shared.output_channels.max(1);

    // 频谱 tap：try_lock 失败（读侧正在 drain）就放弃本 quantum，绝不阻塞渲染。
    let mut spectrum_writer = shared.spectrum.writer();
    if let Some(writer) = spectrum_writer.as_mut() {
        writer.set_channels(channels);
        writer.set_sample_rate(shared.output_rate);
    }

    let current_generation = shared.buffer_generation();
    if current_generation != state.observed_generation {
        state.accepted = None;
        state.observed_generation = current_generation;
        state.gain = 0.0;
        state.started = false;
        state.starved = false;
    }

    let mut consumed = 0_usize;
    let mut missing_frames = 0_usize;
    let mut underruns = 0_u64;
    let mut lost = 0_u64;
    let mut over_peak = 0_u64;
    for frame in data.chunks_mut(channels) {
        // 淡出完成后停止消费，保留暂停位置。
        if silenced && state.gain <= 0.0 {
            for sample in frame.iter_mut() {
                write_sample(sample, 0.0);
            }
            continue;
        }
        let ready = state.prepare_frame(shared, consumer, silenced, &mut consumed);
        state.gain = ramp_gain(state.gain, target, step);
        if !ready {
            if !silenced {
                missing_frames += 1;
                if state.started
                    && !shared.decode_complete.load(Ordering::Acquire)
                    && shared.buffer_generation() == state.observed_generation
                {
                    underruns += u64::from(!state.starved);
                    state.starved = true;
                    lost += 1;
                } else {
                    state.starved = false;
                }
                // AUD-09：缺样期间增益归零，数据恢复后自然走 5 ms 淡入。
                // 此前增益在输出静音时继续爬到目标音量，解码跟不上导致的短暂断流结束后，
                // 波形从静音直接跳到满幅，可能有一声爆音。
                state.gain = 0.0;
            }
            for sample in frame.iter_mut() {
                write_sample(sample, 0.0);
            }
            continue;
        }
        state.started = !silenced;
        state.starved = false;
        let mut exceeds_full_scale = false;
        for sample in frame.iter_mut() {
            // 单消费者，prepare_frame 已确认整帧在环内。
            let value = consumer.pop().map_or(0.0, |sample| sample.value);
            let level = value * state.gain;
            exceeds_full_scale |= level.abs() > 1.0;
            write_sample(sample, level);
            // AUD-10：可视化 tap 取乘音量之前的样本。响度（LUFS / LRA）、峰值、频谱反映的是
            // 曲目本身，不随音量滑块变化——此前把音量从 100% 拉到 50%，积分响度会掉约 6 LU。
            if let Some(writer) = spectrum_writer.as_mut() {
                writer.push(value);
            }
        }
        over_peak += u64::from(exceeds_full_scale);
        consumed += channels;
    }

    // 统计在回调内局部累加，每个计数器每次回调至多一次原子更新。
    if lost > 0 {
        shared.underruns.fetch_add(underruns, Ordering::Relaxed);
        shared.missing_frames.fetch_add(lost, Ordering::Relaxed);
    }
    if over_peak > 0 {
        shared
            .over_peak_frames
            .fetch_add(over_peak, Ordering::Relaxed);
    }
    shared
        .output_starved
        .store(state.starved, Ordering::Release);
    let frames = consumed / channels;
    shared.spectrum.record_missing_output(missing_frames);
    if frames > 0 {
        shared
            .frame_position
            .fetch_add(frames as u64, Ordering::Relaxed);
    }
}
