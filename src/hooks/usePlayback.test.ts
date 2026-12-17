// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { lyricDocument } from "@/lib/lyrics/document";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePlayerStore } from "@/store/player";
import { clearHistory, setRecordingPaused, useListening } from "@/store/listening";
import { seekGuard } from "@/store/player/playbackActions";
import type { Track } from "@/types/track";
import { usePlayerEvents } from "./usePlayerEvents";
import { resetExclusiveFallbackNoticeForTest, usePlayback } from "./usePlayback";
import { invoke } from "@/lib/tauri";

vi.mock("./usePlayerEvents", () => ({ usePlayerEvents: vi.fn() }));
vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/tauri")>(),
  isTauriRuntime: () => true,
  invoke: vi.fn(async () => undefined),
}));

function emit(event: { type: string; [key: string]: unknown }) {
  const handler = vi.mocked(usePlayerEvents).mock.lastCall?.[0];
  act(() => handler?.(event));
}

describe("切歌时的歌词时间轴", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(invoke).mockResolvedValue(undefined);
    seekGuard.until = 0;
    usePlayerStore.setState({
      ...usePlayerStore.getInitialState(),
      playlist: ["a", "b"].map((id): Track => ({
        id, title: id, path: `C:/Music/${id}.flac`, duration: 180, lyrics: lyricDocument([]),
        artist: "Artist", album: "Album", cover: "", format: "FLAC",
        bitdepth: "16-bit", bitrate: "Unknown", channels: "Stereo", size: "1 MB", glowColor: "#fff",
      })),
      currentTime: 90,
      recentTrackIds: ["a"],
    });
  });

  afterEach(cleanup);

  it("摘要只加载当前曲目的歌词，切歌后忽略上一首的迟到数据", async () => {
    const pending = new Map<string, (value: Track) => void>();
    vi.mocked(invoke).mockImplementation((command, args) => {
      if (command !== "get_track_info") return Promise.resolve(undefined) as never;
      return new Promise<Track>((resolve) => pending.set(String(args?.trackId), resolve)) as never;
    });
    usePlayerStore.setState((state) => ({ playlist: state.playlist.map((track) => ({ ...track, lyricsLoaded: false })) }));
    const playlist = usePlayerStore.getState().playlist;
    const [a, b] = playlist;
    renderHook(usePlayback);
    expect([...pending.keys()]).toEqual(["a"]);
    act(() => { usePlayerStore.setState({ currentTrackIndex: 1 }); });
    await act(async () => { pending.get("a")!({ ...a!, lyrics: lyricDocument([{ startMs: 1000, text: "旧曲目" }]) }); });
    expect(usePlayerStore.getState().playlist[0]!.lyrics.lines).toEqual([]);
    await act(async () => { pending.get("b")!({ ...b!, lyrics: lyricDocument([{ startMs: 2000, text: "当前曲目" }]) }); });
    expect(usePlayerStore.getState().currentTrack()?.lyrics.lines[0]!.text).toBe("当前曲目");
    expect(usePlayerStore.getState().currentTrack()?.lyricsLoaded).toBe(true);
    expect(usePlayerStore.getState().playlist).toBe(playlist);
    act(() => { usePlayerStore.setState({ currentTrackIndex: 0 }); });
    act(() => { usePlayerStore.setState({ currentTrackIndex: 1 }); });
    expect(usePlayerStore.getState().currentTrack()?.lyrics.lines[0]!.text).toBe("当前曲目");
    expect([...pending.keys()]).toEqual(["a", "b"]);
  });

  it("歌词读取返回前用户已替换歌词时，保留用户刚保存的版本", async () => {
    let complete!: (track: Track) => void;
    vi.mocked(invoke).mockImplementation((command) => command === "get_track_info"
      ? new Promise<Track>((resolve) => { complete = resolve; }) as never : Promise.resolve(undefined) as never);
    usePlayerStore.setState((state) => ({ playlist: state.playlist.map((track) => ({ ...track, lyricsLoaded: false })) }));
    const old = usePlayerStore.getState().currentTrack()!;
    renderHook(usePlayback);
    act(() => { usePlayerStore.setState((state) => ({ playlist: state.playlist.map((track) =>
      track === old ? { ...track, lyrics: lyricDocument([{ startMs: 1000, text: "用户版本" }]), lyricsLoaded: true } : track) })); });
    await act(async () => { complete({ ...old, lyrics: lyricDocument([{ startMs: 1000, text: "迟到版本" }]) }); });
    expect(usePlayerStore.getState().currentTrack()?.lyrics.lines[0]!.text).toBe("用户版本");
  });

  it("跳转失败保留播放态并立即回滚进度", () => {
    usePlayerStore.setState({ isPlaying: true, currentTime: 40 });
    renderHook(usePlayback);
    seekGuard.until = Date.now() + 400;
    seekGuard.target = 40;
    emit({ type: "seek_failed", track_id: "a", seconds: 8, message: "不可跳转" });
    expect(usePlayerStore.getState().isPlaying).toBe(true);
    expect(usePlayerStore.getState().currentTime).toBe(8);
    expect(usePlayerStore.getState().notification?.text).toBe("不可跳转");
    expect(seekGuard.until).toBe(0);
  });

  it("上一首的跳转失败不会回滚当前曲目", () => {
    usePlayerStore.setState({ isPlaying: true, currentTrackIndex: 1, currentTime: 12 });
    renderHook(usePlayback);
    emit({ type: "seek_failed", track_id: "a", seconds: 8, message: "旧错误" });
    expect(usePlayerStore.getState().currentTime).toBe(12);
    expect(usePlayerStore.getState().isPlaying).toBe(true);
    expect(usePlayerStore.getState().notification).toBeNull();
  });

  it.each(["设备 ID 无效", "新设备失败，已恢复原设备"])("会话仍活跃的错误只提示，仍可暂停：%s", (message) => {
    renderHook(usePlayback);
    emit({ type: "playback_started", track_id: "a" });
    emit({ type: "error", message });
    expect(usePlayerStore.getState().notification?.text).toBe(message);
    expect(usePlayerStore.getState().isPlaying).toBe(true);
    act(() => usePlayerStore.getState().togglePlayback());
    expect(invoke).toHaveBeenCalledWith("pause", undefined);
  });

  it.each(["playback_stopped", "playback_paused"])("播放键补缓存期间 %s 取消起播，之后仍可主动播放", async (type) => {
    const get = usePlayerStore.getState;
    const track = { ...get().playlist[0]!, cacheMissing: true, sourceId: "BV1234567890" };
    usePlayerStore.setState({ playlist: [track] });
    let done!: (ready: Track) => void;
    const pending = new Promise<Track>((resolve) => { done = resolve; });
    vi.mocked(invoke).mockImplementation(async (cmd) =>
      cmd === "import_bilibili_audio_with_options" ? pending : undefined);
    renderHook(usePlayback);
    act(() => get().togglePlayback());
    expect(invoke).toHaveBeenCalledWith("import_bilibili_audio_with_options", expect.anything());
    emit({ type });
    await act(async () => done({ ...track, cacheMissing: false }));
    expect(invoke).not.toHaveBeenCalledWith("play", expect.anything());
    expect(get().isPlaying).toBe(false);
    expect(get().currentTime).toBe(90);
    await act(async () => get().togglePlayback());
    expect(invoke).toHaveBeenCalledWith("play", expect.objectContaining({ trackId: "a" }));
  });

  it("已删除曲目的迟到起播事件不改变当前状态", () => {
    renderHook(usePlayback);
    emit({ type: "playback_started", track_id: "removed" });
    expect(usePlayerStore.getState().isPlaying).toBe(false);
    expect(usePlayerStore.getState().currentTime).toBe(90);
  });

  it("解码失败后由停止事件结束界面播放态", () => {
    usePlayerStore.setState({ isPlaying: true });
    renderHook(usePlayback);
    emit({ type: "error", message: "解码失败" });
    emit({ type: "playback_stopped" });
    expect(usePlayerStore.getState().isPlaying).toBe(false);
  });

  it.each([
    { event: "playback_ended", seconds: 180, expected: 0 },
    { event: "playback_ended", seconds: 180, seek: 42, expected: 42 },
    { event: "playback_paused", seconds: 179, expected: 179 },
    { event: "device_lost", seconds: 179, expected: 179 },
  ])("$event 后点击播放应从 $expected 秒开始", async ({ event, seconds, seek, expected }) => {
    usePlayerStore.setState((state) => ({ playlist: state.playlist.slice(0, 1), isPlaying: true }));
    renderHook(usePlayback);
    emit({ type: "progress", track_id: "a", seconds });
    emit({ type: event, track_id: "a" });
    if (event !== "playback_paused") emit({ type: "playback_stopped" });
    await act(async () => {
      if (seek !== undefined) usePlayerStore.getState().seek(seek);
      usePlayerStore.getState().togglePlayback();
    });
    expect(invoke).toHaveBeenCalledWith("play", expect.objectContaining({ trackId: "a", startSeconds: expected }));
  });

  it("迟到的曲终事件不重置另一首曲目的位置", () => {
    renderHook(usePlayback);
    emit({ type: "playback_ended", track_id: "b" });
    expect(usePlayerStore.getState().currentTime).toBe(90);
  });

  it("REL-04：设备丢失给出专用提示、刷新设备列表，随后的通用错误不覆盖它", () => {
    usePlayerStore.setState({ isPlaying: true, notification: null });
    const loadDevices = vi.fn(async () => undefined);
    usePlayerStore.setState({ loadDevices });
    renderHook(usePlayback);
    emit({ type: "device_lost", reason: "AUDCLNT_E_DEVICE_INVALIDATED" });
    emit({ type: "error", message: "device lost: AUDCLNT_E_DEVICE_INVALIDATED" });
    emit({ type: "playback_stopped" });
    expect(usePlayerStore.getState().isPlaying).toBe(false);
    expect(usePlayerStore.getState().notification?.text).toContain("输出设备已断开");
    expect(loadDevices).toHaveBeenCalledWith();
  });

  it("设备丢失只刷新候选列表，不切换到扬声器或自动续播", async () => {
    usePlayerStore.setState({ currentDeviceId: "headphones", isPlaying: true });
    vi.mocked(invoke).mockImplementation(async (command) => command === "list_devices"
      ? [{ id: "speaker", name: "扬声器", isDefault: true }] : undefined);
    renderHook(usePlayback);
    await act(async () => { emit({ type: "device_lost", reason: "耳机已拔出" }); });
    emit({ type: "playback_stopped" });
    await act(async () => { usePlayerStore.getState().toggleDeviceMenu(); });
    await act(async () => { await usePlayerStore.getState().loadDevices(); });
    expect(vi.mocked(invoke).mock.calls.filter(([name]) => name === "list_devices")).toHaveLength(3);
    expect(usePlayerStore.getState().devices.map((device) => device.id)).toEqual(["speaker"]);
    expect(usePlayerStore.getState().currentDeviceId).toBe("headphones");
    expect(usePlayerStore.getState().isPlaying).toBe(false);
    for (const command of ["set_output_driver", "select_output_device", "play"]) {
      expect(vi.mocked(invoke).mock.calls.map(([name]) => name)).not.toContain(command);
    }
    await act(async () => { usePlayerStore.getState().selectDevice("speaker"); });
    expect(invoke).toHaveBeenCalledWith("select_output_device", { deviceId: "speaker" });
    expect(vi.mocked(invoke).mock.calls.map(([name]) => name)).not.toContain("play");
    expect(usePlayerStore.getState().isPlaying).toBe(false);
  });

  it("切歌立即归零并清除上一首的 seek 保护", () => {
    renderHook(usePlayback);
    seekGuard.until = Date.now() + 400;
    seekGuard.target = 90;
    emit({ type: "track_changed", track_id: "b" });
    expect(usePlayerStore.getState().currentTrack()?.id).toBe("b");
    expect(usePlayerStore.getState().currentTime).toBe(0);
    expect(seekGuard.until).toBe(0);
    emit({ type: "progress", track_id: "b", seconds: 0.2 });
    expect(usePlayerStore.getState().currentTime).toBe(0.2);
  });

  it("上一首迟到的进度不会让新歌词跳回开头", () => {
    renderHook(usePlayback);
    emit({ type: "track_changed", track_id: "b" });
    emit({ type: "progress", track_id: "b", seconds: 8 });
    emit({ type: "progress", track_id: "a", seconds: 179 });
    expect(usePlayerStore.getState().currentTime).toBe(8);
  });

  it("单击、暂停切歌和起播失败不重排最近播放，确认同曲起播后才移到首位", async () => {
    renderHook(usePlayback);
    const get = usePlayerStore.getState;
    act(() => get().loadTrack(1));
    expect(get().recentTrackIds).toEqual(["a"]);
    emit({ type: "track_changed", track_id: "b" });
    expect(get().recentTrackIds).toEqual(["a"]);
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "play") throw new Error("无法播放");
    });
    await act(async () => get().loadTrack(1, { forcePlay: true }));
    expect(get().notification?.text).toContain("无法播放");
    expect(get().recentTrackIds).toEqual(["a"]);
    vi.mocked(invoke).mockResolvedValue(undefined);
    await act(async () => get().loadTrack(1, { forcePlay: true }));
    expect(get().recentTrackIds).toEqual(["a"]);
    emit({ type: "playback_started", track_id: "b" });
    const recent = get().recentTrackIds;
    expect(recent).toEqual(["b", "a"]);
    emit({ type: "playback_started", track_id: "b" });
    expect(get().recentTrackIds).toBe(recent);
  });

  it("收到起播事件即可同步曲目，不依赖额外的切歌事件", () => {
    renderHook(usePlayback);
    emit({ type: "playback_started", track_id: "b" });
    const state = usePlayerStore.getState();
    expect(state.currentTrack()?.id).toBe("b");
    expect(state.currentTime).toBe(0);
    expect(state.isPlaying).toBe(true);
    expect(state.recentTrackIds).toEqual(["b", "a"]);
  });

  it("历史只累计真实播放区间，跳转、暂停、缓冲、迟到事件和选曲不增加时长", () => {
    vi.useFakeTimers();
    try {
      clearHistory();
      renderHook(usePlayback);
      const history = useListening.getState;
      emit({ type: "track_changed", track_id: "b" });
      expect(history().active).toBeNull();
      const start = Date.now();
      emit({ type: "playback_started", track_id: "b" });
      vi.advanceTimersByTime(1250);
      emit({ type: "progress", seconds: 160, track_id: "b" });
      emit({ type: "playback_paused" });
      vi.advanceTimersByTime(6000);
      emit({ type: "playback_resumed" });
      vi.advanceTimersByTime(750);
      emit({ type: "buffering_start" });
      vi.advanceTimersByTime(3000);
      emit({ type: "buffering_end" });
      emit({ type: "playback_ended", track_id: "a" });
      vi.advanceTimersByTime(500);
      emit({ type: "playback_ended", track_id: "b" });
      expect(history().finished).toMatchObject([{ startedAt: start, listenedMs: 2500, trackId: "b" }]);
      expect(history().latest.get("b")).toBe(start);
      setRecordingPaused(true, null, 0);
      emit({ type: "playback_started", track_id: "a" });
      expect(history().active).toBeNull();
      const avoidance = usePlayerStore.getState().recentTrackIds;
      expect(avoidance).toEqual(["a", "b"]);
      clearHistory();
      expect(history().finished).toEqual([]);
      expect(history().latest.size).toBe(0);
      expect(usePlayerStore.getState().recentTrackIds).toBe(avoidance);
      expect(history().paused).toBe(true);
    } finally {
      setRecordingPaused(false, null, 0);
      vi.useRealTimers();
    }
  });

  it("同一次切歌的起播事件不覆盖已经收到的新进度", () => {
    renderHook(usePlayback);
    emit({ type: "track_changed", track_id: "b" });
    emit({ type: "progress", track_id: "b", seconds: 0.3 });
    emit({ type: "playback_started", track_id: "b" });
    expect(usePlayerStore.getState().currentTime).toBe(0.3);
  });

  it("无曲终事件的连续衔接只记一次历史并刷新进度、封面和歌词", () => {
    const next = {
      ...usePlayerStore.getState().playlist[1]!,
      cover: "b.jpg", lyrics: lyricDocument([{ startMs: 0, text: "新曲开头" }]),
    };
    usePlayerStore.setState((state) => ({ playlist: [state.playlist[0]!, next], persistedCurrentTime: 85 }));
    renderHook(usePlayback);
    emit({ type: "track_changed", track_id: "b" });
    emit({ type: "playback_started", track_id: "b" });
    emit({ type: "progress", track_id: "b", seconds: 0.012, output_latency: 0.008 });
    const state = usePlayerStore.getState();
    expect(state.currentTrack()?.cover).toBe(next.cover);
    expect(state.currentTrack()?.lyrics).toEqual(next.lyrics);
    expect(state).toMatchObject({
      currentTrackIndex: 1, recentTrackIds: ["b", "a"], isPlaying: true,
      persistedCurrentTime: 0, currentTime: 0.012, outputLatency: 0.008,
    });
  });

  it("播放诊断忽略旧曲目和无效数据，重新建流归零", () => {
    renderHook(usePlayback);
    const format = { type: "output_format", track_id: "a", mode: "shared",
      source_rate: 44100, source_channels: 2, output_rate: 48000, output_channels: 2, output_bits: 32 };
    const stats = { underruns: 2, missing_frames: 480, over_peak_frames: 1, gain: 0.5 };
    emit(format);
    emit({ type: "progress", track_id: "a", seconds: 1, output_stats: stats });
    const snapshot = usePlayerStore.getState().outputStats;
    expect(snapshot).toEqual({ underruns: 2, missingFrames: 480, overPeakFrames: 1, gain: 0.5 });
    emit({ type: "progress", track_id: "b", seconds: 2, output_stats: { ...stats, underruns: 3 } });
    emit({ type: "progress", track_id: "a", seconds: 3, output_stats: { ...stats, missing_frames: -1 } });
    expect(usePlayerStore.getState().outputStats).toBe(snapshot);
    emit(format);
    expect(usePlayerStore.getState().outputStats).toBeNull();
    emit({ type: "track_changed", track_id: "b" });
    expect(usePlayerStore.getState().outputFormat).toBeNull();
  });

  it("进度事件携带的输出延迟写入 store，缺省时沿用上一次的值", () => {
    renderHook(usePlayback);
    emit({ type: "track_changed", track_id: "b" });
    emit({ type: "progress", track_id: "b", seconds: 1, output_latency: 0.12 });
    expect(usePlayerStore.getState().outputLatency).toBeCloseTo(0.12);
    // 旧载荷没有该字段：保持上一次的延迟；坏值同样忽略
    emit({ type: "progress", track_id: "b", seconds: 2 });
    expect(usePlayerStore.getState().outputLatency).toBeCloseTo(0.12);
    emit({ type: "progress", track_id: "b", seconds: 3, output_latency: Number.NaN });
    expect(usePlayerStore.getState().outputLatency).toBeCloseTo(0.12);
    emit({ type: "progress", track_id: "b", seconds: 4, output_latency: -1 });
    expect(usePlayerStore.getState()).toMatchObject({ currentTime: 4, outputLatency: 0 });
  });
});

