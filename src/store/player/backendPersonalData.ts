import type { PersistStorage, StorageValue } from "zustand/middleware";
import { invoke, isTauriRuntime } from "@/lib/tauri";
import { sanitizeLiked, sanitizeLikedAt, sanitizeUserPlaylists, type PersonalData } from "./personalData";
import type { PersistedPlayerState } from "./types";

/** 桌面水合先读后端；首次迁移确认落盘前保留 localStorage 原文。 */
export function withBackendPersonalData(
  local: PersistStorage<PersistedPlayerState>,
  onFailure: () => void,
): PersistStorage<PersistedPlayerState> {
  let ready = false;
  let lastScheduled = "";
  let writes = Promise.resolve();
  const journalKey = (name: string) => `${name}.personal-pending`;
  const readJournal = (name: string): PersonalData | null => {
    const raw = window.localStorage.getItem(journalKey(name));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { version?: number; data?: PersonalData };
    if (parsed.version !== 1 || !parsed.data || typeof parsed.data !== "object") {
      throw new Error("待保存个人数据格式无效，已保留原档");
    }
    return personal(parsed.data);
  };
  const personal = (state: Partial<PersistedPlayerState>): PersonalData => ({
    liked: sanitizeLiked(state.liked),
    likedAt: sanitizeLikedAt(state.likedAt),
    userPlaylists: sanitizeUserPlaylists(state.userPlaylists),
  });
  const preferences = (value: StorageValue<PersistedPlayerState>) => ({
    ...value,
    state: { ...value.state, liked: {}, likedAt: {}, userPlaylists: [] },
  });
  return {
    getItem(name) {
      if (!isTauriRuntime()) return local.getItem(name);
      return (async () => {
        const legacy = await local.getItem(name);
        try {
          let data = await invoke<PersonalData | null>("load_personal_data");
          const pending = readJournal(name);
          if (pending || !data) {
            data = pending ?? personal(legacy?.state ?? {});
            await invoke("save_personal_data", { data });
            window.localStorage.removeItem(journalKey(name));
          }
          ready = true;
          lastScheduled = JSON.stringify(data);
          const restored = { ...legacy, state: { ...legacy?.state, ...data } as PersistedPlayerState };
          local.setItem(name, preferences(restored));
          return restored;
        } catch (error) {
          // 读失败时禁止以默认值覆盖后端；本地旧档仍可恢复、导出。
          console.warn("个人数据水合失败，保留原存档", error);
          onFailure();
          return legacy;
        }
      })();
    },
    setItem(name, value) {
      if (!isTauriRuntime() || !ready) return local.setItem(name, value);
      local.setItem(name, preferences(value));
      const data = personal(value.state);
      const serialized = JSON.stringify(data);
      if (serialized === lastScheduled) return;
      // 后端提交前同步写小型日志；退出或磁盘失败后，下次启动重放最新操作。
      try {
        window.localStorage.setItem(journalKey(name), JSON.stringify({ version: 1, data }));
      } catch (error) {
        console.warn("个人数据待提交日志写入失败", error);
        onFailure();
      }
      lastScheduled = serialized;
      // 用户操作立即排队；串行提交确保快速取消收藏不会被旧请求覆盖。
      writes = writes.then(async () => {
        await invoke("save_personal_data", { data });
        if (lastScheduled === serialized) window.localStorage.removeItem(journalKey(name));
      }).catch((error) => {
        lastScheduled = "";
        console.warn("个人数据写入失败", error);
        onFailure();
      });
    },
    removeItem: (name) => {
      local.removeItem(name);
      // 此接口仅清理 UI 偏好；未提交操作要留到后端确认成功。
    },
  };
}
