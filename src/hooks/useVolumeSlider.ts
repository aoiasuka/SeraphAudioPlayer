import { useRef, type ChangeEvent, type PointerEvent } from "react";
import { usePlayerStore } from "@/store/player";

/** 一次拖动只记起点。键盘直接归零时由 store 使用操作前的值。 */
export function useVolumeSlider() {
  const volume = usePlayerStore((s) => s.volume);
  const setVolume = usePlayerStore((s) => s.setVolume);
  const start = useRef<number>();
  const finish = () => { start.current = undefined; };
  return {
    value: volume,
    "aria-label": "音量",
    "aria-valuetext": `${Math.round(volume * 100)}%`,
    onPointerDown(event: PointerEvent<HTMLInputElement>) {
      if (event.button !== 0) return;
      start.current = volume;
      event.currentTarget.setPointerCapture?.(event.pointerId);
    },
    onPointerUp: finish,
    onPointerCancel: finish,
    onLostPointerCapture: finish,
    onBlur: finish,
    onKeyDown: finish,
    onChange(event: ChangeEvent<HTMLInputElement>) {
      setVolume(event.currentTarget.valueAsNumber, start.current);
    },
  };
}
