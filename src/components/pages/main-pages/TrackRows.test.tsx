// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { lyricDocument } from "@/lib/lyrics/document";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as plan from "@/store/player/plan";
import { TrackRows } from "./TrackRows";
import { patchTracks } from "./trackFilters";
import { isSeparator, useContextMenuStore } from "@/store/contextMenu";
import { usePlayerStore } from "@/store/player";
import type { Track } from "@/types/track";

// jsdom 缺失的浏览器 API：虚拟列表用 ResizeObserver 测容器高度，
// 检索/排序变化时调用 scrollTo 复位
beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  Element.prototype.scrollTo = () => {};
});

function makeTrack(id: string, title: string, artist: string, duration: number): Track {
  return {
    id,
    title,
    artist,
    album: "Album",
    cover: "",
    format: "FLAC",
    bitdepth: "FLAC 24-bit / 96 kHz",
    bitrate: "Unknown",
    channels: "Stereo",
    size: "1 MB",
    path: `C:/Music/${id}.flac`,
    duration,
    glowColor: "#fff",
    lyrics: lyricDocument([]),
  } as Track;
}

const TRACKS = [
  makeTrack("t1", "夜曲", "周杰伦", 226),
  makeTrack("t2", "First Love", "宇多田ヒカル", 258),
  makeTrack("t3", "Answer", "幾田りら", 190),
];

