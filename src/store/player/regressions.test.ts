// @vitest-environment jsdom
// 2026-09-12 审查的持久化、启动及异步竞态回归。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lyricDocument } from "@/lib/lyrics/document";
import { cleanup, renderHook } from "@testing-library/react";
import { invoke } from "@/lib/tauri";
import { migratePersistedPlayerState, usePlayerStore } from "@/store/player";
import { createPlayerPersistStorage, hydrationGate } from "@/store/player/persistStorage";
import { useAnalysisSettingsStore } from "@/store/analysisSettings";
import { useHydratePlayerStore } from "@/hooks/useHydratePlayerStore";
import { applyPendingConfigImport, parseConfigImport, stashPendingImport } from "@/lib/configTransfer";
import { bumpPlayEpoch } from "@/store/player/playEpoch";
import { buildTrackGroupMenuEntries, buildTrackMenuEntries } from "@/lib/trackMenu";
import { resetPlaybackQueueSync, syncPlaybackQueue } from "./queueSync";
import { runWhenIdle } from "@/lib/startup";
import type { DeleteTracksResult, Track } from "@/types/track";

vi.mock("@/lib/tauri", async (original) => ({
  ...await original<typeof import("@/lib/tauri")>(),
  isTauriRuntime: () => true,
  invoke: vi.fn(async () => undefined),
}));
vi.mock("@/lib/startup", () => ({
  runWhenIdle: vi.fn((callback: () => void) => { callback(); return () => {}; }),
}));

const invokeMock = vi.mocked(invoke);
const playerInitial = usePlayerStore.getInitialState();
const analysisInitial = useAnalysisSettingsStore.getInitialState();

