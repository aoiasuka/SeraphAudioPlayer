//! 无声卡验收：走真实文件、解码线程、环形缓冲和输出回调。首包就绪后按固定节拍取帧。
use super::*;
use std::{collections::VecDeque, fs};

struct Files(PathBuf);

impl Files {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "seraph-pcm-{}-{:?}",
            std::process::id(),
            thread::current().id()
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn write(&self, name: &str, bytes: &[u8]) -> PathBuf {
        let path = self.0.join(name);
        fs::write(&path, bytes).unwrap();
        path
    }
}

impl Drop for Files {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn wav(rate: u32, pcm: &[i32]) -> Vec<u8> {
    let len = pcm.len() as u32 * 3;
    let mut data = b"RIFF".to_vec();
    data.extend((36 + len).to_le_bytes());
    data.extend(b"WAVEfmt \x10\0\0\0\x01\0\x02\0");
    data.extend(rate.to_le_bytes());
    data.extend((rate * 6).to_le_bytes());
    data.extend(b"\x06\0\x18\0data");
    data.extend(len.to_le_bytes());
    for sample in pcm {
        data.extend(&sample.to_le_bytes()[..3]);
    }
    data
}

// FLAC verbatim 子帧，生成无外部命令依赖的 24 位测试文件。
fn flac(rate: u32, pcm: &[i32]) -> Vec<u8> {
    fn crc(data: &[u8], poly: u16) -> u16 {
        let mut value = 0u16;
        for byte in data {
            value ^= u16::from(*byte) << 8;
            for _ in 0..8 {
                value = (value << 1) ^ if value & 0x8000 != 0 { poly } else { 0 };
            }
        }
        value
    }
    let mut data = b"fLaC\x80\0\0\x22\x10\0\x10\0".to_vec();
    data.extend([0; 6]);
    data.extend(
        ((u64::from(rate) << 44) | (1 << 41) | (23 << 36) | (pcm.len() as u64 / 2)).to_be_bytes(),
    );
    data.extend([0; 16]);
    for (n, block) in pcm.chunks(8192).enumerate() {
        assert!(n < 128);
        let start = data.len();
        data.extend([0xff, 0xf8, 0x70, 0x1c, n as u8]);
        data.extend(((block.len() / 2 - 1) as u16).to_be_bytes());
        data.push((crc(&data[start..], 0x0700) >> 8) as u8);
        for ch in 0..2 {
            data.push(2);
            for frame in block.as_chunks::<2>().0 {
                data.extend(&frame[ch].to_be_bytes()[1..]);
            }
        }
        data.extend(crc(&data[start..], 0x8005).to_be_bytes());
    }
    data
}

struct Tracks(Mutex<VecDeque<PathBuf>>, Vec<ReplayGainTags>);

impl GaplessQueue for Tracks {
    fn replay_gain(&self, id: &str, _: &Path) -> ReplayGainTags {
        self.1
            .get((id.as_bytes()[0] - b'a') as usize)
            .copied()
            .unwrap_or_default()
    }