describe("输出格式事件", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usePlayerStore.setState({ ...usePlayerStore.getInitialState() });
  });

  afterEach(cleanup);

  it("写入 store；畸形载荷被忽略，不覆盖上一次的有效值", () => {
    renderHook(usePlayback);
    emit({
      type: "output_format", track_id: "a", mode: "exclusive",
      source_rate: 44_100, source_bits: 16, source_channels: 2,
      output_rate: 44_100, output_bits: 16, output_float: false, output_channels: 2,
    });
    expect(usePlayerStore.getState().outputFormat).toMatchObject({
      trackId: "a", mode: "exclusive", outputRate: 44_100, outputBits: 16,
    });

    emit({ type: "output_format", track_id: "b", mode: "exclusive", output_rate: 0 });
    expect(usePlayerStore.getState().outputFormat?.trackId).toBe("a");
  });

  it("AUD-04：选了独占却走了共享时提示一次，回到独占后重新计", () => {
    resetExclusiveFallbackNoticeForTest();
    const format = (trackId: string, mode: "shared" | "exclusive") => ({
      type: "output_format", track_id: trackId, mode,
      source_rate: 11_025, source_bits: 16, source_channels: 1,
      output_rate: 48_000, output_bits: 32, output_float: true, output_channels: 2,
    });
    const notices = () =>
      usePlayerStore.getState().notificationHistory.filter((item) => item.text.includes("共享模式"));
    usePlayerStore.setState({ driverKind: "wasapi" });
    renderHook(usePlayback);

    emit(format("a", "shared"));
    expect(notices()).toHaveLength(1);
    // 连续几首都退回：不重复提示
    emit(format("b", "shared"));
    expect(notices()).toHaveLength(1);
    // 回到独占后再次退回：重新提示
    emit(format("c", "exclusive"));
    emit(format("d", "shared"));
    expect(notices()).toHaveLength(2);
  });

  it("AUD-04：用户本来就选共享模式时不提示", () => {
    resetExclusiveFallbackNoticeForTest();
    usePlayerStore.setState({ driverKind: "direct" });
    renderHook(usePlayback);
    emit({
      type: "output_format", track_id: "a", mode: "shared",
      source_rate: 44_100, source_bits: 16, source_channels: 2,
      output_rate: 48_000, output_bits: 32, output_float: true, output_channels: 2,
    });
    expect(usePlayerStore.getState().notificationHistory).toEqual([]);
  });
});
