import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { lyricDocument } from "@/lib/lyrics/document";
import { invoke } from "@/lib/tauri";
import { DEFAULT_AMLL_TTML_DB_URL } from "@/lib/lyrics/settings";
import {
  DEFAULT_TASKBAR_LYRICS_POSITION,
  migratePersistedPlayerState,
  usePlayerStore,
} from "@/store/player";
import type { Track } from "@/types/track";

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    invoke: vi.fn(async () => undefined) as unknown as typeof actual.invoke,
  };
});

const saveDialogMock = vi.fn<() => Promise<string | null>>(async () => null);
vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: (...args: unknown[]) => saveDialogMock(...(args as [])),
  open: vi.fn(async () => null),
}));

const invokeMock = invoke as unknown as Mock;

async function flushAsyncQueue() {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function testTrack(overrides: Partial<Track>): Track {
  return {
    id: "track-a",
    title: "Track A",
    artist: "Artist",
    album: "Album",
    cover: "",
    format: "FLAC",
    bitdepth: "FLAC 24-bit / 96 kHz",
    sampleRate: "96 kHz",
    bitrate: "Unknown",
    channels: "Stereo",
    size: "1.0 MB",
    path: "C:/Music/a.flac",
    sourceUrl: null,
    sourceId: null,
    cacheMissing: false,
    duration: 180,
    glowColor: "#fff",
    glow1: "#fff",
    glow2: "#000",
    lyrics: lyricDocument([]),
    ...overrides,
  };
}

describe("player store output driver", () => {
  beforeEach(() => {
    usePlayerStore.setState({
      driverKind: "direct",
      notification: null,
    });
  });

  it("blocks the unfinished ASIO backend", () => {
    usePlayerStore.getState().setDriver("asio");

    const state = usePlayerStore.getState();
    expect(state.driverKind).toBe("direct");
    expect(state.notification?.text).toContain("ASIO 输出尚未开放");
  });

  it("allows implemented output drivers", () => {
    usePlayerStore.getState().setDriver("wasapi");

    expect(usePlayerStore.getState().driverKind).toBe("wasapi");
  });
});

describe("player store lyrics settings reset", () => {
  beforeEach(() => {
    invokeMock.mockClear();
    usePlayerStore.setState({
      notification: null,
      lyricsSourcePriority: "netease",
      preferTraditionalLyrics: true,
      ttmlLyricsEnabled: false,
      amllTtmlDbUrl: "https://example.org/%s.ttml",
      amllTtmlDbCustom: true,
      lyricsExcludeRules: [{ id: "k", kind: "keyword", pattern: "作词" }],
      showLyricsTranslation: false,
      showLyricsRoman: true,
      lyricsFolder: "D:/lyrics",
      showLyricsCredits: false,
      ignoreLyricsFileOffset: true,
      taskbarLyricsEnabled: true,
    });
  });

  it("resetLyricsSettings 恢复 11 个字段、经 IPC 同步后端（规则与显示选项）并提示；不动任务栏设置", async () => {
    usePlayerStore.getState().resetLyricsSettings();

    expect(usePlayerStore.getState()).toMatchObject({
      lyricsSourcePriority: "auto",
      preferTraditionalLyrics: false,
      ttmlLyricsEnabled: true,
      amllTtmlDbUrl: DEFAULT_AMLL_TTML_DB_URL,
      amllTtmlDbCustom: false,
      lyricsExcludeRules: [],
      showLyricsTranslation: true,
      showLyricsRoman: false,
      lyricsFolder: "",
      showLyricsCredits: true,
      ignoreLyricsFileOffset: false,
      taskbarLyricsEnabled: true,
    });
    expect(usePlayerStore.getState().notification?.text).toBe("歌词设置已恢复默认");
    expect(invokeMock).toHaveBeenCalledWith("set_lyrics_exclude_rules", { rules: [] });
    // 两个显示选项共用一条命令、串行提交：第二条等第一条确认后才发
    await flushAsyncQueue();
    expect(invokeMock).toHaveBeenLastCalledWith("set_lyrics_display_options", {
      options: { ignoreFileOffset: false, showCredits: true },
    });
  });

  it("显示选项 setter：变化时同步后端一次，无变化不重复调用", async () => {
    invokeMock.mockClear();
    usePlayerStore.getState().setShowLyricsCredits(true);
    expect(invokeMock).toHaveBeenCalledWith("set_lyrics_display_options", {
      options: { ignoreFileOffset: true, showCredits: true },
    });
    await flushAsyncQueue();
    invokeMock.mockClear();
    usePlayerStore.getState().setShowLyricsCredits(true);
    expect(invokeMock).not.toHaveBeenCalled();
    usePlayerStore.getState().setIgnoreLyricsFileOffset(false);
    expect(invokeMock).toHaveBeenCalledWith("set_lyrics_display_options", {
      options: { ignoreFileOffset: false, showCredits: true },
    });
    await flushAsyncQueue();
  });

  it("FE3-02：显示选项同步失败时回滚并提示；另一个开关不夹带未确认的值", async () => {
    await flushAsyncQueue();
    usePlayerStore.setState({
      showLyricsCredits: true,
      ignoreLyricsFileOffset: false,
      notification: null,
    });
    invokeMock.mockClear();
    invokeMock.mockRejectedValueOnce({ code: "internal", message: "后端拒绝" });

    // 连拨两个开关：第一条会失败
    usePlayerStore.getState().setShowLyricsCredits(false);
    usePlayerStore.getState().setIgnoreLyricsFileOffset(true);
    expect(usePlayerStore.getState()).toMatchObject({
      showLyricsCredits: false,
      ignoreLyricsFileOffset: true,
    });
    await flushAsyncQueue();

    // 第一个开关回到确认过的值并报错；第二个照常生效
    expect(usePlayerStore.getState()).toMatchObject({
      showLyricsCredits: true,
      ignoreLyricsFileOffset: true,
    });
    const notification = usePlayerStore.getState().notification;
    expect(notification?.level).toBe("error");
    expect(notification?.text).toContain("显示制作信息");
    expect(notification?.text).toContain("后端拒绝");
    // 第二条命令带的是「显示制作信息」确认过的值（true），不是那个失败了的乐观值
    expect(invokeMock.mock.calls).toEqual([
      ["set_lyrics_display_options", { options: { ignoreFileOffset: false, showCredits: false } }],
      ["set_lyrics_display_options", { options: { ignoreFileOffset: true, showCredits: true } }],
    ]);
  });

  it("FE3-02：排除规则同步失败时回到上一次确认过的规则；之后又改过的以后者为准", async () => {
    await flushAsyncQueue();
    const confirmed = [{ id: "k", kind: "keyword" as const, pattern: "作词" }];
    const rejected = [{ id: "r", kind: "regex" as const, pattern: "^制作" }];
    usePlayerStore.setState({ lyricsExcludeRules: confirmed, notification: null });
    invokeMock.mockClear();
    invokeMock.mockRejectedValueOnce({ code: "invalid_input", message: "规则无效" });

    usePlayerStore.getState().setLyricsExcludeRules(rejected);
    expect(usePlayerStore.getState().lyricsExcludeRules).toEqual(rejected);
    await flushAsyncQueue();
    expect(usePlayerStore.getState().lyricsExcludeRules).toEqual(confirmed);
    expect(usePlayerStore.getState().notification?.level).toBe("error");
    expect(usePlayerStore.getState().notification?.text).toContain("规则无效");

    // 失败的那条还没返回时用户又改了一次：不被迟到的回滚覆盖
    usePlayerStore.setState({ notification: null });
    invokeMock.mockRejectedValueOnce({ code: "invalid_input", message: "规则无效" });
    usePlayerStore.getState().setLyricsExcludeRules(rejected);
    usePlayerStore.getState().setLyricsExcludeRules([]);
    await flushAsyncQueue();
    expect(usePlayerStore.getState().lyricsExcludeRules).toEqual([]);
    expect(usePlayerStore.getState().notification).toBeNull();
  });
});

describe("player store lyrics pinning", () => {
  it("setCurrentTrackLyricsPinned：无歌词提示并返回 false；成功后用后端返回的文档替换并提示", async () => {
    invokeMock.mockClear();
    usePlayerStore.setState({
      playlist: [testTrack({ id: "t", lyrics: lyricDocument([]) })],
      currentTrackIndex: 0,
      notification: null,
    });
    expect(await usePlayerStore.getState().setCurrentTrackLyricsPinned(true)).toBe(false);
    expect(invokeMock).not.toHaveBeenCalledWith("set_track_lyrics_pinned", expect.anything());
    expect(usePlayerStore.getState().notification?.text).toBe("当前曲目没有歌词");

    const stored = lyricDocument([{ startMs: 1000, text: "a" }], { kind: "sidecar" });
    usePlayerStore.setState({ playlist: [testTrack({ id: "t", lyrics: stored })] });
    const pinnedDoc = { ...stored, source: { ...stored.source, pinned: true } };
    invokeMock.mockResolvedValueOnce(pinnedDoc);
    expect(await usePlayerStore.getState().setCurrentTrackLyricsPinned(true)).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith("set_track_lyrics_pinned", { trackId: "t", pinned: true });
    expect(usePlayerStore.getState().playlist[0]!.lyrics.source.pinned).toBe(true);
    expect(usePlayerStore.getState().playlist[0]!.lyricsLoaded).toBe(true);
    expect(usePlayerStore.getState().notification?.text).toContain("已固定");

    invokeMock.mockRejectedValueOnce(new Error("track has no lyrics"));
    expect(await usePlayerStore.getState().setCurrentTrackLyricsPinned(false)).toBe(false);
    expect(usePlayerStore.getState().playlist[0]!.lyrics.source.pinned).toBe(true);
    expect(usePlayerStore.getState().notification?.text).toContain("修改歌词固定状态失败");
    // 后面的启动断言依赖空曲库
    usePlayerStore.setState({ playlist: [], currentTrackIndex: 0, notification: null });
  });
});

describe("player store lyrics error messages", () => {
  // 后端 IpcResult 命令失败时 invoke 以 `{ code, message }` 普通对象 reject（不是 Error / 字符串）
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockImplementation(async () => undefined);
    usePlayerStore.setState({
      playlist: [testTrack({ id: "t" })],
      currentTrackIndex: 0,
      notification: null,
    });
  });

  it("在线歌词 not_found 显示「没有匹配到」，network 显示网络提示", async () => {
    invokeMock.mockRejectedValueOnce({ code: "not_found", message: "online lyrics not found" });
    await usePlayerStore.getState().fetchOnlineLyricsForCurrentTrack();
    expect(usePlayerStore.getState().notification?.text).toBe("没有匹配到在线歌词");

    invokeMock.mockRejectedValueOnce({
      code: "network",
      message: "在线歌词源访问失败，请检查网络连接后重试",
    });
    await usePlayerStore.getState().fetchOnlineLyricsForCurrentTrack();
    expect(usePlayerStore.getState().notification?.text).toBe(
      "在线歌词源访问失败，请检查网络连接后重试"
    );
  });

  it("导入歌词把文件内容以 base64 文本交给后端（FE3-04）", async () => {
    invokeMock.mockClear();
    invokeMock.mockResolvedValueOnce(lyricDocument([{ startMs: 1000, text: "第一行" }]));
    await usePlayerStore
      .getState()
      .importLyricsForCurrentTrack(new File(["[00:01.00]第一行"], "a.lrc"));
    const [command, args] = invokeMock.mock.calls[0]!;
    expect(command).toBe("save_track_lyrics");
    expect(args).toMatchObject({
      lyricsBase64: Buffer.from("[00:01.00]第一行", "utf8").toString("base64"),
    });
    expect(args).not.toHaveProperty("lyricsBytes");
    expect(usePlayerStore.getState().notification?.text).toBe("已导入 1 行歌词");
  });

  it("导入歌词的对象形态错误保留具体原因", async () => {
    invokeMock.mockRejectedValueOnce({
      code: "invalid_input",
      message: "lyrics file has no usable text",
    });
    await usePlayerStore
      .getState()
      .importLyricsForCurrentTrack(new File(["x"], "a.lrc"));
    expect(usePlayerStore.getState().notification?.text).toBe("歌词文件没有可用内容");

    invokeMock.mockRejectedValueOnce({ code: "cache_corrupt", message: "无法解析 x.json" });
    await usePlayerStore
      .getState()
      .importLyricsForCurrentTrack(new File(["x"], "a.lrc"));
    expect(usePlayerStore.getState().notification?.text).toContain("曲库缓存损坏");
  });

  it("应用在线歌词失败时同样按错误码给出原因", async () => {
    invokeMock.mockRejectedValueOnce({ code: "not_found", message: "track was not found" });
    const ok = await usePlayerStore
      .getState()
      .applyOnlineLyricsForCurrentTrack(lyricDocument([{ startMs: 0, text: "a" }]));
    expect(ok).toBe(false);
    expect(usePlayerStore.getState().notification?.text).toBe(
      "当前曲目未写入曲库缓存，请重新导入音频"
    );
    usePlayerStore.setState({ playlist: [], currentTrackIndex: 0, notification: null });
  });
});

