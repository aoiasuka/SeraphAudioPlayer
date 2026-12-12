// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PersistStorage } from "zustand/middleware";
import type { PersistedPlayerState } from "./types";
import { withBackendPersonalData } from "./backendPersonalData";

const bridge = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@/lib/tauri", () => ({ isTauriRuntime: () => true, invoke: bridge.invoke }));
const state = { liked: { a: true }, likedAt: { a: 1 }, userPlaylists: [] } as unknown as PersistedPlayerState;
const makeStorage = (): PersistStorage<PersistedPlayerState> => ({
  getItem: vi.fn(() => ({ state, version: 1 })), setItem: vi.fn(), removeItem: vi.fn(),
});

describe("桌面个人数据迁移", () => {
  beforeEach(() => localStorage.clear());
  it("旧档只有在后端保存成功后才清除个人字段", async () => {
    bridge.invoke.mockReset().mockImplementation(async (command) => command === "load_personal_data" ? null : undefined);
    const local = makeStorage();
    const storage = withBackendPersonalData(local, vi.fn());
    const restored = await storage.getItem("player");
    expect(restored?.state.liked).toEqual({ a: true });
    expect(bridge.invoke).toHaveBeenCalledWith("save_personal_data", { data: state });
    expect(local.setItem).toHaveBeenCalledWith("player", { state: { liked: {}, likedAt: {}, userPlaylists: [] }, version: 1 });
  });
  it("后端读取失败保留旧档，禁止写入空个人数据", async () => {
    bridge.invoke.mockReset().mockRejectedValue(new Error("disk unavailable"));
    const local = makeStorage(); const failure = vi.fn();
    const storage = withBackendPersonalData(local, failure);
    expect((await storage.getItem("player"))?.state.liked).toEqual({ a: true });
    expect(local.setItem).not.toHaveBeenCalled();
    expect(failure).toHaveBeenCalled();
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
  });
  it("快速取消收藏按操作顺序提交", async () => {
    const requests: Record<string, boolean>[] = [];
    bridge.invoke.mockReset().mockImplementation(async (command, args) => {
      if (command === "load_personal_data") return state;
      requests.push(args.data.liked);
    });
    const storage = withBackendPersonalData(makeStorage(), vi.fn());
    await storage.getItem("player");
    storage.setItem("player", { state: { ...state, liked: { a: false } } });
    storage.setItem("player", { state: { ...state, liked: { a: true } } });
    await vi.waitFor(() => expect(requests).toEqual([{ a: false }, { a: true }]));
  });
  it("磁盘写失败保留日志，下次启动重放取消收藏", async () => {
    bridge.invoke.mockReset().mockImplementation(async (command) => {
      if (command === "load_personal_data") return state;
      throw new Error("disk full");
    });
    const failed = vi.fn();
    const storage = withBackendPersonalData(makeStorage(), failed);
    await storage.getItem("player");
    storage.setItem("player", { state: { ...state, liked: { a: false } } });
    await vi.waitFor(() => expect(failed).toHaveBeenCalled());
    expect(localStorage.getItem("player.personal-pending")).toContain('"a":false');
    bridge.invoke.mockImplementation(async (command) => command === "load_personal_data" ? state : undefined);
    const restarted = withBackendPersonalData(makeStorage(), vi.fn());
    expect((await restarted.getItem("player"))?.state.liked).toEqual({ a: false });
    expect(localStorage.getItem("player.personal-pending")).toBeNull();
  });
});