    fn candidate(&self, _: &str, _: &Path) -> Option<(String, PathBuf)> {
        let path = self.0.lock().front()?.clone();
        Some((path.file_stem()?.to_str()?.into(), path))
    }
    fn commit(&self, path: &Path) {
        assert_eq!(self.0.lock().pop_front().unwrap(), path);
    }
}

fn capture(
    first: PathBuf,
    rest: Vec<PathBuf>,
    frames: usize,
    edit: impl FnOnce(&Arc<Gapless>, &Tracks, &PlaybackShared),
) -> (Vec<f32>, Vec<PlayerEvent>) {
    capture_with_gain(first, rest, frames, edit, ReplayGainMode::Off, vec![])
}

fn capture_with_gain(
    first: PathBuf,
    rest: Vec<PathBuf>,
    frames: usize,
    edit: impl FnOnce(&Arc<Gapless>, &Tracks, &PlaybackShared),
    mode: ReplayGainMode,
    tags: Vec<ReplayGainTags>,
) -> (Vec<f32>, Vec<PlayerEvent>) {
    let tracks = Arc::new(Tracks(Mutex::new(rest.into()), tags));
    let gapless = Arc::new(Gapless::new(Some(tracks.clone())));
    gapless.set_mode(mode);
    let event_bus = EventBus::new();
    let events = event_bus.subscribe();
    let decoder = open_decoder(&first).unwrap();
    let info = decoder.info().unwrap().clone();
    let rate = info.sample_rate.0;
    let shared = Arc::new(PlaybackShared::new(rate, 2, 1.0, SpectrumTap::new()));
    let (producer, mut consumer) = RingBuffer::new(shared.max_buffer_samples);
    let active = super::super::regressions::test_track(first, "a", info);
    let worker = spawn_decode_worker(DecodeWorkerInput {
        active,
        gapless: gapless.clone(),
        decoder,
        shared: shared.clone(),
        producer,
        event_bus,
        start_seconds: 0.,
        dsp: Arc::new(DspControl::new()),
        is_dsd: false,
    })
    .unwrap();
    let mut state = RenderState::new(0);
    state.gain = 1.; // 排除开流淡入
    let mut output = vec![0.; frames * 2];
    let deadline = Instant::now() + Duration::from_secs(3);
    while consumer.slots() == 0
        || (!shared.decode_complete.load(Ordering::Acquire) && consumer.slots() < rate as usize)
    {
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(1));
    }
    let mut edit = Some(edit);
    let start = Instant::now();
    let mut count = 0;
    for block in output.chunks_mut(2 * 733) {
        if count >= frames / 3 {
            if let Some(edit) = edit.take() {
                edit(&gapless, &tracks, &shared);
            }
        }
        render_output_f32(block, &shared, &mut consumer, &mut state);
        count += block.len() / 2;
        let due = start + Duration::from_secs_f64(count as f64 / f64::from(rate));
        thread::sleep(due.saturating_duration_since(Instant::now()));
    }
    assert_eq!(shared.spectrum.diagnostics().missing_output_frames, 0);
    // 恰好在曲尾结束的回调尚未检查后面的已撤销包。再请求一帧，不能出声或推进时钟。
    let position = shared.frame_position.load(Ordering::Acquire);
    let mut extra = [1.; 2];
    render_output_f32(&mut extra, &shared, &mut consumer, &mut state);
    assert_eq!(extra, [0.; 2]);
    assert_eq!(shared.frame_position.load(Ordering::Acquire), position);
    let deadline = Instant::now() + Duration::from_millis(500);
    while !worker.is_finished() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(2));
    }
    let remaining = consumer.slots();
    shared.stopped.store(true, Ordering::Release);
    worker.join().unwrap();
    assert_eq!(remaining, 0, "输出尾部有多余样本");
    (output, events.try_iter().collect())
}

#[test]
fn replay_gain_respects_pcm_boundaries_and_album_dynamics() {
    let files = Files::new();
    let frames = 17_003;
    let a = files.write("a.wav", &wav(48000, &vec![2097152; frames * 2]));
    let b = files.write("b.flac", &flac(48000, &vec![-1048576; frames * 2]));
    let c = files.write("c.wav", &wav(48000, &vec![6291456; frames * 2]));
    let d = files.write("d.wav", &wav(48000, &vec![1048576; frames * 2]));
    let common = ReplayGainTags {
        album_gain: Some(-3.),
        album_peak: Some(0.25),
        ..Default::default()
    };
    let tags = vec![
        ReplayGainTags {
            track_gain: Some(-6.),
            ..common
        },
        ReplayGainTags {
            track_gain: Some(6.),
            track_peak: Some(0.125),
            ..common
        },
        ReplayGainTags {
            track_gain: Some(6.),
            track_peak: Some(0.75),
            ..Default::default()
        },
        ReplayGainTags::default(),
    ];
    let album = 10_f32.powf(-3. / 20.);
    for (mode, expected) in [
        (
            ReplayGainMode::Track,
            [
                0.25 * 10_f32.powf(-0.3),
                -0.125 * 10_f32.powf(0.3),
                1.,
                0.125,
            ],
        ),
        (
            ReplayGainMode::Album,
            [0.25 * album, -0.125 * album, 1., 0.125],
        ),
        (ReplayGainMode::Off, [0.25, -0.125, 0.75, 0.125]),
    ] {
        let (output, _) = capture_with_gain(
            a.clone(),
            vec![b.clone(), c.clone(), d.clone()],
            frames * 4,
            |_, _, _| {},
            mode,
            tags.clone(),
        );
        for (i, sample) in output.iter().enumerate() {
            assert_eq!(*sample, expected[i / (frames * 2)], "{mode:?} sample {i}");
        }
    }
}

