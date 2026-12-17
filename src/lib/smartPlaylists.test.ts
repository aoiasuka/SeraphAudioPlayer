import { expect, it } from "vitest";
import { emptyLyricDocument } from "./lyrics/document";
import { DAY, matchingTracks, presets, validList, type Rule } from "./smartPlaylists";
import type { Track } from "@/types/track";

const now = Date.UTC(2026, 11, 17);
const context = { now, liked: { a: true, b: true, c: true }, latest: new Map([
  ["b", now - 30 * DAY], ["c", now - 31 * DAY],
]) };
const base: Track = {
  id: "a", title: "A", artist: "Zoë", album: "Rain", format: "FLAC", path: "D:\\Music\\Live\\A.flac",
  bitdepth: "FLAC 24-bit / 96 kHz", cover: "cover.jpg", lyrics: emptyLyricDocument(), lyricsLoaded: false,
  hasWordLyrics: true, bitrate: "", channels: "", size: "", duration: 90, glowColor: "",
};
const tracks = [base,
  { ...base, id: "b", addedAt: now - 30 * DAY, hasWordLyrics: false, bitdepth: "16-bit" },
  { ...base, id: "c", addedAt: now - 31 * DAY, cover: "", sampleRate: "88.2 kHz" },
  { ...base, id: "d", addedAt: now, audioSpec: { bitDepth: 32, sampleRate: 192000, channels: null, bitrateBps: null, sizeBytes: 1 } },
];

it("四条内置规则区分无记录、30 天边界、未知入库时间与省略歌词的完整摘要", () => {
  expect(presets.map(list => matchingTracks(tracks, list, context).map(t => t.id))).toEqual([
    ["a", "c"], ["a", "d"], ["b", "d"], ["b", "c"],
  ]);
});

it("目录不匹配相同前缀的兄弟目录，格式和文字匹配忽略大小写", () => {
  const rules: Rule[] = [
    { field: "format", op: "eq", value: "flac" },
    { field: "artist", op: "contains", value: "zo" },
    { field: "album", op: "eq", value: "rain" },
    { field: "folder", op: "under", value: "d:/music/" },
    { field: "added", op: "unknown", value: "" },
    { field: "played", op: "unknown", value: "" },
  ];
  const list = { ...presets[0]!, rules };
  expect(matchingTracks([...tracks, { ...base, path: "d:/music2/A.flac" }], list, context)).toEqual([base]);
  expect(validList({ ...list, rules: [{ field: "bits", op: "gte", value: "-2" }] })).toBe(false);
  expect(validList({ ...list, rules: [{ field: "bits", op: "contains", value: "24" }] })).toBe(false);
  expect(validList({ ...list, rules: [] })).toBe(false);
});

it("优先采用原始规格，并用明确应用的歌词覆盖摘要", () => {
  const t = { ...base, audioSpec: { ...tracks[3]!.audioSpec!, bitDepth: 16 }, lyricsLoaded: true };
  expect(matchingTracks([t], presets[1]!, context)).toEqual([]);
  expect(matchingTracks([t], presets[3]!, context)).toEqual([t]);
});