describe("player store startup and persistence", () => {
  it("starts with an empty production playlist", () => {
    expect(usePlayerStore.getState().playlist).toEqual([]);
  });

  it("migrates old persisted state into bounded current values", () => {
    const migrated = migratePersistedPlayerState({
      currentTrackIndex: -4.8,
      recentTrackIds: ["a", 1, "b"],
      volume: 2,
      previousVolume: Number.NaN,
      liked: { a: true, b: "yes" },
      userPlaylists: "bad",
      currentDeviceId: "",
      driverKind: "usb",
      activeView: "missing",
    });

    expect(migrated.currentTrackIndex).toBe(0);
    expect(migrated.persistedCurrentTrackId).toBe(null);
    expect(migrated.recentTrackIds).toEqual(["a", "b"]);
    expect(migrated.volume).toBe(1);
    expect(migrated.previousVolume).toBe(0.7);
    expect(migrated.liked).toEqual({ a: true });
    expect(migrated.userPlaylists).toEqual([]);
    expect(migrated.currentDeviceId).toBe("");
    expect(migrated.driverKind).toBe("wasapi");
    expect(migrated.activeView).toBe("local");
    // v3：旧状态无 rememberPlayback 字段时默认开启（保持既有恢复行为）
    expect(migrated.rememberPlayback).toBe(true);
    // v0.5.4：旧状态无任务栏集成字段时默认开启（与后端默认一致）
    expect(migrated.taskbarButtonsEnabled).toBe(true);
    expect(migrated.taskbarProgressEnabled).toBe(true);
    // v0.5.4：歌词条第二窗口有内存成本，默认关闭
    expect(migrated.taskbarLyricsEnabled).toBe(false);
    // v0.5.4：仅歌词模式（鼠标穿透）默认关闭
    expect(migrated.taskbarLyricsClickThrough).toBe(false);
    // v0.5.5：旧状态无位置字段时落到默认落点比例
    expect(migrated.taskbarLyricsPosition).toBe(
      DEFAULT_TASKBAR_LYRICS_POSITION
    );
    // v0.6.0：歌词设置默认值
    expect(migrated.lyricsSourcePriority).toBe("auto");
    expect(migrated.preferTraditionalLyrics).toBe(false);
    expect(migrated.ttmlLyricsEnabled).toBe(true);
    expect(migrated.amllTtmlDbUrl).toBe(DEFAULT_AMLL_TTML_DB_URL);
    expect(migrated.amllTtmlDbCustom).toBe(false);
    expect(migrated.lyricsExcludeRules).toEqual([]);
    expect(migrated.showLyricsTranslation).toBe(true);
    expect(migrated.showLyricsRoman).toBe(false);
    expect(migrated.lyricsFolder).toBe("");
    // B2：制作信息默认显示、忽略文件 offset 默认关；显式值保留
    expect(migrated.showLyricsCredits).toBe(true);
    expect(migrated.ignoreLyricsFileOffset).toBe(false);
    expect(migratePersistedPlayerState({ showLyricsCredits: false, ignoreLyricsFileOffset: true })).toMatchObject({
      showLyricsCredits: false,
      ignoreLyricsFileOffset: true,
    });
    expect(migratePersistedPlayerState({ lyricsFolder: " C:/L " }).lyricsFolder).toBe("C:/L");
    expect(migratePersistedPlayerState({ lyricsFolder: 5 }).lyricsFolder).toBe("");
  });

  it("sanitizes lyrics settings: bad url falls back, rules are cleaned", () => {
    const migrated = migratePersistedPlayerState({
      lyricsSourcePriority: "kugou",
      amllTtmlDbUrl: "https://evil.com/db",
      lyricsExcludeRules: [{ kind: "keyword", pattern: "作词" }, "bad"],
      ttmlLyricsEnabled: false,
    });
    expect(migrated.lyricsSourcePriority).toBe("kugou");
    // 预设模式下白名单外域名回默认
    expect(migrated.amllTtmlDbUrl).toBe(DEFAULT_AMLL_TTML_DB_URL);
    expect(migrated.amllTtmlDbCustom).toBe(false);
    expect(migrated.lyricsExcludeRules).toEqual([
      { id: "keyword:作词", kind: "keyword", pattern: "作词" },
    ]);
    expect(migrated.ttmlLyricsEnabled).toBe(false);
    const mirror = migratePersistedPlayerState({
      amllTtmlDbUrl: "https://amlldb.bikonoo.com/{dir}/{id}.ttml/",
    });
    expect(mirror.amllTtmlDbUrl).toBe("https://amlldb.bikonoo.com/{dir}/{id}.ttml");
    // 旧版本存的 GitHub raw 预设已失效 → 回默认
    const legacy = migratePersistedPlayerState({
      amllTtmlDbUrl: "https://raw.githubusercontent.com/amll-dev/amll-ttml-db/main",
    });
    expect(legacy.amllTtmlDbUrl).toBe(DEFAULT_AMLL_TTML_DB_URL);
    // 自定义模式下公网模板保留，内网回默认
    const custom = migratePersistedPlayerState({
      amllTtmlDbUrl: "https://amlldb.bikonoo.com/ncm-lyrics/%s.ttml",
      amllTtmlDbCustom: true,
    });
    expect(custom.amllTtmlDbUrl).toBe("https://amlldb.bikonoo.com/ncm-lyrics/%s.ttml");
    expect(custom.amllTtmlDbCustom).toBe(true);
    const lan = migratePersistedPlayerState({ amllTtmlDbUrl: "https://nas.local/%s", amllTtmlDbCustom: true });
    expect(lan.amllTtmlDbUrl).toBe(DEFAULT_AMLL_TTML_DB_URL);
  });

  it("setAmllTtmlDbUrl validates by mode and keeps the old value on rejection", () => {
    usePlayerStore.setState({ amllTtmlDbUrl: DEFAULT_AMLL_TTML_DB_URL, amllTtmlDbCustom: false, notification: null });
    expect(usePlayerStore.getState().setAmllTtmlDbUrl("https://example.org/%s", false)).toBe(false);
    expect(usePlayerStore.getState().amllTtmlDbUrl).toBe(DEFAULT_AMLL_TTML_DB_URL);
    expect(usePlayerStore.getState().notification?.text).toContain("自定义模式");
    expect(usePlayerStore.getState().setAmllTtmlDbUrl("https://127.0.0.1/%s", true)).toBe(false);
    expect(usePlayerStore.getState().setAmllTtmlDbUrl("https://amlldb.bikonoo.com/ncm-lyrics/%s.ttml/", true)).toBe(true);
    expect(usePlayerStore.getState().amllTtmlDbUrl).toBe("https://amlldb.bikonoo.com/ncm-lyrics/%s.ttml");
    expect(usePlayerStore.getState().amllTtmlDbCustom).toBe(true);
  });

  it("fetchOnlineLyricsForCurrentTrack forwards lyrics settings as options", async () => {
    invokeMock.mockResolvedValueOnce([]);
    usePlayerStore.setState({
      playlist: [testTrack({ id: "t", title: "T", artist: "A" })],
      currentTrackIndex: 0,
      lyricsSourcePriority: "qq",
      preferTraditionalLyrics: true,
      ttmlLyricsEnabled: true,
      amllTtmlDbUrl: DEFAULT_AMLL_TTML_DB_URL,
      amllTtmlDbCustom: false,
    });
    await usePlayerStore.getState().fetchOnlineLyricsForCurrentTrack();
    expect(invokeMock).toHaveBeenCalledWith("fetch_online_lyrics", {
      trackId: "t",
      title: "T",
      artist: "A",
      duration: 180,
      options: {
        sourcePriority: "qq",
        preferTraditional: true,
        ttmlEnabled: true,
        ttmlDbUrl: DEFAULT_AMLL_TTML_DB_URL,
        ttmlDbCustom: false,
        lookupKeys: [],
      },
    });
  });

  it("forwards track lookup keys and syncs exclude rules to the backend", async () => {
    invokeMock.mockClear();
    invokeMock.mockResolvedValueOnce([]);
    usePlayerStore.setState({
      playlist: [testTrack({ id: "t", lyrics: lyricDocument([], { lookupKeys: ["ncm-lyrics/65923804"] }) })],
      currentTrackIndex: 0,
    });
    await usePlayerStore.getState().fetchOnlineLyricsForCurrentTrack();
    const [, args] = invokeMock.mock.calls.find(([command]) => command === "fetch_online_lyrics")!;
    expect((args as { options: { lookupKeys: string[] } }).options.lookupKeys).toEqual(["ncm-lyrics/65923804"]);

    usePlayerStore.getState().setLyricsExcludeRules([{ id: "k", kind: "keyword", pattern: "作词" }]);
    expect(invokeMock).toHaveBeenCalledWith("set_lyrics_exclude_rules", {
      rules: [{ id: "k", kind: "keyword", pattern: "作词" }],
    });
  });

  it("findLocalLyricsForTrack writes lyrics and merges lookup keys; noop without folder", async () => {
    const track = testTrack({ id: "t", title: "唯一", artist: "王力宏" });
    usePlayerStore.setState({ playlist: [track], currentTrackIndex: 0, lyricsFolder: "" });
    expect(await usePlayerStore.getState().findLocalLyricsForTrack(track)).toBe(false);

    usePlayerStore.setState({ lyricsFolder: "C:/Users/me/Lyrics" });
    const found = lyricDocument([{ startMs: 1000, text: "a" }], { kind: "folder", lookupKeys: ["ncm-lyrics/65923804"] });
    invokeMock.mockResolvedValueOnce({
      path: "C:/Users/me/Lyrics/王力宏 - 唯一 (65923804).lrc",
      lyrics: found,
      lookupKeys: ["ncm-lyrics/65923804"],
    });
    expect(await usePlayerStore.getState().findLocalLyricsForTrack(track)).toBe(true);
    expect(usePlayerStore.getState().playlist[0]).toBe(track);
    const updated = usePlayerStore.getState().currentTrack()!;
    expect(updated.lyrics).toEqual(found);
    expect(updated.lyricsLoaded).toBe(true);
    expect(updated.lyrics.source.lookupKeys).toEqual(["ncm-lyrics/65923804"]);
    expect(invokeMock).toHaveBeenCalledWith("find_local_lyrics", expect.objectContaining({
      trackId: "t", title: "唯一", artist: "王力宏", folder: "C:/Users/me/Lyrics",
    }));
  });

  it("exportLyricsForCurrentTrack：无歌词不弹框；取消保存不调命令；选路径后按格式与显示开关导出", async () => {
    const track = testTrack({ id: "t", title: "唯一", artist: "王力宏", lyrics: lyricDocument([]) });
    usePlayerStore.setState({
      playlist: [track],
      currentTrackIndex: 0,
      showLyricsTranslation: true,
      showLyricsRoman: false,
    });
    saveDialogMock.mockClear();
    invokeMock.mockClear();
    expect(await usePlayerStore.getState().exportLyricsForCurrentTrack("enhanced")).toBe(false);
    expect(saveDialogMock).not.toHaveBeenCalled();

    usePlayerStore.setState({
      playlist: [{ ...track, lyrics: lyricDocument([{ startMs: 1000, text: "a" }]) }],
    });
    saveDialogMock.mockResolvedValueOnce(null);
    expect(await usePlayerStore.getState().exportLyricsForCurrentTrack("enhanced")).toBe(false);
    expect(saveDialogMock).toHaveBeenCalledWith(
      expect.objectContaining({ defaultPath: "王力宏 - 唯一.lrc" })
    );
    expect(invokeMock).not.toHaveBeenCalledWith("export_track_lyrics", expect.anything());

    saveDialogMock.mockResolvedValueOnce("C:/out/唯一.lrc");
    invokeMock.mockResolvedValueOnce(12);
    expect(await usePlayerStore.getState().exportLyricsForCurrentTrack("verbatim")).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith("export_track_lyrics", {
      trackId: "t",
      path: "C:/out/唯一.lrc",
      format: "verbatim",
      options: { msDigits: 3, includeTranslation: true, includeRoman: false },
    });
    expect(usePlayerStore.getState().notification?.text).toContain("逐字 LRC");
  });

  it("honors explicit rememberPlayback=false in persisted state", () => {
    const migrated = migratePersistedPlayerState({ rememberPlayback: false });
    expect(migrated.rememberPlayback).toBe(false);
  });

  it("honors explicit taskbar toggles=false in persisted state", () => {
    const migrated = migratePersistedPlayerState({
      taskbarButtonsEnabled: false,
      taskbarProgressEnabled: false,
    });
    expect(migrated.taskbarButtonsEnabled).toBe(false);
    expect(migrated.taskbarProgressEnabled).toBe(false);
  });

  it("honors explicit taskbarLyricsEnabled=true in persisted state", () => {
    const migrated = migratePersistedPlayerState({
      taskbarLyricsEnabled: true,
    });
    expect(migrated.taskbarLyricsEnabled).toBe(true);
  });

  it("honors explicit taskbarLyricsClickThrough=true in persisted state", () => {
    const migrated = migratePersistedPlayerState({
      taskbarLyricsClickThrough: true,
    });
    expect(migrated.taskbarLyricsClickThrough).toBe(true);
  });

  it("clamps taskbarLyricsPosition into 0..1 and rejects non-numbers", () => {
    expect(
      migratePersistedPlayerState({ taskbarLyricsPosition: 0.42 })
        .taskbarLyricsPosition
    ).toBe(0.42);
    // 越界比例钳回端点，坏值回默认——否则会把歌词条推出任务栏
    expect(
      migratePersistedPlayerState({ taskbarLyricsPosition: 5 })
        .taskbarLyricsPosition
    ).toBe(1);
    expect(
      migratePersistedPlayerState({ taskbarLyricsPosition: -2 })
        .taskbarLyricsPosition
    ).toBe(0);
    expect(
      migratePersistedPlayerState({ taskbarLyricsPosition: Number.NaN })
        .taskbarLyricsPosition
    ).toBe(DEFAULT_TASKBAR_LYRICS_POSITION);
    expect(
      migratePersistedPlayerState({ taskbarLyricsPosition: "0.5" })
        .taskbarLyricsPosition
    ).toBe(DEFAULT_TASKBAR_LYRICS_POSITION);
  });

  it("clears persisted playback position when memory playback is turned off", () => {
    usePlayerStore.setState({
      rememberPlayback: true,
      persistedCurrentTrackId: "track-x",
      persistedCurrentTime: 123,
    });
    usePlayerStore.getState().setRememberPlayback(false);
    const state = usePlayerStore.getState();
    expect(state.rememberPlayback).toBe(false);
    expect(state.persistedCurrentTrackId).toBe(null);
    expect(state.persistedCurrentTime).toBe(0);
  });
});

