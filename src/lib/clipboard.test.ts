// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { copyText } from "./clipboard";

afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren(); });

describe("剪贴板兜底清理", () => {
  it("选择文本抛错仍移除临时元素", async () => {
    vi.spyOn(HTMLTextAreaElement.prototype, "select").mockImplementation(() => { throw new Error("select failed"); });
    expect(await copyText("secret")).toBe(false);
    expect(document.querySelector("textarea")).toBeNull();
  });
  it("execCommand 抛错仍移除临时元素", async () => {
    Object.defineProperty(document, "execCommand", { configurable: true, value: vi.fn(() => { throw new Error("copy denied"); }) });
    expect(await copyText("secret")).toBe(false);
    expect(document.querySelector("textarea")).toBeNull();
  });
});