function track(id: string, overrides: Partial<Track> = {}): Track {
  return {
    id, title: id, artist: "测试", album: "测试", cover: "", format: "FLAC",
    bitdepth: "16-bit", sampleRate: "44.1 kHz", bitrate: "", channels: "Stereo",
    size: "1 MB", path: `C:/audit/${id}.flac`, duration: 180, glowColor: "#fff",
    lyrics: lyricDocument([]), ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function flush() {
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

function importConfig(stores: Record<string, unknown>) {
  stashPendingImport(parseConfigImport(JSON.stringify({
    kind: "seraph-config", version: 1, stores,
  })));
  expect(applyPendingConfigImport()).toBe(true);
}

beforeEach(() => {
  vi.useFakeTimers();
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(undefined);
  vi.mocked(runWhenIdle).mockImplementation((callback) => { callback(); return () => {}; });
  hydrationGate.ready = false;
  usePlayerStore.persist.clearStorage();
  usePlayerStore.setState(playerInitial, true);
  useAnalysisSettingsStore.setState(analysisInitial, true);
  localStorage.clear();
  sessionStorage.clear();
  bumpPlayEpoch();
});

afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("记忆播放会话", () => {
  const key = "seraph-player-state";
  const scope = { key: "playlist:p", label: "我的歌单", trackIds: ["a", "b", "c"] };
  const cursor = { anchorId: "b", nextId: "a", history: ["c", "b"], historyCursor: 1, recentTrackIds: ["b", "c"] };
  const session = {
    scope, cursor, shuffleMode: true, activeTemporaryId: "x",
    temporary: [{ entryId: 3, trackId: "x" }, { entryId: 2, trackId: "y" }],
  };
  const get = usePlayerStore.getState;
  const set = usePlayerStore.setState;
  const read = () => JSON.parse(localStorage.getItem(key)!).state;

  it("重启时保留原范围与临时游标，重新匹配曲库后仅恢复一次，关闭时清除存档", async () => {
    resetPlaybackQueueSync();
    const playlist = ["c", "a", "x", "y", "b"].map((id) => track(id));
    const plan = {
      version: 1, currentTrackId: "x", nextTrackId: "x", shuffleMode: true, cursor,
      activeTemporaryId: "x", temporary: session.temporary.map(({ entryId, trackId }) => ({ entryId, track: track(trackId) })),
    };
    await usePlayerStore.persist.rehydrate();
    set({ playlist, playScope: scope, playbackQueuePreview: plan, shuffleMode: true,
      currentTrackIndex: 2, currentTime: 87, isPlaying: true, restorePending: false });
    vi.advanceTimersByTime(301);
    expect(read().persistedSession).toEqual(session);
    hydrationGate.ready = false;
    set(playerInitial, true);
    await usePlayerStore.persist.rehydrate();
    await syncPlaybackQueue(get, set);
    vi.advanceTimersByTime(301);
    expect(read().persistedSession).toEqual(session);
    invokeMock.mockResolvedValueOnce(playlist);
    await get().loadBackendLibrary();
    expect(get().currentTrack()?.id).toBe("x");
    expect(get()).toMatchObject({ isPlaying: false, currentTime: 85, playScope: scope });
    invokeMock.mockResolvedValueOnce(plan);
    await syncPlaybackQueue(get, set);
    expect(invokeMock).toHaveBeenLastCalledWith("sync_playback_queue", expect.objectContaining({
      tracks: scope.trackIds.map((id) => expect.objectContaining({ id })),
      sync: expect.objectContaining({
        resume: { trackId: "x", seconds: 85 },
        restore: { cursor, shuffleMode: true, activeTemporaryId: "x", temporary: session.temporary },
        extras: ["x", "y"].map((id) => expect.objectContaining({ id, path: track(id).path })),
      }),
    }));
    expect(get().persistedSession).toBeNull();
    set({ loopMode: true });
    await syncPlaybackQueue(get, set);
    expect(invokeMock.mock.lastCall?.[1]?.sync).not.toHaveProperty("restore");
    get().setRememberPlayback(false);
    expect(read()).toMatchObject({ persistedSession: null, persistedCurrentTime: 0, persistedCurrentTrackId: null, currentTrackIndex: 0 });
    expect(get().playbackQueuePreview).toEqual(plan);
  });

  it("丢弃失效条目和重复 ID，当前临时曲目缺失时回到原游标且不挪用进度", async () => {
    const saved = migratePersistedPlayerState({
      persistedCurrentTrackId: "x", persistedCurrentTime: 85,
      persistedSession: { ...session, temporary: [...session.temporary, null, { entryId: 2, trackId: "a" }] },
    });
    set(saved);
    invokeMock.mockResolvedValueOnce(["a", "y", "b"].map((id) => track(id)));
    await get().loadBackendLibrary();
    expect(get().currentTrack()?.id).toBe("b");
    expect(get().currentTime).toBe(0);
    expect(get().persistedSession).toMatchObject({
      scope: { trackIds: ["a", "b"] }, activeTemporaryId: null, temporary: [{ entryId: 2, trackId: "y" }],
    });
  });
});

describe("BUG-01：任务栏设置必须独立持久化", () => {
  it.each([
    ["taskbarButtonsEnabled", false],
    ["taskbarProgressEnabled", false],
    ["taskbarLyricsEnabled", true],
    ["taskbarLyricsClickThrough", true],
    ["taskbarLyricsPosition", 0.25],
  ] as const)("单独修改 %s 后应写入磁盘", (field, value) => {
    const storage = createPlayerPersistStorage();
    hydrationGate.ready = true;
    const state = migratePersistedPlayerState({});
    storage.setItem("audit-player", { state, version: 3 });
    vi.advanceTimersByTime(301);
    storage.setItem("audit-player", { state: { ...state, [field]: value }, version: 3 });
    vi.advanceTimersByTime(301);
    window.dispatchEvent(new Event("pagehide"));
    expect(JSON.parse(localStorage.getItem("audit-player")!).state[field]!).toBe(value);
  });
});

it("BUG-02：当前版本配置导入也必须校验 player 的枚举与范围", async () => {
  localStorage.setItem("seraph-player-state", JSON.stringify({
    state: migratePersistedPlayerState({}), version: 3,
  }));
  importConfig({ "seraph-player-state": {
    version: 3, state: { activeView: "invalid-view", volume: -5 },
  } });
  await usePlayerStore.persist.rehydrate();
  expect.soft(usePlayerStore.getState().activeView).toBe("local");
  expect.soft(usePlayerStore.getState().volume).toBeGreaterThanOrEqual(0);
});

it("BUG-02：当前版本分析配置的 panels=null 应恢复默认值", async () => {
  importConfig({ "seraph-analysis-settings": { version: 2, state: { panels: null } } });
  await useAnalysisSettingsStore.persist.rehydrate();
  expect(useAnalysisSettingsStore.getState().panels).not.toBeNull();
});

it("BUG-03：删除正在重缓存的曲目后，迟到响应不得覆盖下一首", async () => {
  const pending = deferred<Track>();
  const a = track("bilibili-BV1234567890-1", {
    sourceId: "BV1234567890", sourceUrl: "https://www.bilibili.com/video/BV1234567890",
    cacheMissing: true,
  });
  const b = track("local-b");
  usePlayerStore.setState({ playlist: [a, b], currentTrackIndex: 0, isPlaying: false });
  invokeMock.mockImplementation(async (command) => {
    if (command === "import_bilibili_audio_with_options") return pending.promise;
    if (command === "delete_tracks") return { deletedIds: [a.id], deletedFiles: 0, failures: [] };
    return undefined;
  });
  usePlayerStore.getState().loadTrack(0, { forcePlay: true });
  await usePlayerStore.getState().deleteTrack(a.id);
  expect(usePlayerStore.getState().playlist.map((item) => item.id)).toEqual([b.id]);
  pending.resolve({ ...a, cacheMissing: false });
  await flush();
  expect(usePlayerStore.getState().playlist.map((item) => item.id)).toEqual([b.id]);
});

it("BUG-04：旧设备枚举请求不得覆盖用户随后选择的设备", async () => {
  const pendingDriver = deferred<undefined>();
  const devices = [
    { id: "device-a", name: "A", isDefault: true },
    { id: "device-b", name: "B", isDefault: false },
  ];
  usePlayerStore.setState({ devices, currentDeviceId: "device-a" });
  invokeMock.mockImplementation(async (command) => {
    if (command === "list_devices") return devices;
    if (command === "set_output_driver") return pendingDriver.promise;
    return undefined;
  });
  usePlayerStore.getState().loadDevices({ restoreSelection: true });
  await flush();
  usePlayerStore.getState().selectDevice("device-b");
  pendingDriver.resolve(undefined);
  await flush();
  expect(usePlayerStore.getState().currentDeviceId).toBe("device-b");
  const selects = invokeMock.mock.calls.filter(([command]) => command === "select_output_device");
  expect(selects.at(-1)?.[1]).toEqual({ deviceId: "device-b" });
});

it("BUG-03：删除请求等待期间也不能启动迟到的重缓存播放", async () => {
  const download = deferred<Track>();
  const deletion = deferred<DeleteTracksResult>();
  const a = track("pending-a", { sourceId: "BV1234567890", cacheMissing: true });
  const b = track("pending-b");
  usePlayerStore.setState({ playlist: [a, b], currentTrackIndex: 0 });
  invokeMock.mockImplementation(async (command) => {
    if (command === "import_bilibili_audio_with_options") return download.promise;
    if (command === "delete_tracks") return deletion.promise;
    return undefined;
  });
  usePlayerStore.getState().loadTrack(0, { forcePlay: true });
  const removed = usePlayerStore.getState().deleteTrack(a.id);
  download.resolve({ ...a, cacheMissing: false });
  await flush();
  const playsBeforeDeleteReply = invokeMock.mock.calls.filter(([command]) => command === "play");
  deletion.resolve({ deletedIds: [a.id], deletedFiles: 0, failures: [] });
  await removed;
  expect(playsBeforeDeleteReply).toEqual([]);
  expect(usePlayerStore.getState().playlist.map((item) => item.id)).toEqual([b.id]);
});

it("BUG-04：较早的设备枚举最后返回时不得覆盖最新列表", async () => {
  const oldDevices = deferred<unknown>();
  const newest = [{ id: "new-device", name: "新设备", isDefault: true }];
  let requests = 0;
  invokeMock.mockImplementation(async (command) => {
    if (command === "list_devices") return ++requests === 1 ? oldDevices.promise : newest;
    return undefined;
  });
  const first = usePlayerStore.getState().loadDevices({ restoreSelection: true });
  await usePlayerStore.getState().loadDevices({ restoreSelection: true });
  oldDevices.resolve([{ id: "old-device", name: "旧设备", isDefault: true }]);
  await first;
  expect(usePlayerStore.getState().devices.map((device) => device.id)).toEqual(["new-device"]);
  expect(usePlayerStore.getState().currentDeviceId).toBe("new-device");
});

it("BUG-05：切驱动期间的新选曲及定位不得被旧续播从零覆盖", async () => {
  const pendingStop = deferred<undefined>();
  const a = track("driver-a"), b = track("driver-b");
  usePlayerStore.setState({ playlist: [a, b], currentTrackIndex: 0, isPlaying: true });
  invokeMock.mockImplementation(async (command) => command === "stop" ? pendingStop.promise : undefined);
  usePlayerStore.getState().setDriver("wasapi");
  usePlayerStore.getState().loadTrack(1);
  usePlayerStore.getState().seek(40);
  pendingStop.resolve(undefined);
  await flush();
  expect(invokeMock.mock.calls.filter(([command]) => command === "play")).toEqual([]);
});

it("BUG-05：续播配置等待期间的最新定位在实际起播时生效", async () => {
  const applying = deferred<undefined>();
  let driverCalls = 0;
  usePlayerStore.setState({ playlist: [track("seek-during-driver")], isPlaying: true });
  invokeMock.mockImplementation(async (command) => {
    if (command === "set_output_driver" && ++driverCalls === 2) return applying.promise;
    return undefined;
  });
  usePlayerStore.getState().setDriver("wasapi");
  await flush();
  usePlayerStore.getState().seek(40);
  applying.resolve(undefined);
  await flush();
  const plays = invokeMock.mock.calls.filter(([command]) => command === "play");
  expect(plays).toHaveLength(1);
  expect(plays[0]![1]!).toMatchObject({ trackId: "seek-during-driver", startSeconds: 40 });
});

it("BUG-06：水合静音设置时必须同步引擎音量，供系统媒体键直接起播", async () => {
  localStorage.setItem("seraph-player-state", JSON.stringify({
    version: 3,
    state: migratePersistedPlayerState({ volume: 0, isMuted: true }),
  }));
  invokeMock.mockImplementation(async (command) => {
    if (command === "get_playlist") return [track("muted-start")];
    if (command === "list_devices") return [{ id: "device-a", name: "A", isDefault: true }];
    return undefined;
  });
  renderHook(() => useHydratePlayerStore());
  await flush();
  expect(usePlayerStore.getState().isMuted).toBe(true);
  expect(invokeMock).toHaveBeenCalledWith("set_volume", { volume: 0 });
});

it("BUG-06（2026-09-27）：启动时系统集成设置同步失败要提示，而不是静默吞掉", async () => {
  localStorage.setItem("seraph-player-state", JSON.stringify({
    version: 3,
    state: migratePersistedPlayerState({ smtcEnabled: false, taskbarLyricsEnabled: true }),
  }));
  invokeMock.mockImplementation(async (command) => {
    if (command === "set_smtc_enabled") throw "smtc not ready";
    if (command === "set_taskbar_lyrics_enabled") throw { code: "internal", message: "窗口创建失败" };
    return undefined;
  });
  renderHook(() => useHydratePlayerStore());
  await flush();
  const text = usePlayerStore.getState().notification?.text ?? "";
  expect(text).toContain("系统媒体控件");
  expect(text).toContain("任务栏歌词条");
});

it("FE2-02：引擎音量与设备同步失败时曲库仍要加载，失败项汇总提示", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  invokeMock.mockImplementation(async (command) => {
    if (command === "set_volume") throw { code: "internal", message: "audio thread not running" };
    if (command === "list_devices") throw "device enumeration failed";
    if (command === "get_playlist") return [track("survivor")];
    return undefined;
  });
  renderHook(() => useHydratePlayerStore());
  await flush();
  expect(usePlayerStore.getState().playlist.map((item) => item.id)).toEqual(["survivor"]);
  const text = usePlayerStore.getState().notification?.text ?? "";
  expect(text).toContain("音量");
  expect(text).not.toContain("请重新启动播放器");
});

it("BUG-06：静音同步不等待空闲曲库加载", async () => {
  vi.mocked(runWhenIdle).mockImplementation(() => () => {});
  localStorage.setItem("seraph-player-state", JSON.stringify({
    version: 3, state: migratePersistedPlayerState({ volume: 0, isMuted: true }),
  }));
  renderHook(() => useHydratePlayerStore());
  await flush();
  expect(invokeMock).toHaveBeenCalledWith("set_volume", { volume: 0 });
  expect(invokeMock.mock.calls.some(([command]) => command === "get_playlist")).toBe(false);
});

describe("0.8.5 启动与播放", () => {
  const key = "seraph-player-state";
  const get = usePlayerStore.getState;
  const speakers = [{ id: "speaker", name: "扬声器", isDefault: true }];
  const save = (state: Record<string, unknown>) =>
    localStorage.setItem(key, JSON.stringify({ version: 3, state }));

  it.each(["静音", "调低", "取消静音", "卸载"])("响度同步等待期间%s，旧音量不会回写", async (action) => {
    const gain = deferred<void>();
    save({ volume: 0.6, isMuted: action === "取消静音" });
    invokeMock.mockImplementation(async (command) => {
      if (command === "set_replay_gain") return gain.promise;
      if (command === "list_devices") return speakers;
    });
    const hook = renderHook(useHydratePlayerStore);
    await flush();
    expect(invokeMock).toHaveBeenCalledWith("set_replay_gain", expect.anything());
    if (action === "卸载") hook.unmount();
    else if (action === "调低") get().setVolume(0.25);
    else get().toggleMute();
    gain.resolve();
    await flush();
    const writes = invokeMock.mock.calls.filter(([cmd]) => cmd === "set_volume");
    if (action === "卸载") {
      expect(writes).toHaveLength(0);
      expect(invokeMock.mock.calls.some(([cmd]) => cmd === "list_devices")).toBe(false);
    } else {
      const volume = action === "静音" ? 0 : action === "调低" ? 0.25 : 0.6;
      expect(get()).toMatchObject({ volume, isMuted: volume === 0 });
      expect(writes.at(-1)?.[1]?.volume).toBeCloseTo(volume ** 3);
    }
  });

  it("设备枚举期间可查曲库，队列与起播等待配置确认，保留最后一次选曲", async () => {
    const devices = deferred<typeof speakers>();
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === "get_playlist") return [track("a"), track("b")];
      if (cmd === "list_devices") return devices.promise;
    });
    renderHook(useHydratePlayerStore);
    await flush();
    vi.advanceTimersByTime(5000);
    expect(get().playlist.map(t => t.id)).toEqual(["a", "b"]);
    get().loadTrack(0, { forcePlay: true });
    get().loadTrack(1, { forcePlay: true });
    await flush();
    const commands = () => invokeMock.mock.calls.map(([cmd]) => cmd);
    expect(commands()).not.toContain("sync_playback_queue");
    expect(commands()).not.toContain("play");
    devices.resolve(speakers);
    await flush();
    expect(commands().indexOf("sync_playback_queue")).toBeGreaterThan(commands().indexOf("select_output_device"));
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "play").map(([, args]) => args?.trackId)).toEqual(["b"]);
  });

  it("设备恢复中途改选时等待后端确认，不能按乐观选择提前提交队列", async () => {
    const driver = deferred<void>();
    const selected = deferred<void>();
    let calls = 0;
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === "get_playlist") return [track("a")];
      if (cmd === "list_devices") return [...speakers, { id: "dac", name: "DAC" }];
      if (cmd === "set_output_driver" && ++calls === 1) return driver.promise;
      if (cmd === "select_output_device") return selected.promise;
    });
    renderHook(useHydratePlayerStore);
    await flush();
    get().selectDevice("dac");
    const sync = syncPlaybackQueue(get, usePlayerStore.setState);
    driver.resolve();
    await flush();
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === "sync_playback_queue")).toBe(false);
    selected.resolve();
    await sync;
    expect(get().preferredDeviceId).toBe("dac");
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === "sync_playback_queue")).toBe(true);
  });

  it.each([true, false])("临时回退及起播不改写首选，主动选择扬声器 %s", async (choose) => {
    save({ currentDeviceId: "dac" });
    let devices = speakers;
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === "list_devices") return devices;
      if (cmd === "get_playlist") return [track("a")];
    });
    renderHook(useHydratePlayerStore);
    await flush();
    expect(get().notification?.text).toContain("临时使用「扬声器」");
    expect(get()).toMatchObject({ currentDeviceId: "speaker", preferredDeviceId: "dac" });
    get().togglePlayback();
    await flush();
    expect(invokeMock).toHaveBeenCalledWith("play", expect.anything());
    expect(get().preferredDeviceId).toBe("dac");
    if (choose) get().selectDevice("speaker");
    await flush();
    vi.advanceTimersByTime(350);
    const preferred = choose ? "speaker" : "dac";
    expect(JSON.parse(localStorage.getItem(key)!).state.currentDeviceId).toBe(preferred);
    devices = [...speakers, { id: "dac", name: "DAC", isDefault: false }];
    await get().loadDevices({ restoreSelection: true });
    expect(get().currentDeviceId).toBe(preferred);
  });

  it.each([true, false])("首次读取期间导入 B，主动选择 B %s", async (choose) => {
    save({ persistedCurrentTrackId: "a", persistedCurrentTime: 85 });
    const library = deferred<Track[]>();
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === "list_devices") return speakers;
      if (cmd === "get_playlist") return library.promise;
      if (cmd === "import_tracks") return [track("b")];
    });
    renderHook(useHydratePlayerStore);
    await flush();
    await get().importLocalTracks([track("b").path]);
    if (choose) get().loadTrack(0);
    vi.advanceTimersByTime(350);
    expect(JSON.parse(localStorage.getItem(key)!).state).toMatchObject({
      persistedCurrentTrackId: choose ? "b" : "a", persistedCurrentTime: choose ? 0 : 85,
    });
    library.resolve([track("a"), track("b")]);
    await flush();
    expect(get().currentTrack()?.id).toBe(choose ? "b" : "a");
    expect(get().currentTime).toBe(choose ? 0 : 85);
    expect(get().systemResume).toEqual(choose ? null : { trackId: "a", seconds: 85 });
  });
});

