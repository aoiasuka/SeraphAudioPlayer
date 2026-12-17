import { finishListen } from "../listening";
import { invoke, isTauriRuntime, normalizeIpcError } from "@/lib/tauri";
import { emptyLyricDocument } from "@/lib/lyrics/document";
import type { DeleteTracksResult, Track } from "@/types/track";
import { trackById, trackIndexById } from "@/lib/trackIndex";
import { patchTracks } from "@/lib/trackLists";
import { resetNextIndexCache } from "./playbackActions";
import { matchSession } from "./session";
import { bumpPlayEpoch, preparingTrackId } from "./playEpoch";
import { normalizePath, streamingSourceInput, trackMergeKey } from "./trackIdentity";
import type { PlaybackQueuePreview, PlayerStore, PlayerStoreGet, PlayerStoreSet } from "./types";

let libraryLoadSequence = 0;
let localImportRevision = 0;

/** `import_playlist_m3u8` 的返回值。 */
export interface M3u8ImportResult {
  name: string;
  paths: string[];
  /** 被跳过的条目总数（含 `blocked`） */
  skipped: number;
  truncated?: boolean;
  /** PL-01：因为指向网络共享或设备路径而没有去探测的条目数 */
  blocked?: number;
  /** 被拦下的网络主机名（后端已去重、封顶） */
  blockedHosts?: string[];
}

/**
 * PL-01：清单里指向网络共享 / 设备路径的条目后端不会去探测（探测本身就会向那台主机发起
 * 连接）。这里把原因和补救办法讲清楚——只说「跳过 N 条」的话，用户分不清是文件没了还是被拦了。
 * 没有被拦下的条目时返回空串。
 */
export function m3u8BlockedNote(
  imported: Pick<M3u8ImportResult, "blocked" | "blockedHosts">
): string {
  const blocked = imported.blocked ?? 0;
  if (blocked <= 0) return "";
  const hosts = (imported.blockedHosts ?? []).filter((host) => host.trim().length > 0);
  const where = hosts.length > 0 ? `（${hosts.join("、")}）` : "";
  // 补救办法按实际入口写：本地音乐只有「拖进窗口」这一个导入方式。拖进来的是用户自己选的
  // 文件，入库后这台主机就算已知，再导入同一份清单即可。
  return `${blocked} 条指向网络共享或设备路径${where}，为避免向清单指定的主机发起连接未导入；确需导入时，先把该共享上的音乐文件夹拖进窗口入库，再重新导入清单`;
}

/** 歌单导入成功提示里括号内的那段：导入数、跳过数、截断与被拦下的说明。 */
export function m3u8ImportSummary(
  importedCount: number,
  imported: Pick<M3u8ImportResult, "skipped" | "truncated" | "blocked" | "blockedHosts">
): string {
  const parts = [`${importedCount} 首`];
  const blocked = Math.max(0, imported.blocked ?? 0);
  // 被拦下的单独说明，「跳过」只报其余的（文件不存在、重复、网络流地址）
  const otherSkipped = Math.max(0, imported.skipped - blocked);
  if (otherSkipped > 0) parts.push(`跳过 ${otherSkipped} 条`);
  if (imported.truncated) parts.push("清单超长已截断");
  const blockedNote = m3u8BlockedNote(imported);
  if (blockedNote) parts.push(blockedNote);
  return parts.join("，");
}

function dedupeTracks(tracks: Track[]) {
  const byKey = new Map<string, Track>();
  const orderedKeys: string[] = [];

  for (const track of tracks) {
    const key = trackMergeKey(track);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, track);
      orderedKeys.push(key);
      continue;
    }

    const preferred =
      existing.cacheMissing && !track.cacheMissing
        ? mergeIncomingTrack(existing, track)
        : mergeIncomingTrack(track, existing);
    byKey.set(key, preferred);
  }

  return orderedKeys.map((key) => byKey.get(key)).filter((track): track is Track => !!track);
}