describe("player store user playlists (v0.4.3)", () => {
  beforeEach(() => {
    usePlayerStore.setState({ userPlaylists: [], notification: null });
  });

  it("createUserPlaylist returns the new playlist id", () => {
    const id = usePlayerStore.getState().createUserPlaylist("新建测试");

    const playlists = usePlayerStore.getState().userPlaylists;
    expect(id).toBeTruthy();
    expect(playlists).toHaveLength(1);
    expect(playlists[0]!.id).toBe(id);
    expect(playlists[0]!.name).toBe("新建测试");
  });

  it("rejects blank playlist names and returns null", () => {
    const id = usePlayerStore.getState().createUserPlaylist("   ");

    expect(id).toBe(null);
    expect(usePlayerStore.getState().userPlaylists).toHaveLength(0);
  });

  it("renames an existing playlist with trimmed name", () => {
    const id = usePlayerStore.getState().createUserPlaylist("旧名字");
    usePlayerStore.getState().renameUserPlaylist(id!, "  新名字  ");

    expect(usePlayerStore.getState().userPlaylists[0]!.name).toBe("新名字");
  });

  it("keeps the old name when renaming to blank", () => {
    const id = usePlayerStore.getState().createUserPlaylist("保持原名");
    usePlayerStore.getState().renameUserPlaylist(id!, "   ");

    expect(usePlayerStore.getState().userPlaylists[0]!.name).toBe("保持原名");
  });
});

