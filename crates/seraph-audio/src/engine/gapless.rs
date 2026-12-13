//! 一个解码线程、一条输出流。预读包排在原曲最后一帧之后，提交权只在渲染端。
//! 控制线程与解码线程通过 plan 串行结算；回调只接触 PlaybackShared 的原子量。
use super::*;
use std::path::Path;
use std::sync::atomic::AtomicU8;

#[cfg(test)]
mod tests;

pub trait GaplessQueue: Send + Sync {
    /// 只在解码线程读取，不依赖可能已经移动的队列游标。
    fn replay_gain(&self, _id: &str, _path: &Path) -> ReplayGainTags {
        ReplayGainTags::default()
    }

    /// 只预留，不移动队列。返回下一首的 id 和路径。
    fn candidate(&self, current: &str, path: &Path) -> Option<(String, PathBuf)>;
    /// 与 candidate 之间若有队列写入，QueueChange 必已撤销此次预留。
    fn commit(&self, path: &Path);
}

#[derive(Clone)]
pub(super) struct Playing {
    pub session_id: u64,
    pub path: PathBuf,
    pub track_id: String,
    pub info: StreamInfo,
    pub output_format: PlayerEvent,
}

// 普通样本高位为 0，预读样本高位为 1。票号和 seek 代次不会互相误认。
pub(super) const PREFETCH: u32 = 1 << 31;
pub(super) const CROSSED: u32 = 1;
const MAX_HEAD_SAMPLES: usize = 256 * 1024;

pub(super) struct Gapless {
    pub session_id: AtomicU64,
    queue: Option<Arc<dyn GaplessQueue>>,
    mode: AtomicU8,
    applied: Mutex<Option<(u64, String, AppliedGain)>>,
    plan: Mutex<Plan>,
}

#[derive(Default)]
struct Plan {
    revision: u64,
    blocked: usize,
    pending: Option<Pending>,
}

struct Pending {
    shared: Arc<PlaybackShared>,
    active: Arc<Mutex<Playing>>,
    next: Playing,
    bus: EventBus,
}

pub struct QueueChange(Arc<Gapless>);

impl Drop for QueueChange {
    fn drop(&mut self) {
        self.0.plan.lock().blocked -= 1;
    }
}

impl Gapless {
    pub fn new(queue: Option<Arc<dyn GaplessQueue>>) -> Self {
        Self {
            session_id: AtomicU64::new(0),
            queue,
            mode: AtomicU8::new(ReplayGainMode::Off as u8),
            applied: Mutex::default(),
            plan: Mutex::default(),
        }
    }

    pub fn set_mode(&self, mode: ReplayGainMode) {
        self.mode.store(mode as u8, Ordering::Release);
    }

    pub fn mode(&self) -> ReplayGainMode {
        match self.mode.load(Ordering::Acquire) {
            x if x == ReplayGainMode::Track as u8 => ReplayGainMode::Track,
            x if x == ReplayGainMode::Album as u8 => ReplayGainMode::Album,
            _ => ReplayGainMode::Off,
        }
    }

    pub fn gain_for(&self, id: &str, path: &Path) -> AppliedGain {
        let mode = self.mode();
        let tags = self
            .queue
            .as_ref()
            .filter(|_| mode != ReplayGainMode::Off)
            .map(|queue| queue.replay_gain(id, path))
            .unwrap_or_default();
        tags.resolve(mode)
    }

    pub fn note_gain(&self, current: &Playing, gain: AppliedGain) {
        let mut applied = self.applied.lock();
        if self.session_id.load(Ordering::Acquire) == current.session_id {
            *applied = Some((current.session_id, current.track_id.clone(), gain));
        }
    }

    pub fn applied_gain(&self, id: &str) -> Option<AppliedGain> {
        let applied = self.applied.lock();
        let (session, track, gain) = applied.as_ref()?;
        (*session == self.session_id.load(Ordering::Acquire) && track == id).then_some(*gain)
    }

    pub fn suspend(self: &Arc<Self>) -> QueueChange {
        let mut plan = self.plan.lock();
        self.finish(&mut plan);
        plan.revision = plan.revision.wrapping_add(1);
        plan.blocked += 1;
        QueueChange(self.clone())
    }

    // swap 与回调首帧的 CAS 二选一。即使紧接着来了手动下一首，也先结算已输出的曲目。
    fn finish(&self, plan: &mut Plan) {
        let Some(pending) = plan.pending.take() else {
            return;
        };
        let Pending {
            shared,
            active,
            next,
            bus,
        } = pending;
        if shared.ticket.swap(0, Ordering::AcqRel) != CROSSED
            || shared.stopped.load(Ordering::Acquire)
        {
            return;
        }
        plan.revision = plan.revision.wrapping_add(1);
        let mut playing = active.lock();
        self.session_id.store(next.session_id, Ordering::Release);
        shared.frame_position.fetch_sub(
            shared.boundary_position.load(Ordering::Relaxed),
            Ordering::AcqRel,
        );
        *playing = next.clone();
        drop(playing);
        self.queue.as_ref().unwrap().commit(&next.path);
        let track_id = next.track_id;
        bus.publish(PlayerEvent::TrackChanged {
            track_id: track_id.clone(),
        });
        bus.publish(PlayerEvent::PlaybackStarted {
            track_id: track_id.clone(),
        });
        bus.publish(next.output_format);
        bus.publish(PlayerEvent::Progress {
            track_id,
            seconds: shared.progress_seconds(),
            total: next.info.duration_seconds,
            output_latency: shared.output_latency_seconds(),
            output_stats: Some(shared.output_stats()),
        });
        bus.publish(PlayerEvent::PlaybackPlanChanged { message: None });
    }
}

fn supported(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("wav") || e.eq_ignore_ascii_case("flac"))
}

