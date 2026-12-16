import { invoke, normalizeIpcError } from "@/lib/tauri";
import { trackById, trackIndexById } from "@/lib/trackIndex";
import type { Track } from "@/types/track";
import type { QueueTrack, PlaybackQueuePreview, PlayScope, PlayerStore, PlayerStoreGet, PlayerStoreSet } from "./types";

const clientId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
let sequence = 0;
let contentSequence = 0;
let confirmedQueue: { revision: string; queue: Track[] } | null = null;
let acknowledged: { state: PlayerStore; preview: PlaybackQueuePreview } | null = null;
const revisions = new WeakMap<Track[], string>();
let lastContent: { queue: Track[]; revision: string } | null = null;
const pending = new Set<{ state: PlayerStore; sequence: number; promise: Promise<void> }>();

let scopeMemo: { playlist: Track[]; scope: PlayScope; tracks: Track[]; ids: Set<string> } | null = null;

/**
 * 实际的播放队列（PLAY6-01）：有播放范围时是范围内仍在曲库里的曲目（按范围顺序），
 * 否则是整个曲库。当前曲目不在范围内（如被删除后切到别的歌）时退回整个曲库，
 * 后端已确认的临时曲目例外，它不改变原播放范围。同一组 (playlist, scope) 返回同一个数组引用。
 */
export function playbackQueueTracks(
  state: Pick<PlayerStore, "playlist" | "playScope" | "currentTrackIndex" | "playbackQueuePreview"> &
    Partial<Pick<PlayerStore, "persistedSession">>
): Track[] {
  const { playlist, playScope } = state;
  if (!playScope) return playlist;
  if (!scopeMemo || scopeMemo.playlist !== playlist || scopeMemo.scope !== playScope) {
    const ids = new Set<string>();
    const tracks: Track[] = [];
    for (const id of playScope.trackIds) {
      const track = trackById(playlist, id);
      if (!track || ids.has(id)) continue;
      ids.add(id);
      tracks.push(track);
    }
    scopeMemo = { playlist, scope: playScope, tracks, ids };
  }
  const currentId = playlist[state.currentTrackIndex]?.id;
  const preview = state.playbackQueuePreview;
  const temporary = currentId && (state.persistedSession?.activeTemporaryId === currentId || preview?.activeTemporaryId === currentId ||
    preview?.temporary?.some((entry) => entry.track.id === currentId));
  if (scopeMemo.tracks.length === 0 || (currentId !== undefined && !temporary && !scopeMemo.ids.has(currentId))) {
    return playlist;
  }
  return scopeMemo.tracks;
}

/** 当前曲目在队列里的下标；队列就是曲库时等于 currentTrackIndex。 */
function queueIndex(state: PlayerStore, queue: Track[]) {
  if (queue === state.playlist) return state.currentTrackIndex;
  const currentId = state.playlist[state.currentTrackIndex]?.id;
  return currentId ? trackIndexById(queue).get(currentId) ?? 0 : 0;
}

function sameQueueState(a: PlayerStore, b: PlayerStore) {
  return a.playlist === b.playlist && a.playScope === b.playScope &&
    a.persistedSession === b.persistedSession &&
    a.currentTrackIndex === b.currentTrackIndex && a.manualSelection === b.manualSelection &&
    a.recentTrackIds === b.recentTrackIds && a.shuffleMode === b.shuffleMode &&
    a.loopMode === b.loopMode && a.systemResume === b.systemResume;
}

/** 重新建立桌面连接或重置 store 后，使下一次同步发送完整快照。 */
export function resetPlaybackQueueSync() {
  sequence += 1;
  confirmedQueue = null;
  acknowledged = null;
  lastContent = null;
  pending.clear();
}

export function queueTrack({ id, path, title, artist, album, cover, duration }: Track): QueueTrack {
  return { id, path, title, artist, album, cover, duration };
}

export function acceptPreview(get: PlayerStoreGet, set: PlayerStoreSet, preview: PlaybackQueuePreview) {
  if (!preview || (get().playbackQueuePreview?.version ?? 0) > (preview.version ?? 0)) return;
  // 临时曲目可以来自其他歌单，但不能把已从整个曲库删除的记录带回来。
  const { playlist } = get();
  if (preview.temporary?.some((entry) => !trackById(playlist, entry.track.id)) ||
      (preview.activeTemporaryId && !trackById(playlist, preview.activeTemporaryId))) return;
  const confirmed = preview.sleep ? { ...preview, receivedAt: Date.now() } : preview;
  set({ playbackQueuePreview: confirmed });
  return confirmed;
}

const COMPACT_QUEUE_SIZE = 256;

function sameTrack(a: Track, b: Track) {
  return a === b || (a.id === b.id && a.path === b.path && a.title === b.title &&
    a.artist === b.artist && a.album === b.album && a.cover === b.cover && a.duration === b.duration);
}

// Serde 支持按字段顺序读取结构体。这里与 Rust PlaybackQueueTrack 的声明顺序保持一致。
function compactTrack({ id, path, title, artist, album, cover, duration }: Track) {
  return [id, path, title, artist, album, cover, duration] as const;
}

