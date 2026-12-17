// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { emptyLyricDocument } from "@/lib/lyrics/document";
import { forgetAllViews } from "@/lib/viewMemory";
import { usePlayerStore } from "@/store/player";
import { useListening } from "@/store/listening";
import { playbackQueueTracks } from "@/store/player/queueSync";
import SmartPage from "./SmartPage";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  forgetAllViews();
  localStorage.clear();
});

it("复制内置规则、预览和保存；结果更新或删除规则均不改变已选队列", () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const playlist = ["a", "b", "c"].map(id => ({
    id, title: id, artist: "歌手", album: "专辑", cover: "", format: "FLAC",
    bitdepth: "", bitrate: "", channels: "", size: "", path: id, duration: 180,
    glowColor: "", lyrics: emptyLyricDocument(),
  }));
  usePlayerStore.setState({ ...usePlayerStore.getInitialState(), playlist, liked: { a: true, b: true } });
  useListening.setState({ ready: true, latest: new Map() });
  const page = render(<SmartPage/>);
  fireEvent.click(screen.getByLabelText("复制调整 久未重听"));
  expect(screen.getByRole("status").textContent).toBe("命中 2 首");
  fireEvent.change(screen.getByLabelText("最近播放条件值"), { target: { value: "7" } });
  fireEvent.click(screen.getByText("保存歌单"));
  fireEvent.click(screen.getByLabelText("播放 a"));
  const get = usePlayerStore.getState;
  const scope = get().playScope;
  expect(scope?.trackIds).toEqual(["a", "b"]);
  act(() => useListening.setState({ latest: new Map([["a", Date.now()]]) }));
  expect(screen.queryByLabelText("播放 a")).toBeNull();
  expect(screen.getByLabelText("播放 b")).toBeTruthy();
  expect(get().playScope).toBe(scope);
  page.unmount();
  render(<SmartPage/>);
  expect(screen.getByText(/近 7 天未播放/)).toBeTruthy();
  fireEvent.click(screen.getByLabelText("删除智能歌单"));
  fireEvent.click(screen.getByText("确认删除"));
  expect(get().playScope).toBe(scope);
  expect(playbackQueueTracks(get()).map(t => t.id)).toEqual(["a", "b"]);
});
