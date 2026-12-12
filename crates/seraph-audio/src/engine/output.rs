//! 共享输出配置与 WASAPI 独占渲染线程。
use super::*;

/// WASAPI 的设备字节布局独立于引擎内部的采样类型。
/// 同为 24 位有效数据，驱动可能只接受三字节打包或四字节容器中的一种。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ExclusivePcmFormat {
    I16,
    I24In32,
    I24Packed,
    I32,
}

impl ExclusivePcmFormat {
    fn store_bits(self) -> usize {
        match self {
            Self::I16 => 16,
            Self::I24In32 | Self::I32 => 32,
            Self::I24Packed => 24,
        }
    }

    pub(super) fn valid_bits(self) -> usize {
        match self {
            Self::I16 => 16,
            Self::I24In32 | Self::I24Packed => 24,
            Self::I32 => 32,
        }
    }
}

/// 独占模式的目标位深偏好，决定候选格式顺序与是否允许回退到 16 位。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ExclusiveBitPreference {
    /// 已知 ≤16 位源且无处理（单位增益、无 DSP、原采样率与声道）：
    /// 优先 16 位直通；若设备独占不接受 16 位，再升级到 24/32 位无损容器（零填充依然位精确）。
    Prefer16BitPassthrough,
    /// 已知 ≤16 位源但有音量衰减或 DSP 处理：
    /// 优先 24/32 位容器保住动态余量；若设备不支持（包括 Initialize 失败）再回退到 16 位独占。
    Prefer24BitWith16Fallback,
    /// 已知 >16 位源或位深未知（0）：
    /// 必须保持至少 24 位精度，绝不静默降到 16 位。
    Require24BitOrHigher,
}

impl ExclusiveBitPreference {
    fn candidates(self) -> &'static [ExclusivePcmFormat] {
        match self {
            Self::Prefer16BitPassthrough => &[
                ExclusivePcmFormat::I16,
                ExclusivePcmFormat::I24In32,
                ExclusivePcmFormat::I24Packed,
                ExclusivePcmFormat::I32,
            ],
            Self::Prefer24BitWith16Fallback => &[
                ExclusivePcmFormat::I24In32,
                ExclusivePcmFormat::I24Packed,
                ExclusivePcmFormat::I32,
                ExclusivePcmFormat::I16,
            ],
            Self::Require24BitOrHigher => &[
                ExclusivePcmFormat::I24In32,
                ExclusivePcmFormat::I24Packed,
                ExclusivePcmFormat::I32,
            ],
        }
    }
}

enum ExclusiveAttemptOutcome<T> {
    Accepted(T),
    Rejected(String),
    Fatal(BackendError),
}

fn negotiate_exclusive_candidates<T>(
    preference: ExclusiveBitPreference,
    mut try_format: impl FnMut(ExclusivePcmFormat) -> ExclusiveAttemptOutcome<T>,
) -> Result<(ExclusivePcmFormat, T)> {
    let mut errors = Vec::new();
    for &format in preference.candidates() {
        match try_format(format) {
            ExclusiveAttemptOutcome::Accepted(accepted) => return Ok((format, accepted)),
            ExclusiveAttemptOutcome::Rejected(error) => errors.push(format!("{format:?}: {error}")),
            ExclusiveAttemptOutcome::Fatal(err) => return Err(err),
        }
    }
    Err(BackendError::ExclusiveModeUnavailable(errors.join("; ")))
}

/// 保持采样率、声道和目标位深策略，仅尝试不同容器及驱动接受的格式描述。
#[cfg(test)]
fn negotiate_exclusive_format<T>(
    preference: ExclusiveBitPreference,
    mut try_format: impl FnMut(ExclusivePcmFormat) -> std::result::Result<T, String>,
) -> Result<(ExclusivePcmFormat, T)> {
    negotiate_exclusive_candidates(preference, |format| match try_format(format) {
        Ok(accepted) => ExclusiveAttemptOutcome::Accepted(accepted),
        Err(err) => ExclusiveAttemptOutcome::Rejected(err),
    })
}

/// 计算 `PollingExclusive` 的目标缓冲时长（100ns 单位）：
/// 至少包含 16 个对齐周期且不低于 `MIN_EXCLUSIVE_BUFFER_HNS`（100 ms），
/// 并按整数倍对齐周期的帧数折算，避免 clamp 后破坏硬件 128 字节对齐。
fn exclusive_buffer_duration_hns(period_hns: i64, sample_rate: u32) -> i64 {
    let period_hns = period_hns.max(1);
    let min_periods = ((MIN_EXCLUSIVE_BUFFER_HNS + period_hns - 1) / period_hns).max(16);
    let rate = i64::from(sample_rate.max(1));
    let period_frames = rounded_period_frames(period_hns, sample_rate) as i64;
    let total_frames = min_periods.saturating_mul(period_frames);
    ((10_000_000.0 / rate as f64 * total_frames as f64) + 0.5) as i64
}

fn rounded_period_frames(period_hns: i64, sample_rate: u32) -> u64 {
    ((period_hns.max(1) as u64)
        .saturating_mul(u64::from(sample_rate.max(1)))
        .saturating_add(5_000_000)
        / 10_000_000)
        .max(1)
}

