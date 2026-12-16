// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@/lib/tauri";
import { LibraryManager } from "./LibraryManager";

vi.mock("@/lib/tauri", async original => ({
  ...await original<typeof import("@/lib/tauri")>(),
  invoke: vi.fn(), listen: vi.fn(async () => () => {}), isTauriRuntime: () => true,
}));
const call = vi.mocked(invoke);
const cfg = { roots: [{ path: "D:/music", paused: false }], automatic: false };
beforeEach(() => {
  call.mockReset();
  call.mockResolvedValueOnce(cfg);
  render(<LibraryManager />);
});
afterEach(cleanup);

it("扫描只在确认后提交，缺失与离线不计入写入数", async () => {
  const user = userEvent.setup();
  await user.click(screen.getByText("目录管理"));
  await screen.findByText("D:/music");
  call.mockResolvedValueOnce({ checked: 4, reused: 1, rows: [
    { kind: "moved", path: "new", old: "old" }, { kind: "missing", path: "missing" },
    { kind: "offline", path: "offline" }, { kind: "added", path: "added" },
    { kind: "modified", path: "modified" },
  ] });
  await user.click(screen.getByText("增量扫描"));
  expect(await screen.findByText("磁盘离线 1")).toBeVisible();
  const job = call.mock.calls.at(-1)![1]!.job;
  expect(call).toHaveBeenLastCalledWith("preview_library_scan", { job });
  await user.click(screen.getByText("移动 1"));
  expect(screen.queryByText("missing")).toBeNull();
  call.mockResolvedValueOnce(3);
  await user.click(screen.getByText("应用变更 3 首"));
  expect(call).toHaveBeenLastCalledWith("apply_library_scan", { job });
  expect(await screen.findByText(/更新 3 首/)).toBeVisible();
});

it("关闭目录管理会释放未提交的预览", async () => {
  const user = userEvent.setup();
  await user.click(screen.getByText("目录管理"));
  await screen.findByText("D:/music");
  call.mockResolvedValueOnce({ checked: 1, reused: 1, rows: [] });
  await user.click(screen.getByText("增量扫描"));
  await screen.findByText("没有发现变更");
  const job = call.mock.calls.at(-1)![1]!.job;
  call.mockResolvedValueOnce(undefined);
  await user.keyboard("{Escape}");
  expect(call).toHaveBeenLastCalledWith("cancel_library_scan", { job });
});

it("暂停后停用扫描，批量补全只提交勾选的曲目，重复项只读", async () => {
  const user = userEvent.setup();
  await user.click(screen.getByText("目录管理"));
  call.mockResolvedValueOnce({ ...cfg, roots: [{ path: "D:/music", paused: true }] });
  await user.click(await screen.findByText("暂停"));
  expect(screen.getByText("增量扫描")).toBeDisabled();
  const rows = ["one", "two"].map(id => ({ id, path: id + ".wav", title: id }));
  call.mockResolvedValueOnce(rows);
  await user.click(screen.getByText("缺封面"));
  await user.click(await screen.findByText("one"));
  call.mockResolvedValueOnce(1).mockResolvedValueOnce(rows.slice(1));
  await user.click(screen.getByText("补全所选 1 首"));
  await waitFor(() => expect(call).toHaveBeenCalledWith("complete_library",
    expect.objectContaining({ filter: "cover", ids: ["one"] })));
  call.mockResolvedValueOnce(rows.map(row => ({ ...row, group: "same-hash" })));
  await user.click(screen.getByText("疑似重复"));
  expect(await screen.findAllByText("same-hash")).toHaveLength(2);
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByText(/补全所选/)).toBeNull();
});
