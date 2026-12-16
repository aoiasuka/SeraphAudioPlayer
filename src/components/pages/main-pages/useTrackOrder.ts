import { useEffect, useReducer } from "react";
import type { Track } from "@/types/track";
import { cachedTrackOrder, sortJob, trackCollator, type TrackSortKey } from "./trackFilters";

export function useTrackOrder(tracks: Track[], key: TrackSortKey) {
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  // 小列表和纯数字比较不值得启动线程。等待期间仍可在原顺序中检索和点歌。
  const background = tracks.length >= 5000 && key !== "default" && key !== "duration"
    && typeof Worker !== "undefined";
  const job = background && !cachedTrackOrder(tracks, key) ? sortJob(tracks, key) : null;
  useEffect(() => {
    if (!job) return;
    let active = true;
    let worker: Worker | undefined;
    const finish = (order?: Uint32Array) => {
      if (!active) return;
      active = false;
      worker?.terminate();
      job.order = order ?? Uint32Array.from(job.values, (_, i) => i)
        .sort((a, b) => trackCollator.compare(job.values[a]!, job.values[b]!));
      refresh();
    };
    try {
      worker = new Worker(new URL("./trackSort.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = (event: MessageEvent<Uint32Array>) => finish(event.data);
      worker.onerror = worker.onmessageerror = () => finish();
      worker.postMessage(job.values);
    } catch {
      finish();
    }
    return () => {
      active = false;
      worker?.terminate();
    };
  }, [job]);
  return job ? "default" : key;
}