describe("0.7.0 启动与播放路径", () => {
  const key = "seraph-player-state";
  const get = usePlayerStore.getState;

  it("后端迁移期间队列回执和卸载不覆盖旧档，随后合并界面操作", async () => {
    const read = deferred<null>();
    const save = deferred<undefined>();
    const original = JSON.stringify({ version: 2, state: { volume: 0.1, liked: { a: true } } });
    localStorage.setItem(key, original);
    invokeMock.mockImplementation(async (command) => {
      if (command === "load_personal_data") return read.promise;
      if (command === "save_personal_data") return save.promise;
      if (command === "sync_playback_queue") return { currentTrackId: null, nextTrackId: null, shuffleMode: false };
    });
    const hydration = usePlayerStore.persist.rehydrate();
    await syncPlaybackQueue(get, usePlayerStore.setState);
    get().toggleLike("b");
    usePlayerStore.setState({ loopMode: true });
    vi.advanceTimersByTime(400);
    window.dispatchEvent(new Event("pagehide"));
    expect(localStorage.getItem(key)).toBe(original);
    read.resolve(null);
    await flush();
    window.dispatchEvent(new Event("pagehide"));
    expect(localStorage.getItem(key)).toBe(original);
    save.resolve(undefined);
    await hydration;
    await flush();
    expect(get()).toMatchObject({ liked: { a: true, b: true }, volume: 0.1, loopMode: true });
    expect(invokeMock).toHaveBeenLastCalledWith("save_personal_data", {
      data: expect.objectContaining({ liked: { a: true, b: true } }),
    });
    vi.advanceTimersByTime(301);
    expect(JSON.parse(localStorage.getItem(key)!).state).toMatchObject({ liked: {}, volume: 0.1, loopMode: true });
  });

  it("连续播放一分钟每个五秒档均落盘，不重复编码个人数据", async () => {
    await usePlayerStore.persist.rehydrate();
    usePlayerStore.setState({ playlist: [track("a")], isPlaying: true });
    const encode = vi.spyOn(JSON, "stringify");
    try {
      for (let tick = 1; tick <= 242; tick++) {
        usePlayerStore.setState({ currentTime: tick / 4 });
        vi.advanceTimersByTime(250);
        if (tick > 1 && tick % 20 === 1) {
          expect(JSON.parse(localStorage.getItem(key)!).state.persistedCurrentTime).toBe((tick - 1) / 4);
        }
      }
      expect(encode.mock.calls.some(([value]) => value?.liked !== undefined)).toBe(false);
    } finally {
      encode.mockRestore();
    }
  });

  it("切歌缓存失败时旧曲仍可暂停，位置和列表保持不变", async () => {
    const b = track("b", { cacheMissing: true, sourceId: "BV1234567890" });
    usePlayerStore.setState({ playlist: [track("a"), b], isPlaying: true, currentTime: 23 });
    invokeMock.mockImplementation(async (command) => {
      if (command === "import_bilibili_audio_with_options") throw new Error("offline");
    });
    get().loadTrack(1);
    await flush();
    expect(get()).toMatchObject({ currentTrackIndex: 0, isPlaying: true, currentTime: 23 });
    get().togglePlayback();
    expect(invokeMock).toHaveBeenCalledWith("pause", undefined);
  });

  it.each(["暂停", "改选", "完成"])("等待重缓存时%s，按最后操作决定起播", async (action) => {
    const download = deferred<Track>();
    const b = track("b", { cacheMissing: true, sourceId: "BV1234567890" });
    usePlayerStore.setState({ playlist: [track("a"), b, track("c")], isPlaying: true });
    invokeMock.mockImplementation(async (command) =>
      command === "import_bilibili_audio_with_options" ? download.promise : undefined);
    get().loadTrack(1);
    expect(get().currentTrack()?.id).toBe("a");
    if (action === "暂停") get().togglePlayback();
    if (action === "改选") get().loadTrack(2);
    download.resolve({ ...b, cacheMissing: false });
    await flush();
    const plays = invokeMock.mock.calls.filter(([command]) => command === "play");
    expect(plays.map(([, args]) => args?.trackId)).toEqual(action === "暂停" ? [] : [action === "改选" ? "c" : "b"]);
  });

  it.each(["play", "play-all"])("暂停时菜单 %s 起播并保留所选范围", async (key) => {
    const b = track("b"), c = track("c");
    usePlayerStore.setState({ playlist: [track("a"), c, b], isPlaying: false });
    const items = key === "play" ? buildTrackMenuEntries(b, {
      scope: { key: "list", label: "歌单", trackIds: ["b", "c"] },
    }) : buildTrackGroupMenuEntries([b, c], vi.fn());
    const item = items.find((item) => item.key === key);
    if (item?.type !== "separator") item?.onSelect?.();
    await flush();
    expect(invokeMock).toHaveBeenCalledWith("play", expect.objectContaining({ trackId: "b" }));
    expect(get().playScope?.trackIds).toEqual(["b", "c"]);
  });

  it("恢复位置只使用一次，系统入口收到同一位置，刷新不会把位置套给新曲", async () => {
    usePlayerStore.setState({ persistedCurrentTrackId: "a", persistedCurrentTime: 85 });
    invokeMock.mockImplementation(async (command) => command === "get_playlist" ? [track("a"), track("b")] : undefined);
    await get().loadBackendLibrary();
    expect(get().currentTime).toBe(85);
    await syncPlaybackQueue(get, usePlayerStore.setState);
    expect(invokeMock).toHaveBeenCalledWith("sync_playback_queue", expect.objectContaining({
      sync: expect.objectContaining({ resume: { trackId: "a", seconds: 85 } }),
    }));
    get().seek(0);
    await get().loadBackendLibrary();
    expect(get().currentTime).toBe(0);
    get().loadTrack(1);
    await get().loadBackendLibrary();
    expect(get()).toMatchObject({ currentTrackIndex: 1, currentTime: 0, systemResume: null });
  });

  it("启动设备选择失败可见，并允许重试同一设备", async () => {
    localStorage.setItem(key, JSON.stringify({ version: 3, state: { currentDeviceId: "headphones" } }));
    let requests = 0;
    invokeMock.mockImplementation(async (command) => {
      if (command === "list_devices") return [{ id: "headphones", name: "耳机" }];
      if (command === "select_output_device" && ++requests === 1) throw new Error("unavailable");
    });
    renderHook(() => useHydratePlayerStore());
    await flush();
    expect(get().notification?.text).toContain("输出设备");
    expect(get()).toMatchObject({ currentDeviceId: "", preferredDeviceId: "headphones" });
    get().selectDevice("headphones");
    await flush();
    expect(requests).toBe(2);
    expect(get().currentDeviceId).toBe("headphones");
  });
});