describe("player store track deletion", () => {
  beforeEach(() => {
    usePlayerStore.setState({
      playlist: [
        testTrack({ id: "track-a", title: "Alpha", path: "C:/Music/a.flac" }),
        testTrack({ id: "track-b", title: "Beta", path: "C:/Music/b.flac" }),
        testTrack({ id: "track-c", title: "Gamma", path: "C:/Music/c.flac" }),
      ],
      currentTrackIndex: 1,
      recentTrackIds: ["track-b", "track-a"],
      isPlaying: true,
      currentTime: 42,
      liked: { "track-a": true, "track-b": true },
      userPlaylists: [
        {
          id: "playlist-1",
          name: "Mix",
          trackIds: ["track-a", "track-b", "track-c"],
          createdAt: 1,
        },
      ],
      notification: null,
    });
  });

  it("removes the current track record and clears every local reference", async () => {
    await usePlayerStore.getState().deleteTrack("track-b");

    const state = usePlayerStore.getState();
    expect(state.playlist.map((track) => track.id)).toEqual([
      "track-a",
      "track-c",
    ]);
    expect(state.currentTrackIndex).toBe(1);
    expect(state.currentTrack()?.id).toBe("track-c");
    expect(state.isPlaying).toBe(false);
    expect(state.currentTime).toBe(0);
    expect(state.recentTrackIds).toEqual(["track-a"]);
    expect(state.liked).toEqual({ "track-a": true });
    expect(state.userPlaylists[0]!.trackIds).toEqual(["track-a", "track-c"]);
    expect(state.notification?.text).toContain("已从曲库移除：Beta");
  });

  it("keeps the same current song when deleting an earlier record", async () => {
    usePlayerStore.setState({
      currentTrackIndex: 2,
      isPlaying: true,
      currentTime: 25,
    });

    await usePlayerStore.getState().deleteTrack("track-a");

    const state = usePlayerStore.getState();
    expect(state.playlist.map((track) => track.id)).toEqual([
      "track-b",
      "track-c",
    ]);
    expect(state.currentTrackIndex).toBe(1);
    expect(state.currentTrack()?.id).toBe("track-c");
    expect(state.isPlaying).toBe(true);
    expect(state.currentTime).toBe(25);
  });
});

