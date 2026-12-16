// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import userEvent from "@testing-library/user-event";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { lyricDocument } from "@/lib/lyrics/document";
import { forgetAllViews } from "@/lib/viewMemory";
import { usePlayerStore } from "@/store/player";
import type { Track } from "@/types/track";
import { PlaylistsPage } from "./PlaylistsPage";

function track(index: number): Track {
  return {
    id: `t${index}`, title: `曲目 ${index}`, artist: "艺术家", album: "专辑", cover: "", format: "FLAC",
    bitdepth: "", bitrate: "", channels: "", size: "", path: `C:/m/${index}.flac`, duration: 180,
    glowColor: "", lyrics: lyricDocument([]),
  };
}

const playlist = Array.from({ length: 500 }, (_, index) => track(index));

beforeEach(() => {
  forgetAllViews();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  usePlayerStore.setState({
    ...usePlayerStore.getInitialState(),
    playlist,
    userPlaylists: [{ id: "big", name: "大歌单", trackIds: playlist.map((item) => item.id), createdAt: 0 }],
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("PERF-02：大歌单详情只渲染可见区附近的行", () => {
  render(<PlaylistsPage />);
  fireEvent.click(screen.getByText("大歌单"));
  expect(screen.getByText("500 首曲目")).toBeInTheDocument();
  expect(screen.getByText("曲目 0")).toBeInTheDocument();
  expect(screen.queryByText("曲目 499")).toBeNull();
  expect(screen.getAllByRole("button", { name: /^播放 曲目/ }).length).toBeLessThan(60);
});

it("单击标题只选中，播放按钮强制起播并使用歌单队列", () => {
  const load = vi.spyOn(usePlayerStore.getState(), "loadTrack").mockImplementation(() => {});
  render(<PlaylistsPage />);
  fireEvent.click(screen.getByText("大歌单"));
  fireEvent.click(screen.getByRole("button", { name: "选择 曲目 1" }));
  const scope = expect.objectContaining({ trackIds: playlist.map((item) => item.id) });
  expect(load).toHaveBeenCalledWith(1, { scope });
  fireEvent.click(screen.getByRole("button", { name: "播放 曲目 1" }));
  expect(load).toHaveBeenCalledWith(1, { scope, forcePlay: true });
});

it("双击歌单内的播放按钮只起播一次，双击上移不会起播", async () => {
  const user = userEvent.setup();
  const loadTrack = vi.fn();
  usePlayerStore.setState({ loadTrack, isPlaying: true });
  render(<PlaylistsPage />);
  await user.click(screen.getByText("大歌单"));
  await user.dblClick(screen.getByRole("button", { name: "播放 曲目 1" }));
  expect(loadTrack).toHaveBeenCalledTimes(1);
  await user.dblClick(screen.getAllByLabelText("上移")[3]!);
  expect(loadTrack).toHaveBeenCalledTimes(1);
});

it("BUG-07：打开的歌单被删除后回到列表，且不在渲染期间更新父组件", () => {
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  render(<PlaylistsPage />);
  fireEvent.click(screen.getByText("大歌单"));
  act(() => usePlayerStore.setState({ userPlaylists: [] }));
  expect(screen.getByText("DRAWER B — 歌单档案")).toBeInTheDocument();
  expect(consoleError).not.toHaveBeenCalledWith(
    expect.stringContaining("Cannot update a component"),
    expect.anything(),
    expect.anything(),
    expect.anything()
  );
});
