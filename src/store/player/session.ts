import { trackIndexById } from "@/lib/trackIndex";
import type { Track } from "@/types/track";
import type { PlaybackQueuePreview, PlaybackSession, PlayerStore } from "./types";

function ids(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id) => typeof id === "string" && id.length > 0) : [];
}

/** 旧存档没有会话，损坏的会话也不影响原有按 ID 续播。 */
export function readSession(value: unknown): PlaybackSession | null {
  const saved = value as Partial<PlaybackSession> | null;
  const cursor = saved?.cursor;
  if (!saved || !cursor || typeof cursor.anchorId !== "string" || !cursor.anchorId) return null;
  const scope = saved.scope;
  const seen = new Set<number>();
  const temporary: PlaybackSession["temporary"] = [];
  if (Array.isArray(saved.temporary)) {
    for (const item of saved.temporary) {
      if (!Number.isSafeInteger(item?.entryId) || item.entryId <= 0 || seen.has(item.entryId) ||
          typeof item.trackId !== "string" || !item.trackId) continue;
      seen.add(item.entryId);
      temporary.push({ entryId: item.entryId, trackId: item.trackId });
    }
  }
  const history = ids(cursor.history).slice(0, 256);
  const valid = Number.isInteger(cursor.historyCursor) && history[cursor.historyCursor] === cursor.anchorId;
  return {
    scope: scope && typeof scope.key === "string" && typeof scope.label === "string"
      ? { key: scope.key, label: scope.label, trackIds: [...new Set(ids(scope.trackIds))] } : null,
    cursor: {
      anchorId: cursor.anchorId,
      nextId: typeof cursor.nextId === "string" ? cursor.nextId : null,
      history: valid ? history : [cursor.anchorId],
      historyCursor: valid ? cursor.historyCursor : 0,
      recentTrackIds: ids(cursor.recentTrackIds).slice(0, 12),
    },
    shuffleMode: saved.shuffleMode === true,
    temporary,
    activeTemporaryId: typeof saved.activeTemporaryId === "string" ? saved.activeTemporaryId : null,
  };
}

export function matchSession(saved: PlaybackSession | null, playlist: Track[], currentId: string | null) {
  if (!saved || (saved.activeTemporaryId ?? saved.cursor.anchorId) !== currentId) return null;
  const library = trackIndexById(playlist);
  if (!library.has(saved.cursor.anchorId)) return null;
  const scope = saved.scope && { ...saved.scope, trackIds: saved.scope.trackIds.filter((id) => library.has(id)) };
  if (scope && !scope.trackIds.includes(saved.cursor.anchorId)) return null;
  return {
    ...saved, scope,
    activeTemporaryId: saved.activeTemporaryId && library.has(saved.activeTemporaryId) ? saved.activeTemporaryId : null,
    temporary: saved.temporary.filter((entry) => library.has(entry.trackId)),
  };
}

// partialize 也在每次进度事件执行。复用快照，避免反复扫描长队列、触发存储写入。
let cached: { plan: PlaybackQueuePreview; session: PlaybackSession } | undefined;
export function sessionToSave(state: PlayerStore): PlaybackSession | null {
  if (!state.rememberPlayback) return null;
  if (state.persistedSession) return state.persistedSession;
  const plan = state.playbackQueuePreview;
  if (!plan?.cursor || plan.currentTrackId !== state.playlist[state.currentTrackIndex]?.id) return null;
  if (cached?.plan === plan && cached.session.scope === state.playScope) return cached.session;
  const session = {
    scope: state.playScope,
    cursor: plan.cursor,
    shuffleMode: plan.shuffleMode,
    temporary: plan.temporary?.map(({ entryId, track }) => ({ entryId, trackId: track.id })) ?? [],
    activeTemporaryId: plan.activeTemporaryId ?? null,
  };
  cached = { plan, session };
  return session;
}