fn exclusive_period_frames(effective_period_hns: i64, sample_rate: u32, buffer_frames: u32) -> u32 {
    // 安全边界与写入粒度必须严格小于 buffer_frames，否则渲染循环里的
    // `frames > period_frames` 永远无法成立并静默卡死。
    let max_period = (buffer_frames / 2).max(1);
    rounded_period_frames(effective_period_hns, sample_rate).min(u64::from(max_period)) as u32
}

pub(super) fn build_output_stream(
    device: &cpal::Device,
    config: &StreamConfig,
    sample_format: SampleFormat,
    shared: Arc<PlaybackShared>,
    mut consumer: Consumer<QueuedSample>,
    event_bus: EventBus,
) -> Result<Stream> {
    let err_shared = shared.clone();
    let err_fn = move |err: cpal::StreamError| {
        warn!("audio output stream error: {err}");
        report_render_failure(
            &event_bus,
            &err_shared,
            &BackendError::DeviceLost(err.to_string()),
        );
    };
    let mut state = RenderState::new(shared.buffer_generation());
    let mut dither = TpdfDither::default();
    match sample_format {
        SampleFormat::F32 => device
            .build_output_stream(
                config,
                move |data: &mut [f32], info| {
                    record_output_latency(&shared, info, data.len());
                    render_output_f32(data, &shared, &mut consumer, &mut state)
                },
                err_fn,
                None,
            )
            .map_err(map_build_stream_error),
        SampleFormat::I16 => device
            .build_output_stream(
                config,
                move |data: &mut [i16], info| {
                    record_output_latency(&shared, info, data.len());
                    render_output_i16(data, &shared, &mut consumer, &mut state, &mut dither)
                },
                err_fn,
                None,
            )
            .map_err(map_build_stream_error),
        SampleFormat::U16 => device
            .build_output_stream(
                config,
                move |data: &mut [u16], info| {
                    record_output_latency(&shared, info, data.len());
                    render_output_u16(data, &shared, &mut consumer, &mut state)
                },
                err_fn,
                None,
            )
            .map_err(map_build_stream_error),
        SampleFormat::F64 => device
            .build_output_stream(
                config,
                move |data: &mut [f64], info| {
                    record_output_latency(&shared, info, data.len());
                    render_output_f64(data, &shared, &mut consumer, &mut state)
                },
                err_fn,
                None,
            )
            .map_err(map_build_stream_error),
        SampleFormat::I8 => device
            .build_output_stream(
                config,
                move |data: &mut [i8], info| {
                    record_output_latency(&shared, info, data.len());
                    render_output_i8(data, &shared, &mut consumer, &mut state)
                },
                err_fn,
                None,
            )
            .map_err(map_build_stream_error),
        SampleFormat::U8 => device
            .build_output_stream(
                config,
                move |data: &mut [u8], info| {
                    record_output_latency(&shared, info, data.len());
                    render_output_u8(data, &shared, &mut consumer, &mut state)
                },
                err_fn,
                None,
            )
            .map_err(map_build_stream_error),
        SampleFormat::I32 => device
            .build_output_stream(
                config,
                move |data: &mut [i32], info| {
                    record_output_latency(&shared, info, data.len());
                    render_output_i32(data, &shared, &mut consumer, &mut state)
                },
                err_fn,
                None,
            )
            .map_err(map_build_stream_error),
        SampleFormat::U32 => device
            .build_output_stream(
                config,
                move |data: &mut [u32], info| {
                    record_output_latency(&shared, info, data.len());
                    render_output_u32(data, &shared, &mut consumer, &mut state)
                },
                err_fn,
                None,
            )
            .map_err(map_build_stream_error),
        SampleFormat::I64 => device
            .build_output_stream(
                config,
                move |data: &mut [i64], info| {
                    record_output_latency(&shared, info, data.len());
                    render_output_i64(data, &shared, &mut consumer, &mut state)
                },
                err_fn,
                None,
            )
            .map_err(map_build_stream_error),
        SampleFormat::U64 => device
            .build_output_stream(
                config,
                move |data: &mut [u64], info| {
                    record_output_latency(&shared, info, data.len());
                    render_output_u64(data, &shared, &mut consumer, &mut state)
                },
                err_fn,
                None,
            )
            .map_err(map_build_stream_error),
        other => Err(BackendError::UnsupportedFormat(format!(
            "output sample format {other:?}"
        ))),
    }
}

