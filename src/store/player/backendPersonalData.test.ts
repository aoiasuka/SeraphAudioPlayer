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
    expect(local.setItem).not.toHaveBeenCalled();
    storage.setItem("player", restored!);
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
  it("读取失败期间的新增、取消与移出歌单都能在重启后合入主档", async () => {
    const list = { id: "p", name: "路上", createdAt: 1, trackIds: ["a", "b"] };
    const local = makeStorage();
    local.getItem = () => ({ state: { ...state, userPlaylists: [list] } });
    bridge.invoke.mockReset().mockRejectedValue(new Error("offline"));
    const storage = withBackendPersonalData(local, vi.fn());
    await storage.getItem("player");
    storage.setItem("player", { state: {
      ...state, liked: { a: false, b: true }, likedAt: { b: 2 },
      userPlaylists: [{ ...list, trackIds: ["b"] }],
    } });
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
    const master = {
      liked: { a: true, c: true }, likedAt: { a: 1, c: 3 },
      userPlaylists: [{ ...list, trackIds: ["a", "b", "c"] }],
    };
    bridge.invoke.mockImplementation(async (command) => command === "load_personal_data" ? master : undefined);
    const restarted = await withBackendPersonalData(local, vi.fn()).getItem("player");
    expect(restarted?.state).toMatchObject({
      liked: { a: false, b: true, c: true }, likedAt: { b: 2, c: 3 },
      userPlaylists: [{ ...list, trackIds: ["b", "c"] }],
    });
    expect(restarted?.state.likedAt.a).toBeUndefined();
    expect(localStorage.getItem("player.personal-pending")).toBeNull();
  });

  it("取消、收藏、取消的旧回执不能清除末次失败的日志", async () => {
    let saved = state;
    let calls = 0;
    const failed = vi.fn();
    bridge.invoke.mockReset().mockImplementation(async (command, args) => {
      if (command === "load_personal_data") return saved;
      if (++calls === 3) throw new Error("full");
      saved = args.data;
    });
    const storage = withBackendPersonalData(makeStorage(), failed);
    await storage.getItem("player");
    for (const a of [false, true, false]) {
      storage.setItem("player", { state: { ...state, liked: { a } } });
    }
    await vi.waitFor(() => expect(failed).toHaveBeenCalled());
    expect(saved.liked.a).toBe(true);
    expect(localStorage.getItem("player.personal-pending")).toContain('"a":false');
    await withBackendPersonalData(makeStorage(), failed).getItem("player");
    expect(saved.liked.a).toBe(false);
  });

  it.each([{}, { ...state, liked: { a: 1 } }, { ...state, userPlaylists: [{ id: "bad" }] }])(
    "损坏的日志不覆盖可读主档 %j", async (data) => {
      const raw = JSON.stringify({ version: 1, data });
      localStorage.setItem("player.personal-pending", raw);
      bridge.invoke.mockReset().mockResolvedValue(state);
      const failure = vi.fn();
      const restored = await withBackendPersonalData(makeStorage(), failure).getItem("player");
      expect(restored?.state.liked).toEqual({ a: true });
      expect(bridge.invoke).toHaveBeenCalledTimes(1);
      expect(failure).toHaveBeenCalledWith("journal-invalid");
      expect(localStorage.getItem("player.personal-pending")).toBe(raw);
    }
  );

  it("故障恢复时重放写入失败，保留合并结果及日志供重试", async () => {
    const base = { liked: {}, likedAt: {}, userPlaylists: [] };
    const data = { ...base, liked: { b: true }, likedAt: { b: 2 } };
    const raw = JSON.stringify({ version: 2, base, data });
    localStorage.setItem("player.personal-pending", raw);
    bridge.invoke.mockReset().mockResolvedValueOnce(state).mockRejectedValueOnce(new Error("full"));
    const restored = await withBackendPersonalData(makeStorage(), vi.fn()).getItem("player");
    expect(restored?.state.liked).toEqual({ a: true, b: true });
    expect(localStorage.getItem("player.personal-pending")).toBe(raw);
  });

  it("明确清空的合法日志仍然重放", async () => {
    const data = { liked: {}, likedAt: {}, userPlaylists: [] };
    localStorage.setItem("player.personal-pending", JSON.stringify({ version: 1, data }));
    bridge.invoke.mockReset().mockResolvedValue(state);
    const restored = await withBackendPersonalData(makeStorage(), vi.fn()).getItem("player");
    expect(restored?.state.liked).toEqual({});
    expect(bridge.invoke).toHaveBeenCalledWith("save_personal_data", { data });
  });
});