describe("player store library normalization (发现1/9)", () => {
  beforeEach(() => {
    invokeMock.mockImplementation(async () => undefined);
  });

  it("改名重导并刷新后仅保留最新路径，收藏和当前曲目仍对应旧 ID", async () => {
    const original = testTrack({ id: "local-same", path: "D:/Music/old.flac" });
    const moved = { ...original, path: "D:/Music/new.flac" };
    const other = testTrack({ id: "local-other", path: "D:/Music/BV1AbCdEfG12-1.flac" });
    const another = { ...other, id: "local-third", path: "D:/Music/BV1AbCdEfG12-2.flac" };
    usePlayerStore.setState({
      playlist: [other, original, { ...original }, another], currentTrackIndex: 2,
      liked: { [original.id]: true }, likedAt: { [original.id]: 42 },
    });
    invokeMock.mockResolvedValueOnce([moved, moved]);
    await usePlayerStore.getState().importLocalTracks([moved.path]);
    expect(usePlayerStore.getState().playlist.map(t => t.path)).toEqual([other.path, moved.path, another.path]);
    invokeMock.mockResolvedValueOnce([other, moved, another]);
    await usePlayerStore.getState().loadBackendLibrary();
    const state = usePlayerStore.getState();
    expect(state.playlist.map(t => t.path)).toEqual([other.path, moved.path, another.path]);
    expect(state.currentTrack()?.path).toBe(moved.path);
    expect(state.liked[original.id]).toBe(true);
    expect(state.likedAt[original.id]).toBe(42);
  });

  it("启动期间改名重导，迟到的旧摘要不会回滚路径或丢失其他曲目", async () => {
    const original = testTrack({ id: "local-a", path: "D:/old.flac" });
    const moved = { ...original, path: "D:/new.flac" };
    const other = testTrack({ id: "local-b", path: "D:/other.flac" });
    usePlayerStore.setState({ playlist: [], currentTrackIndex: 0, liked: {} });
    let finish!: (tracks: Track[]) => void;
    invokeMock.mockReturnValueOnce(new Promise<Track[]>(resolve => { finish = resolve; }))
      .mockResolvedValueOnce([moved]).mockResolvedValueOnce([moved, other]);
    const loading = usePlayerStore.getState().loadBackendLibrary();
    await usePlayerStore.getState().importLocalTracks([moved.path]);
    finish([original, other]);
    await loading;
    expect(usePlayerStore.getState().playlist.map(t => t.path)).toEqual([moved.path, other.path]);
  });

  it("只刷新后端摘要也能按 ID 修复旧路径，并保留不同 ID 的原始内容", async () => {
    const original = testTrack({ id: "local-a", path: "D:/old.flac" });
    const moved = { ...original, path: "D:/new.flac" };
    const replacement = { ...original, id: "local-a-2" };
    usePlayerStore.setState({ playlist: [original], currentTrackIndex: 0, liked: {} });
    invokeMock.mockResolvedValueOnce([replacement, moved]);
    await usePlayerStore.getState().loadBackendLibrary();
    const state = usePlayerStore.getState();
    expect(state.playlist.map(t => [t.id, t.path])).toEqual([[original.id, moved.path], [replacement.id, original.path]]);
    expect(state.currentTrack()?.id).toBe(original.id);
  });

  it("keeps the persisted index untouched when the playlist is still empty", () => {
    usePlayerStore.setState({
      playlist: [],
      currentTrackIndex: 5,
      persistedCurrentTrackId: "track-b",
      liked: {},
    });

    usePlayerStore.getState().normalizeLibrary();

    const state = usePlayerStore.getState();
    expect(state.currentTrackIndex).toBe(5);
    expect(state.persistedCurrentTrackId).toBe("track-b");
  });

  it("remaps currentTrackIndex by id after dedupe removes an earlier duplicate", () => {
    usePlayerStore.setState({
      playlist: [
        testTrack({ id: "track-a", title: "Alpha", path: "C:/Music/a.flac" }),
        testTrack({ id: "track-a-dup", title: "Alpha Copy", path: "C:/Music/a.flac" }),
        testTrack({ id: "track-b", title: "Beta", path: "C:/Music/b.flac" }),
      ],
      currentTrackIndex: 2,
      liked: {},
    });

    usePlayerStore.getState().normalizeLibrary();

    const state = usePlayerStore.getState();
    expect(state.playlist).toHaveLength(2);
    expect(state.currentTrackIndex).toBe(1);
    expect(state.currentTrack()?.id).toBe("track-b");
  });

  it("restores the last played track by persisted id when hydrating an empty playlist", async () => {
    const backendTracks = [
      testTrack({ id: "track-a", title: "Alpha", path: "C:/Music/a.flac" }),
      testTrack({ id: "track-b", title: "Beta", path: "C:/Music/b.flac" }),
      testTrack({ id: "track-c", title: "Gamma", path: "C:/Music/c.flac" }),
    ];
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "get_playlist" ? backendTracks : undefined
    );
    usePlayerStore.setState({
      playlist: [],
      currentTrackIndex: 0,
      persistedCurrentTrackId: "track-b",
      liked: {},
      recentTrackIds: [],
    });

    await usePlayerStore.getState().loadBackendLibrary();

    const state = usePlayerStore.getState();
    expect(state.playlist).toHaveLength(3);
    expect(state.currentTrackIndex).toBe(1);
    expect(state.currentTrack()?.id).toBe("track-b");
    expect(state.persistedCurrentTrackId).toBe("track-b");
  });

  it("falls back to the first track when the persisted id no longer exists", async () => {
    const backendTracks = [
      testTrack({ id: "track-a", title: "Alpha", path: "C:/Music/a.flac" }),
      testTrack({ id: "track-b", title: "Beta", path: "C:/Music/b.flac" }),
    ];
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "get_playlist" ? backendTracks : undefined
    );
    usePlayerStore.setState({
      playlist: [],
      currentTrackIndex: 0,
      persistedCurrentTrackId: "track-gone",
      liked: {},
      recentTrackIds: [],
    });

    await usePlayerStore.getState().loadBackendLibrary();

    const state = usePlayerStore.getState();
    expect(state.currentTrackIndex).toBe(0);
    expect(state.currentTrack()?.id).toBe("track-a");
    expect(state.persistedCurrentTrackId).toBe("track-a");
  });
});

