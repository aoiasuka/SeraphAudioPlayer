import { useEffect, useReducer } from "react";
import type { Track } from "@/types/track";
import { cachedTrackOrder, cacheTrackOrder, filterAndSortTracks, type TrackSortKey } from "./trackFilters";

export function useTrackOrder(tracks: Track[], key: TrackSortKey) {
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  // 小列表和纯数字比较不值得启动线程。等待期间仍可在原顺序中检索和点歌。
  const background = tracks.length >= 5000 && key !== "default" && key !== "duration"
    && typeof Worker !== "undefined";
  const pending = background && !cachedTrackOrder(tracks, key);
  useEffect(() => {
    if (!pending) return;
    let active = true;
    let worker: Worker | undefined;
    const finish = (order?: Uint32Array) => {
      if (!active) return;
      active = false;
      worker?.terminate();
      if (order) cacheTrackOrder(tracks, key, Array.from(order, i => tracks[i]!));
      else filterAndSortTracks(tracks, "", key);
      refresh();
    };
    try {
      worker = new Worker(new URL("./trackSort.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = (event: MessageEvent<Uint32Array>) => finish(event.data);
      worker.onerror = worker.onmessageerror = () => finish();
      worker.postMessage(tracks.map(track => track[key]));
    } catch {
      finish();
    }
    return () => {
      active = false;
      worker?.terminate();
    };
  }, [tracks, key, pending]);
  return pending ? "default" : key;
}
