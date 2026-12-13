// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { lyricDocument } from "@/lib/lyrics/document";
import { invoke } from "@/lib/tauri";
import { usePlayerStore } from "@/store/player";
import type { Track } from "@/types/track";
import { playbackQueueTracks, resetPlaybackQueueSync, syncPlaybackModes, syncPlaybackQueue } from "./queueSync";
import type { PlaybackQueuePreview } from "./types";

vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/tauri")>(),
  isTauriRuntime: () => true,
  invoke: vi.fn(),
}));

const tracks: Track[] = ["a", "b", "c"].map((id) => ({
  id, title: id, path: `C:/Music/${id}.flac`, duration: 180, lyrics: lyricDocument([]),
  artist: "Artist", album: "Album", cover: "", format: "FLAC",
  bitdepth: "16-bit", bitrate: "Unknown", channels: "Stereo", size: "1 MB", glowColor: "#fff",
}));
const get = usePlayerStore.getState;
const set = usePlayerStore.setState;
const invokeMock = vi.mocked(invoke);
const preview: PlaybackQueuePreview = {
  currentTrackId: "a", nextTrackId: "c", shuffleMode: true,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("后端下一首预览", () => {
  beforeEach(() => {
    resetPlaybackQueueSync();
    vi.restoreAllMocks();
    invokeMock.mockReset().mockResolvedValue(preview);
    set({
      ...usePlayerStore.getInitialState(),
      playlist: tracks,
      recentTrackIds: ["a"],
      shuffleMode: true,
    });
  });

  it("显示后端保留的曲目，前端不再独立随机", async () => {
    expect(get().nextTrackPreview()).toBeNull();
    await syncPlaybackQueue(get, set);
    const random = vi.spyOn(Math, "random");
    expect(get().nextTrackPreview()?.id).toBe("c");
    expect(get().nextTrackPreview()?.id).toBe("c");
    expect(random).not.toHaveBeenCalled();
  });

  it.each(["nextTrack", "playNextPreview"] as const)("%s 使用后端同一切歌入口", async (action) => {
    await syncPlaybackQueue(get, set);
    const loadTrack = vi.fn();
    set({ loadTrack, isPlaying: true });
    get()[action]!();
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledWith("next_track", undefined));
    expect(get().nextTrackPreview()?.id).toBe("c");
    expect(loadTrack).not.toHaveBeenCalled();
  });

  it("暂停时点击立即播放，使用已经预选的下一首起播", async () => {
    await syncPlaybackQueue(get, set);
    get().playNextPreview();
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledWith("play", expect.objectContaining({ trackId: "c" })));
  });

  it("切歌后不显示上一首的预览，且忽略迟到的同步结果", async () => {
    const old = deferred<PlaybackQueuePreview>();
    invokeMock.mockReturnValueOnce(old.promise);
    const pending = syncPlaybackQueue(get, set);
    set({ currentTrackIndex: 1, recentTrackIds: ["b", "a"] });
    const current = { currentTrackId: "b", nextTrackId: "a", shuffleMode: true };
    invokeMock.mockResolvedValueOnce(current);
    await syncPlaybackQueue(get, set);
    old.resolve(preview);
    await pending;
    expect(get().playbackQueuePreview).toEqual(current);
    expect(get().nextTrackPreview()?.id).toBe("a");
  });

  it("请求期间切歌，即使尚未发起新同步，也丢弃旧结果", async () => {
    const old = deferred<PlaybackQueuePreview>();
    invokeMock.mockReturnValueOnce(old.promise);
    const pending = syncPlaybackQueue(get, set);
    set({ currentTrackIndex: 1 });
    old.resolve(preview);
    await pending;
    expect(get().nextTrackPreview()).toBeNull();
  });

  it("切换播放模式后只显示新模式对应的后端预览", async () => {
    await syncPlaybackQueue(get, set);
    set({ shuffleMode: false });
    expect(get().nextTrackPreview()).toBeNull();
    invokeMock.mockResolvedValueOnce({ ...preview, nextTrackId: "b", shuffleMode: false });
    await syncPlaybackModes(get, set);
    expect(get().nextTrackPreview()?.id).toBe("b");
  });

  it("同一快照合并在途请求，确认后不再重复同步", async () => {
    const response = deferred<PlaybackQueuePreview>();
    invokeMock.mockReturnValueOnce(response.promise);
    const first = syncPlaybackQueue(get, set);
    const second = syncPlaybackQueue(get, set);
    expect(second).toBe(first);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    response.resolve(preview);
    await first;
    await syncPlaybackQueue(get, set);
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["toggleLoop", "loopMode", false],
    ["toggleLoop", "loopMode", true],
    ["toggleShuffle", "shuffleMode", false],
    ["toggleShuffle", "shuffleMode", true],
  ] as const)("%s 快速开关仍下发最后一次关闭（%s，乱序回执 %s）", async (toggle, mode, reverse) => {
    const off = { ...preview, shuffleMode: false };
    set({ loopMode: false, shuffleMode: false });
    invokeMock.mockResolvedValueOnce(off);
    await syncPlaybackQueue(get, set);
    const enable = deferred<PlaybackQueuePreview>();
    const disable = deferred<PlaybackQueuePreview>();
    invokeMock.mockReturnValueOnce(enable.promise).mockReturnValueOnce(disable.promise);
    get()[toggle]();
    const first = syncPlaybackQueue(get, set);
    get()[toggle]();
    const second = syncPlaybackQueue(get, set);
    const args = invokeMock.mock.calls.map(([, payload]) => payload!);
    expect(args.map((payload) => payload[mode])).toEqual([false, true, false]);
    const sequences = args.map((payload) => (payload.sync as { sequence: number }).sequence);
    expect(sequences[2]).toBeGreaterThan(sequences[1]!);
    const on = { ...off, shuffleMode: mode === "shuffleMode", nextTrackId: "b" };
    if (reverse) {
      disable.resolve(off);
      await second;
      enable.resolve(on);
    } else {
      enable.resolve(on);
      await first;
      disable.resolve(off);
    }
    await Promise.all([first, second]);
    await syncPlaybackQueue(get, set);
    expect(invokeMock).toHaveBeenCalledTimes(3);
    expect(get()[mode]).toBe(false);
    expect(get().playbackQueuePreview).toEqual(off);
  });

  it("切歌只同步选择，曲库内容变化才发送 tracks", async () => {
    await syncPlaybackQueue(get, set);
    const initial = invokeMock.mock.calls[0]![1]!;
    expect(initial.tracks).toHaveLength(3);
    set({ currentTrackIndex: 1, recentTrackIds: ["b", "a"] });
    await syncPlaybackQueue(get, set);
    expect(invokeMock.mock.calls[1]![1]!).not.toHaveProperty("tracks");
    expect(invokeMock.mock.calls[1]![1]!).toMatchObject({ currentTrackIndex: 1 });
    set({ playlist: tracks.slice(1) });
    await syncPlaybackQueue(get, set);
    expect(invokeMock.mock.calls[2]![1]!?.tracks).toHaveLength(2);
  });

  it("后端版本失配时恢复完整快照，其他错误不盲目重试", async () => {
    await syncPlaybackQueue(get, set);
    set({ loopMode: true });
    invokeMock.mockRejectedValueOnce({ code: "queue_revision_mismatch", message: "queue_revision_mismatch" });
    await syncPlaybackQueue(get, set);
    expect(invokeMock.mock.calls[1]![1]!).not.toHaveProperty("tracks");
    expect(invokeMock.mock.calls[2]![1]!?.tracks).toHaveLength(3);
    set({ loopMode: false });
    invokeMock.mockRejectedValueOnce("unavailable");
    await expect(syncPlaybackQueue(get, set)).rejects.toBe("unavailable");
    expect(invokeMock).toHaveBeenCalledTimes(4);
  });

  it("按需补入歌词不会触发整库重新同步，元数据修改仍会发送完整内容", async () => {
    await syncPlaybackQueue(get, set);
    const initial = invokeMock.mock.calls[0]![1]!;
    set({ playlist: tracks.map((track, index) => index === 0
      ? { ...track, lyrics: lyricDocument([{ startMs: 1000, text: "已加载歌词" }]), lyricsLoaded: true } : track) });
    await syncPlaybackQueue(get, set);
    expect(invokeMock.mock.calls[1]![1]!).not.toHaveProperty("tracks");
    expect(invokeMock.mock.calls[1]![1]!?.sync).toMatchObject({ revision: (initial.sync as { revision: string }).revision });
    set({ playlist: get().playlist.map((track, index) => index === 0 ? { ...track, title: "新标题" } : track) });
    await syncPlaybackQueue(get, set);
    expect(invokeMock.mock.calls[2]![1]!?.tracks).toHaveLength(3);
  });

  it("A→B→A 的新请求不能复用已经过期的 A 请求", async () => {
    const a = deferred<PlaybackQueuePreview>();
    const b = deferred<PlaybackQueuePreview>();
    invokeMock.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    const first = syncPlaybackQueue(get, set);
    set({ currentTrackIndex: 1 });
    const second = syncPlaybackQueue(get, set);
    set({ currentTrackIndex: 0 });
    await syncPlaybackQueue(get, set);
    expect(invokeMock).toHaveBeenCalledTimes(3);
    b.resolve({ ...preview, currentTrackId: "b" });
    a.resolve({ ...preview, nextTrackId: "b" });
    await Promise.all([first, second]);
    expect(get().playbackQueuePreview).toEqual(preview);
  });
});

