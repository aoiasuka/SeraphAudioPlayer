// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LibraryRepair } from "./LibraryRepair";
import { usePlayerStore } from "@/store/player";
import { invoke } from "@/lib/tauri";
import { open } from "@tauri-apps/plugin-dialog";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/lib/tauri", async (original) => ({
  ...await original<typeof import("@/lib/tauri")>(),
  invoke: vi.fn(), listen: vi.fn(async () => () => {}), isTauriRuntime: () => true,
}));

const row = { id: "local-a", title: "第一首", oldPath: "D:/a.flac", issue: "missing", fingerprint: "original", candidates: [] };
const refreshed = vi.fn(async () => {});
const call = vi.mocked(invoke);
beforeEach(() => {
  vi.resetAllMocks();
  usePlayerStore.setState({ loadBackendLibrary: refreshed });
});
afterEach(cleanup);

it("批量只选唯一命中，写失败保留选择，成功后才刷新", async () => {
  const user = userEvent.setup();
  vi.mocked(open).mockResolvedValue("E:/album");
  call.mockResolvedValueOnce({ revision: 7, rows: [row] }).mockResolvedValueOnce({ revision: 7, rows: [
    { ...row, candidates: ["E:/album/a.flac"] },
    { ...row, id: "local-b", candidates: ["E:/b.flac", "E:/copy.flac"] },
    { ...row, id: "local-c", issue: "offline" },
    { ...row, id: "local-d", issue: "denied" },
  ] }).mockRejectedValueOnce(new Error("快照写入失败")).mockResolvedValueOnce(undefined);
  render(<LibraryRepair />);
  await user.click(screen.getByText("检查失效文件"));
  await user.click(await screen.findByText("选择搜索目录"));
  await user.click(await screen.findByText("选择全部唯一匹配（1）"));
  expect(screen.getAllByText("手动定位")).toHaveLength(2);
  expect(screen.getByText(/卷离线/)).toBeVisible();
  expect(screen.getByText(/无权读取/)).toBeVisible();
  await user.click(screen.getByText("确认修复 1 首"));
  expect(await screen.findByRole("alert")).toHaveTextContent("快照写入失败");
  expect(refreshed).not.toHaveBeenCalled();
  expect(call).toHaveBeenLastCalledWith("repair_library_files", { revision: 7, changes: [
    { id: row.id, oldPath: row.oldPath, path: "E:/album/a.flac", fingerprint: "original", manual: false },
  ] });
  await user.click(screen.getByText("E:/copy.flac"));
  await user.click(screen.getByText("E:/b.flac"));
  await user.click(screen.getByText("确认修复 2 首"));
  expect(refreshed).toHaveBeenCalledTimes(1);
});

it("手动定位先预读指纹，明确确认前不提交", async () => {
  const user = userEvent.setup();
  vi.mocked(open).mockResolvedValue("E:/tagged.flac");
  call.mockResolvedValueOnce({ revision: 7, rows: [row] }).mockResolvedValueOnce("changed");
  render(<LibraryRepair />);
  await user.click(screen.getByText("检查失效文件"));
  await user.click(await screen.findByText("手动定位"));
  expect(await screen.findByText(/无一致指纹/)).toBeVisible();
  expect(call).toHaveBeenLastCalledWith("inspect_replacement", { path: "E:/tagged.flac" });
  await user.click(screen.getByText("确认修复 1 首"));
  expect(call).toHaveBeenLastCalledWith("repair_library_files", { revision: 7, changes: [
    { id: row.id, oldPath: row.oldPath, path: "E:/tagged.flac", fingerprint: "changed", manual: true },
  ] });
});

it("取消任务后丢弃在途结果", async () => {
  const user = userEvent.setup();
  let finish!: (result: unknown) => void;
  call.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; })).mockResolvedValue(undefined);
  render(<LibraryRepair />);
  await user.click(screen.getByText("检查失效文件"));
  await user.click(await screen.findByText("取消扫描"));
  expect(call).toHaveBeenLastCalledWith("cancel_library_check", { job: call.mock.calls[0]![1]!.job });
  finish({ rows: [row] });
  expect(await screen.findByRole("alert")).toHaveTextContent("检查已取消");
  expect(screen.queryByText("手动定位")).toBeNull();
  expect(refreshed).not.toHaveBeenCalled();
});
