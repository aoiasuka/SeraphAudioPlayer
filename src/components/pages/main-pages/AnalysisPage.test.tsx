// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AnalysisPage } from "./AnalysisPage";
import { useAnalysisSettingsStore } from "@/store/analysisSettings";
import { usePlayerStore } from "@/store/player";

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    invoke: vi.fn(async () => null),
    isTauriRuntime: () => false, // 测试走纯浏览器（模拟器）路径
  };
});

beforeAll(() => {
  // jsdom 默认没有 rAF；渲染循环用 16ms 定时器代替
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) =>
    window.setTimeout(() => cb(performance.now()), 16)
  );
  vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
});

describe("AnalysisPage (v0.4.6+)", () => {
  beforeEach(() => {
    useAnalysisSettingsStore.getState().resetAnalysisSettings();
  });

  afterEach(() => {
    cleanup();
  });

  it("渲染六个仪表面板", () => {
    usePlayerStore.setState({ isPlaying: false });
    render(<AnalysisPage />);

    expect(screen.getByText("LOUDNESS · 响度")).toBeInTheDocument();
    expect(screen.getByText("LEVELS · 电平表")).toBeInTheDocument();
    expect(screen.getByText("SOUND FIELD · 声场")).toBeInTheDocument();
    expect(screen.getByText("SPECTRUM · 频谱")).toBeInTheDocument();
    expect(screen.getByText("SPECTROGRAM · 频谱瀑布")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "OSCILLOSCOPE · 示波器" })).toBeInTheDocument();
    // 档案编号
    expect(screen.getByText("NO.01")).toBeInTheDocument();
    expect(screen.getByText("NO.06")).toBeInTheDocument();
  });

  it("合并页头并随可见仪表连续编号", () => {
    render(<AnalysisPage />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("声学分析");
    expect(screen.getByRole("button", { name: "响度积分说明" })).toHaveAccessibleDescription(/积分仅累计/);
    expect(screen.getByRole("heading", { name: "OSCILLOSCOPE · 示波器" }).parentElement).toHaveTextContent("NO.05");
    fireEvent.click(screen.getByRole("button", { name: /仪表/ }));
    fireEvent.click(screen.getByLabelText(/SPECTROGRAM/));
    expect(screen.queryByText("NO.06")).toBeNull();
    // 隐藏瀑布后示波器编号前移。
    expect(screen.getByRole("heading", { name: "OSCILLOSCOPE · 示波器" }).parentElement).toHaveTextContent("NO.04");
  });

  it("声场与瀑布的模式切换更新按压态", () => {
    render(<AnalysisPage />);

    const polar = screen.getByRole("button", { name: "POLAR" });
    const lissajous = screen.getByRole("button", { name: "LISSAJOUS" });
    expect(lissajous.closest("header")).toHaveTextContent("SOUND FIELD");
    expect(polar).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(lissajous);
    expect(lissajous).toHaveAttribute("aria-pressed", "true");
    expect(polar).toHaveAttribute("aria-pressed", "false");

    const heat = screen.getByRole("button", { name: "HEAT" });
    expect(heat.closest("header")).toHaveTextContent("SPECTROGRAM");
    fireEvent.click(heat);
    expect(heat).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText(/色带/)).toBeInTheDocument();
  });

  it("双击标题或按 Enter 聚焦，模式按钮不触发 Solo，退出后保留面板设置", () => {
    render(<AnalysisPage />);
    const title = screen.getByRole("heading", { name: /SOUND FIELD/ });
    const scope = screen.getByRole("heading", { name: /OSCILLOSCOPE/ });
    fireEvent.doubleClick(screen.getByRole("button", { name: "POLAR" }));
    expect(scope).toBeVisible();
    fireEvent.doubleClick(title);
    expect(scope).not.toBeVisible();
    expect(title).toBeVisible();
    expect(useAnalysisSettingsStore.getState().panels.scope).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(scope).toBeVisible();
    fireEvent.keyDown(title, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: /退出 SOLO/ }));
    expect(scope).toBeVisible();
    fireEvent.doubleClick(scope);
    expect(title).not.toBeVisible();
    fireEvent.doubleClick(scope);
    expect(title).toBeVisible();
  });

  it("响度目标下拉可切换", () => {
    render(<AnalysisPage />);

    const select = screen.getByLabelText("响度目标") as HTMLSelectElement;
    expect(select.value).toBe("-14");
    fireEvent.change(select, { target: { value: "-23" } });
    expect(select.value).toBe("-23");
  });

  it("电平表可切换到 VU 表盘模式并写入设置", () => {
    render(<AnalysisPage />);

    const vuTab = screen.getByRole("button", { name: "VU" });
    fireEvent.click(vuTab);
    expect(vuTab).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("VU · 0VU = -18 dBFS")).toBeInTheDocument();
    expect(useAnalysisSettingsStore.getState().levelsMode).toBe("vu");
  });

  it("面板设置浮层可隐藏示波器并持久化到设置 store", () => {
    render(<AnalysisPage />);

    fireEvent.click(screen.getByRole("button", { name: /仪表/ }));
    const scopeToggle = screen.getByLabelText(/OSCILLOSCOPE/);
    fireEvent.click(scopeToggle);

    expect(useAnalysisSettingsStore.getState().panels.scope).toBe(false);
    expect(screen.queryByRole("heading", { name: "OSCILLOSCOPE · 示波器" })).not.toBeInTheDocument();

    // 恢复默认后面板回归
    fireEvent.click(screen.getByRole("button", { name: "恢复默认设置" }));
    expect(screen.getByRole("heading", { name: "OSCILLOSCOPE · 示波器" })).toBeInTheDocument();
  });

  it("全部面板隐藏时展示空态提示", () => {
    const settings = useAnalysisSettingsStore.getState();
    for (const id of [
      "loudness",
      "levels",
      "field",
      "spectrum",
      "scope",
      "spectrogram",
    ] as const) {
      settings.setPanelVisible(id, false);
    }
    render(<AnalysisPage />);
    expect(screen.getByText(/全部面板已隐藏/)).toBeInTheDocument();
  });
  it("预设缩略图、个人快照与锁定", () => {
    render(<AnalysisPage />);
    const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    click("综合监看");
    click("频谱分析");
    expect(screen.getAllByRole("separator")).toHaveLength(1);
    click("频谱分析");
    fireEvent.change(screen.getByLabelText("布局名称"), { target: { value: "我的频谱" } });
    click("保存为我的布局");
    click("锁定布局");
    expect(screen.queryByRole("separator")).toBeNull();
    click("解锁布局");
    click("我的频谱");
    click("删除我的频谱");
    expect(screen.getAllByRole("separator")).toHaveLength(5);
    click("撤销");
    expect(screen.getAllByRole("separator")).toHaveLength(1);
    click("重做");
    expect(screen.getAllByRole("separator")).toHaveLength(5);
  });

  it("双击画布 Solo，锁定时也可退出", () => {
    render(<AnalysisPage />);
    fireEvent.click(screen.getByLabelText("锁定布局"));
    const canvas = screen.getByRole("img", { name: /整体响度/ });
    fireEvent.doubleClick(canvas);
    expect(screen.getByText(/退出 SOLO/)).toBeVisible();
    fireEvent.doubleClick(canvas);
    expect(screen.getByLabelText("解锁布局")).toBeVisible();
  });

  it("标题拖动预览和取消、分隔线只在松手后提交一次", () => {
    const measure = vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1200, 900));
    try {
      const { container } = render(<AnalysisPage />);
      const title = screen.getByRole("heading", { name: /LOUDNESS/ });
      const state = useAnalysisSettingsStore.getState;
      const start = state().root;
      fireEvent.pointerDown(title, { pointerId: 1, button: 0, clientX: 60, clientY: 12 });
      fireEvent.pointerMove(title, { pointerId: 1, clientX: 800, clientY: 120 });
      expect(container.querySelector(".analysis-preview")).toHaveTextContent("交换");
      fireEvent.keyDown(window, { key: "Escape" });
      expect(container.querySelector(".analysis-preview")).toBeNull();
      expect(state().root).toBe(start);
      const divider = screen.getAllByRole("separator")[0]!;
      fireEvent.pointerDown(divider, { pointerId: 2, button: 0, clientX: 80, clientY: 540 });
      fireEvent.pointerMove(divider, { pointerId: 2, clientX: 80, clientY: 440 });
      expect(state().root).toBe(start);
      fireEvent.pointerUp(divider, { pointerId: 2, clientX: 80, clientY: 440 });
      expect(state().root).not.toBe(start);
      expect(state().past).toHaveLength(1);
    } finally {
      measure.mockRestore();
    }
  });
});