describe("player store playback epoch (发现2)", () => {
  beforeEach(() => {
    invokeMock.mockImplementation(async () => undefined);
    usePlayerStore.setState({
      playlist: [
        testTrack({ id: "track-a", title: "Track A", path: "C:/Music/a.flac" }),
        testTrack({ id: "track-b", title: "Track B", path: "C:/Music/b.flac" }),
      ],
      currentTrackIndex: 0,
      recentTrackIds: [],
      isPlaying: false,
      currentTime: 0,
      notification: null,
    });
  });

  it("starts playback when no newer intent arrives (stub mode)", async () => {
    usePlayerStore.getState().togglePlayback();
    await flushAsyncQueue();

    const state = usePlayerStore.getState();
    expect(state.isPlaying).toBe(true);
    expect(state.notification?.text).toContain("正在播放: Track A");
  });

  it("drops the stale play continuation when a newer track is selected", async () => {
    usePlayerStore.getState().togglePlayback(); // 异步开始播放 track-a
    usePlayerStore.getState().loadTrack(1); // 立即切到 track-b，使上面的续体过期
    await flushAsyncQueue();

    const state = usePlayerStore.getState();
    expect(state.currentTrack()?.id).toBe("track-b");
    expect(state.isPlaying).toBe(false);
    expect(state.notification?.text ?? "").not.toContain("正在播放: Track A");
  });

  it("drops the stale resume continuation when the user pauses again", async () => {
    usePlayerStore.getState().togglePlayback(); // 异步开始播放
    // 用户随即又按了一次暂停（此时 UI 仍是未播放态，模拟为直接置为播放后暂停）
    usePlayerStore.setState({ isPlaying: true });
    usePlayerStore.getState().togglePlayback(); // 暂停，代际递增
    await flushAsyncQueue();

    const state = usePlayerStore.getState();
    expect(state.isPlaying).toBe(false);
    expect(state.notification?.text ?? "").not.toContain("正在播放");
  });
});

