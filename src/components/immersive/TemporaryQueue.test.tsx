// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePlayerStore } from "@/store/player";
import { editTemporary } from "@/store/player/plan";
import { TemporaryQueue } from "./TemporaryQueue";

vi.mock("@/store/player/plan", () => ({ editTemporary: vi.fn() }));

const track = { id: "x", path: "", title: "重复点歌", artist: "测试", album: "", cover: "", duration: 100 };
function show(ids: number[]) {
  usePlayerStore.setState({ playbackQueuePreview: {
    currentTrackId: "a", nextTrackId: "x", shuffleMode: false,
    temporary: ids.map((entryId) => ({ entryId, track })),
  } });
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(144);
  HTMLElement.prototype.scrollTo = vi.fn();
});

afterEach(() => {
  cleanup();
  usePlayerStore.setState({ playbackQueuePreview: null });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("千项只挂载可见行和邻行，移除末项后可继续用键盘置顶", async () => {
  const ids = Array.from({ length: 1000 }, (_, i) => i + 1);
  show(ids);
  render(<TemporaryQueue />);
  const view = screen.getByRole("list").parentElement!;
  expect(screen.getAllByRole("listitem")).toHaveLength(7);
  fireEvent.scroll(view, { target: { scrollTop: 996 * 36 } });
  vi.mocked(editTemporary).mockImplementationOnce(async () => show(ids.slice(0, -1)));
  fireEvent.click(screen.getByLabelText("移除第1000项 重复点歌"));
  const last = screen.getByLabelText(/^调整第999项/);
  await waitFor(() => expect(last).toHaveFocus());
  expect(editTemporary).toHaveBeenCalledWith({ action: "remove", id: 1000 });
  vi.mocked(editTemporary).mockImplementationOnce(async () => show([999, ...ids.slice(0, -2)]));
  fireEvent.keyDown(last, { key: "Home" });
  expect(editTemporary).toHaveBeenCalledWith({ action: "move", id: 999, before: 1 });
  await waitFor(() => expect(screen.getByLabelText(/^调整第1项/)).toHaveFocus());
});

it("按条目 ID 上下移动，删完后焦点回到临时播放标题", async () => {
  show([3, 1]);
  render(<TemporaryQueue />);
  vi.mocked(editTemporary).mockImplementationOnce(async () => show([1, 3]));
  fireEvent.keyDown(screen.getByLabelText(/^调整第1项/), { key: "ArrowDown" });
  expect(editTemporary).toHaveBeenCalledWith({ action: "move", id: 3, before: null });
  await waitFor(() => expect(screen.getByLabelText(/^调整第2项/)).toHaveFocus());
  vi.mocked(editTemporary).mockImplementationOnce(async () => show([3, 1]));
  fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
  expect(editTemporary).toHaveBeenCalledWith({ action: "move", id: 3, before: 1 });
  await waitFor(() => expect(screen.getByLabelText(/^调整第1项/)).toHaveFocus());
  vi.mocked(editTemporary).mockImplementationOnce(async () => show([1]));
  fireEvent.keyDown(document.activeElement!, { key: "Delete" });
  await waitFor(() => expect(screen.getByLabelText(/^调整第1项/)).toHaveFocus());
  vi.mocked(editTemporary).mockImplementationOnce(async () => show([]));
  fireEvent.keyDown(document.activeElement!, { key: "Delete" });
  await waitFor(() => expect(screen.getByRole("heading")).toHaveFocus());
});
