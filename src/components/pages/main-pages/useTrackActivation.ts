import { useRef, type MouseEvent } from "react";
import { usePlayerStore } from "@/store/player";
import type { PlayScope } from "@/store/player/types";

/** 单击立即响应。双击的第二次 click 不重复选曲，dblclick 只补足尚未执行的起播。 */
export function useTrackActivation(scope?: PlayScope) {
  const loadTrack = usePlayerStore((s) => s.loadTrack);
  const first = useRef<{ index: number; playing: boolean }>();
  function select(event: MouseEvent, index: number) {
    if (index < 0 || event.detail > 1) return;
    first.current = { index, playing: usePlayerStore.getState().isPlaying };
    loadTrack(index, { scope });
  }
  function play(event: MouseEvent, index: number) {
    if (index < 0) return;
    const button = (event.target as Element).closest("button");
    if (button) {
      if (!button.hasAttribute("data-track-title")) return;
      if (event.detail >= 2 && first.current?.index === index) {
        const state = usePlayerStore.getState();
        if (first.current.playing || state.isPlaying) return;
        if (state.currentTrackIndex === index && state.playScope === scope) {
          state.togglePlayback();
          return;
        }
      }
    }
    loadTrack(index, { forcePlay: true, scope });
  }
  return { select, play };
}