describe("player store double-click force play (v0.4.4)", () => {
  beforeEach(() => {
    invokeMock.mockImplementation(async () => undefined);
    usePlayerStore.setState({
      playlist: [
        testTrack({ id: "track-a", title: "Track A", path: "C:/Music/a.flac" }),
        testTrack({ id: "track-b", title: "Track B", path: "C:/Music/b.flac" }),
      ],
      currentTrackIndex: 0,
      recentTrackIds: [],
      isPlaying: false,
      currentTime: 0,
      notification: null,
    });
  });

  it("starts playback from a stopped state when forcePlay is set (stub mode)", async () => {
    // 双击语义：即使当前处于停止态，也从头强制起播选中的曲目
    usePlayerStore.getState().loadTrack(1, { forcePlay: true });
    await flushAsyncQueue();

    const state = usePlayerStore.getState();
    expect(state.currentTrack()?.id).toBe("track-b");
    expect(state.isPlaying).toBe(true);
  });

  it("only selects the track without playing when forcePlay is absent", async () => {
    // 单击语义：停止态下只切换选中曲目，不自动起播
    usePlayerStore.getState().loadTrack(1);
    await flushAsyncQueue();

    const state = usePlayerStore.getState();
    expect(state.currentTrack()?.id).toBe("track-b");
    expect(state.isPlaying).toBe(false);
  });
});

