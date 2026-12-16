// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke, isTauriRuntime } from "@/lib/tauri";
import { AnalysisPage } from "./AnalysisPage";
import { useAnalysisSettingsStore } from "@/store/analysisSettings";
import { usePlayerStore } from "@/store/player";

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    invoke: vi.fn(async () => null),
    isTauriRuntime: vi.fn(() => false), // 测试走纯浏览器（模拟器）路径
  };
});

beforeEach(() => {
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
    vi.useRealTimers();
    vi.mocked(isTauriRuntime).mockReturnValue(false);
    vi.unstubAllGlobals();
  });

  it("桌面 SOLO 动态收窄取帧需求，保留会话、瀑布和响度", async () => {
    vi.useFakeTimers();
    vi.mocked(isTauriRuntime).mockReturnValue(true);
    vi.mocked(invoke).mockResolvedValue(new ArrayBuffer(0));
    usePlayerStore.setState({ isPlaying: true });
    render(<AnalysisPage />);
    const read = async () => {
      await act(() => vi.advanceTimersByTimeAsync(40));
      return vi.mocked(invoke).mock.lastCall![1]!;
    };
    const all = await read();
    expect(all.demand).toMatchObject({ levels: true, scope: true, field: true });
    fireEvent.doubleClick(screen.getByText(/OSCILLOSCOPE ·/));
    expect(await read()).toMatchObject({
      request: all.request,
      demand: { levels: false, scope: true, field: false, fieldPoints: 0, spectrum: true, loudness: true },
    });
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.doubleClick(screen.getByText(/SOUND FIELD ·/));
    expect(await read()).toMatchObject({
      request: all.request,
      demand: { levels: false, scope: false, field: true, spectrum: true, loudness: true },
    });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(await read()).toEqual(all);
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

  it("拖到外沿可独占一列，拖到小面板边缘可分屏，预览与实际位置一致", () => {
    const measure = vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 960, 500));
    try {
      const { container } = render(<AnalysisPage />);
      const title = screen.getByRole("heading", { name: /SOUND FIELD/ });
      const field = title.closest("section")!;
      const drag = (x: number, y: number, label: string) => {
        fireEvent.pointerDown(title, { pointerId: 1, button: 0, clientX: 700, clientY: 375 });
        const end = { pointerId: 1, clientX: x, clientY: y };
        fireEvent.pointerMove(title, end);
        const preview = container.querySelector<HTMLElement>(".analysis-preview")!;
        expect(preview).toHaveTextContent(label);
        fireEvent.pointerUp(title, end);
        expect(field.style.width).toBe(preview.style.width);
        expect(field.style.height).toBe(preview.style.height);
        expect(field.style.left).toBe(preview.style.left);
      };
      drag(8, 350, "左侧整列");
      expect(field.style.height).toBe("500px");
      fireEvent.click(screen.getByRole("button", { name: "综合监看" }));
      fireEvent.click(screen.getByRole("button", { name: "撤销" }));
      expect(field.style.height).toBe("200px");
      drag(340, 400, "向左分屏");
      expect(field.style.left).toBe("321px");
      expect(useAnalysisSettingsStore.getState().past).toHaveLength(1);
      drag(480, 498, "底部整行 · 需滚动");
    } finally {
      measure.mockRestore();
    }
  });

  it("分隔线支持单像素微调、极限位置和均分，重复均分不写入历史", () => {
    const measure = vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 960, 600));
    try {
      render(<AnalysisPage />);
      const divider = screen.getAllByRole("separator")[0]!;
      expect(divider).toHaveAttribute("aria-valuetext", "359 / 240 px");
      fireEvent.keyDown(divider, { key: "ArrowUp", shiftKey: true });
      expect(divider).toHaveAttribute("aria-valuenow", "358");
      fireEvent.keyDown(divider, { key: "End" });
      expect(divider).toHaveAttribute("aria-valuenow", "439");
      fireEvent.keyDown(divider, { key: "Home" });
      expect(divider).toHaveAttribute("aria-valuenow", "241");
      fireEvent.doubleClick(divider);
      expect(divider).toHaveAttribute("aria-valuetext", "300 / 299 px");
      fireEvent.keyDown(divider, { key: "Enter" });
      expect(useAnalysisSettingsStore.getState().past).toHaveLength(4);
    } finally {
      measure.mockRestore();
    }
  });

  it("鼠标吸附到其他行的分隔线，Alt 和键盘可精调，点击不会吸附", () => {
    const measure = vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 960, 600));
    try {
      render(<AnalysisPage />);
      const [top, bottom] = screen.getAllByRole("separator", { name: "调整左右分屏" }) as [HTMLElement, HTMLElement];
      const start = { pointerId: 1, button: 0, clientX: 320, clientY: 400 };
      const end = { ...start, clientX: 324 };
      const state = useAnalysisSettingsStore.getState;
      fireEvent.pointerDown(bottom, start);
      fireEvent.pointerMove(bottom, end);
      expect(top).toHaveAttribute("data-aligned");
      expect(bottom).toHaveAttribute("aria-valuenow", "320");
      fireEvent.pointerUp(bottom, end);
      expect(state().past).toHaveLength(0);
      fireEvent.pointerDown(bottom, start);
      fireEvent.pointerMove(bottom, { ...end, altKey: true });
      expect(top).not.toHaveAttribute("data-aligned");
      fireEvent.pointerUp(bottom, { ...end, altKey: true });
      fireEvent.keyDown(bottom, { key: "ArrowLeft", shiftKey: true });
      fireEvent.pointerDown(bottom, end);
      fireEvent.pointerUp(bottom, end);
      expect(bottom).toHaveAttribute("aria-valuenow", "323");
      expect(state().past).toHaveLength(2);
    } finally {
      measure.mockRestore();
    }
  });

  it("快捷键撤销重做只作用于解锁的分析页，输入框与弹窗保留自己的撤销", () => {
    render(<AnalysisPage />);
    const state = useAnalysisSettingsStore.getState;
    const undo = (target: HTMLElement) => fireEvent.keyDown(target, { ctrlKey: true, key: "z" });
    fireEvent.click(screen.getByRole("button", { name: "VU" }));
    fireEvent.click(screen.getByRole("button", { name: "综合监看" }));
    expect(undo(screen.getByLabelText("布局名称"))).toBe(true);
    const dialog = document.createElement("div");
    dialog.role = "dialog";
    document.body.appendChild(dialog);
    try {
      expect(undo(document.body)).toBe(true);
    } finally {
      dialog.remove();
    }
    expect(state().levelsMode).toBe("vu");
    expect(undo(document.body)).toBe(false);
    expect(state().levelsMode).toBe("bar");
    fireEvent.keyDown(document.body, { ctrlKey: true, key: "y" });
    expect(state().levelsMode).toBe("vu");
    undo(document.body);
    fireEvent.keyDown(document.body, { ctrlKey: true, shiftKey: true, key: "Z" });
    expect(state().levelsMode).toBe("vu");
    fireEvent.click(screen.getByLabelText("锁定布局"));
    expect(undo(document.body)).toBe(true);
    expect(state().levelsMode).toBe("vu");
  });

  it("吸附推动外层分屏时，目标线在预览和提交后都保持原位", () => {
    const measure = vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1014, 479));
    try {
      render(<AnalysisPage />);
      const field = screen.getByRole("heading", { name: /SOUND FIELD/ });
      const pointer = (clientX: number) => ({ button: 0, pointerId: 1, clientX, clientY: 100 });
      fireEvent.pointerDown(field, pointer(800));
      fireEvent.pointerUp(field, pointer(1010));
      const [outer, top, bottom] = screen.getAllByRole("separator", { name: "调整左右分屏" });
      fireEvent.pointerDown(bottom!, pointer(225));
      fireEvent.pointerUp(bottom!, pointer(500));
      fireEvent.pointerDown(top!, pointer(225));
      fireEvent.pointerMove(top!, pointer(498));
      expect(bottom).toHaveAttribute("data-aligned");
      expect(outer).toHaveAttribute("aria-valuenow", "741");
      for (const line of [top, bottom]) expect(line).toHaveAttribute("aria-valuenow", "500");
      fireEvent.pointerUp(top!, pointer(498));
      for (const line of [top, bottom]) expect(line).toHaveAttribute("aria-valuenow", "500");
      fireEvent.keyDown(document.body, { ctrlKey: true, key: "z" });
      expect(top).toHaveAttribute("aria-valuenow", "225");
      expect(bottom).toHaveAttribute("aria-valuenow", "500");
    } finally {
      measure.mockRestore();
    }
  });

  it("窗口缩放保留尺寸输入，重新校验范围并更新未编辑和固定的轴", () => {
    const measure = vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 960, 600));
    let notify: () => void;
    vi.stubGlobal("ResizeObserver", class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(el: Element) {
        if (el.querySelector(".analysis-board")) notify = () => this.callback([], this);
      }
      disconnect() {}
      unobserve() {}
    });
    const resize = (width: number, height: number) => {
      measure.mockReturnValue(new DOMRect(0, 0, width, height));
      act(() => notify());
    };
    try {
      render(<AnalysisPage />);
      const title = screen.getByRole("heading", { name: /LEVELS/ });
      fireEvent.keyDown(title, { key: "F2" });
      const width = screen.getByLabelText("宽度");
      const height = screen.getByLabelText("高度");
      const apply = screen.getByRole("button", { name: "应用尺寸" });
      fireEvent.change(width, { target: { value: "410" } });
      resize(750, 500);
      expect(width).toBeVisible();
      expect(width).toHaveValue(410);
      expect(width).toHaveAttribute("aria-invalid", "true");
      expect(height).toHaveValue(200);
      expect(apply).toBeDisabled();
      resize(1000, 500);
      expect(apply).toBeEnabled();
      fireEvent.click(screen.getByRole("button", { name: "占比" }));
      expect(width).toHaveValue(41);
      fireEvent.change(height, { target: { value: "45" } });
      resize(1200, 402);
      expect(height).toBeDisabled();
      expect(screen.getByText("492 × 160 px")).toBeVisible();
      resize(1200, 600);
      expect(height).toHaveValue(45);
      expect(screen.getByText("492 × 270 px")).toBeVisible();
      fireEvent.click(apply);
      expect(title.closest("section")).toHaveStyle({ width: "492px", height: "270px" });
      expect(useAnalysisSettingsStore.getState().past).toHaveLength(1);
    } finally {
      measure.mockRestore();
    }
  });

  it("Shift 联动拖动两行，取消不留历史，松手只提交一次", () => {
    const measure = vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 960, 600));
    try {
      render(<AnalysisPage />);
      const lines = screen.getAllByRole("separator", { name: "调整左右分屏" });
      const start = { button: 0, pointerId: 1, clientX: 320, clientY: 80, shiftKey: true };
      const end = { ...start, clientX: 415 };
      const state = useAnalysisSettingsStore.getState;
      fireEvent.pointerDown(lines[0]!, start);
      fireEvent.pointerMove(lines[0]!, end);
      expect(lines[1]).toHaveAttribute("data-linked");
      expect(lines[1]).toHaveAttribute("aria-valuenow", "415");
      fireEvent.keyDown(window, { key: "Escape" });
      expect(lines[1]).toHaveAttribute("aria-valuenow", "320");
      expect(state().past).toHaveLength(0);
      fireEvent.pointerDown(lines[0]!, start);
      fireEvent.pointerUp(lines[0]!, end);
      expect(lines[1]).toHaveAttribute("aria-valuenow", "415");
      expect(state().past).toHaveLength(1);
    } finally {
      measure.mockRestore();
    }
  });

  it("右键精调只预览，按占比应用两个尺寸，锁定时禁用", () => {
    const measure = vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 960, 600));
    try {
      render(<AnalysisPage />);
      const title = screen.getByRole("heading", { name: /OSCILLOSCOPE/ });
      const panel = title.closest("section")!;
      fireEvent.contextMenu(title);
      const apply = screen.getByRole("button", { name: "应用尺寸" });
      expect(apply).toBeDisabled();
      fireEvent.change(screen.getByLabelText("宽度"), { target: { value: "40" } });
      expect(apply).toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: "占比" }));
      fireEvent.change(screen.getByLabelText("宽度"), { target: { value: "50" } });
      fireEvent.change(screen.getByLabelText("高度"), { target: { value: "45" } });
      expect(screen.getByText("480 × 270 px")).toBeVisible();
      expect(panel.style.width).not.toBe("480px");
      fireEvent.click(apply);
      expect(panel.style.width).toBe("480px");
      expect(panel.style.height).toBe("270px");
      expect(useAnalysisSettingsStore.getState().past).toHaveLength(1);
      fireEvent.keyDown(title, { key: "F2" });
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      fireEvent.click(screen.getByLabelText("锁定布局"));
      fireEvent.contextMenu(title);
      expect(screen.queryByRole("dialog")).toBeNull();
    } finally {
      measure.mockRestore();
    }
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
      const [divider, inner] = screen.getAllByRole("separator", { name: "调整上下分屏" }) as [HTMLElement, HTMLElement];
      expect(inner).toHaveAttribute("aria-valuenow", "269");
      fireEvent.pointerDown(divider, { pointerId: 2, button: 0, clientX: 80, clientY: 540 });
      fireEvent.pointerMove(divider, { pointerId: 2, clientX: 80, clientY: 440 });
      expect(inner).toHaveAttribute("aria-valuenow", "269");
      expect(state().root).toBe(start);
      fireEvent.pointerUp(divider, { pointerId: 2, clientX: 80, clientY: 440 });
      expect(inner).toHaveAttribute("aria-valuenow", "269");
      expect(state().root).not.toBe(start);
      expect(state().past).toHaveLength(1);
    } finally {
      measure.mockRestore();
    }
  });
});