function dedupeTracksWithLiked(
  tracks: Track[],
  liked: Record<string, boolean>,
  likedAt: Record<string, number>
) {
  // L-14: 一次迭代里同时算 dedupe + liked carry-over，避免对大曲库重复遍历。
  const byKey = new Map<string, Track>();
  const orderedKeys: string[] = [];
  const likedByKey = new Set<string>();
  const likedAtByKey = new Map<string, number>();

  for (const track of tracks) {
    const key = trackMergeKey(track);
    if (liked[track.id]) {
      likedByKey.add(key);
      const at = likedAt[track.id] ?? 0;
      if (at > (likedAtByKey.get(key) ?? 0)) likedAtByKey.set(key, at);
    }

    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, track);
      orderedKeys.push(key);
      continue;
    }

    const preferred =
      existing.cacheMissing && !track.cacheMissing
        ? mergeIncomingTrack(existing, track)
        : mergeIncomingTrack(track, existing);
    byKey.set(key, preferred);
  }

  const playlist = orderedKeys
    .map((key) => byKey.get(key))
    .filter((track): track is Track => !!track);

  // 审2-R11：在原 liked 基础上做 id 迁移/合并，而不是只保留在场曲目——
  // 曲库分批加载/合并时不在当前 playlist 的收藏（如后端尚未返回的流媒体曲目）不再被丢弃。
  let nextLiked = liked;
  let nextLikedAt = likedAt;
  for (const track of playlist) {
    // 重复曲目合并后，存活条目按 mergeKey 继承 liked（保持既有语义）
    const key = trackMergeKey(track);
    if (liked[track.id] || likedByKey.has(key)) {
      if (!nextLiked[track.id]) {
        if (nextLiked === liked) nextLiked = { ...liked };
        nextLiked[track.id] = true;
      }
      // 收藏时间一并继承：取合并前各条目里最近的一次
      const at = Math.max(likedAt[track.id] ?? 0, likedAtByKey.get(key) ?? 0);
      if (at > 0 && nextLikedAt[track.id] !== at) {
        if (nextLikedAt === likedAt) nextLikedAt = { ...likedAt };
        nextLikedAt[track.id] = at;
      }
    }
  }

  return { playlist, liked: nextLiked, likedAt: nextLikedAt };
}

/** 优先采用后端确认的 ID。旧记录缺少对应 ID 时才按路径或流媒体来源兼容。 */
export function mergeTracksByPathWithStats(existing: Track[], incoming: Track[]) {
  const remaining = new Map(incoming.map((track) => [track.id, track]));
  const existingIds = trackIndexById(existing);
  if (existingIds.size === existing.length && [...remaining.keys()].every(id => id.startsWith("local-") && existingIds.has(id))) {
    const changes = [...remaining.values()].map(t => mergeIncomingTrack(existing[existingIds.get(t.id)!]!, t));
    return { playlist: patchTracks(existing, changes), addedCount: 0, updatedCount: changes.length };
  }
  const fallback = new Map<string, Track>();
  for (const track of remaining.values()) {
    if (!existingIds.has(track.id)) fallback.set(trackMergeKey(track), track);
  }

  let updatedCount = 0;
  const playlist: Track[] = [];
  for (const [index, track] of existing.entries()) {
    // 旧前端可能把改名前后两个路径都留下，原位保留第一条并使用后端最新路径。
    if (existingIds.get(track.id) !== index) continue;
    const updated = remaining.get(track.id) ?? fallback.get(trackMergeKey(track));
    if (!updated || !remaining.delete(updated.id)) {
      playlist.push(track);
      continue;
    }
    updatedCount += 1;
    playlist.push(mergeIncomingTrack(track, updated));
  }
  return {
    playlist: dedupeTracks([...playlist, ...remaining.values()]),
    addedCount: remaining.size,
    updatedCount,
  };
}

