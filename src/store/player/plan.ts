import { invoke, isTauriRuntime, normalizeIpcError } from "@/lib/tauri";
import { usePlayerStore } from "@/store/player";
import { acceptPreview, queueTrack, syncPlaybackQueue } from "./queueSync";
import type { PlaybackQueuePreview } from "./types";
import type { Track } from "@/types/track";

const get = usePlayerStore.getState;
const set = usePlayerStore.setState;
let edits = Promise.resolve();

type Edit = { action: "prepend" | "append"; tracks: Track[] } | { action: "remove"; id: number } | { action: "clear" };

// 连续点歌按点击顺序提交，显示只用 Rust 返回的队列。
export function editTemporary(edit: Edit) {
  edits = edits.then(async () => {
    if (!isTauriRuntime()) throw new Error("临时播放需要桌面端");
    await syncPlaybackQueue(get, set);
    const payload = "tracks" in edit ? { action: edit.action, tracks: edit.tracks.map(queueTrack) } : edit;
    const preview = await invoke<PlaybackQueuePreview>("edit_temporary_queue", { edit: payload });
    acceptPreview(get, set, preview);
    if ("tracks" in edit) get().showNotification(
      edit.action === "prepend" ? `已安排下一首播放 · ${edit.tracks.length} 首` : `已加入临时队列 · ${edit.tracks.length} 首`
    );
  }).catch((err) => get().showNotification(normalizeIpcError(err).message, "error"));
  return edits;
}

export async function setSleepTimer(minutes: number | null, end = false) {
  if (!isTauriRuntime()) throw new Error("睡眠定时需要桌面端");
  const preview = await invoke<PlaybackQueuePreview>("set_sleep_timer", { minutes, end });
  acceptPreview(get, set, preview);
}
