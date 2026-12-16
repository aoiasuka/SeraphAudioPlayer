// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { migratePersistedPlayerState, usePlayerStore } from "@/store/player";
import { sendCommand } from "@/store/player/commands";
import { volumeToGain } from "@/lib/volume";
import { ImmersiveTransport } from "@/components/immersive/ImmersiveTransport";
import type { Track } from "@/types/track";
import { VolumeControl } from "./VolumeControl";

vi.mock("@/store/player/commands", () => ({ sendCommand: vi.fn(), sendCommandAsync: vi.fn() }));
vi.mock("./PrecisionProgress", () => ({ PrecisionProgress: () => null }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

it.each([0.12, 0.6])("从 %s 直接或连续归零，静音存档重载后跨模式恢复增益", (volume) => {
  vi.useFakeTimers();
  usePlayerStore.setState(migratePersistedPlayerState({ volume }));
  const panel = render(<VolumeControl />);
  const slider = screen.getByLabelText("音量");
  const change = (value: number) => fireEvent.change(slider, { target: { value } });
  if (volume === 0.6) {
    fireEvent.pointerDown(slider, { button: 0 });
    change(0.22);
    change(0.01);
  } else {
    fireEvent.keyDown(slider, { key: "Home" });
  }
  change(0);
  fireEvent.pointerUp(slider);
  expect(sendCommand).toHaveBeenLastCalledWith("set_volume", { volume: 0 });
  const stored = usePlayerStore.persist.getOptions().partialize!(usePlayerStore.getState());
  panel.unmount();
  usePlayerStore.setState(migratePersistedPlayerState(JSON.parse(JSON.stringify(stored))));
  expect(usePlayerStore.getState()).toMatchObject({ volume: 0, isMuted: true, previousVolume: volume });
  render(<ImmersiveTransport track={{ format: "", bitdepth: "" } as Track}
    queueOpen={false} queueTriggerRef={{ current: null }} onOpenQueue={vi.fn()} />);
  fireEvent.click(screen.getByLabelText("取消静音"));
  vi.advanceTimersByTime(200);
  expect((screen.getByLabelText("音量") as HTMLInputElement).valueAsNumber).toBe(volume);
  expect(sendCommand).toHaveBeenLastCalledWith("set_volume", { volume: volumeToGain(volume) });
});

it("旧静音存档不丢失可恢复的音量", () => {
  for (const saved of [{ volume: 0.12 }, { previousVolume: 0.12 }]) {
    expect(migratePersistedPlayerState({ ...saved, isMuted: true })).toMatchObject({
      volume: 0, isMuted: true, previousVolume: 0.12,
    });
  }
});

it("结束拖动后按静音键，恢复按钮点击前的实际值", () => {
  usePlayerStore.setState({ volume: 0.6, isMuted: false });
  render(<VolumeControl />);
  const slider = screen.getByLabelText("音量");
  fireEvent.pointerDown(slider, { button: 0 });
  fireEvent.change(slider, { target: { value: 0.21 } });
  fireEvent.pointerUp(slider);
  fireEvent.click(screen.getByLabelText("静音"));
  fireEvent.click(screen.getByLabelText("取消静音"));
  expect(usePlayerStore.getState().volume).toBe(0.21);
});
