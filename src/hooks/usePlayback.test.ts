// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { lyricDocument } from "@/lib/lyrics/document";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePlayerStore } from "@/store/player";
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
    const [a, b] = usePlayerStore.getState().playlist;
    renderHook(usePlayback);
    expect([...pending.keys()]).toEqual(["a"]);
    act(() => { usePlayerStore.setState({ currentTrackIndex: 1 }); });
    await act(async () => { pending.get("a")!({ ...a!, lyrics: lyricDocument([{ startMs: 1000, text: "旧曲目" }]) }); });
    expect(usePlayerStore.getState().playlist[0]!.lyrics.lines).toEqual([]);
    await act(async () => { pending.get("b")!({ ...b!, lyrics: lyricDocument([{ startMs: 2000, text: "当前曲目" }]) }); });
    expect(usePlayerStore.getState().currentTrack()?.lyrics.lines[0]!.text).toBe("当前曲目");
    expect(usePlayerStore.getState().currentTrack()?.lyricsLoaded).toBe(true);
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

  it("致命播放错误仍会停止界面播放态", () => {
    usePlayerStore.setState({ isPlaying: true });
    renderHook(usePlayback);
    emit({ type: "error", message: "解码失败" });
    expect(usePlayerStore.getState().isPlaying).toBe(false);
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
    expect(loadDevices).toHaveBeenCalledWith({ enumerateOnly: true });
  });

  it("设备丢失只刷新候选列表，不切换到扬声器或自动续播", async () => {
    usePlayerStore.setState({ currentDeviceId: "headphones", isPlaying: true });
    vi.mocked(invoke).mockImplementation(async (command) => command === "list_devices"
      ? [{ id: "speaker", name: "扬声器", isDefault: true }] : undefined);
    renderHook(usePlayback);
    await act(async () => { emit({ type: "device_lost", reason: "耳机已拔出" }); });
    expect(usePlayerStore.getState().devices.map((device) => device.id)).toEqual(["speaker"]);
    expect(usePlayerStore.getState().currentDeviceId).toBe("headphones");
    expect(usePlayerStore.getState().isPlaying).toBe(false);
    for (const command of ["set_output_driver", "select_output_device", "play"]) {
      expect(vi.mocked(invoke).mock.calls.map(([name]) => name)).not.toContain(command);
    }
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

  it("收到起播事件即可同步曲目，不依赖额外的切歌事件", () => {
    renderHook(usePlayback);
    emit({ type: "playback_started", track_id: "b" });
    const state = usePlayerStore.getState();
    expect(state.currentTrack()?.id).toBe("b");
    expect(state.currentTime).toBe(0);
    expect(state.isPlaying).toBe(true);
    expect(state.recentTrackIds).toEqual(["b", "a"]);
  });

  it("同一次切歌的起播事件不覆盖已经收到的新进度", () => {
    renderHook(usePlayback);
    emit({ type: "track_changed", track_id: "b" });
    emit({ type: "progress", track_id: "b", seconds: 0.3 });
    emit({ type: "playback_started", track_id: "b" });
    expect(usePlayerStore.getState().currentTime).toBe(0.3);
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