fn compare(rate: u32, pcm: &[i32], cuts: [usize; 2]) -> Vec<f32> {
    let files = Files::new();
    let [x, y] = cuts.map(|f| f * 2);
    for cut in [x, y] {
        assert!(pcm[cut - 2..cut + 2].iter().all(|v| *v != 0));
    }
    let whole = files.write("whole.wav", &wav(rate, pcm));
    let a = files.write("a.flac", &flac(rate, &pcm[..x]));
    let b = files.write("b.wav", &wav(rate, &pcm[x..y]));
    let c = files.write("c.flac", &flac(rate, &pcm[y..]));
    let (reference, _) = capture(whole, vec![], pcm.len() / 2, |_, _, _| {});
    let (split, events) = capture(a, vec![b, c], pcm.len() / 2, |_, _, _| {});
    let mut starts = vec![];
    let mut ends = vec![];
    let mut first_progress = vec![];
    for event in &events {
        match event {
            PlayerEvent::PlaybackStarted { track_id } => starts.push(track_id.as_str()),
            PlayerEvent::PlaybackEnded {
                track_id,
                session_id,
            } => ends.push((track_id.as_str(), *session_id)),
            PlayerEvent::Progress {
                track_id, seconds, ..
            } if first_progress.len() < starts.len() => {
                assert_eq!(starts.last(), Some(&track_id.as_str()));
                assert!(*seconds < 0.1, "新曲不应继承旧曲时钟");
                first_progress.push(track_id.as_str());
            }
            PlayerEvent::Error { message } => panic!("{message}"),
            _ => {}
        }
    }
    assert_eq!(starts, ["b", "c"]);
    assert_eq!(first_progress, starts);
    assert_eq!(ends, [("c", 2)]);
    for (i, (&sample, &expected)) in split.iter().zip(&reference).enumerate() {
        assert_eq!(sample, expected, "帧 {} 声道 {}", i / 2, i % 2);
        assert_eq!(sample, pcm[i] as f32 / 8388608.);
    }
    split
}

#[test]
fn lossless_seams_match_continuous_pcm_including_recorded_silence() {
    let mut pcm = (0..96_000)
        .map(|n| (n * 113) % 16000000 - 8000000)
        .collect::<Vec<_>>();
    pcm[3000..3136].fill(0);
    compare(48_000, &pcm, [14_037, 30_091]);
}