describe("TrackRows", () => {
  beforeEach(() => {
    useContextMenuStore.getState().closeDeleteTrack();
    usePlayerStore.setState({
      ...usePlayerStore.getInitialState(),
      playlist: TRACKS,
      currentTrackIndex: 0,
      liked: {},
      userPlaylists: [],
      isPlaying: false,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("渲染全部曲目与记录计数", () => {
    render(<TrackRows tracks={TRACKS} empty="空" />);
    expect(screen.getByText("夜曲")).toBeInTheDocument();
    expect(screen.getByText("First Love")).toBeInTheDocument();
    expect(screen.getByText("Answer")).toBeInTheDocument();
    expect(screen.getByText("3 RECORDS")).toBeInTheDocument();
  });

  it("空曲目列表显示占位文案", () => {
    render(<TrackRows tracks={[]} empty="暂无本地曲目" />);
    expect(screen.getByText("暂无本地曲目")).toBeInTheDocument();
  });

  it("检索过滤曲目并显示匹配计数", async () => {
    const user = userEvent.setup();
    render(<TrackRows tracks={TRACKS} empty="空" />);

    await user.type(screen.getByLabelText("检索曲目"), "first");

    expect(screen.getByText("First Love")).toBeInTheDocument();
    expect(screen.queryByText("夜曲")).not.toBeInTheDocument();
    expect(screen.getByText("1 / 3 RECORDS")).toBeInTheDocument();
  });

  it("检索无匹配时显示提示", async () => {
    const user = userEvent.setup();
    render(<TrackRows tracks={TRACKS} empty="空" />);

    await user.type(screen.getByLabelText("检索曲目"), "zzz");

    expect(screen.getByText(/没有匹配「zzz」的曲目/)).toBeInTheDocument();
  });

  it("清除检索恢复完整列表", async () => {
    const user = userEvent.setup();
    render(<TrackRows tracks={TRACKS} empty="空" />);

    await user.type(screen.getByLabelText("检索曲目"), "first");
    await user.click(screen.getByLabelText("清除检索"));

    expect(screen.getByText("夜曲")).toBeInTheDocument();
    expect(screen.getByText("3 RECORDS")).toBeInTheDocument();
  });

  it("大列表切换排序和导入后，迟到的旧线程结果不覆盖当前视图", () => {
    const workers: FakeWorker[] = [];
    class FakeWorker {
      onmessage?: (e: { data: Uint32Array }) => void;
      postMessage = vi.fn();
      terminate = vi.fn();
      constructor() { workers.push(this); }
    }
    const originalWorker = globalThis.Worker;
    vi.stubGlobal("Worker", FakeWorker);
    try {
      const tracks = Array.from({ length: 5000 }, (_, i) => makeTrack(String(i), "Song " + i, String(i), 180));
      const { rerender } = render(<TrackRows tracks={tracks} empty="空" />);
      const sort = screen.getByLabelText("排序方式");
      fireEvent.change(sort, { target: { value: "title" } });
      const covered = patchTracks(tracks, [{ ...tracks[0]!, cover: "art.jpg" }]);
      rerender(<TrackRows tracks={covered} empty="空" />);
      expect(workers).toHaveLength(1);
      expect(workers[0]!.terminate).not.toHaveBeenCalled();
      fireEvent.change(sort, { target: { value: "artist" } });
      const newer = [...tracks, makeTrack("new", "New", "0", 180)];
      rerender(<TrackRows tracks={newer} empty="空" />);
      expect(workers[0]!.terminate).toHaveBeenCalled();
      expect(workers[1]!.terminate).toHaveBeenCalled();
      expect(workers[2]!.postMessage).toHaveBeenCalledWith(newer.map(t => t.artist));
      act(() => workers[2]!.onmessage!({ data: Uint32Array.from(newer, (_, i) => newer.length - 1 - i) }));
      act(() => workers[1]!.onmessage!({ data: Uint32Array.from(tracks, (_, i) => i) }));
      expect(screen.getByText("New")).toBeInTheDocument();
      expect(screen.queryByRole("status")).toBeNull();
    } finally {
      vi.stubGlobal("Worker", originalWorker);
    }
  });

  it("按时长排序改变行顺序", async () => {
    const user = userEvent.setup();
    render(<TrackRows tracks={TRACKS} empty="空" />);

    await user.selectOptions(screen.getByLabelText("排序方式"), "duration");

    const titles = screen
      .getAllByRole("button", { name: /^播放 / })
      .map((button) => button.getAttribute("aria-label"));
    expect(titles).toEqual(["播放 Answer", "播放 夜曲", "播放 First Love"]);
  });

  it("点击「加入歌单」在无歌单时给出指引", async () => {
    const user = userEvent.setup();
    render(<TrackRows tracks={TRACKS} empty="空" />);

    await user.click(screen.getByLabelText("把 夜曲 加入歌单"));

    expect(
      screen.getByText(/还没有歌单——先到「歌单」页新建一个/)
    ).toBeInTheDocument();
  });

  it("从弹窗把曲目加入既有歌单", async () => {
    usePlayerStore.setState({
      userPlaylists: [
        { id: "pl-1", name: "驾车歌单", trackIds: [], createdAt: 1 },
      ],
    });
    const user = userEvent.setup();
    render(<TrackRows tracks={TRACKS} empty="空" />);

    await user.click(screen.getByLabelText("把 夜曲 加入歌单"));
    await user.click(screen.getByRole("button", { name: /驾车歌单/ }));

    expect(usePlayerStore.getState().userPlaylists[0]!.trackIds).toEqual(["t1"]);
  });

  it("右键曲目行打开全局右键菜单（v0.4.3）", () => {
    useContextMenuStore.getState().closeContextMenu();
    render(<TrackRows tracks={TRACKS} empty="空" />);

    fireEvent.contextMenu(screen.getByText("夜曲"));

    const menu = useContextMenuStore.getState();
    expect(menu.open).toBe(true);
    const labels = menu.entries
      .filter((entry) => !isSeparator(entry))
      .map((entry) => (isSeparator(entry) ? "" : entry.label));
    expect(labels).toContain("播放");
    expect(labels).toContain("加入歌单");
    expect(labels).toContain("曲目信息…");
    expect(labels).toContain("删除曲库记录");
  });

  it("行内删除按钮改走全局删除确认（v0.4.3）", async () => {
    useContextMenuStore.setState({ deleteRequest: null });
    const user = userEvent.setup();
    render(<TrackRows tracks={TRACKS} empty="空" />);

    await user.click(screen.getByLabelText("删除曲库记录 夜曲"));

    expect(useContextMenuStore.getState().deleteRequest?.trackIds).toEqual(["t1"]);
  });

  it.each(["收藏", "把 夜曲 加入歌单", "删除曲库记录 夜曲"])("双击%s不选曲", async (name) => {
    const loadTrack = vi.fn();
    usePlayerStore.setState({ loadTrack, isPlaying: true, currentTime: 30 });
    const user = userEvent.setup();
    render(<TrackRows tracks={TRACKS} empty="空" />);
    await user.dblClick(screen.getAllByLabelText(name)[0]!.querySelector("svg")!);
    expect(loadTrack).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().currentTime).toBe(30);
  });

  it("播放时双击标题只选曲一次，使用排序后的检索结果", async () => {
    const loadTrack = vi.fn();
    usePlayerStore.setState({ loadTrack, isPlaying: true });
    const user = userEvent.setup();
    render(<TrackRows tracks={TRACKS} empty="空" />);
    await user.type(screen.getByLabelText("检索曲目"), "e");
    await user.selectOptions(screen.getByLabelText("排序方式"), "duration");
    await user.dblClick(screen.getByText("First Love"));
    expect(loadTrack).toHaveBeenCalledTimes(1);
    expect(loadTrack).toHaveBeenCalledWith(1, { scope: expect.objectContaining({ trackIds: ["t3", "t2"] }) });
  });

  it("暂停时单击只选中，双击不重复选曲并起播一次", async () => {
    const togglePlayback = vi.fn();
    const loadTrack = vi.fn((index, options) => usePlayerStore.setState({ currentTrackIndex: index, playScope: options.scope }));
    usePlayerStore.setState({ loadTrack, togglePlayback });
    const user = userEvent.setup();
    render(<TrackRows tracks={TRACKS} empty="空" />);
    await user.click(screen.getByText("夜曲"));
    expect(togglePlayback).not.toHaveBeenCalled();
    loadTrack.mockClear();
    await user.dblClick(screen.getByText("First Love"));
    expect(loadTrack).toHaveBeenCalledTimes(1);
    expect(togglePlayback).toHaveBeenCalledTimes(1);
  });

  it("双击曲目行强制起播（v0.4.4）", () => {
    const loadTrack = vi.fn();
    usePlayerStore.setState({ loadTrack });
    render(<TrackRows tracks={TRACKS} empty="空" />);

    // 双击第二行（First Love，全局索引 1）
    fireEvent.doubleClick(screen.getByText("First Love"));

    expect(loadTrack).toHaveBeenCalledWith(1, expect.objectContaining({ forcePlay: true }));
  });

  it("右键流媒体曲目出现「重新加载…」，本地曲目不出现（v0.4.4）", () => {
    const streamingTrack = {
      ...makeTrack("bili-1", "B站音频", "UP主", 200),
      album: "Bilibili",
      sourceId: "BV1xx411c7mD",
      sourceUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
    } as Track;
    usePlayerStore.setState({ playlist: [...TRACKS, streamingTrack] });
    useContextMenuStore.getState().closeContextMenu();
    render(<TrackRows tracks={[streamingTrack]} empty="空" />);

    fireEvent.contextMenu(screen.getByText("B站音频"));
    const streamingLabels = useContextMenuStore
      .getState()
      .entries.filter((entry) => !isSeparator(entry))
      .map((entry) => (isSeparator(entry) ? "" : entry.label));
    expect(streamingLabels).toContain("重新加载…");
    expect(streamingLabels).toContain("删除曲目及缓存文件");

    // 本地曲目右键无「重新加载…」
    cleanup();
    useContextMenuStore.getState().closeContextMenu();
    render(<TrackRows tracks={TRACKS} empty="空" />);
    fireEvent.contextMenu(screen.getByText("夜曲"));
    const localLabels = useContextMenuStore
      .getState()
      .entries.filter((entry) => !isSeparator(entry))
      .map((entry) => (isSeparator(entry) ? "" : entry.label));
    expect(localLabels).not.toContain("重新加载…");
  });

  it("两种临时点歌操作都保持显示顺序，忽略勾选先后", async () => {
    const edit = vi.spyOn(plan, "editTemporary").mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(<TrackRows tracks={TRACKS} empty="空" />);
    await user.click(screen.getByRole("button", { name: "多选曲目" }));
    await user.click(screen.getByRole("checkbox", { name: "选择 Answer" }));
    await user.click(screen.getByRole("checkbox", { name: "选择 夜曲" }));
    await user.click(screen.getByText("下一首播放"));
    await user.click(screen.getByText("加入临时队列"));
    expect(edit.mock.calls).toEqual(["prepend", "append"].map((action) =>
      [{ action, tracks: [TRACKS[0], TRACKS[2]] }]));
    edit.mockRestore();
  });

  it("多选和双击选择不会播放，只对勾选曲目发起确认", async () => {
    const loadTrack = vi.fn();
    usePlayerStore.setState({ loadTrack });
    const user = userEvent.setup();
    render(<TrackRows tracks={TRACKS} empty="空" scopeName="本地音乐" />);
    await user.click(screen.getByRole("button", { name: "多选曲目" }));
    expect(screen.getByRole("button", { name: "删除所选" })).toBeDisabled();
    await user.click(screen.getByRole("checkbox", { name: "选择 夜曲" }));
    fireEvent.doubleClick(screen.getByText("夜曲"));
    await user.click(screen.getByRole("button", { name: "切换选择 First Love" }));
    expect(loadTrack).not.toHaveBeenCalled();
    expect(screen.getByRole("checkbox", { name: "全选当前列表" })).toBePartiallyChecked();
    await user.click(screen.getByRole("button", { name: "删除所选" }));
    expect(useContextMenuStore.getState().deleteRequest).toMatchObject({ trackIds: ["t1", "t2"], scope: "本地音乐", all: false });
    expect(usePlayerStore.getState().playlist).toHaveLength(3);
  });

  it("全选覆盖虚拟列表外的全部曲目，退出多选清空选择", async () => {
    const tracks = Array.from({ length: 300 }, (_, index) => makeTrack(`large-${index}`, `曲目 ${index}`, "Artist", 180));
    usePlayerStore.setState({ playlist: tracks });
    const user = userEvent.setup();
    render(<TrackRows tracks={tracks} empty="空" />);
    expect(screen.queryByText("曲目 299")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "多选曲目" }));
    await user.click(screen.getByRole("checkbox", { name: "全选当前列表" }));
    expect(screen.getByText("已选择 300 / 300 首")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "删除所选" }));
    expect(useContextMenuStore.getState().deleteRequest?.trackIds).toHaveLength(300);
    await user.click(screen.getByRole("button", { name: "退出多选" }));
    await user.click(screen.getByRole("button", { name: "多选曲目" }));
    expect(screen.getByText("已选择 0 / 300 首")).toBeInTheDocument();
  });

  it("搜索改变时清空旧选择，全部删除仅固定搜索结果", async () => {
    const user = userEvent.setup();
    render(<TrackRows tracks={TRACKS} empty="空" scopeName="最近播放" />);
    await user.click(screen.getByRole("button", { name: "多选曲目" }));
    await user.click(screen.getByRole("checkbox", { name: "全选当前列表" }));
    await user.type(screen.getByLabelText("检索曲目"), "first");
    expect(screen.getByText("已选择 0 / 1 首")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "全部删除" }));
    expect(useContextMenuStore.getState().deleteRequest).toMatchObject({
      trackIds: ["t2"], scope: "最近播放 · 搜索「first」的结果", all: true,
    });
    await user.type(screen.getByLabelText("检索曲目"), "missing");
    expect(screen.getByRole("button", { name: "全部删除" })).toBeDisabled();
  });

  it("选择按 ID 保留排序，已移除的曲目不再参与选择", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<TrackRows tracks={TRACKS} empty="空" />);
    await user.click(screen.getByRole("button", { name: "多选曲目" }));
    await user.click(screen.getByRole("checkbox", { name: "选择 夜曲" }));
    await user.selectOptions(screen.getByLabelText("排序方式"), "title");
    expect(screen.getByRole("checkbox", { name: "选择 夜曲" })).toBeChecked();
    rerender(<TrackRows tracks={TRACKS.slice(1)} empty="空" />);
    expect(screen.getByText("已选择 0 / 2 首")).toBeInTheDocument();
  });
});
