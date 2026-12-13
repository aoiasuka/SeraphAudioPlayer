import type { PersonalData } from "./personalData";

export type PersonalJournal =
  | { version: 1; data: PersonalData }
  | { version: 2; base: PersonalData; data: PersonalData };

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function timestamp(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// 日志会覆盖主档，不能按旧版偏好的宽松规则补齐缺失字段。
function complete(value: unknown): value is PersonalData {
  return record(value) &&
    record(value.liked) && Object.values(value.liked).every((item) => typeof item === "boolean") &&
    record(value.likedAt) && Object.values(value.likedAt).every(timestamp) &&
    Array.isArray(value.userPlaylists) && value.userPlaylists.every((item) =>
      record(item) && typeof item.id === "string" && !!item.id &&
      typeof item.name === "string" && timestamp(item.createdAt) &&
      Array.isArray(item.trackIds) && item.trackIds.every((id) => typeof id === "string")
    );
}

export function parseJournal(raw: string): PersonalJournal {
  const parsed: unknown = JSON.parse(raw);
  if (record(parsed) && complete(parsed.data)) {
    if (parsed.version === 1) return { version: 1, data: parsed.data };
    if (parsed.version === 2 && complete(parsed.base)) {
      return { version: 2, base: parsed.base, data: parsed.data };
    }
  }
  throw new Error("待保存个人数据格式无效");
}

/** 只重放本地可见数据的净变更，不能把读取失败时不可见的收藏、歌单或曲目当作删除。 */
export function rebasePersonalData(master: PersonalData, base: PersonalData, edited: PersonalData): PersonalData {
  const liked = { ...master.liked };
  const likedAt = { ...master.likedAt };
  for (const id of new Set([...Object.keys(base.liked), ...Object.keys(edited.liked)])) {
    const next = edited.liked[id];
    if (base.liked[id] === next && base.likedAt[id] === edited.likedAt[id]) continue;
    if (next === undefined) delete liked[id];
    else liked[id] = next;
    const at = edited.likedAt[id];
    if (next && at !== undefined) likedAt[id] = at;
    else delete likedAt[id];
  }

  const sameTracks = (a: string[], b: string[]) =>
    a.length === b.length && a.every((id, index) => b[index] === id);
  const before = new Map(base.userPlaylists.map((item) => [item.id, item]));
  const after = new Map(edited.userPlaylists.map((item) => [item.id, item]));
  const masterIds = new Set(master.userPlaylists.map((item) => item.id));
  const userPlaylists = master.userPlaylists.flatMap((item) => {
    const old = before.get(item.id);
    const next = after.get(item.id);
    if (!next) return old ? [] : [item];
    const renamed = old && old.name !== next.name;
    const reordered = !old || !sameTracks(old.trackIds, next.trackIds);
    if (!renamed && !reordered) return [item];
    const known = new Set([...(old?.trackIds ?? []), ...next.trackIds]);
    return [{
      ...item,
      name: renamed ? next.name : item.name,
      trackIds: reordered ? [...next.trackIds, ...item.trackIds.filter((id) => !known.has(id))] : item.trackIds,
    }];
  });
  for (const item of edited.userPlaylists) {
    if (masterIds.has(item.id)) continue;
    const old = before.get(item.id);
    if (!old || old.name !== item.name || !sameTracks(old.trackIds, item.trackIds)) userPlaylists.push(item);
  }
  return { liked, likedAt, userPlaylists };
}
