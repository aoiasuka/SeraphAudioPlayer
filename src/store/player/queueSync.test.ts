// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { lyricDocument } from "@/lib/lyrics/document";
import { invoke } from "@/lib/tauri";
import { usePlayerStore } from "@/store/player";
import type { Track } from "@/types/track";
import { editTemporary, setSleepTimer } from "./plan";
import { acceptPreview, playbackQueueTracks, resetPlaybackQueueSync, syncPlaybackModes, syncPlaybackQueue } from "./queueSync";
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

  const missing = { ...tracks[2]!, cacheMissing: true, sourceId: "BV1234567890" };
  const plan = { ...preview, version: 1 };
  const ready = { ...missing, cacheMissing: false, path: "C:/cache/c.flac" };

  it.each([true, false])("点击预览先补缓存，再推进一次队列（播放中 %s）", async (isPlaying) => {
    set({ playlist: [...tracks.slice(0, 2), missing], playbackQueuePreview: plan, isPlaying });
    invokeMock.mockResolvedValueOnce(ready).mockResolvedValueOnce({ ...plan, version: 2 });
    get().playNextPreview();
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledWith("next_track", {
      force: true, expected: { currentId: "a", nextId: "c", entries: [] },
    }));
    expect(invokeMock.mock.calls.map(([name]) => name)).toEqual([
      "import_bilibili_audio_with_options", "sync_playback_queue", "next_track",
    ]);
    expect(get().playlist[2]?.path).toBe(ready.path);
  });

  it("补缓存期间即使插队的是同一首，也不能消费新条目", async () => {
    const download = deferred<Track>();
    set({ playlist: [...tracks.slice(0, 2), missing], playbackQueuePreview: plan });
    invokeMock.mockReturnValueOnce(download.promise);
    get().playNextPreview();
    acceptPreview(get, set, { ...plan, version: 2, temporary: [{ entryId: 9, track: missing }] });
    download.resolve(ready);
    await vi.waitFor(() => expect(get().playlist[2]?.cacheMissing).toBe(false));
    expect(invokeMock.mock.calls.map(([name]) => name)).toEqual(["import_bilibili_audio_with_options"]);
    expect(get().currentTrack()?.id).toBe("a");
  });

  it("预览下载失败仍能控制当前曲目和重新点击", async () => {
    set({ playlist: [...tracks.slice(0, 2), missing], playbackQueuePreview: plan, isPlaying: true, currentTime: 42 });
    invokeMock.mockRejectedValueOnce(new Error("下载失败"));
    get().playNextPreview();
    await vi.waitFor(() => expect(get().notification?.level).toBe("error"));
    expect(get().isPlaying).toBe(true);
    expect(get().currentTime).toBe(42);
    expect(get().nextTrackPreview()?.cacheMissing).toBe(true);
    get().togglePlayback();
    expect(invokeMock).toHaveBeenCalledWith("pause", undefined);
  });

  it("部分删除只清除成功项的所有副本，旧回执不能恢复已删曲目", async () => {
    const temporary = [1, 2, 1].map((i, entryId) => ({ entryId, track: tracks[i]! }));
    const old = { ...plan, temporary, nextTrackId: "b" };
    set({ playbackQueuePreview: old });
    invokeMock.mockResolvedValueOnce({ deletedIds: ["b"], failures: [{ id: "c" }], deletedFiles: 0 });
    await get().deleteTracks(["b", "c"]);
    acceptPreview(get, set, old);
    expect(get().playbackQueuePreview?.temporary).toEqual([temporary[1]]);
    expect(get().playlist.map((item) => item.id)).toEqual(["a", "c"]);
  });

  it("移除当前插队项后回到后端保留的原曲目并停止", async () => {
    set({ currentTrackIndex: 1, isPlaying: true, playbackQueuePreview: { ...plan, currentTrackId: "b", activeTemporaryId: "b" } });
    invokeMock.mockResolvedValueOnce(undefined).mockResolvedValueOnce({
      deletedIds: ["b"], failures: [], deletedFiles: 0, queuePreview: { ...plan, version: 2 },
    });
    await get().deleteTrack("b");
    expect(get().isPlaying).toBe(false);
    expect(get().currentTrack()?.id).toBe("a");
    expect(get().nextTrackPreview()?.id).toBe("c");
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

  it("大队列按确认版本重排，缓存路径变化随补丁传入，版本失配重发紧凑快照", async () => {
    const playlist = Array.from({ length: 300 }, (_, i) => ({ ...tracks[0]!, id: String(i) }));
    set({ playlist });
    await syncPlaybackQueue(get, set);
    const first = invokeMock.mock.calls[0]![1]!;
    const baseRevision = (first.sync as { revision: string }).revision;
    const temporary = { ...playlist[0]!, path: "temp.flac" };
    const next = playlist.slice();
    next[0] = temporary;
    next[299] = { ...playlist[299]!, path: "updated.flac" };
    set({
      playlist: next,
      currentTrackIndex: 299,
      playbackQueuePreview: { ...preview, temporary: [{ track: playlist[0]!, entryId: 4 }] },
      playScope: {
        key: "filtered", label: "筛选", trackIds: next.slice(10).reverse().map(t => t.id),
      },
    });
    invokeMock.mockRejectedValueOnce({ code: "queue_revision_mismatch", message: "queue_revision_mismatch" });
    await syncPlaybackQueue(get, set);
    const row = ["299", "updated.flac", "a", "Artist", "Album", "", 180];
    const patch = invokeMock.mock.calls[1]![1]!;
    expect(patch).not.toHaveProperty("tracks");
    expect(patch.sync).toMatchObject({ extras: [{ id: "0", path: "temp.flac" }] });
    expect(patch).toMatchObject({ currentTrackIndex: 0, sync: { patch: {
      baseRevision, order: [300, ...Array.from({ length: 289 }, (_, i) => 298 - i)], changes: [row],
    } } });
    const full = invokeMock.mock.calls[2]![1]!;
    expect(full.sync).not.toHaveProperty("patch");
    expect(full.tracks).toHaveLength(290);
    expect((full.tracks as unknown[])[0]).toEqual(row);
    set({ loopMode: true });
    await syncPlaybackQueue(get, set);
    expect(invokeMock.mock.calls[3]![1]!).not.toHaveProperty("tracks");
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

  it("修复后整库刷新与重新加载都按原 ID 保留收藏、歌单顺序和当前曲目", async () => {
    const original = tracks.map((track) => ({ ...track, id: "local-" + track.id }));
    const moved = original.map((track) => ({ ...track, path: "E:/Moved/" + track.title + ".flac" }));
    const liked = { "local-b": true };
    const userPlaylists = [{ id: "p", name: "专辑", trackIds: ["local-c", "local-b", "local-a"], createdAt: 1 }];
    for (const boot of [false, true]) {
      set({ playlist: boot ? [] : original, liked, userPlaylists, currentTrackIndex: 1, persistedCurrentTrackId: "local-b" });
      invokeMock.mockResolvedValueOnce(moved);
      await get().loadBackendLibrary();
      expect(get().playlist.map((track) => track.id)).toEqual(original.map((track) => track.id));
      expect(get().currentTrack()?.path).toBe("E:/Moved/b.flac");
      expect(get().liked).toEqual(liked);
      expect(get().userPlaylists).toEqual(userPlaylists);
    }
  });

  it("歌单外插队和元数据刷新不会扩大原范围，也不会写回歌单", async () => {
    const temporary = [{ entryId: 7, track: tracks[1]! }];
    const confirmed = { ...preview, currentTrackId: "c", nextTrackId: "b", shuffleMode: false, temporary, version: 2 };
    const edit = deferred<PlaybackQueuePreview>();
    set({ playScope: scope, currentTrackIndex: 2 });
    await syncPlaybackQueue(get, set);
    invokeMock.mockReturnValueOnce(edit.promise);
    const pending = editTemporary({ action: "append", tracks: [tracks[1]!] });
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledWith("edit_temporary_queue", expect.anything()));
    expect(get().playbackQueuePreview?.temporary).toBeUndefined();
    edit.resolve(confirmed);
    await pending;
    expect(get().nextTrackPreview()?.id).toBe("b");
    set({ currentTrackIndex: 1 });
    expect(playbackQueueTracks(get()).map((t) => t.id)).toEqual(["c", "a"]);
    const active = { ...confirmed, currentTrackId: "b", activeTemporaryId: "b", temporary: [], nextTrackId: "a", version: 3 };
    acceptPreview(get, set, active);
    acceptPreview(get, set, confirmed);
    expect(get().nextTrackPreview()?.id).toBe("a");
    set({ playlist: tracks.map((t) => t.id === "b" ? { ...t, path: "D:/new.flac" } : t) });
    invokeMock.mockResolvedValueOnce(active);
    await syncPlaybackQueue(get, set);
    expect(invokeMock.mock.calls.at(-1)?.[1]).toMatchObject({
      sync: { scope: scope.key, extras: [{ id: "b", path: "D:/new.flac" }] },
    });
    expect(get().playScope?.trackIds).toEqual(["c", "a"]);
  });

  it("重复设定定时后忽略过期回执，取消成功才清空", async () => {
    const delayed = deferred<PlaybackQueuePreview>();
    invokeMock.mockReturnValueOnce(delayed.promise)
      .mockResolvedValueOnce({ ...preview, version: 2, sleep: { title: "b", remainingMs: null } });
    const pending = setSleepTimer(15);
    await setSleepTimer(null, true);
    delayed.resolve({ ...preview, version: 1, sleep: { title: null, remainingMs: 900000 } });
    await pending;
    expect(get().playbackQueuePreview?.sleep?.title).toBe("b");
    invokeMock.mockRejectedValueOnce(new Error("无法取消"));
    await expect(setSleepTimer(null)).rejects.toThrow();
    expect(get().playbackQueuePreview?.sleep?.title).toBe("b");
    invokeMock.mockResolvedValueOnce({ ...preview, version: 3, sleep: null });
    await setSleepTimer(null);
    expect(get().playbackQueuePreview?.sleep).toBeNull();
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
