//! 共享输出配置与 WASAPI 独占渲染线程。
use super::*;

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
                    record_output_latency(&shared, info);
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
                    record_output_latency(&shared, info);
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
                    record_output_latency(&shared, info);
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
                    record_output_latency(&shared, info);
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
                    record_output_latency(&shared, info);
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
                    record_output_latency(&shared, info);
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
                    record_output_latency(&shared, info);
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
                    record_output_latency(&shared, info);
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
                    record_output_latency(&shared, info);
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
                    record_output_latency(&shared, info);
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
    sample_format: SampleFormat,
    shared: Arc<PlaybackShared>,
    consumer: Consumer<QueuedSample>,
    event_bus: EventBus,
) -> Result<JoinHandle<Result<()>>> {
    let (ready_tx, ready_rx) = mpsc::channel();
    let shared_for_worker = shared.clone();
    let worker = thread::Builder::new()
        .name("seraph-render".into())
        .spawn(move || {
            run_wasapi_exclusive_render_worker(
                endpoint_id,
                config,
                sample_format,
                shared_for_worker,
                consumer,
                ready_tx,
                event_bus,
            )
        })
        .map_err(|err| BackendError::Internal(format!("failed to spawn render thread: {err}")))?;

    // 等待 worker 完成 IAudioClient::Initialize + start_stream。
    // 慢速 DAC / 高采样率独占协商可能需要数秒，给 8 秒上限。
    match ready_rx.recv_timeout(Duration::from_secs(8)) {
        Ok(Ok(())) => Ok(worker),
        Ok(Err(message)) => {
            shared.stopped.store(true, Ordering::Release);
            let _ = worker.join();
            Err(BackendError::ExclusiveModeUnavailable(message))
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

/// 探测独占模式下设备是否接受 24 位（32 位容器）整数格式。
///
/// 在独立线程里做：COM 需要按线程初始化，且驱动调用可能卡住——超时按「不支持」处理，
/// 调用方退回 16 位，行为与改动前一致。
///
/// `endpoint_id` 是已经解析好的 WASAPI 端点 ID；`None` 表示系统默认设备。
#[cfg(windows)]
pub(super) fn exclusive_supports_24_bit(
    endpoint_id: Option<&str>,
    sample_rate: u32,
    channels: u16,
) -> bool {
    let endpoint_id = endpoint_id.map(str::to_owned);
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        use wasapi::{Direction, SampleType, WaveFormat};
        let supported = (|| {
            wasapi::initialize_mta().ok().ok()?;
            let enumerator = wasapi::DeviceEnumerator::new().ok()?;
            let device = match endpoint_id.as_deref() {
                Some(id) => enumerator.get_device(id).ok()?,
                None => enumerator.get_default_device(&Direction::Render).ok()?,
            };
            let audio_client = device.get_iaudioclient().ok()?;
            let format = WaveFormat::new(
                32,
                24,
                &SampleType::Int,
                sample_rate as usize,
                usize::from(channels),
                None,
            );
            audio_client
                .is_supported_exclusive_with_quirks(&format)
                .ok()
        })()
        .is_some();
        let _ = tx.send(supported);
    });
    rx.recv_timeout(Duration::from_secs(2)).unwrap_or(false)
}

#[cfg(not(windows))]
pub(super) fn exclusive_supports_24_bit(
    _endpoint_id: Option<&str>,
    _sample_rate: u32,
    _channels: u16,
) -> bool {
    false
}

#[cfg(not(windows))]
pub(super) fn spawn_wasapi_exclusive_render_worker(
    _endpoint_id: Option<String>,
    _config: StreamConfig,
    _sample_format: SampleFormat,
    _shared: Arc<PlaybackShared>,
    _consumer: Consumer<QueuedSample>,
    _event_bus: EventBus,
) -> Result<JoinHandle<Result<()>>> {
    Err(BackendError::ExclusiveModeUnavailable(
        "WASAPI exclusive output is only available on Windows".into(),
    ))
}

#[cfg(windows)]
pub(super) fn run_wasapi_exclusive_render_worker(
    endpoint_id: Option<String>,
    config: StreamConfig,
    sample_format: SampleFormat,
    shared: Arc<PlaybackShared>,
    mut consumer: Consumer<QueuedSample>,
    ready_tx: Sender<std::result::Result<(), String>>,
    event_bus: EventBus,
) -> Result<()> {
    use wasapi::{Direction, SampleType, StreamMode, WaveFormat};

    // 任何提前 return 都通过这个 helper 把失败原因送回主线程，
    // 避免 spawn_wasapi_exclusive_render_worker 在 recv_timeout 处永远等待。
    let signal_err = |tx: &Sender<std::result::Result<(), String>>, err: &BackendError| {
        let _ = tx.send(Err(err.to_string()));
    };

    let init_result: Result<(
        wasapi::AudioClient,
        wasapi::AudioRenderClient,
        u32,
        u32,
        Duration,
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

        let mut audio_client = device
            .get_iaudioclient()
            .map_err(|err| BackendError::DeviceLost(err.to_string()))?;
        // 独占模式只用整数格式：16 位，或 24 位有效位装在 32 位容器里
        // （`select_output_config` 不会给出别的格式）。
        let (store_bits, valid_bits) = match sample_format {
            SampleFormat::I16 => (16, 16),
            SampleFormat::I32 => (32, 24),
            other => {
                return Err(BackendError::UnsupportedFormat(format!(
                    "exclusive output sample format {other:?}"
                )));
            }
        };
        let desired_format = WaveFormat::new(
            store_bits,
            valid_bits,
            &SampleType::Int,
            config.sample_rate as usize,
            usize::from(config.channels),
            None,
        );
        let desired_format = audio_client
            .is_supported_exclusive_with_quirks(&desired_format)
            .map_err(|err| exclusive_mode_unavailable(err.to_string()))?;
        let desired_period = wasapi::calculate_period_100ns(
            i64::from(DEFAULT_EXCLUSIVE_PERIOD_FRAMES),
            i64::from(desired_format.get_samplespersec()),
        );
        let period = audio_client
            .calculate_aligned_period_near(desired_period, Some(128), &desired_format)
            .unwrap_or(desired_period);
        // v0.5.1：缓冲深度加 100ms 下限——16×period 在高采样率下只有 ~23ms
        // （512 帧 @352.8k），睡眠抖动即可击穿；时长下限让水位与采样率无关。
        let mode = StreamMode::PollingExclusive {
            period_hns: period,
            buffer_duration_hns: (16 * period).max(MIN_EXCLUSIVE_BUFFER_HNS),
        };

        // fallback 分支会换用更大的对齐周期，写入对齐与睡眠节奏必须跟实际
        // 生效的周期走，否则对齐粒度失真。
        let mut effective_period = period;
        audio_client
            .initialize_client(&desired_format, &Direction::Render, &mode)
            .or_else(|err| {
                let buffer_size = audio_client.get_buffer_size()?;
                let aligned_period = wasapi::calculate_period_100ns(
                    i64::from(buffer_size),
                    i64::from(desired_format.get_samplespersec()),
                );
                audio_client = device.get_iaudioclient()?;
                let mode = StreamMode::PollingExclusive {
                    period_hns: aligned_period,
                    buffer_duration_hns: (16 * aligned_period).max(MIN_EXCLUSIVE_BUFFER_HNS),
                };
                effective_period = aligned_period;
                audio_client
                    .initialize_client(&desired_format, &Direction::Render, &mode)
                    .map_err(|_| err)
            })
            .map_err(|err| exclusive_mode_unavailable(err.to_string()))?;

        let render_client = audio_client
            .get_audiorenderclient()
            .map_err(|err| BackendError::DeviceLost(err.to_string()))?;
        let buffer_frames = audio_client
            .get_buffer_size()
            .map_err(|err| BackendError::DeviceLost(err.to_string()))?;
        // 设备周期对应的帧数（写入对齐粒度）。
        let period_frames = ((effective_period.max(1) as u64)
            .saturating_mul(u64::from(config.sample_rate.max(1)))
            / 10_000_000)
            .clamp(1, u64::from(buffer_frames.max(1))) as u32;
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
        ))
    })();

    let (audio_client, render_client, buffer_frames, period_frames, sleep_period) =
        match init_result {
            Ok(parts) => {
                // 启动成功才通知主线程：避免 H-2 描述的「先 Started 后 Error」乱序
                let _ = ready_tx.send(Ok(()));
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
                    sample_format,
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

pub(super) fn exclusive_mode_unavailable(detail: String) -> BackendError {
    BackendError::ExclusiveModeUnavailable(detail)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn render_wasapi_output_bytes(
    frames: usize,
    sample_format: SampleFormat,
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

    bytes.clear();
    match sample_format {
        SampleFormat::I16 => {
            bytes.reserve(sample_count * 2);
            for &sample in samples.iter() {
                // F-14：×32768 + clamp + round，16bit 输出叠加 TPDF dither。
                bytes.extend_from_slice(&quantize_i16_tpdf(sample, dither).to_le_bytes());
            }
        }
        SampleFormat::I32 => {
            bytes.reserve(sample_count * 4);
            for &sample in samples.iter() {
                // 24-in-32：有效 24bit 左移到高位。
                bytes.extend_from_slice(&(quantize_i24_tpdf(sample, dither) << 8).to_le_bytes());
            }
        }
        _ => {}
    }
}