pub(super) fn select_output_config(
    device: &cpal::Device,
    info: &StreamInfo,
    driver: OutputDriver,
) -> Result<(SampleFormat, StreamConfig)> {
    if driver == OutputDriver::WasapiExclusive {
        let channels = info.channels.0.max(1);
        // F-8：位深未知（0/缺省，典型为有损格式的全精度 float 解码输出）时选 I32（24-in-32），
        // 避免被硬量化到 16bit 丢掉动态余量；已知 ≤16bit 才用 I16。
        let sample_format = if info.bit_depth.0 == 0 || info.bit_depth.0 > 16 {
            SampleFormat::I32
        } else {
            SampleFormat::I16
        };
        return Ok((
            sample_format,
            StreamConfig {
                channels,
                sample_rate: info.sample_rate.0.max(1),
                buffer_size: BufferSize::Fixed(DEFAULT_EXCLUSIVE_PERIOD_FRAMES),
            },
        ));
    }

    let configs = device
        .supported_output_configs()
        .map_err(|err| BackendError::DeviceLost(err.to_string()))?;
    let desired_rate = info.sample_rate.0.max(1);
    let desired_channels = info.channels.0.max(1);

    // 收集「声道匹配 + 能匹配目标采样率」的候选,只保留引擎能渲染的采样格式,
    // 再按格式质量优先级(F32 > I32 > … > U8)挑最优。这样即使设备把 U8 之类的
    // 低质量格式排在前面(常见于某些 Hi-Res 采样率只有低位深配置覆盖的情况),
    // 也不会被误选,从而避免 build_output_stream 报 "unsupported format: ... U8"。
    let best = configs
        .filter(|range| range.channels() == desired_channels)
        .filter_map(|range| range.try_with_sample_rate(desired_rate))
        .filter(|config| is_engine_output_format(config.sample_format()))
        .min_by_key(|config| output_format_priority(config.sample_format()));
    if let Some(config) = best {
        let sample_format = config.sample_format();
        return Ok((sample_format, config.into()));
    }

    // 没有「精确采样率 + 受支持格式」的组合(例如设备不支持该 Hi-Res 采样率):
    // 退回设备默认输出配置(通常为 F32),由解码线程重采样到设备采样率后再输出。
    let supported_config = device
        .default_output_config()
        .map_err(|err| BackendError::DeviceLost(err.to_string()))?;
    let sample_format = supported_config.sample_format();
    Ok((sample_format, supported_config.into()))
}

/// 把本次建流选定的格式整理成 [`PlayerEvent::OutputFormat`]。
///
/// 独占模式的 I32 是 24-in-32 容器（见 `run_wasapi_exclusive_render_worker` 的
/// `valid_bits`），有效位深记 24；其余按采样格式的宽度记。
pub(super) fn output_format_event(
    track_id: &str,
    driver: OutputDriver,
    sample_format: SampleFormat,
    output_rate: u32,
    output_channels: usize,
    info: &StreamInfo,
) -> PlayerEvent {
    let exclusive = driver == OutputDriver::WasapiExclusive;
    let output_bits = if exclusive && sample_format == SampleFormat::I32 {
        24
    } else {
        u16::try_from(sample_format.sample_size() * 8).unwrap_or(u16::MAX)
    };
    PlayerEvent::OutputFormat {
        track_id: track_id.to_string(),
        mode: if exclusive { "exclusive" } else { "shared" }.to_string(),
        source_rate: info.sample_rate.0,
        source_bits: info.bit_depth.0,
        source_channels: info.channels.0,
        output_rate,
        output_bits,
        output_float: sample_format.is_float(),
        output_channels: u16::try_from(output_channels).unwrap_or(u16::MAX),
    }
}

/// `build_output_stream` 能够渲染的输出采样格式。
pub(super) fn is_engine_output_format(format: SampleFormat) -> bool {
    output_format_priority(format) != u8::MAX
}

/// 输出采样格式的选用优先级,数值越小越优先(F32 与引擎内部 f32 一致,优先级最高)。
/// 引擎无法渲染的格式返回 `u8::MAX`,既表示「不支持」也使其排到最后。
pub(super) fn output_format_priority(format: SampleFormat) -> u8 {
    match format {
        SampleFormat::F32 => 0,
        SampleFormat::I32 => 1,
        SampleFormat::U32 => 2,
        SampleFormat::I16 => 3,
        SampleFormat::U16 => 4,
        SampleFormat::F64 => 5,
        SampleFormat::I64 => 6,
        SampleFormat::U64 => 7,
        SampleFormat::I8 => 8,
        SampleFormat::U8 => 9,
        _ => u8::MAX,
    }
}

#[cfg(windows)]
pub(super) fn spawn_wasapi_exclusive_render_worker(
    endpoint_id: Option<String>,
    config: StreamConfig,
    preference: ExclusiveBitPreference,
    shared: Arc<PlaybackShared>,
    consumer: Consumer<QueuedSample>,
    event_bus: EventBus,
) -> Result<(JoinHandle<Result<()>>, ExclusivePcmFormat)> {
    let (ready_tx, ready_rx) = mpsc::channel();
    let shared_for_worker = shared.clone();
    let worker = thread::Builder::new()
        .name("seraph-render".into())
        .spawn(move || {
            run_wasapi_exclusive_render_worker(
                endpoint_id,
                config,
                preference,
                shared_for_worker,
                consumer,
                ready_tx,
                event_bus,
            )
        })
        .map_err(|err| BackendError::Internal(format!("failed to spawn render thread: {err}")))?;

    // 等待 worker 完成格式协商 + IAudioClient::Initialize + start_stream。
    // 慢速 DAC / 高采样率独占协商可能需要数秒，给 8 秒上限。
    match ready_rx.recv_timeout(Duration::from_secs(8)) {
        Ok(Ok(pcm_format)) => Ok((worker, pcm_format)),
        Ok(Err(err)) => {
            shared.stopped.store(true, Ordering::Release);
            let _ = worker.join();
            Err(err)
        }
        Err(_) => {
            // 超时：视为启动失败。F-4：不 join——worker 很可能正卡死在驱动调用内部，
            // 无限期 join 会让引擎线程永久阻塞（所有播放命令失效）。stopped 已置位，
            // worker 一旦从驱动调用返回会自行退出并 stop_stream；泄漏 detached 线程
            // 好过整个引擎死锁。
            shared.stopped.store(true, Ordering::Release);
            drop(worker);
            Err(BackendError::ExclusiveModeUnavailable(
                "WASAPI exclusive stream init timed out".into(),
            ))
        }
    }
}