describe("player store reload streaming track (v0.4.4)", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    usePlayerStore.setState({
      playlist: [
        testTrack({
          id: "bilibili-BV1xx411c7mD",
          title: "老流媒体",
          artist: "UP",
          album: "Bilibili",
          format: "M4A",
          path: "C:/cache/BV1xx411c7mD-1.m4a",
          sourceUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
          sourceId: "BV1xx411c7mD",
        }),
      ],
      liked: { "bilibili-BV1xx411c7mD": true },
      userPlaylists: [
        {
          id: "pl-1",
          name: "收藏夹",
          trackIds: ["bilibili-BV1xx411c7mD"],
          createdAt: 1,
        },
      ],
      notification: null,
    });
  });

  it("passes the user-picked options through and replaces the record in place", async () => {
    const reloaded = testTrack({
      id: "bilibili-BV1xx411c7mD",
      title: "老流媒体（无损）",
      artist: "UP",
      album: "Bilibili",
      format: "FLAC",
      path: "C:/cache/BV1xx411c7mD-1.flac",
      sourceUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
      sourceId: "BV1xx411c7mD",
    });
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "import_bilibili_audio_with_options" ? reloaded : undefined
    );

    const ok = await usePlayerStore.getState().reloadStreamingTrack(
      "bilibili-BV1xx411c7mD",
      { preferFlac: true, preferDolbyAtmos: false, remuxWithFfmpeg: true }
    );

    expect(ok).toBe(true);
    // 用当次勾选的选项调用后端（此处：FLAC + 混流，杜比关）
    const call = invokeMock.mock.calls.find(
      ([cmd]) => cmd === "import_bilibili_audio_with_options"
    );
    expect(call?.[1]).toMatchObject({
      input: "https://www.bilibili.com/video/BV1xx411c7mD",
      options: { preferFlac: true, preferDolbyAtmos: false, remuxWithFfmpeg: true },
    });

    const state = usePlayerStore.getState();
    // 原位替换：id 不变，收藏与歌单归属保留，内容已更新为无损
    expect(state.playlist).toHaveLength(1);
    expect(state.playlist[0]!.id).toBe("bilibili-BV1xx411c7mD");
    expect(state.playlist[0]!.format).toBe("FLAC");
    expect(state.liked["bilibili-BV1xx411c7mD"]!).toBe(true);
    expect(state.userPlaylists[0]!.trackIds).toEqual(["bilibili-BV1xx411c7mD"]);
  });

  it("defaults every quality option to false when none are passed", async () => {
    const reloaded = testTrack({
      id: "bilibili-BV1xx411c7mD",
      title: "老流媒体",
      album: "Bilibili",
      path: "C:/cache/BV1xx411c7mD-1.m4a",
      sourceId: "BV1xx411c7mD",
      sourceUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
    });
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "import_bilibili_audio_with_options" ? reloaded : undefined
    );

    await usePlayerStore.getState().reloadStreamingTrack("bilibili-BV1xx411c7mD");

    const call = invokeMock.mock.calls.find(
      ([cmd]) => cmd === "import_bilibili_audio_with_options"
    );
    expect(call?.[1]).toMatchObject({
      options: { preferFlac: false, preferDolbyAtmos: false, remuxWithFfmpeg: false },
    });
  });

  it("reports failure without touching the playlist when reimport throws", async () => {
    invokeMock.mockImplementation(async () => {
      throw new Error("403 forbidden");
    });

    const ok = await usePlayerStore.getState().reloadStreamingTrack(
      "bilibili-BV1xx411c7mD"
    );

    expect(ok).toBe(false);
    const state = usePlayerStore.getState();
    expect(state.playlist[0]!.format).toBe("M4A");
    expect(state.notification?.text ?? "").toContain("B 站");
  });
});