describe("播放范围（PLAY6-01）", () => {
  const scope = { key: "playlist:p1", label: "歌单一", trackIds: ["c", "a"] };
  beforeEach(() => {
    resetPlaybackQueueSync();
    vi.restoreAllMocks();
    invokeMock.mockReset().mockResolvedValue({ currentTrackId: "c", nextTrackId: "a", shuffleMode: false });
    set({ ...usePlayerStore.getInitialState(), playlist: tracks, isPlaying: false });
  });

  it("从列表点歌后，只把该列表按其顺序同步给后端，下标是队列内下标", async () => {
    get().loadTrack(2, { scope });
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalled());
    const args = invokeMock.mock.calls[0]![1]!;
    expect((args.tracks as { id: string }[]).map((track) => track.id)).toEqual(["c", "a"]);
    expect(args.currentTrackIndex).toBe(0);
    expect(get().currentTrackIndex).toBe(2);
    expect(playbackQueueTracks(get())).toBe(playbackQueueTracks(get()));
  });

  it("范围内切歌保留范围；点到范围外的曲目回到整个曲库", async () => {
    get().loadTrack(2, { scope });
    get().loadTrack(0);
    expect(get().playScope).toBe(scope);
    get().loadTrack(1);
    expect(get().playScope).toBeNull();
    expect(playbackQueueTracks(get())).toBe(get().playlist);
  });

  it("范围里已不存在的曲目被跳过；当前曲目不在范围内时退回曲库", () => {
    set({ playScope: { ...scope, trackIds: ["x", "c", "c", "a"] }, currentTrackIndex: 2 });
    expect(playbackQueueTracks(get()).map((track) => track.id)).toEqual(["c", "a"]);
    set({ currentTrackIndex: 1 });
    expect(playbackQueueTracks(get())).toBe(get().playlist);
  });

  it("正在播放的歌单调整顺序后，队列跟随新顺序重新同步", async () => {
    set({ userPlaylists: [{ id: "p1", name: "歌单一", trackIds: ["c", "a"], createdAt: 1 }] });
    get().loadTrack(2, { scope: { ...scope, trackIds: get().userPlaylists[0]!.trackIds } });
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledTimes(1));
    get().moveTrackInUserPlaylist("p1", "c", "down");
    expect(get().playScope?.trackIds).toEqual(["a", "c"]);
    await syncPlaybackQueue(get, set);
    const args = invokeMock.mock.calls[1]![1]!;
    expect((args.tracks as { id: string }[]).map((track) => track.id)).toEqual(["a", "c"]);
    expect(args.currentTrackIndex).toBe(1);
  });

  it("调整别的歌单不影响当前范围", () => {
    set({ userPlaylists: [{ id: "p2", name: "歌单二", trackIds: ["a", "b"], createdAt: 1 }], playScope: scope, currentTrackIndex: 2 });
    get().moveTrackInUserPlaylist("p2", "a", "down");
    expect(get().playScope).toBe(scope);
  });
});
