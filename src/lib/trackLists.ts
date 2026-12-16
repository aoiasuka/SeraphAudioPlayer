import type { Track } from "@/types/track";
import { reuseTrackIndex, trackIndexById } from "./trackIndex";
import { groupAlbums } from "@/lib/albums";
import { groupTracksByArtist } from "@/lib/artists";

/**
 * 流媒体身份只看 ID 前缀与来源字段（与后端 `deletion.rs::is_streaming_track` 同口径）。
 * 不按专辑名判定（DEC4-03）：标签里专辑写着「Bilibili」的本地文件不是流媒体曲目。
 */
export function isStreamingTrack(track: Track) {
  return Boolean(
    track.id.startsWith("bilibili-") ||
    track.sourceId?.trim().toLowerCase().startsWith("bv") ||
    track.sourceUrl?.trim().toLowerCase().includes("bilibili.com")
  );
}

export function isLocalTrack(track: Track) {
  return !isStreamingTrack(track);
}

// 页面会在切换视图时卸载。按不可变曲库缓存分组，返回时仍可命中排序缓存。
interface LibraryGroups {
  local: Track[];
  streaming: Track[];
  artists?: ReturnType<typeof groupTracksByArtist>;
  albums?: ReturnType<typeof groupAlbums>;
}

const libraryGroups = new WeakMap<Track[], LibraryGroups>();

export function libraryArtists(tracks: Track[]) {
  const groups = groupLibrary(tracks);
  return groups.artists ??= groupTracksByArtist(groups.local);
}

export function libraryAlbums(tracks: Track[]) {
  const groups = groupLibrary(tracks);
  return groups.albums ??= groupAlbums(groups.local);
}

export function groupLibrary(tracks: Track[]) {
  let groups = libraryGroups.get(tracks);
  if (!groups) {
    groups = { local: [], streaming: [] };
    for (const track of tracks) {
      (isStreamingTrack(track) ? groups.streaming : groups.local).push(track);
    }
    libraryGroups.set(tracks, groups);
  }
  return groups;
}

export type TrackSortKey = "default" | "title" | "artist" | "album" | "duration";

export const TRACK_SORT_OPTIONS: { value: TrackSortKey; label: string }[] = [
  { value: "default", label: "默认顺序" },
  { value: "title", label: "标题" },
  { value: "artist", label: "艺术家" },
  { value: "album", label: "专辑" },
  { value: "duration", label: "时长" },
];

/** 归一化查询词：去空白、转小写，便于大小写/空格不敏感匹配。 */
function normalizeQuery(query: string) {
  return query.trim().toLowerCase();
}

// 曲目与列表按 store 的不可变引用失效；旧曲库被释放后缓存也可回收。
const searchFields = new WeakMap<Track, string[]>();
const sortedLists = new WeakMap<Track[], Map<TrackSortKey, Track[]>>();
type TextKey = "title" | "artist" | "album";
interface SortJob { values: string[]; order?: Uint32Array }
const jobs = new WeakMap<Track[], Map<TextKey, SortJob>>();

export function sortJob(tracks: Track[], key: TextKey) {
  let columns = jobs.get(tracks);
  if (!columns) jobs.set(tracks, columns = new Map());
  let job = columns.get(key);
  if (!job) columns.set(key, job = { values: tracks.map(t => t[key]) });
  return job;
}

// 按 ID 原位替换。只复制受影响的数组，排序列不变时连进行中的线程也能复用。
function replaceRows(previous: Track[], changes: Map<string, Track>): Track[] {
  const indices = trackIndexById(previous);
  let next = previous;
  for (const [id, track] of changes) {
    const i = indices.get(id);
    if (i === undefined) continue;
    if (next === previous) next = previous.slice();
    next[i] = track;
  }
  if (next !== previous) reuseTrackIndex(previous, next);
  return next;
}