export function mergeIncomingTrack(existing: Track, incoming: Track) {
  const incomingLyrics = incoming.lyrics ?? emptyLyricDocument();
  const existingLyrics = existing.lyrics ?? emptyLyricDocument();
  const merged = {
    ...incoming,
    sourceUrl: incoming.sourceUrl ?? existing.sourceUrl,
    sourceId: incoming.sourceId ?? existing.sourceId,
    cacheMissing: incoming.cacheMissing ?? false,
  };
  // 修复或重新导入移动文件后，按新摘要重新获取歌词（包括新路径的同名歌词）。
  if (incoming.lyricsLoaded !== false && existing.path === incoming.path && incomingLyrics.lines.length === 0 && existingLyrics.lines.length > 0) {
    return { ...merged, lyrics: existingLyrics, lyricsLoaded: true };
  }
  return { ...merged, lyrics: incomingLyrics };
}

/** 用户歌单对应的播放范围标识。 */
export function playlistScopeKey(playlistId: string) {
  return `playlist:${playlistId}`;
}

/**
 * PLAY6-01：正在播放的歌单被增删或调整顺序后，播放范围跟着换成新的顺序，
 * 「下一首」随即按新顺序走。范围不是这个歌单时不动。
 */
function followPlaylistScope(set: PlayerStoreSet, playlistId: string) {
  set((state) => {
    const scope = state.playScope;
    if (!scope || scope.key !== playlistScopeKey(playlistId)) return {};
    const playlist = state.userPlaylists.find((item) => item.id === playlistId);
    if (!playlist || playlist.trackIds === scope.trackIds) return {};
    return { playScope: { ...scope, trackIds: playlist.trackIds } };
  });
}