#[cfg(not(windows))]
pub(super) fn spawn_wasapi_exclusive_render_worker(
    _endpoint_id: Option<String>,
    _config: StreamConfig,
    _preference: ExclusiveBitPreference,
    _shared: Arc<PlaybackShared>,
    _consumer: Consumer<QueuedSample>,
    _event_bus: EventBus,
) -> Result<(JoinHandle<Result<()>>, ExclusivePcmFormat)> {
    Err(BackendError::ExclusiveModeUnavailable(
        "WASAPI exclusive output is only available on Windows".into(),
    ))
}

#[cfg(windows)]
pub(super) fn run_wasapi_exclusive_render_worker(
    endpoint_id: Option<String>,
    config: StreamConfig,
    preference: ExclusiveBitPreference,
    shared: Arc<PlaybackShared>,
    mut consumer: Consumer<QueuedSample>,
    ready_tx: Sender<std::result::Result<ExclusivePcmFormat, BackendError>>,
    event_bus: EventBus,
) -> Result<()> {
    use wasapi::{Direction, SampleType, StreamMode, WaveFormat};

    // 任何提前 return 都通过这个 helper 把失败原因送回主线程，
    // 避免 spawn_wasapi_exclusive_render_worker 在 recv_timeout 处永远等待。
    let signal_err = |tx: &Sender<std::result::Result<ExclusivePcmFormat, BackendError>>,
                      err: &BackendError| {
        let _ = tx.send(Err(err.clone()));
    };

    let init_result: Result<(
        wasapi::AudioClient,
        wasapi::AudioRenderClient,
        u32,
        u32,
        Duration,
        ExclusivePcmFormat,
    )> = (|| {
        wasapi::initialize_mta()
            .ok()
            .map_err(|err| BackendError::Internal(err.to_string()))?;

        let enumerator = wasapi::DeviceEnumerator::new()
            .map_err(|err| BackendError::Internal(err.to_string()))?;
        let device = match endpoint_id.as_deref() {
            Some(id) => enumerator
                .get_device(id)
                .map_err(|_| BackendError::DeviceNotFound)?,
            None => enumerator
                .get_default_device(&Direction::Render)
                .map_err(|err| BackendError::DeviceLost(err.to_string()))?,
        };

        let mut reusable_client = Some(
            device
                .get_iaudioclient()
                .map_err(|err| BackendError::DeviceLost(err.to_string()))?,
        );
        let (pcm_format, (audio_client, effective_period)) =
            negotiate_exclusive_candidates(preference, |packing| {
                let mut audio_client = match reusable_client.take() {
                    Some(client) => client,
                    None => match device.get_iaudioclient() {
                        Ok(client) => client,
                        Err(err) => {
                            return ExclusiveAttemptOutcome::Fatal(BackendError::DeviceLost(
                                err.to_string(),
                            ));
                        }
                    },
                };
                let format = WaveFormat::new(
                    packing.store_bits(),
                    packing.valid_bits(),
                    &SampleType::Int,
                    config.sample_rate as usize,
                    usize::from(config.channels),
                    None,
                );
                let desired_format = match audio_client.is_supported_exclusive_with_quirks(&format)
                {
                    Ok(fmt) => fmt,
                    Err(err) => {
                        // IsFormatSupported 失败未初始化客户端，下一候选可直接复用。
                        reusable_client = Some(audio_client);
                        return ExclusiveAttemptOutcome::Rejected(format!(
                            "{} Hz / {} ch: {err}",
                            config.sample_rate, config.channels
                        ));
                    }
                };

                let desired_period = wasapi::calculate_period_100ns(
                    i64::from(DEFAULT_EXCLUSIVE_PERIOD_FRAMES),
                    i64::from(desired_format.get_samplespersec()),
                );
                let period = audio_client
                    .calculate_aligned_period_near(desired_period, Some(128), &desired_format)
                    .unwrap_or(desired_period)
                    .max(1);
                let buffer_duration_hns =
                    exclusive_buffer_duration_hns(period, desired_format.get_samplespersec());
                let mode = StreamMode::PollingExclusive {
                    period_hns: period,
                    buffer_duration_hns,
                };

                let mut effective_period = period;
                if let Err(err) =
                    audio_client.initialize_client(&desired_format, &Direction::Render, &mode)
                {
                    // 非对齐类失败时 GetBufferSize 通常也报错，直接按 Rejection 进入下一候选格式。
                    let Ok(aligned_buffer_frames) = audio_client.get_buffer_size() else {
                        return ExclusiveAttemptOutcome::Rejected(err.to_string());
                    };
                    let aligned_buffer_hns = wasapi::calculate_period_100ns(
                        i64::from(aligned_buffer_frames.max(1)),
                        i64::from(desired_format.get_samplespersec().max(1)),
                    );
                    audio_client = match device.get_iaudioclient() {
                        Ok(client) => client,
                        Err(reopen_err) => {
                            return ExclusiveAttemptOutcome::Fatal(BackendError::DeviceLost(
                                reopen_err.to_string(),
                            ));
                        }
                    };
                    // PollingExclusive 下 GetBufferSize 返回整块缓冲的对齐帧数，
                    // 不能当单周期再 ×16；先保持 period_hns 重试对齐后的缓冲时长。
                    let retry_mode = StreamMode::PollingExclusive {
                        period_hns: period,
                        buffer_duration_hns: aligned_buffer_hns,
                    };
                    if audio_client
                        .initialize_client(&desired_format, &Direction::Render, &retry_mode)
                        .is_err()
                    {
                        audio_client = match device.get_iaudioclient() {
                            Ok(client) => client,
                            Err(reopen_err) => {
                                return ExclusiveAttemptOutcome::Fatal(BackendError::DeviceLost(
                                    reopen_err.to_string(),
                                ));
                            }
                        };
                        let fallback_mode = StreamMode::PollingExclusive {
                            period_hns: 0,
                            buffer_duration_hns: aligned_buffer_hns,
                        };
                        if audio_client
                            .initialize_client(&desired_format, &Direction::Render, &fallback_mode)
                            .is_err()
                        {
                            return ExclusiveAttemptOutcome::Rejected(err.to_string());
                        }
                        effective_period = (aligned_buffer_hns / 16).max(1);
                    }
                }
                ExclusiveAttemptOutcome::Accepted((audio_client, effective_period))
            })?;
        debug!(
            "WASAPI exclusive format: {} Hz / {} ch / {:?}",
            config.sample_rate, config.channels, pcm_format
        );

        let render_client = audio_client
            .get_audiorenderclient()
            .map_err(|err| BackendError::DeviceLost(err.to_string()))?;
        let buffer_frames = audio_client
            .get_buffer_size()
            .map_err(|err| BackendError::DeviceLost(err.to_string()))?;
        let period_frames =
            exclusive_period_frames(effective_period, config.sample_rate, buffer_frames);
        // v0.5.1：睡半个设备周期（≈5ms @48k，clamp 2–10ms）。v0.5.0 按整周期
        // 唤醒 + 每拍全量填满曾在部分 USB DAC 上产生周期性电流声——USB Audio
        // 驱动按 1ms USB 帧粒度报告 padding，瞬时可用空间可能虚大，写到全满
        // 会覆盖设备正在读取的区域。半周期唤醒 + 下方按周期对齐/留边界的写入
        // 共同消除该问题，同时保住可视化 tap ~10-20ms 一坨的数据节奏
        // （v0.4.x 的半缓冲唤醒会让独占模式频谱动画退化成 ~12fps 台阶）。
        let sleep_period = Duration::from_nanos(effective_period.max(0) as u64 * 50)
            .clamp(Duration::from_millis(2), Duration::from_millis(10));
        audio_client
            .start_stream()
            .map_err(|err| BackendError::DeviceLost(err.to_string()))?;

        Ok((
            audio_client,
            render_client,
            buffer_frames,
            period_frames,
            sleep_period,
            pcm_format,
        ))
    })();

    let (audio_client, render_client, buffer_frames, period_frames, sleep_period, pcm_format) =
        match init_result {
            Ok(parts) => {
                // 启动成功才通知主线程：避免 H-2 描述的「先 Started 后 Error」乱序
                let _ = ready_tx.send(Ok(parts.5));
                parts
            }
            Err(err) => {
                signal_err(&ready_tx, &err);
                return Err(err);
            }
        };

    // AUD-03：渲染线程登记为 MMCSS「Pro Audio」任务，CPU 繁忙时不被普通线程抢占。
    // 登记失败（服务被禁用等）只是回到普通优先级，照常播放。守卫析构时还原。
    // 睡眠精度不用另外处理：Rust 标准库的 `thread::sleep` 在 Windows 10 1803 起使用
    // 高精度可等待定时器，不受系统默认 15.6 ms 时钟粒度影响。
    let _mmcss = mmcss::ProAudioTask::register();
    let mut state = RenderState::new(shared.buffer_generation());
    let mut dither = TpdfDither::default();
    // F-13：scratch buffer 跨迭代复用，避免每 ~90ms 重建两个大 Vec。
    let mut samples_scratch: Vec<f32> = Vec::new();
    let mut bytes_scratch: Vec<u8> = Vec::new();

    while !shared.stopped.load(Ordering::Acquire) {
        let frames = match audio_client.get_available_space_in_frames() {
            Ok(frames) => frames,
            Err(err) => {
                // H-2：运行期设备丢失（拔出/被独占抢占），通知前端并退出。
                let err = BackendError::DeviceLost(err.to_string());
                report_render_failure(&event_bus, &shared, &err);
                return Err(err);
            }
        };
        // v0.5.1：写入量按设备周期整数倍向下对齐，并恒为缓冲保留一个周期的
        // 安全边界（绝不写到全满）。USB Audio 驱动的 padding 报告粒度是 1ms
        // USB 帧、瞬时值可能虚大，全满写入会覆盖设备正在读取的区域，表现为
        // 独占模式周期性「嘀嘀」电流声；对齐 + 边界后虚报量小于一个周期即被
        // 完全吸收。available 需 ≥ 2 个周期才写，稳态水位保持在缓冲深度减
        // 1~2 周期。
        if frames > period_frames {
            let writable = (frames - period_frames) / period_frames * period_frames;
            if writable > 0 {
                render_wasapi_output_bytes(
                    writable as usize,
                    pcm_format,
                    &shared,
                    &mut consumer,
                    &mut state,
                    &mut dither,
                    &mut samples_scratch,
                    &mut bytes_scratch,
                );
                if let Err(err) =
                    render_client.write_to_device(writable as usize, &bytes_scratch, None)
                {
                    let err = BackendError::DeviceLost(err.to_string());
                    report_render_failure(&event_bus, &shared, &err);
                    return Err(err);
                }
                // 写入后设备缓冲里尚未播出的帧数 = 原有填充量 + 本次写入量：
                // frame_position 刚推进到的位置要等这么多帧播完才发声。
                let queued = u64::from(buffer_frames.saturating_sub(frames))
                    .saturating_add(u64::from(writable));
                shared.set_output_latency_frames(queued);
            }
        }
        thread::sleep(sleep_period);
    }

    // 审2-5：stopped 后不立即 stop_stream——设备缓冲里还积压着最多一整个缓冲深度
    // （~185ms）的已写入音频，其中包含 stop_session 触发的 ramp-out + 静音尾巴。
    // 立即停止会把「当前播放位置」的满幅波形任意相位截断（爆音）。
    // 等缓冲排空（available == total）或超时后再停，保证截断点落在静音区。
    let drain_deadline = Instant::now() + EXCLUSIVE_DRAIN_TIMEOUT;
    while Instant::now() < drain_deadline {
        match audio_client.get_available_space_in_frames() {
            Ok(available) if available >= buffer_frames => break,
            Ok(_) => thread::sleep(Duration::from_millis(5)),
            Err(_) => break,
        }
    }

    let _ = audio_client.stop_stream();
    Ok(())
}

