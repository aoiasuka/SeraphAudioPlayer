import type { LyricDocument, Track } from "@/types/track";

/** 缓存最近加载的歌词。切歌只替换这个小表，曲库、排序结果和播放队列引用不变。 */
export function cacheTrackLyrics(cache: ReadonlyMap<Track, Track>, summary: Track, lyrics: LyricDocument) {
  const next = new Map(cache);
  next.delete(summary);
  next.set(summary, { ...summary, lyrics, lyricsLoaded: true });
  if (next.size > 64) next.delete(next.keys().next().value!);
  return next;
}
