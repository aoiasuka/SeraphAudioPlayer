import type { PersistStorage, StorageValue } from "zustand/middleware";
import { invoke, isTauriRuntime } from "@/lib/tauri";
import { sanitizeLiked, sanitizeLikedAt, sanitizeUserPlaylists, type PersonalData } from "./personalData";
import { parseJournal, rebasePersonalData, type PersonalJournal } from "./personalJournal";
import type { PersistedPlayerState } from "./types";

type Snapshot = StorageValue<PersistedPlayerState>;
const empty: PersonalData = { liked: {}, likedAt: {}, userPlaylists: [] };
function personal(state: Partial<PersonalData>): PersonalData {
  return {
    liked: sanitizeLiked(state.liked),
    likedAt: sanitizeLikedAt(state.likedAt),
    userPlaylists: sanitizeUserPlaylists(state.userPlaylists),
  };
}

export function withBackendPersonalData(
  local: PersistStorage<PersistedPlayerState>,
  onFailure: (problem?: "journal-invalid" | "read-failed") => void,
): PersistStorage<PersistedPlayerState> {
  let loading: Promise<Snapshot | null> | undefined;
  let mode: "initial" | "offline" | "ready" = "initial";
  let offlineBase: PersonalData | undefined;
  let localPersonal = empty;
  let previous: PersonalData | undefined;
  let lastScheduled = "";
  let revision = 0;
  let writes = Promise.resolve();
  const journalKey = (name: string) => `${name}.personal-pending`;
  let damaged: string | null = null;

  async function restore(name: string) {
    await writes;
    const legacy = await local.getItem(name);
    localPersonal = personal(legacy?.state ?? {});
    let pending: PersonalJournal | undefined;
    let data = localPersonal;
    let loaded = false;
    damaged = null;
    offlineBase = undefined;
    try {
      const raw = window.localStorage.getItem(journalKey(name));
      if (raw !== null) {
        try {
          pending = parseJournal(raw);
          data = pending.data;
        } catch (error) {
          damaged = raw;
          console.warn("个人数据日志损坏，保留原文", error);
          onFailure("journal-invalid");
        }
      }
      const master = await invoke<PersonalData | null>("load_personal_data");
      if (pending?.version === 2) {
        data = rebasePersonalData(master ?? localPersonal, pending.base, pending.data);
      } else {
        data = pending?.data ?? master ?? localPersonal;
      }
      loaded = true;
      if (pending || !master) {
        await invoke("save_personal_data", { data });
        if (pending) window.localStorage.removeItem(journalKey(name));
      }
      mode = "ready";
      localPersonal = empty;
    } catch (error) {
      // 读取成功而迁移/重放失败时，仍展示合并后的完整数据，保留旧档和日志。
      // 只有读不到主档且手上没有完整快照时，才需要记录差异基线。
      mode = loaded ? "ready" : "offline";
      if (!loaded && pending?.version !== 1) offlineBase = pending?.base ?? localPersonal;
      console.warn("个人数据恢复失败，保留原存档", error);
      onFailure(loaded ? undefined : "read-failed");
    }
    previous = data;
    lastScheduled = JSON.stringify(data);
    return { ...legacy, state: { ...legacy?.state, ...data } as PersistedPlayerState };
  }

  return {
    getItem(name) {
      if (!isTauriRuntime()) return local.getItem(name);
      // StrictMode 重复挂载共用同一次迁移。
      loading ??= restore(name).finally(() => { loading = undefined; });
      return loading;
    },
    setItem(name, value) {
      if (!isTauriRuntime()) return local.setItem(name, value);
      if (loading) return;
      if (mode === "initial") return local.setItem(name, value);
      const { liked, likedAt, userPlaylists } = value.state;
      local.setItem(name, { ...value, state: { ...value.state, ...localPersonal } });
      if (previous?.liked === liked && previous.likedAt === likedAt &&
          previous.userPlaylists === userPlaylists) return;
      previous = { liked, likedAt, userPlaylists };
      const data = personal(previous);
      const serialized = JSON.stringify(data);
      if (serialized === lastScheduled) return;
      lastScheduled = serialized;
      const ticket = ++revision;
      try {
        const key = journalKey(name);
        if (damaged !== null) {
          window.localStorage.setItem(`${key}.corrupt`, damaged);
          damaged = null;
        }
        const journal: PersonalJournal = offlineBase
          ? { version: 2, base: offlineBase, data }
          : { version: 1, data };
        window.localStorage.setItem(key, JSON.stringify(journal));
      } catch (error) {
        console.warn("个人数据待提交日志写入失败", error);
        onFailure();
      }
      if (mode !== "ready") return;
      writes = writes.then(async () => {
        await invoke("save_personal_data", { data });
        if (ticket === revision && damaged === null) window.localStorage.removeItem(journalKey(name));
      }).catch((error) => {
        console.warn("个人数据写入失败", error);
        onFailure();
      });
    },
    removeItem: (name) => local.removeItem(name),
  };
}