#[test]
fn late_queue_edit_replaces_buffered_head_without_a_silent_frame() {
    let files = Files::new();
    let a = files.write("a.wav", &wav(48_000, &vec![100; 32_000]));
    let b = files.write("b.wav", &wav(48_000, &vec![200; 32_000]));
    let x = files.write("x.wav", &wav(48_000, &vec![300; 32_000]));
    let (samples, events) = capture(a, vec![b], 32_000, |gapless, queue, shared| {
        assert_ne!(shared.ticket.load(Ordering::Acquire) & PREFETCH, 0);
        assert_eq!(gapless.session_id.load(Ordering::Acquire), 0);
        let _guard = gapless.suspend();
        *queue.0.lock() = [x].into();
    });
    assert!(samples[..32_000].iter().all(|s| quantize_i24(*s) == 100));
    assert!(samples[32_000..].iter().all(|s| quantize_i24(*s) == 300));
    let started = events
        .iter()
        .filter_map(|e| match e {
            PlayerEvent::PlaybackStarted { track_id } => Some(track_id.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>();
    assert_eq!(started, ["x"]);
}

#[test]
fn corrupt_rate_change_and_cancelled_prefetch_leave_one_normal_end() {
    let files = Files::new();
    let a = files.write("a.wav", &wav(48_000, &vec![100; 24_000]));
    let bad = files.write("bad.flac", b"fLaC\x80\x00");
    let other = files.write("other.wav", &wav(44_100, &vec![222; 1000]));
    let next = files.write("next.wav", &wav(48_000, &vec![333; 2000]));
    for (index, path) in [bad, other, next].into_iter().enumerate() {
        let (output, events) = capture(a.clone(), vec![path], 12_000, |gapless, queue, shared| {
            if index == 2 {
                assert_ne!(shared.ticket.load(Ordering::Acquire) & PREFETCH, 0);
                let _guard = gapless.suspend();
                queue.0.lock().clear();
            }
        });
        assert!(output.iter().all(|s| quantize_i24(*s) == 100));
        assert_eq!(events.iter().filter(|e| matches!(e, PlayerEvent::PlaybackEnded { session_id: 0, track_id } if track_id == "a")).count(), 1);
        assert!(!events.iter().any(|e| matches!(
            e,
            PlayerEvent::PlaybackStarted { .. }
                | PlayerEvent::Error { .. }
                | PlayerEvent::PlaybackStopped
        )));
    }
}

#[test]
fn seek_discards_rest_of_accepted_head_and_its_continuation() {
    let shared = PlaybackShared::new(48_000, 2, 1., SpectrumTap::new());
    let (mut producer, mut consumer) = RingBuffer::new(32);
    let mut state = RenderState::new(0);
    state.gain = 1.;
    let push = |producer: &mut Producer<QueuedSample>, generation, value| {
        for _ in 0..4 {
            producer.push(QueuedSample { generation, value }).unwrap();
        }
    };
    shared.ticket.store(PREFETCH, Ordering::Release);
    push(&mut producer, PREFETCH, 0.25);
    push(&mut producer, 0, 0.5);
    render_output_f32(&mut [0.; 2], &shared, &mut consumer, &mut state);
    assert_eq!(shared.ticket.swap(0, Ordering::AcqRel), CROSSED);
    shared.next_buffer_generation();
    push(&mut producer, 1, -0.25);
    let mut result = [0.; 4];
    render_output_f32(&mut result, &shared, &mut consumer, &mut state);
    assert!(result.iter().all(|s| *s < 0.));
    assert_eq!(consumer.slots(), 0);
}

#[test]
#[ignore = "设置 SERAPH_LIVE_FLAC 为本地双声道现场录音路径"]
fn live_recording() {
    let path = PathBuf::from(std::env::var_os("SERAPH_LIVE_FLAC").unwrap());
    let mut decoder = open_decoder(&path).unwrap();
    let info = decoder.info().unwrap().clone();
    assert_eq!(info.channels.0, 2);
    let rate = info.sample_rate.0;
    let second = rate as usize;
    decoder.seek(60.).unwrap();
    let mut pcm = vec![];
    while pcm.len() < second * 12 {
        let packet = decoder.next_packet().unwrap().unwrap();
        pcm.extend(packet.samples.iter().map(|v| quantize_i24(*v)));
    }
    pcm.truncate(second * 12);
    let cuts = [2 * second + 7, 4 * second + 51];
    let output = compare(rate, &pcm, cuts);
    eprintln!(
        "{} Hz, {} frames, cuts at {cuts:?}, identical",
        rate,
        output.len() / 2
    );
    if let Some(path) = std::env::var_os("SERAPH_CAPTURE_WAV") {
        let samples = output.into_iter().map(quantize_i24).collect::<Vec<_>>();
        fs::write(path, wav(rate, &samples)).unwrap();
    }
}