/// MMCSS（多媒体类调度服务）登记。只用到两个函数，直接按名字从 avrt.dll 导入，
/// 不为此给 `windows` crate 加依赖。
#[cfg(windows)]
mod mmcss {
    use std::ffi::c_void;

    #[link(name = "avrt", kind = "raw-dylib")]
    extern "system" {
        fn AvSetMmThreadCharacteristicsW(
            task_name: *const u16,
            task_index: *mut u32,
        ) -> *mut c_void;
        fn AvRevertMmThreadCharacteristics(handle: *mut c_void) -> i32;
    }

    /// 当前线程的「Pro Audio」任务登记；析构时还原线程特性。
    pub(super) struct ProAudioTask(*mut c_void);

    impl ProAudioTask {
        pub(super) fn register() -> Option<Self> {
            let name: Vec<u16> = "Pro Audio\0".encode_utf16().collect();
            let mut task_index = 0_u32;
            // SAFETY：`name` 是以 NUL 结尾的 UTF-16 字符串，在调用期间有效；
            // `task_index` 是合法的输出指针。函数只作用于调用线程。
            let handle = unsafe { AvSetMmThreadCharacteristicsW(name.as_ptr(), &mut task_index) };
            if handle.is_null() {
                tracing::debug!("MMCSS Pro Audio registration unavailable; using normal priority");
                None
            } else {
                Some(Self(handle))
            }
        }
    }

