import { useEffect } from "react";
import { isTauriRuntime } from "@/lib/tauri";

export function useBrowserPlaybackClock(isPlaying: boolean, tick: () => void) {
  useEffect(() => {
    if (isTauriRuntime() || !isPlaying) return;
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [isPlaying, tick]);
}
