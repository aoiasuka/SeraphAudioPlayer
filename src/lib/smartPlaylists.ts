import type { Track } from "@/types/track";
import { normalizePath } from "@/store/player/trackIdentity";

export const DAY = 86_400_000;

const numeric = { gte: "至少", lte: "至多", eq: "等于" };
const text = { contains: "包含", eq: "等于", excludes: "不包含" };
const presence = { no: "缺少", yes: "已有" };

export const fields = {
  liked: { label: "收藏状态", ops: { yes: "已收藏", no: "未收藏" } },
  format: { label: "格式", ops: { eq: "等于", contains: "包含" } },
  rate: { label: "采样率", ops: numeric },
  bits: { label: "位深", ops: numeric },
  artist: { label: "艺术家", ops: text },
  album: { label: "专辑", ops: text },
  folder: { label: "目录", ops: { under: "位于（含子目录）", ...text } },
  added: { label: "入库时间", ops: { within: "最近", older: "早于", unknown: "未知" } },
  played: { label: "最近播放", ops: { absent: "未播放超过", within: "最近", older: "早于", unknown: "无记录" } },
  cover: { label: "封面", ops: presence },
  words: { label: "逐字歌词", ops: presence },
};

export type Field = keyof typeof fields;
export interface Rule {
  field: Field;
  op: string;
  value: string;
}

export interface SmartPlaylist {
  id: string;
  name: string;
  mode: "all" | "any";
  rules: Rule[];
}

export const presets: SmartPlaylist[] = [
  { id: "revisit", name: "久未重听", mode: "all", rules: [
    { field: "liked", op: "yes", value: "" },
    { field: "played", op: "absent", value: "30" },
  ] },
  { id: "hires", name: "高解析度音乐", mode: "all", rules: [
    { field: "bits", op: "gte", value: "24" },
    { field: "rate", op: "gte", value: "96" },
  ] },
  { id: "new", name: "最近入库", mode: "all", rules: [
    { field: "added", op: "within", value: "30" },
  ] },
  { id: "organize", name: "待整理", mode: "any", rules: [
    { field: "cover", op: "no", value: "" },
    { field: "words", op: "no", value: "" },
  ] },
];

export function ruleUnit({ field, op }: Rule) {
  if (op === "yes" || op === "no" || op === "unknown") return null;
  if (field === "rate") return "kHz";
  if (field === "bits") return "bit";
  if (field === "added" || field === "played") return "天";
  return "";
}

export function describeRule(rule: Rule) {
  const { field, op, value } = rule;
  const { label, ops } = fields[field];
  const verb = (ops as Record<string, string>)[op];
  if (field === "liked") return verb;
  if (field === "words" || field === "cover") return verb + label;
  if (op === "absent") return "近 " + value + " 天未播放";
  if (op === "within") return "近 " + value + " 天" + (field === "added" ? "入库" : "播放过");
  if (op === "older") return label + "早于 " + value + " 天前";
  return [label, verb, value, ruleUnit(rule)].filter(Boolean).join(" ");
}

export function validRule(rule: Rule) {
  if (!rule || !Object.hasOwn(fields, rule.field) || !Object.hasOwn(fields[rule.field].ops, rule.op) ||
      typeof rule.value !== "string") return false;
  const unit = ruleUnit(rule);
  if (unit === null) return true;
  if (!unit) return !!rule.value.trim();
  const n = Number(rule.value);
  return Number.isFinite(n) && n > 0 && (unit === "kHz" || Number.isSafeInteger(n));
}

export function validList(item: SmartPlaylist) {
  return item && typeof item.id === "string" && !!item.id && typeof item.name === "string" &&
    !!item.name.trim() && (item.mode === "all" || item.mode === "any") &&
    Array.isArray(item.rules) && item.rules.length > 0 && item.rules.every(validRule);
}

function sampleRate(track: Track) {
  if (track.audioSpec?.sampleRate) return track.audioSpec.sampleRate / 1000;
  const match = (track.sampleRate || track.bitdepth).match(/([\d.]+)\s*(k?)hz/i);
  return match ? Number(match[1]) / (match[2] ? 1 : 1000) : NaN;
}

export interface RuleContext {
  liked: Record<string, boolean>;
  latest: ReadonlyMap<string, number>;
  now: number;
}

function predicate({ field, op, value }: Rule, { liked, latest, now }: RuleContext) {
  const n = Number(value);
  const needle = field === "folder" ? normalizePath(value).replace(/\/+$/, "") : value.trim().toLowerCase();
  return (track: Track) => {
    switch (field) {
      case "liked": return (liked[track.id] === true) === (op === "yes");
      case "cover": return !!track.cover.trim() === (op === "yes");
      case "words": {
        const hasWords = track.lyricsLoaded === false ? track.hasWordLyrics : track.lyrics?.sync === "word";
        return !!hasWords === (op === "yes");
      }
      case "added":
      case "played": {
        const at = field === "added" ? track.addedAt : latest.get(track.id);
        if (!at || at < 0 || !Number.isFinite(at)) return op === "unknown" || op === "absent";
        if (op === "unknown") return false;
        return op === "within" ? at >= now - n * DAY : at < now - n * DAY;
      }
      case "rate":
      case "bits": {
        const actual = field === "rate" ? sampleRate(track)
          : track.audioSpec?.bitDepth ?? Number(track.bitdepth.match(/(\d+)\s*-?\s*bit/i)?.[1]);
        if (!(actual > 0)) return false;
        return op === "gte" ? actual >= n : op === "lte" ? actual <= n : actual === n;
      }
      default: {
        const source = field === "folder" ? normalizePath(track.path).split("/").slice(0, -1).join("/")
          : track[field].trim().toLowerCase();
        if (op === "under") return source === needle || source.startsWith(needle + "/");
        if (op === "eq") return source === needle;
        return source.includes(needle) === (op === "contains");
      }
    }
  };
}

export function matchingTracks(tracks: Track[], list: SmartPlaylist, context: RuleContext) {
  if (!list.rules.length || !list.rules.every(validRule)) return [];
  const checks = list.rules.map(rule => predicate(rule, context));
  return tracks.filter(track => list.mode === "all"
    ? checks.every(test => test(track))
    : checks.some(test => test(track)));
}