    impl Drop for ProAudioTask {
        fn drop(&mut self) {
            // SAFETY：句柄来自本线程上成功的 AvSetMmThreadCharacteristicsW，且只还原一次。
            unsafe {
                AvRevertMmThreadCharacteristics(self.0);
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn render_wasapi_output_bytes(
    frames: usize,
    pcm_format: ExclusivePcmFormat,
    shared: &PlaybackShared,
    consumer: &mut Consumer<QueuedSample>,
    state: &mut RenderState,
    dither: &mut TpdfDither,
    samples: &mut Vec<f32>,
    bytes: &mut Vec<u8>,
) {
    let channels = shared.output_channels.max(1);
    let sample_count = frames * channels;
    samples.clear();
    samples.resize(sample_count, 0.0);
    render_output(samples, shared, consumer, state, |sample, value| {
        *sample = value
    });

    encode_exclusive_pcm_samples(samples, pcm_format, dither, bytes);
}

fn encode_exclusive_pcm_samples(
    samples: &[f32],
    pcm_format: ExclusivePcmFormat,
    dither: &mut TpdfDither,
    bytes: &mut Vec<u8>,
) {
    bytes.clear();
    let sample_count = samples.len();
    match pcm_format {
        ExclusivePcmFormat::I16 => {
            bytes.reserve(sample_count * 2);
            for &sample in samples.iter() {
                // F-14：×32768 + clamp + round，16bit 输出叠加 TPDF dither。
                bytes.extend_from_slice(&quantize_i16_tpdf(sample, dither).to_le_bytes());
            }
        }
        ExclusivePcmFormat::I24In32 => {
            bytes.reserve(sample_count * 4);
            for &sample in samples.iter() {
                // 24-in-32：有效 24bit 左移到高位。
                bytes.extend_from_slice(&(quantize_i24_tpdf(sample, dither) << 8).to_le_bytes());
            }
        }
        ExclusivePcmFormat::I24Packed => {
            bytes.reserve(sample_count * 3);
            for &sample in samples {
                // 三字节小端 PCM：有效位从最低位开始，不能沿用 24-in-32 的左移。
                bytes.extend_from_slice(&quantize_i24_tpdf(sample, dither).to_le_bytes()[..3]);
            }
        }
        ExclusivePcmFormat::I32 => {
            bytes.reserve(sample_count * 4);
            for &sample in samples {
                bytes.extend_from_slice(&quantize_i32(sample).to_le_bytes());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packed_24_is_tried_when_driver_rejects_24_in_32() {
        let mut attempts = Vec::new();
        let (packing, accepted) =
            negotiate_exclusive_format(ExclusiveBitPreference::Require24BitOrHigher, |format| {
                attempts.push((format.store_bits(), format.valid_bits()));
                match format {
                    ExclusivePcmFormat::I24Packed => Ok("96 kHz / stereo"),
                    _ => Err("unsupported format (0x88890008)".into()),
                }
            })
            .unwrap();
        assert_eq!(attempts, [(32, 24), (24, 24)]);
        assert_eq!(packing, ExclusivePcmFormat::I24Packed);
        assert_eq!(accepted, "96 kHz / stereo");
    }

    #[test]
    fn existing_24_in_32_and_16_bit_devices_keep_their_format() {
        for (pref, expected) in [
            (
                ExclusiveBitPreference::Require24BitOrHigher,
                ExclusivePcmFormat::I24In32,
            ),
            (
                ExclusiveBitPreference::Prefer24BitWith16Fallback,
                ExclusivePcmFormat::I24In32,
            ),
            (
                ExclusiveBitPreference::Prefer16BitPassthrough,
                ExclusivePcmFormat::I16,
            ),
        ] {
            let mut attempts = 0;
            let (packing, ()) = negotiate_exclusive_format(pref, |_| {
                attempts += 1;
                Ok(())
            })
            .unwrap();
            assert_eq!(packing, expected);
            assert_eq!(attempts, 1);
        }
    }

    #[test]
    fn full_32_bit_driver_format_preserves_high_resolution_output() {
        let mut attempts = Vec::new();
        let (packing, ()) =
            negotiate_exclusive_format(ExclusiveBitPreference::Require24BitOrHigher, |format| {
                attempts.push((format.store_bits(), format.valid_bits()));
                if format == ExclusivePcmFormat::I32 {
                    Ok(())
                } else {
                    Err("unsupported format".into())
                }
            })
            .unwrap();
        assert_eq!(attempts, [(32, 24), (24, 24), (32, 32)]);
        assert_eq!(packing.valid_bits(), 32);
        let mut bytes = Vec::new();
        encode_exclusive_pcm_samples(
            &[1.0 / 8_388_608.0, -1.0 / 8_388_608.0, -1.0, 1.0],
            packing,
            &mut TpdfDither::default(),
            &mut bytes,
        );
        let (chunks, remainder) = bytes.as_chunks::<4>();
        assert!(remainder.is_empty());
        let values: Vec<i32> = chunks
            .iter()
            .map(|&chunk| i32::from_le_bytes(chunk))
            .collect();
        assert_eq!(values, [256, -256, i32::MIN, i32::MAX]);
    }

    #[test]
    fn rejected_24_bit_formats_fall_back_without_silently_reducing_precision() {
        let error =
            negotiate_exclusive_format::<()>(ExclusiveBitPreference::Require24BitOrHigher, |_| {
                Err("unsupported format".into())
            })
            .unwrap_err();
        assert!(matches!(error, BackendError::ExclusiveModeUnavailable(_)));
        let message = error.to_string();
        assert!(message.contains("I24In32"));
        assert!(message.contains("I24Packed"));
        assert!(message.contains("I32"));
        assert!(!message.contains("I16"));
    }

    #[test]
    fn sixteen_bit_sources_fall_back_between_16_and_24_bit_containers() {
        // 有 DSP/音量衰减时优先 24/32-bit，若全拒（含 Initialize 失败）才退到 I16 独占，不直接丢给共享混音
        let mut attempts = Vec::new();
        let (packing, ()) = negotiate_exclusive_format(
            ExclusiveBitPreference::Prefer24BitWith16Fallback,
            |format| {
                attempts.push(format);
                if format == ExclusivePcmFormat::I16 {
                    Ok(())
                } else {
                    Err("initialize rejected".into())
                }
            },
        )
        .unwrap();
        assert_eq!(
            attempts,
            [
                ExclusivePcmFormat::I24In32,
                ExclusivePcmFormat::I24Packed,
                ExclusivePcmFormat::I32,
                ExclusivePcmFormat::I16,
            ]
        );
        assert_eq!(packing, ExclusivePcmFormat::I16);

        // 16-bit 无处理直通遇到只接受 24/32-bit 的设备时，升级到无损 24-in-32 容器保住独占模式
        let mut passthrough_attempts = Vec::new();
        let (packing, ()) =
            negotiate_exclusive_format(ExclusiveBitPreference::Prefer16BitPassthrough, |format| {
                passthrough_attempts.push(format);
                if format == ExclusivePcmFormat::I24In32 {
                    Ok(())
                } else {
                    Err("16-bit unsupported".into())
                }
            })
            .unwrap();
        assert_eq!(
            passthrough_attempts,
            [ExclusivePcmFormat::I16, ExclusivePcmFormat::I24In32]
        );
        assert_eq!(packing, ExclusivePcmFormat::I24In32);
    }

    #[test]
    fn device_lost_during_negotiation_aborts_without_trying_next_format() {
        let mut attempts = Vec::new();
        let err = negotiate_exclusive_candidates::<()>(
            ExclusiveBitPreference::Prefer24BitWith16Fallback,
            |format| {
                attempts.push(format);
                ExclusiveAttemptOutcome::Fatal(BackendError::DeviceLost("unplugged".into()))
            },
        )
        .unwrap_err();
        assert_eq!(attempts, [ExclusivePcmFormat::I24In32]);
        assert!(matches!(err, BackendError::DeviceLost(_)));
    }

    #[test]
    fn exclusive_buffer_duration_preserves_period_multiple_and_headroom() {
        for (rate, period_frames) in [
            (44_100_u32, 512_i64),
            (48_000, 512),
            (88_200, 512),
            (96_000, 512),
            (176_400, 512),
            (192_000, 512),
            (352_800, 512),
            (384_000, 512),
        ] {
            let period_hns = ((10_000_000.0 / f64::from(rate) * period_frames as f64) + 0.5) as i64;
            let buffer_hns = exclusive_buffer_duration_hns(period_hns, rate);
            assert!(
                buffer_hns >= MIN_EXCLUSIVE_BUFFER_HNS,
                "{rate} Hz buffer {buffer_hns} < 100ms"
            );
            let buffer_frames =
                ((buffer_hns as f64 * f64::from(rate)) / 10_000_000.0).round() as i64;
            assert_eq!(
                buffer_frames % period_frames,
                0,
                "{rate} Hz buffer {buffer_frames} frames must stay an integer multiple of {period_frames}"
            );
            assert!(buffer_frames >= 16 * period_frames);
            let effective_period_frames =
                exclusive_period_frames(period_hns, rate, buffer_frames as u32);
            assert!(effective_period_frames < buffer_frames as u32);
            assert_eq!(
                i64::from(effective_period_frames),
                period_frames,
                "{rate} Hz"
            );
        }

        // 极端小缓冲下 period_frames 也必须严格小于 buffer_frames，防止 `frames > period_frames` 死锁
        assert_eq!(exclusive_period_frames(1_000_000, 48_000, 64), 32);
    }

    #[test]
    fn packed_24_bytes_preserve_sign_scale_channel_order_and_frame_length() {
        // 三帧交错立体声，覆盖满幅、零、正负一个 LSB 和越界钳制。
        let samples = [-1.0, 1.0, 0.0, 1.0 / 8_388_608.0, -1.0 / 8_388_608.0, 2.0];
        let mut bytes = vec![0xaa; 64];
        encode_exclusive_pcm_samples(
            &samples,
            ExclusivePcmFormat::I24Packed,
            &mut TpdfDither::default(),
            &mut bytes,
        );
        assert_eq!(bytes.len(), 3 * 2 * 3);
        assert_eq!(
            bytes,
            [
                0x00, 0x00, 0x80, 0xff, 0xff, 0x7f, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0xff, 0xff,
                0xff, 0xff, 0xff, 0x7f,
            ]
        );
        let mut in_32 = Vec::new();
        encode_exclusive_pcm_samples(
            &samples,
            ExclusivePcmFormat::I24In32,
            &mut TpdfDither::default(),
            &mut in_32,
        );
        assert_eq!(in_32.len(), samples.len() * 4);
        let (packed_chunks, packed_rem) = bytes.as_chunks::<3>();
        let (in_32_chunks, in_32_rem) = in_32.as_chunks::<4>();
        assert!(packed_rem.is_empty() && in_32_rem.is_empty());
        for (packed, container) in packed_chunks.iter().zip(in_32_chunks.iter()) {
            assert_eq!(container[0], 0);
            assert_eq!(packed, &container[1..]);
        }
    }
}
