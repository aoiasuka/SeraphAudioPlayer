// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { lyricDocument } from "@/lib/lyrics/document";
import { usePlayerStore } from "@/store/player";
import type { Track } from "@/types/track";
import { WaveformProgress } from "./WaveformProgress";

vi.mock("@/hooks/useWaveform", () => ({ useWaveform: () => undefined, WAVEFORM_SIDE_PADDING: 0 }));

const track: Track = {
  id: "a", title: "a", artist: "x", album: "y", cover: "", format: "FLAC", bitdepth: "16-bit",
  bitrate: "", channels: "Stereo", size: "1 MB", path: "C:/a.flac", duration: 200,
  glowColor: "#fff", lyrics: lyricDocument([]),
};
const seek = vi.fn();

beforeEach(() => {
  vi.stubGlobal("PointerEvent", MouseEvent);
  HTMLElement.prototype.setPointerCapture = vi.fn();
  seek.mockReset();
  usePlayerStore.setState({ ...usePlayerStore.getInitialState(), playlist: [track], currentTrackIndex: 0, currentTime: 100, seek });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("FE-03：进度条是可聚焦的 slider，方向键 / Home / End 可跳转", () => {
  render(<WaveformProgress />);
  const slider = screen.getByRole("slider", { name: "播放进度" });
  expect(slider).toHaveAttribute("tabindex", "0");
  expect(slider).toHaveAttribute("aria-valuetext", "01:40 / 03:20");

  fireEvent.keyDown(slider, { key: "ArrowRight" });
  expect(seek).toHaveBeenLastCalledWith(105);
  fireEvent.keyDown(slider, { key: "ArrowLeft" });
  expect(seek).toHaveBeenLastCalledWith(95);
  fireEvent.keyDown(slider, { key: "PageUp" });
  expect(seek).toHaveBeenLastCalledWith(130);
  fireEvent.keyDown(slider, { key: "Home" });
  expect(seek).toHaveBeenLastCalledWith(0);
  fireEvent.keyDown(slider, { key: "End" });
  expect(seek).toHaveBeenLastCalledWith(200);
  fireEvent.keyDown(slider, { key: "a" });
  expect(seek).toHaveBeenCalledTimes(5);
});

it("时长未知时不可聚焦、按键不跳转", () => {
  usePlayerStore.setState({ playlist: [{ ...track, duration: 0 }] });
  render(<WaveformProgress />);
  const slider = screen.getByRole("slider");
  expect(slider).toHaveAttribute("tabindex", "-1");
  fireEvent.keyDown(slider, { key: "ArrowRight" });
  expect(seek).not.toHaveBeenCalled();
});

function setRulerBounds(slider: HTMLElement) {
  vi.spyOn(slider.parentElement!, "getBoundingClientRect").mockReturnValue({ left: 100, top: 0, width: 602, height: 32, right: 702, bottom: 32, x: 100, y: 0, toJSON: () => ({}) });
}

it("悬停显示目标时间，离开后收起预读且不执行 Seek", () => {
  render(<WaveformProgress />);
  const slider = screen.getByRole("slider");
  setRulerBounds(slider);
  fireEvent.pointerMove(slider, { clientX: 551 });
  expect(document.querySelector(".precision-progress-preview")).toHaveTextContent("02:30");
  expect(slider).toHaveValue("100");
  expect(seek).not.toHaveBeenCalled();
  fireEvent.pointerLeave(slider);
  expect(document.querySelector(".precision-progress-preview")).not.toBeInTheDocument();
});

it("拖拽跨刻度连续刷新时间，松手只提交一次最终位置", () => {
  render(<WaveformProgress />);
  const slider = screen.getByRole("slider");
  setRulerBounds(slider);
  fireEvent.pointerDown(slider, { clientX: 251.75, button: 0 });
  expect(Number((slider as HTMLInputElement).value)).toBeCloseTo(50.25);
  expect(document.querySelector(".precision-elapsed")).toHaveTextContent("00:50");
  fireEvent.pointerMove(slider, { clientX: 461.6 });
  expect(Number((slider as HTMLInputElement).value)).toBeCloseTo(120.2);
  expect(document.querySelector(".precision-elapsed")).toHaveTextContent("02:00");
  expect(seek).not.toHaveBeenCalled();
  fireEvent.pointerUp(slider, { clientX: 461.6 });
  expect(seek).toHaveBeenCalledTimes(1);
  expect(seek).toHaveBeenCalledWith(expect.closeTo(120.2));
});

it.each(["pointerCancel", "lostPointerCapture", "blur", "Escape"])("%s 取消拖拽不跳转", (event) => {
  render(<WaveformProgress />);
  const slider = screen.getByRole("slider");
  setRulerBounds(slider);
  fireEvent.pointerDown(slider, { clientX: 251, button: 0 });
  expect(slider).toHaveValue("50");
  if (event === "Escape") fireEvent.keyDown(slider, { key: "Escape" });
  else if (event === "pointerCancel") fireEvent.pointerCancel(slider);
  else if (event === "lostPointerCapture") fireEvent.lostPointerCapture(slider);
  else fireEvent.blur(slider);
  expect(slider).toHaveValue("100");
  expect(seek).not.toHaveBeenCalled();
});

it("切歌清空旧拖拽状态，右键不会开始定位", () => {
  render(<WaveformProgress />);
  const slider = screen.getByRole("slider");
  setRulerBounds(slider);
  fireEvent.pointerDown(slider, { clientX: 251, button: 2 });
  expect(slider).toHaveValue("100");
  fireEvent.pointerDown(slider, { clientX: 251, button: 0 });
  act(() => usePlayerStore.setState({ playlist: [{ ...track, id: "b" }], currentTime: 0 }));
  expect(screen.getByRole("slider")).toHaveValue("0");
  fireEvent.pointerUp(screen.getByRole("slider"), { clientX: 251 });
  expect(seek).not.toHaveBeenCalled();
});