pub(super) struct Head {
    pub gain: AppliedGain,
    pub decoder: Box<dyn Decoder>,
    pub samples: Vec<f32>,
    pub offset: usize,
    pub dsp: DspWorkerSession,
    ticket: u32,
}

impl Head {
    fn read(
        path: &Path,
        current: &Playing,
        layout: u32,
        output_channels: usize,
        control: &DspControl,
        gain: AppliedGain,
    ) -> Option<Self> {
        if !supported(path) || !path.is_file() {
            return None;
        }
        // 不启动外部进程兜底。普通续播仍使用完整的 open_decoder。
        let mut decoder = seraph_decoder::SymphoniaDecoder::new();
        decoder.open(path).ok()?;
        let info = decoder.info()?;
        let channels = usize::from(info.channels.0);
        let rate = info.sample_rate.0;
        // 共享流格式由设备决定；独占模式还需保证位深协商策略相同。
        let exclusive = matches!(&current.output_format, PlayerEvent::OutputFormat { mode, .. } if mode == "exclusive");
        if rate != current.info.sample_rate.0
            || info.channels != current.info.channels
            || (exclusive
                && info.bit_depth != current.info.bit_depth
                && (info.bit_depth.0 <= 16 || current.info.bit_depth.0 <= 16))
        {
            return None;
        }
        // 目标 250 ms，整包读取，最多 1 MiB。保留解码器位置，不靠时间戳重开或回跳。
        let target = (rate as usize / 4 * output_channels).min(MAX_HEAD_SAMPLES / 2);
        let mut samples = Vec::with_capacity(target);
        while samples.len() < target {
            let Some(mut packet) = decoder.next_packet().ok()? else {
                break;
            };
            if decoder.lossless_layout() != Some(layout)
                || packet.samples.is_empty()
                || !packet.samples.len().is_multiple_of(channels)
                || packet.samples.len() / channels
                    > (MAX_HEAD_SAMPLES - samples.len()) / output_channels
            {
                return None;
            }
            gain.apply(&mut packet.samples);
            remap_channels_into(&packet.samples, channels, output_channels, &mut samples);
            decoder.recycle(packet.samples);
        }
        if samples.is_empty() {
            return None;
        }
        let mut dsp = DspWorkerSession::new(control, false, rate, output_channels);
        dsp.process(control, &mut samples);
        Some(Self {
            gain,
            decoder: Box::new(decoder),
            samples,
            offset: 0,
            dsp,
            ticket: 0,
        })
    }
}

// 每次 EOF 只尝试一次当前版本。撤销后仍可在原曲剩余缓冲内改读新候选。
#[derive(Default)]
pub(super) struct Tail {
    attempted: Option<u64>,
    head: Option<Head>,
}

impl Tail {
    pub fn poll(&mut self, input: &mut DecodeWorkerInput, current: &Playing) -> Option<Head> {
        let DecodeWorkerInput {
            gapless,
            active,
            shared,
            producer,
            decoder,
            event_bus,
            dsp,
            ..
        } = input;
        let queue = gapless.queue.as_ref()?;
        let mut plan = gapless.plan.lock();
        if self.head.is_some() {
            if shared.ticket.load(Ordering::Acquire) == CROSSED {
                gapless.finish(&mut plan);
            }
            if active.lock().session_id != current.session_id {
                return self.head.take();
            }
            if self.attempted != Some(plan.revision) {
                self.head = None;
            }
        }
        if plan.blocked != 0
            || shared.paused.load(Ordering::Acquire)
            || shared.stopped.load(Ordering::Acquire)
            || gapless.session_id.load(Ordering::Acquire) != current.session_id
        {
            return None;
        }
        let revision = plan.revision;
        if self.attempted != Some(revision) {
            self.attempted = Some(revision);
            if producer.slots() == shared.max_buffer_samples
                || !supported(&current.path)
                || current.info.sample_rate.0 != shared.output_rate
            {
                return None;
            }
            let layout = decoder.lossless_layout()?;
            let (id, path) = queue.candidate(&current.track_id, &current.path)?;
            drop(plan);
            let mut head = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let gain = gapless.gain_for(&id, &path);
                Head::read(&path, current, layout, shared.output_channels, dsp, gain)
            }))
            .ok()
            .flatten()?;
            plan = gapless.plan.lock();
            if plan.revision != revision
                || shared.stopped.load(Ordering::Acquire)
                || producer.slots() == shared.max_buffer_samples
                || shared.seek_request.lock().is_some()
            {
                return None;
            }
            let mut output_format = current.output_format.clone();
            if let PlayerEvent::OutputFormat {
                track_id,
                source_bits,
                ..
            } = &mut output_format
            {
                track_id.clone_from(&id);
                *source_bits = head.decoder.info()?.bit_depth.0;
            }
            let next = Playing {
                session_id: current.session_id + 1,
                path,
                track_id: id,
                info: head.decoder.info()?.clone(),
                output_format,
            };
            head.ticket = PREFETCH | revision as u32;
            plan.pending = Some(Pending {
                shared: shared.clone(),
                active: active.clone(),
                next,
                bus: event_bus.clone(),
            });
            shared.ticket.store(head.ticket, Ordering::Release);
            self.head = Some(head);
        }

        let head = self.head.as_mut()?;
        let count = producer.slots().min(head.samples.len() - head.offset);
        let count = count - count % shared.output_channels;
        if count > 0 {
            let chunk = producer.write_chunk_uninit(count).ok()?;
            head.offset +=
                chunk.fill_from_iter(head.samples[head.offset..head.offset + count].iter().map(
                    |&value| QueuedSample {
                        generation: head.ticket,
                        value,
                    },
                ));
        }
        None
    }
}