export function createLibraryActions(
  set: PlayerStoreSet,
  get: PlayerStoreGet
): Pick<PlayerStore, "createUserPlaylist" | "renameUserPlaylist" | "deleteUserPlaylist" | "addTrackToUserPlaylist" | "addTracksToUserPlaylist" | "removeTrackFromUserPlaylist" | "moveTrackInUserPlaylist" | "importPlaylistFromM3u8" | "exportUserPlaylistToM3u8" | "deleteTrack" | "deleteTracks" | "loadBackendLibrary" | "importLocalTracks" | "fetchOnlineCoverForCurrentTrack" | "markTracksCacheMissingByPaths" | "normalizeLibrary"> {
  return {
  createUserPlaylist: (name) => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      get().showNotification("请输入歌单名称");
      return null;
    }

    const createdAt = Date.now();
    const id = `playlist-${createdAt}-${Math.random()
      .toString(36)
      .slice(2, 8)}`;
    set((state) => ({
      userPlaylists: [
        ...state.userPlaylists,
        {
          id,
          name: trimmedName,
          trackIds: [],
          createdAt,
        },
      ],
    }));
    get().showNotification(`已创建歌单：${trimmedName}`);
    return id;
  },

  renameUserPlaylist: (playlistId, name) => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      get().showNotification("请输入歌单名称");
      return;
    }
    const playlist = get().userPlaylists.find((item) => item.id === playlistId);
    if (!playlist || playlist.name === trimmedName) return;

    set((state) => ({
      userPlaylists: state.userPlaylists.map((item) =>
        item.id === playlistId ? { ...item, name: trimmedName } : item
      ),
    }));
    get().showNotification(`已重命名歌单：${trimmedName}`);
  },

  deleteUserPlaylist: (playlistId) => {
    const playlist = get().userPlaylists.find((item) => item.id === playlistId);
    if (!playlist) return;

    set((state) => ({
      userPlaylists: state.userPlaylists.filter((item) => item.id !== playlistId),
    }));
    get().showNotification(`已删除歌单：${playlist.name}`);
  },

  addTrackToUserPlaylist: (playlistId, trackId) => {
    const playlist = get().userPlaylists.find((item) => item.id === playlistId);
    const track = get().playlist.find((item) => item.id === trackId);
    if (!playlist || !track) return;
    if (playlist.trackIds.includes(trackId)) {
      get().showNotification(`已在歌单「${playlist.name}」中`);
      return;
    }

    set((state) => ({
      userPlaylists: state.userPlaylists.map((item) =>
        item.id === playlistId
          ? { ...item, trackIds: [...item.trackIds, trackId] }
          : item
      ),
    }));
    followPlaylistScope(set, playlistId);
    get().showNotification(`已加入歌单：${playlist.name}`);
  },

  addTracksToUserPlaylist: (playlistId, trackIds, options) => {
    const state = get();
    const playlist = state.userPlaylists.find((item) => item.id === playlistId);
    if (!playlist) return 0;
    // 整组加入（专辑、艺术家、新建歌单）一次算完再写一次 store：逐首调用
    // addTrackToUserPlaylist 是 N 次线性查找 + N 次 set + N 条通知。
    const libraryIndex = trackIndexById(state.playlist);
    const present = new Set(playlist.trackIds);
    const added: string[] = [];
    for (const id of trackIds) {
      if (present.has(id) || !libraryIndex.has(id)) continue;
      present.add(id);
      added.push(id);
    }
    if (added.length === 0) {
      if (!options?.silent) state.showNotification(`所选曲目已在歌单「${playlist.name}」中`);
      return 0;
    }

    set((current) => ({
      userPlaylists: current.userPlaylists.map((item) =>
        item.id === playlistId
          ? { ...item, trackIds: [...item.trackIds, ...added] }
          : item
      ),
    }));
    followPlaylistScope(set, playlistId);
    if (!options?.silent) {
      get().showNotification(`已把 ${added.length} 首加入歌单：${playlist.name}`);
    }
    return added.length;
  },

  removeTrackFromUserPlaylist: (playlistId, trackId) => {
    set((state) => ({
      userPlaylists: state.userPlaylists.map((item) =>
        item.id === playlistId
          ? { ...item, trackIds: item.trackIds.filter((id) => id !== trackId) }
          : item
      ),
    }));
    followPlaylistScope(set, playlistId);
  },

  moveTrackInUserPlaylist: (playlistId, trackId, direction) => {
    set((state) => ({
      userPlaylists: state.userPlaylists.map((item) => {
        if (item.id !== playlistId) return item;
        const index = item.trackIds.indexOf(trackId);
        const target = direction === "up" ? index - 1 : index + 1;
        if (index < 0 || target < 0 || target >= item.trackIds.length) {
          return item;
        }
        const trackIds = [...item.trackIds];
        [trackIds[index], trackIds[target]] = [trackIds[target]!, trackIds[index]!];
        return { ...item, trackIds };
      }),
    }));
    followPlaylistScope(set, playlistId);
  },

  importPlaylistFromM3u8: async () => {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const selected = await open({
        multiple: false,
        filters: [{ name: "播放列表", extensions: ["m3u8", "m3u"] }],
      });
      if (typeof selected !== "string" || !selected) return;

      const imported = await invoke<M3u8ImportResult>("import_playlist_m3u8", { path: selected });

      if (imported.paths.length === 0) {
        const blockedNote = m3u8BlockedNote(imported);
        // 一首都没导入而原因是网络路径被拦下时，要把原因说出来，否则用户只会觉得清单是坏的
        get().showNotification(
          blockedNote
            ? `清单中没有可导入的音频文件：${blockedNote}`
            : "清单中没有可用的本地音频文件",
          blockedNote ? "error" : "info"
        );
        return;
      }

      // 先入库（内部有去重合并），再按物理路径映射回曲目 id 建歌单；
      // keepView 留在歌单页，不被 importLocalTracks 甩到本地音乐页（M-7）
      await get().importLocalTracks(imported.paths, { keepView: true });
      const idByPath = new Map(
        get().playlist.map((track) => [normalizePath(track.path), track.id])
      );
      const trackIds = imported.paths
        .map((path) => idByPath.get(normalizePath(path)))
        .filter((id): id is string => !!id);

      if (trackIds.length === 0) {
        get().showNotification("清单曲目导入失败", "error");
        return;
      }

      const names = new Set(get().userPlaylists.map((item) => item.name));
      const baseName = imported.name.trim() || "导入歌单";
      let name = baseName;
      let suffix = 2;
      while (names.has(name)) {
        name = `${baseName} ${suffix}`;
        suffix += 1;
      }

      const createdAt = Date.now();
      set((state) => ({
        userPlaylists: [
          ...state.userPlaylists,
          {
            id: `playlist-${createdAt}-${Math.random().toString(36).slice(2, 8)}`,
            name,
            trackIds,
            createdAt,
          },
        ],
      }));
      get().showNotification(
        `已导入歌单「${name}」（${m3u8ImportSummary(trackIds.length, imported)}）`
      );
    } catch (err) {

      console.warn("import_playlist_m3u8 failed", err);
      get().showNotification(`导入歌单失败: ${normalizeIpcError(err).message}`, "error");
    }
  },

  exportUserPlaylistToM3u8: async (playlistId) => {
    const userPlaylist = get().userPlaylists.find((item) => item.id === playlistId);
    if (!userPlaylist) return;
    const trackById = new Map(get().playlist.map((track) => [track.id, track]));
    const entries = userPlaylist.trackIds
      .map((id) => trackById.get(id))
      .filter((track): track is Track => !!track)
      .map((track) => ({
        title: track.title,
        artist: track.artist,
        duration: track.duration,
        path: track.path,
      }));
    if (entries.length === 0) {
      get().showNotification("歌单没有可导出的曲目");
      return;
    }

    try {
      const { save } = await import("@tauri-apps/plugin-dialog");
      const target = await save({
        defaultPath: `${userPlaylist.name}.m3u8`,
        filters: [{ name: "播放列表", extensions: ["m3u8"] }],
      });
      if (!target) return;

      await invoke("export_playlist_m3u8", { path: target, entries });
      get().showNotification(`已导出歌单：${userPlaylist.name}`);
    } catch (err) {

      console.warn("export_playlist_m3u8 failed", err);
      get().showNotification(`导出歌单失败: ${normalizeIpcError(err).message}`, "error");
    }
  },

  deleteTrack: async (trackId) => {
    await get().deleteTracks([trackId]);
  },

  deleteTracks: async (trackIds) => {
    const requested = new Set(trackIds);
    const tracks = get().playlist.filter((track) => requested.has(track.id));
    const empty: DeleteTracksResult = { deletedIds: [], deletedFiles: 0, failures: [] };
    if (tracks.length === 0) return empty;
    const ids = tracks.map((track) => track.id);
    // 删除意图立即取消挂起的重缓存播放和此前的曲库读取。
    libraryLoadSequence += 1;
    const currentId = get().currentTrack()?.id;
    const preparing = preparingTrackId();
    if ((currentId && requested.has(currentId)) || (preparing && requested.has(preparing))) bumpPlayEpoch();

    try {
      // Windows 音频解码器会占用文件，收到停止回执后才能执行物理删除。
      if (currentId && requested.has(currentId)) {
        await invoke("stop");
        if (get().currentTrack()?.id === currentId) {
          if (!isTauriRuntime()) finishListen(currentId);
          set({ isPlaying: false, currentTime: 0 });
        }
      }
      const response = await invoke<DeleteTracksResult & { queuePreview?: PlaybackQueuePreview }>("delete_tracks", { trackIds: ids });
      let result: DeleteTracksResult = response;
      // 仅浏览器演示允许无 IPC 回执；桌面端绝不将无效响应视为删除成功。
      if (!result && !isTauriRuntime()) result = { ...empty, deletedIds: ids };
      if (!result || !Array.isArray(result.deletedIds) || !Array.isArray(result.failures)) {
        throw new Error("未收到有效的删除结果，请重试");
      }
      const deleted = new Set(result.deletedIds.filter((id) => requested.has(id)));
      libraryLoadSequence += 1;

      const latestId = get().currentTrack()?.id;
      if (latestId && deleted.has(latestId)) {
        bumpPlayEpoch();
        // 等待期间用户/系统可能切到另一首待删曲目，只停止仍在删除集合中的播放。
        if (latestId !== currentId || get().isPlaying) {
          await invoke("stop").catch((err) => {
            console.warn("删除后停止播放失败", err);
          });
        }
      }
      if (deleted.size > 0) resetNextIndexCache();

      set((state) => {
        if (deleted.size === 0) return {};
        const previousId = state.playlist[state.currentTrackIndex]?.id;
        const deletingCurrent = !!previousId && deleted.has(previousId);
        const playlist = state.playlist.filter((item) => !deleted.has(item.id));
        const liked = { ...state.liked };
        const likedAt = { ...state.likedAt };
        for (const id of deleted) {
          delete liked[id];
          delete likedAt[id];
        }
        const survivingBefore = state.playlist.slice(0, state.currentTrackIndex)
          .filter((item) => !deleted.has(item.id)).length;
        const oldPlan = state.playbackQueuePreview;
        const confirmed = response?.queuePreview;
        const plan = confirmed && (confirmed.version ?? 0) >= (oldPlan?.version ?? 0)
          ? { ...confirmed, receivedAt: Date.now() } : oldPlan;
        const playbackQueuePreview = plan && {
          ...plan,
          temporary: plan.temporary?.filter((entry) => !deleted.has(entry.track.id)),
          activeTemporaryId: plan.activeTemporaryId && deleted.has(plan.activeTemporaryId) ? null : plan.activeTemporaryId,
          currentTrackId: plan.currentTrackId && deleted.has(plan.currentTrackId) ? null : plan.currentTrackId,
          nextTrackId: plan.nextTrackId && deleted.has(plan.nextTrackId) ? null : plan.nextTrackId,
        };
        const anchor = playbackQueuePreview?.currentTrackId;
        const restored = anchor ? trackIndexById(playlist).get(anchor) : undefined;
        const currentTrackIndex = deletingCurrent
          ? restored ?? Math.max(0, Math.min(survivingBefore, playlist.length - 1))
          : Math.max(0, playlist.findIndex((item) => item.id === previousId));

        return {
          playlist,
          playbackQueuePreview,
          currentTrackIndex,
          currentTime: deletingCurrent ? 0 : state.currentTime,
          isPlaying: deletingCurrent ? false : state.isPlaying,
          persistedCurrentTrackId: playlist[currentTrackIndex]?.id ?? null,
          persistedCurrentTime: 0,
          systemResume: deletingCurrent ? null : state.systemResume,
          recentTrackIds: state.recentTrackIds.filter((id) => !deleted.has(id)),
          liked,
          likedAt,
          userPlaylists: state.userPlaylists.map((playlist) => ({
            ...playlist,
            trackIds: playlist.trackIds.filter((id) => !deleted.has(id)),
          })),
        };
      });

      const summary = tracks.length === 1 && deleted.size === 1
        ? `已从曲库移除：${tracks[0]!.title}`
        : `已删除 ${deleted.size} 首曲目`;
      get().showNotification(
        `${summary}${result.deletedFiles > 0 ? `，清理 ${result.deletedFiles} 个缓存音频文件` : ""}` +
        (result.failures.length > 0 ? `；${result.failures.length} 首未删除，请查看失败原因` : "")
      );
      return result;
    } catch (err) {
      libraryLoadSequence += 1;
      const message = normalizeIpcError(err).message;
      console.warn("Tauri command failed: delete_tracks", err);
      get().showNotification(`删除失败：${message}`, "error");
      return { ...empty, failures: tracks.map((track) => ({ id: track.id, title: track.title, message })) };
    }
  },

  fetchOnlineCoverForCurrentTrack: async () => {
    const track = get().currentTrack();
    if (!track) return false;
    if (track.cover) return true;

    try {
      const cover = await invoke<string>("fetch_online_cover", {
        trackId: track.id,
        title: track.title,
        artist: track.artist,
      });
      set((state) => {
        const current = trackById(state.playlist, track.id);
        return current ? { playlist: patchTracks(state.playlist, [{ ...current, cover }]) } : {};
      });
      get().showNotification("封面匹配成功");
      return true;
    } catch (err) {
      const { code, message } = normalizeIpcError(err);

      console.warn("Tauri command failed: fetch_online_cover", err);
      get().showNotification(
        code === "not_found" ? "未找到匹配的在线封面" : `封面匹配失败: ${message}`
      );
      return false;
    }
  },

  loadBackendLibrary: async (ids) => {
    if (ids) {
      if (!ids.length) return;
      const sequence = libraryLoadSequence;
      const revision = localImportRevision;
      try {
        const rows = await invoke<Track[]>("get_library_updates", { ids });
        if (sequence !== libraryLoadSequence || revision !== localImportRevision) {
          return get().loadBackendLibrary(ids);
        }
        const updates = rows.map(t => ({ ...t, lyrics: emptyLyricDocument(), lyricsLoaded: false }));
        set(state => ({ playlist: patchTracks(state.playlist, updates) }));
      } catch (error) {
        get().showNotification(`曲库更新失败：${normalizeIpcError(error).message}`, "error");
      }
      return;
    }
    const request = ++libraryLoadSequence;
    const revision = localImportRevision;
    try {
      const response = await invoke<Track[]>("get_playlist", { includeLyrics: false });
      if (request !== libraryLoadSequence) return;
      // 启动加载期间有本地导入时，重新取完整摘要，避免旧路径回滚或漏掉其余曲目。
      if (revision !== localImportRevision) return get().loadBackendLibrary();
      const cached = Array.isArray(response)
        ? response.map((track) => ({
            ...track,
            lyrics: track.lyrics ?? emptyLyricDocument(),
            lyricsLoaded: (track.lyrics?.lines.length ?? 0) > 0,
          }))
        : response;
      if (!Array.isArray(cached)) return;
      if (cached.length === 0) {
        if (get().restorePending) {
          set({ restorePending: false, persistedSession: null, persistedCurrentTrackId: null, persistedCurrentTime: 0 });
        }
        return;
      }

      set((state) => {
        const restoring = state.restorePending && state.rememberPlayback && !state.isPlaying;
        // 列表被清空后重读也需要按原 ID 重定位，但只在首次恢复时使用旧进度。
        const currentId = state.playlist[state.currentTrackIndex]?.id;
        const merged = dedupeTracksWithLiked(
          mergeTracksByPathWithStats(state.playlist, cached).playlist,
          state.liked,
          state.likedAt
        );
        const session = restoring ? matchSession(state.persistedSession, merged.playlist, state.persistedCurrentTrackId) : null;
        const prevId = restoring && state.persistedCurrentTrackId
          ? session?.activeTemporaryId ?? session?.cursor.anchorId ?? state.persistedCurrentTrackId
          : currentId ?? state.persistedCurrentTrackId;
        // M-8：合并/去重会改变顺序与长度，按曲目 id 重定位当前曲目，
        // 否则 currentTrackIndex 可能指向别的歌，甚至越界返回 null。
        const remapped = prevId
          ? merged.playlist.findIndex((track) => track.id === prevId)
          : -1;
        // 启动恢复播放进度：仅在未开播、进度仍为 0 的水合场景下应用持久化
        // 位置（钳制到曲目时长内）；曲目已不存在则清零，避免下次误恢复。
        // v0.4.2：记忆播放关闭时不恢复位置。
        const restoredTrack = remapped >= 0 ? merged.playlist[remapped] ?? null : null;
        const shouldRestoreTime =
          restoring &&
          state.persistedCurrentTime > 0 &&
          state.persistedCurrentTrackId === restoredTrack?.id &&
          state.currentTime === 0 &&
          restoredTrack !== null;
        const restoredTime = shouldRestoreTime
          ? Math.min(
              Math.max(0, state.persistedCurrentTime),
              restoredTrack.duration > 0
                ? Math.max(0, restoredTrack.duration - 1)
                : Number.MAX_SAFE_INTEGER
            )
          : null;
        return {
          ...merged,
          restorePending: false,
          ...(state.restorePending ? { persistedSession: session, playScope: session?.scope ?? null } : {}),
          currentTrackIndex: remapped >= 0 ? remapped : 0,
          persistedCurrentTrackId:
            (remapped >= 0 ? prevId : merged.playlist[0]?.id) ?? null,
          persistedCurrentTime: 0,
          ...(restoredTime !== null && restoredTrack
            ? { currentTime: restoredTime, systemResume: { trackId: restoredTrack.id, seconds: restoredTime } }
            : remapped < 0
              ? { currentTime: 0, systemResume: null }
              : {}),
        };
      });
    } catch (err) {

      console.warn("Tauri command failed: get_playlist", err);
      get().showNotification(`曲库读取失败：${normalizeIpcError(err).message}`, "error");
    }
  },

  importLocalTracks: async (paths, options) => {
    const cleanPaths = paths.filter(Boolean);
    if (cleanPaths.length === 0) return;

    try {
      const imported = await invoke<Track[]>("import_tracks", { paths: cleanPaths });
      const valid = imported.filter((track) => track.id && track.path.trim());
      if (valid.length === 0) {
        get().showNotification("没有可添加的新音频文件");
        return;
      }

      localImportRevision += 1;
      const state = get();
      const previousId = state.currentTrack()?.id;
      const { playlist, addedCount, updatedCount } = mergeTracksByPathWithStats(state.playlist, valid);
      set({
        playlist,
        currentTrackIndex: previousId ? trackIndexById(playlist).get(previousId) ?? 0 : 0,
        // M3U8 建歌单等调用方传 keepView 留在当前页。
        ...(options?.keepView ? {} : { activeView: "local" as const }),
      });

      if (updatedCount === 0 && addedCount === 0) {
        get().showNotification("没有可添加的新音频文件");
        return;
      }

      if (addedCount > 0 && updatedCount > 0) {
        get().showNotification(`已添加 ${addedCount} 首，更新 ${updatedCount} 首本地音乐`);
      } else if (addedCount > 0) {
        get().showNotification(`已添加 ${addedCount} 首本地音乐`);
      } else {
        get().showNotification(`已更新 ${updatedCount} 首本地音乐`);
      }
    } catch (err) {

      console.warn("Tauri command failed: import_tracks", err);
      get().showNotification(`导入本地音乐失败：${normalizeIpcError(err).message}`, "error");
    }
  },

  markTracksCacheMissingByPaths: (paths) => {
    const removed = new Set(paths.map(normalizePath).filter(Boolean));
    if (removed.size === 0) return;
    set((state) => {
      const playlist = state.playlist.map((track) =>
        removed.has(normalizePath(track.path)) && streamingSourceInput(track)
          ? { ...track, cacheMissing: true, size: "0 MB" }
          : track
      );
      return {
        playlist,
        currentTrackIndex: Math.min(state.currentTrackIndex, Math.max(playlist.length - 1, 0)),
      };
    });
  },

  normalizeLibrary: () => {
    set((state) => {
      // 发现1：启动水合时 playlist 为空，保持持久化的索引 / 曲目 id 不动，
      // 等 loadBackendLibrary 按 id 重映射。
      if (state.playlist.length === 0) return {};

      // 发现9：与 loadBackendLibrary (M-8) 一致，去重后按曲目 id 重映射索引，
      // 避免去重移除靠前的重复项后 currentTrackIndex 指向别的歌。
      const prevId = state.playlist[state.currentTrackIndex]?.id;
      const deduped = dedupeTracksWithLiked(state.playlist, state.liked, state.likedAt);
      const remapped = prevId
        ? deduped.playlist.findIndex((track) => track.id === prevId)
        : -1;
      return {
        ...deduped,
        currentTrackIndex:
          remapped >= 0
            ? remapped
            : Math.min(
                state.currentTrackIndex,
                Math.max(deduped.playlist.length - 1, 0)
              ),
      };
    });
  },
  };
}
