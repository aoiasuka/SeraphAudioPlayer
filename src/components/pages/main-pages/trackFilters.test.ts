import { describe, expect, it } from "vitest";
import { lyricDocument } from "@/lib/lyrics/document";
import { filterAndSortTracks, groupLibrary, isStreamingTrack, libraryArtists, libraryAlbums } from "./trackFilters";
import type { Track } from "@/types/track";
import { cachedTrackOrder, patchTracks } from "./trackFilters";

function makeTrack(overrides: Partial<Track> & { id: string }): Track {
  return {
    title: overrides.id,
    artist: "Artist",
    album: "Album",
    cover: "",
    format: "FLAC",
    bitdepth: "FLAC 24-bit / 96 kHz",
    bitrate: "Unknown",
    channels: "Stereo",
    size: "1 MB",
    path: `C:/Music/${overrides.id}.flac`,
    duration: 100,
    glowColor: "#fff",
    lyrics: lyricDocument([]),
    ...overrides,
  } as Track;
}

const TRACKS: Track[] = [
  makeTrack({ id: "a", title: "夜曲", artist: "周杰伦", album: "十一月的萧邦", duration: 226 }),
  makeTrack({ id: "b", title: "First Love", artist: "宇多田ヒカル", album: "First Love", duration: 258 }),
  makeTrack({ id: "c", title: "Answer", artist: "幾田りら", album: "Sketch", duration: 190 }),
];

describe("filterAndSortTracks", () => {
  it("五万首只替换一张封面，保留其余对象与标题排序，改标题后失效", () => {
    const tracks = Array.from({ length: 50_000 }, (_, i) => makeTrack({ id: "local-" + i }));
    const ordered = filterAndSortTracks(groupLibrary(tracks).local, "", "title");
    const changed = { ...tracks[42]!, cover: "cover.jpg" };
    const next = patchTracks(tracks, [changed]);
    expect(next.filter((t, i) => t === tracks[i])).toHaveLength(49_999);
    const sorted = cachedTrackOrder(groupLibrary(next).local, "title")!;
    expect(sorted[ordered.indexOf(tracks[42]!)]).toBe(changed);
    expect(tracks[42]!.cover).toBe("");
    const edited = patchTracks(next, [{ ...changed, title: "new title" }]);
    expect(cachedTrackOrder(groupLibrary(edited).local, "title")).toBeUndefined();
  });
  it("专辑与艺术家按曲库引用复用，更新标签、导入与删除都会失效", () => {
    const original = [TRACKS[0]!, makeTrack({ id: "bilibili-ignore" })];
    const artists = libraryArtists(original);
    const albums = libraryAlbums(original);
    expect(libraryArtists(original)).toBe(artists);
    expect(libraryAlbums(original)).toBe(albums);
    expect(artists).toHaveLength(1);
    expect(albums).toHaveLength(1);
    const updated = [{ ...original[0]!, artist: "New", album: "Changed" }, TRACKS[1]!];
    expect(libraryArtists(updated).map((g) => g.name)).toContain("New");
    expect(libraryAlbums(updated).map((g) => g.title)).toContain("Changed");
    expect(libraryArtists(updated.slice(1))).toHaveLength(1);
    expect(libraryAlbums(updated.slice(1))).toHaveLength(1);
  });

  it("切页复用本地曲库分组和标题排序，曲库变更后重新分组", () => {
    const tracks = [...TRACKS, makeTrack({ id: "bilibili-video" })];
    const { local, streaming } = groupLibrary(tracks);
    expect(local).toEqual(TRACKS);
    expect(streaming.map((track) => track.id)).toEqual(["bilibili-video"]);
    const sorted = filterAndSortTracks(local, "", "title");
    expect(filterAndSortTracks(groupLibrary(tracks).local, "", "title")).toBe(sorted);
    expect(groupLibrary(tracks.slice(1)).local).toEqual(TRACKS.slice(1));
  });

  it("连续查询复用排序，替换曲目后更新排序与检索字段", () => {
    const tracks = [makeTrack({ id: "a", title: "Song 10" }), makeTrack({ id: "b", title: "Song 2" })];
    const sorted = filterAndSortTracks(tracks, "", "title");
    expect(sorted.map((track) => track.id)).toEqual(["b", "a"]);
    expect(filterAndSortTracks(tracks, "song", "title")).toEqual(sorted);
    expect(filterAndSortTracks(tracks, "", "title")).toBe(sorted);
    const updated = [{ ...tracks[0]!, title: "Song 1" }, tracks[1]!];
    expect(filterAndSortTracks(updated, "song", "title").map((track) => track.id)).toEqual(["a", "b"]);
    expect(filterAndSortTracks(updated, "10", "title")).toEqual([]);
  });

  it("相同排序键保持原队列的相对顺序", () => {
    const tracks = [makeTrack({ id: "z", title: "Same" }), makeTrack({ id: "a", title: "Same" })];
    expect(filterAndSortTracks(tracks, "Same", "title").map((track) => track.id)).toEqual(["z", "a"]);
  });
  it("空查询默认排序时原样返回（不复制数组）", () => {
    expect(filterAndSortTracks(TRACKS, "", "default")).toBe(TRACKS);
  });

  it("按标题过滤，大小写与首尾空格不敏感", () => {
    expect(filterAndSortTracks(TRACKS, "  first LOVE ", "default")).toEqual([
      TRACKS[1]!,
    ]);
  });

  it("匹配艺术家与专辑字段", () => {
    expect(filterAndSortTracks(TRACKS, "周杰伦", "default")).toHaveLength(1);
    expect(filterAndSortTracks(TRACKS, "sketch", "default")).toHaveLength(1);
  });

  it("无匹配返回空数组", () => {
    expect(filterAndSortTracks(TRACKS, "不存在的关键词", "default")).toEqual([]);
  });

  it("按时长排序且不修改入参顺序", () => {
    const before = [...TRACKS];
    const sorted = filterAndSortTracks(TRACKS, "", "duration");
    expect(sorted.map((track) => track.id)).toEqual(["c", "a", "b"]);
    expect(TRACKS).toEqual(before);
  });

  it("按标题排序使用本地化比较", () => {
    const sorted = filterAndSortTracks(TRACKS, "", "title");
    expect(sorted.map((track) => track.title)).toEqual(
      [...TRACKS.map((track) => track.title)].sort((a, b) =>
        new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare(a, b)
      )
    );
  });

  it("过滤与排序可组合", () => {
    const tracks = [
      makeTrack({ id: "x", title: "Song B", artist: "Same", duration: 30 }),
      makeTrack({ id: "y", title: "Song A", artist: "Same", duration: 20 }),
      makeTrack({ id: "z", title: "Other", artist: "Same", duration: 10 }),
    ];
    const result = filterAndSortTracks(tracks, "song", "title");
    expect(result.map((track) => track.id)).toEqual(["y", "x"]);
  });
});

describe("isStreamingTrack", () => {
  it("按 ID 前缀与来源字段判定", () => {
    expect(isStreamingTrack(makeTrack({ id: "bilibili-bv1xx411c7md-1" }))).toBe(true);
    expect(isStreamingTrack(makeTrack({ id: "x", sourceId: "BV1xx411c7mD" }))).toBe(true);
    expect(isStreamingTrack(makeTrack({ id: "y", sourceUrl: "https://www.bilibili.com/video/BV1" }))).toBe(true);
  });

  it("专辑名恰好是 Bilibili 的本地曲目不是流媒体（DEC4-03）", () => {
    expect(isStreamingTrack(makeTrack({ id: "local-1", album: "Bilibili" }))).toBe(false);
  });
});