function patchList(previous: Track[], changes: Map<string, Track>) {
  const next = replaceRows(previous, changes);
  if (next === previous) return next;
  const unchanged = (key: Exclude<TrackSortKey, "default">) => {
    const index = trackIndexById(previous);
    for (const [id, t] of changes) {
      const i = index.get(id);
      if (i !== undefined && previous[i]![key] !== t[key]) return false;
    }
    return true;
  };
  const columns = jobs.get(previous);
  if (columns) jobs.set(next, new Map([...columns].filter(([key]) => unchanged(key))));
  sortedLists.get(previous)?.forEach((ordered, key) => {
    if (key !== "default" && unchanged(key)) cacheTrackOrder(next, key, replaceRows(ordered, changes));
  });
  return next;
}

export function patchTracks(previous: Track[], incoming: Track[]) {
  if (!incoming.length) return previous;
  const changes = new Map(incoming.map(t => [t.id, t]));
  const index = trackIndexById(previous);
  const added: Track[] = [];
  let regroup = false;
  for (const [id, t] of changes) {
    const i = index.get(id);
    if (i === undefined) added.push(t);
    else if (isStreamingTrack(previous[i]!) !== isStreamingTrack(t)) regroup = true;
  }
  if (added.length) return previous.map(t => changes.get(t.id) ?? t).concat(added);
  const next = patchList(previous, changes);
  const groups = libraryGroups.get(previous);
  if (groups && !regroup) libraryGroups.set(next, {
    local: patchList(groups.local, changes),
    streaming: patchList(groups.streaming, changes),
  });
  return next;
}
export const trackCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function cachedTrackOrder(tracks: Track[], key: TrackSortKey) {
  if (key === "default") return tracks;
  const cached = sortedLists.get(tracks)?.get(key);
  if (cached || key === "duration") return cached;
  const order = jobs.get(tracks)?.get(key)?.order;
  if (!order) return undefined;
  const ordered = Array.from(order, i => tracks[i]!);
  cacheTrackOrder(tracks, key, ordered);
  return ordered;
}

export function cacheTrackOrder(tracks: Track[], key: TrackSortKey, ordered: Track[]) {
  let cache = sortedLists.get(tracks);
  if (!cache) sortedLists.set(tracks, cache = new Map());
  cache.set(key, ordered);
  trackIndexById(ordered);
}

const orderedFields = new WeakMap<Track[], string[][]>();

function fieldsForTrack(track: Track) {
  let fields = searchFields.get(track);
  if (!fields) {
    fields = [track.title.toLowerCase(), track.artist.toLowerCase(), track.album.toLowerCase()];
    searchFields.set(track, fields);
  }
  return fields;
}

/**
 * 按搜索词过滤 + 按指定键排序。
 * - 搜索匹配标题/艺术家/专辑，大小写与首尾空格不敏感；空词不过滤。
 * - "default" 保持传入顺序（即播放队列顺序），其它键用 localeCompare
 *   （数字用数值序），保证中文/日文按本地化规则排序。
 * - 排序稳定：非默认键返回新数组，不修改入参。
 */
export function filterAndSortTracks(
  tracks: Track[],
  query: string,
  sortKey: TrackSortKey
): Track[] {
  const needle = normalizeQuery(query);
  let ordered = tracks;
  if (sortKey !== "default") {
    const existing = cachedTrackOrder(tracks, sortKey);
    if (existing) ordered = existing;
    else {
      ordered = [...tracks].sort((a, b) => sortKey === "duration"
        ? a.duration - b.duration : trackCollator.compare(a[sortKey], b[sortKey]));
      cacheTrackOrder(tracks, sortKey, ordered);
    }
  }
  if (!needle) return ordered;
  // 每种顺序只建立一次对应关系，键入搜索词时直接按下标取字段。
  let fields = orderedFields.get(ordered);
  if (!fields) {
    fields = ordered.map(fieldsForTrack);
    orderedFields.set(ordered, fields);
  }
  return ordered.filter((_, index) => fields[index]!.some((field) => field.includes(needle)));
}

/**
 * 「我喜欢」的曲目：按收藏时间倒序（最近收藏的在最前）。没有记录时间的旧收藏
 * 排在后面并保持曲库顺序。
 */
export function sortLikedTracks(
  playlist: Track[],
  liked: Record<string, boolean>,
  likedAt: Record<string, number>
): Track[] {
  return playlist
    .filter((track) => liked[track.id])
    .sort((a, b) => (likedAt[b.id] ?? 0) - (likedAt[a.id] ?? 0));
}