function queuePatch(base: { revision: string; queue: Track[] }, queue: Track[]) {
  const indices = trackIndexById(base.queue);
  const order: number[] = [];
  const changes: ReturnType<typeof compactTrack>[] = [];
  for (const track of queue) {
    const index = indices.get(track.id);
    if (index !== undefined && sameTrack(track, base.queue[index]!)) {
      order.push(index);
    } else {
      order.push(base.queue.length + changes.length);
      changes.push(compactTrack(track));
    }
  }
  if (changes.length === queue.length) return null;
  return { baseRevision: base.revision, order, changes };
}

export function syncPlaybackQueue(get: PlayerStoreGet, set: PlayerStoreSet): Promise<void> {
  const wait = get().waitForOutput;
  if (wait) return wait().then(() => submitPlaybackQueue(get, set));
  return submitPlaybackQueue(get, set);
}

function submitPlaybackQueue(get: PlayerStoreGet, set: PlayerStoreSet): Promise<void> {
  const state = get();
  for (const request of pending) {
    if (request.sequence === sequence && sameQueueState(request.state, state)) return request.promise;
  }
  if (acknowledged && sameQueueState(acknowledged.state, state) &&
      state.playbackQueuePreview === acknowledged.preview) return Promise.resolve();

  const queue = playbackQueueTracks(state);
  let revision = revisions.get(queue);
  if (!revision) {
    // 仅歌词变化时复用原版本，避免重传元数据。
    const last = lastContent;
    revision = last && queue.length === last.queue.length &&
      queue.every((track, index) => sameTrack(track, last.queue[index]!))
      ? last.revision : `${clientId}:${++contentSequence}`;
    revisions.set(queue, revision);
  }
  lastContent = { queue, revision };
  // 一旦发出新请求，旧回执就不能证明后端仍在原状态（例如快速开→关）。
  acknowledged = null;
  const requestSequence = ++sequence;
  const plan = state.playbackQueuePreview;
  const saved = !state.restorePending && state.rememberPlayback ? state.persistedSession : null;
  const extraIds = new Set(plan?.temporary?.map((entry) => entry.track.id));
  if (plan?.activeTemporaryId) extraIds.add(plan.activeTemporaryId);
  if (saved) {
    for (const entry of saved.temporary) extraIds.add(entry.trackId);
    if (saved.activeTemporaryId) extraIds.add(saved.activeTemporaryId);
  }
  const extras = [...extraIds].flatMap((id) => {
    const track = trackById(state.playlist, id);
    return track ? [queueTrack(track)] : [];
  });
  const args = {
    // 后端的下标是队列内下标，不是曲库下标
    currentTrackIndex: queueIndex(state, queue),
    recentTrackIds: state.recentTrackIds,
    shuffleMode: state.shuffleMode,
    loopMode: state.loopMode,
    sync: {
      clientId, revision, sequence: requestSequence, resume: state.systemResume,
      scope: state.playScope?.key ?? null, selection: state.manualSelection, extras,
      ...(saved ? { restore: {
        cursor: saved.cursor, temporary: saved.temporary,
        activeTemporaryId: saved.activeTemporaryId, shuffleMode: saved.shuffleMode,
      } } : {}),
    },
  };
  const compact = queue.length >= COMPACT_QUEUE_SIZE;
  const changed = confirmedQueue?.revision !== revision;
  const patch = changed && compact && confirmedQueue ? queuePatch(confirmedQueue, queue) : null;
  const full = changed && !patch;
  const send = (snapshot: boolean) => invoke<PlaybackQueuePreview>("sync_playback_queue", {
    ...args,
    ...(snapshot ? { tracks: compact ? queue.map(compactTrack) : queue.map(queueTrack) }
      : patch ? { sync: { ...args.sync, patch } } : {}),
  });
  const request = { state, sequence: requestSequence, promise: Promise.resolve() };
  request.promise = send(full)
    .catch((error: unknown) => {
      // 后端重启/旧客户端改写队列后恢复全量；过期请求不再重试。
      if (!full && isQueueRevisionMismatch(error) && requestSequence === sequence &&
          sameQueueState(get(), state)) return send(true);
      throw error;
    })
    .then((preview) => {
      if (!preview || requestSequence !== sequence) return;
      confirmedQueue = { revision, queue };
      if (!sameQueueState(get(), state)) return;
      const confirmed = acceptPreview(get, set, preview);
      if (confirmed) {
        if (saved && get().persistedSession === saved) set({ persistedSession: null });
        acknowledged = { state: saved ? { ...state, persistedSession: null } : state, preview: confirmed };
      }
    })
    .finally(() => { pending.delete(request); });
  pending.add(request);
  return request.promise;
}

// 模式更新与 effect 共用同一在途请求/序号，避免交叉覆盖。
export const syncPlaybackModes = syncPlaybackQueue;

/**
 * 版本失配的识别（FE3-05）：后端返回结构化错误 `{ code: "queue_revision_mismatch" }`；
 * 旧形态是同名的裸字符串，一并兼容。
 */
function isQueueRevisionMismatch(error: unknown) {
  return error === "queue_revision_mismatch" || normalizeIpcError(error).code === "queue_revision_mismatch";
}
