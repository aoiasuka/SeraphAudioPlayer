// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AnalysisFrame } from "@/lib/analysis/types";
import { encodeAnalysisFrame } from "@/lib/analysis/wire.testutil";
import { usePlayerStore } from "@/store/player";
import { useAnalysisSettingsStore } from "@/store/analysisSettings";
import { useImmersiveStore } from "@/store/immersive";
import { AnalysisPage } from "@/components/pages/main-pages/AnalysisPage";
import { ImmersiveAnalysis } from "./ImmersiveAnalysis";

const bridge = vi.hoisted(() => ({ desktop: true, invoke: vi.fn() }));
vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/tauri")>(),
  isTauriRuntime: () => bridge.desktop,
  invoke: bridge.invoke,
}));

/** 后端返回的是二进制帧（VIZ-01）：按同一布局编码后交给被 mock 的 invoke。 */
function frame(requestId: string, sequence: number, correlation = 0.9, overrides: Partial<AnalysisFrame> = {}): ArrayBuffer {
  const value: AnalysisFrame & { requestId: string; sequence: number } = {
    requestId, sequence, spectrum: Array(96).fill(0.65), peakLeft: 0.5, peakRight: 0.4, rmsLeft: 0.25, rmsRight: 0.2,
    correlation, scatter: [0.1, 0.1, -0.1, -0.1], waveform: [], sampleRate: 48000,
    momentaryLufs: null, shortTermLufs: null, integratedLufs: null, loudnessRangeLu: null, truePeakDb: null, truePeakMaxDb: null,
    ...overrides,
  };
  return encodeAnalysisFrame(value);
}

async function advance(ms: number) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => window.setTimeout(() => callback(performance.now()), 16)));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  bridge.desktop = true;
  bridge.invoke.mockReset();
  let sequence = 0;
  bridge.invoke.mockImplementation(async (_command: string, args: { request: { requestId: string } }) => frame(args.request.requestId, ++sequence));
  usePlayerStore.setState({ isPlaying: true, currentTime: 42 });
  useImmersiveStore.setState({ isOpen: false, mode: "lyrics" });
  useAnalysisSettingsStore.getState().resetAnalysisSettings();
});

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("普通分析页的信号生命周期", () => {
  it("仅开启示波器时按实际采样率标注窗口，暂停后衰减完毕再停止绘制", async () => {
    const settings = useAnalysisSettingsStore.getState();
    for (const id of ["loudness", "levels", "field", "spectrum", "spectrogram"] as const) {
      settings.setPanelVisible(id, false);
    }
    let sequence = 0;
    bridge.invoke.mockImplementation(async (_, { request }) => frame(request.requestId, ++sequence, 0, {
      peakLeft: 0, peakRight: 0, rmsLeft: 0, rmsRight: 0, spectrum: [], scatter: [],
      sampleRate: 96000, waveform: Array(4096).fill(16000),
    }));
    render(<AnalysisPage />);
    await advance(200);
    expect(screen.getByText("10.7MS 锁相")).toBeInTheDocument();
    act(() => settings.setScopeTrigger(false));
    await advance(50);
    expect(screen.getByText("21.3MS 走带")).toBeInTheDocument();
    act(() => usePlayerStore.setState({ isPlaying: false }));
    await advance(200);
    expect(screen.getByText("21.3MS 走带")).toBeInTheDocument();
    await advance(4500);
    expect(screen.getByText("-- 走带")).toBeInTheDocument();
    const count = vi.getTimerCount();
    expect(count).toBe(0);
  });

  it("暂停后切换曲目，即使没有下一帧也清空读数", async () => {
    let sequence = 0;
    bridge.invoke.mockImplementation(async (_, { request }) => frame(request.requestId, ++sequence, 0, {
      integratedLufs: -13, momentaryLufs: -12, shortTermLufs: -15,
      peakLeft: 0, peakRight: 0, spectrum: [], scatter: [],
    }));
    const original = usePlayerStore.getState().currentTrack;
    const track = (id: string) => () => ({ id }) as NonNullable<ReturnType<typeof original>>;
    usePlayerStore.setState({ currentTrack: track("a") });
    try {
      render(<AnalysisPage />);
      await advance(300);
      act(() => usePlayerStore.setState({ isPlaying: false }));
      await advance(500);
      expect(screen.getByText("-13.0")).toBeInTheDocument();
      act(() => usePlayerStore.setState({ currentTrack: track("b") }));
      await advance(50);
      for (const text of ["-13.0", "-12.0", "-15.0"]) expect(screen.queryByText(text)).toBeNull();
    } finally {
      act(() => usePlayerStore.setState({ currentTrack: original }));
    }
  });
});

describe("沉浸分析的真实数据与生命周期", () => {
  it("只请求频谱、电平和声场；冻结停止 IPC，保留仪表且不暂停播放器", async () => {
    render(<ImmersiveAnalysis />);
    await advance(120);
    expect(bridge.invoke).toHaveBeenCalledWith("get_analysis_frame", expect.objectContaining({ demand: { spectrum: true, loudness: false, levels: true, field: true, scope: false, fieldPoints: 1440, intervalMs: 16 } }));
    expect(screen.getByLabelText("声道相关度")).not.toHaveTextContent("—");
    fireEvent.click(screen.getByRole("button", { name: "冻结画面" }));
    await advance(20);
    const calls = bridge.invoke.mock.calls.length;
    const levels = screen.getByLabelText("左右声道电平").textContent;
    const correlation = screen.getByLabelText("声道相关度").textContent;
    act(() => usePlayerStore.setState({ currentTime: 60 }));
    await advance(1000);
    expect(bridge.invoke).toHaveBeenCalledTimes(calls);
    expect(screen.getByLabelText("左右声道电平").textContent).toBe(levels);
    expect(screen.getByLabelText("声道相关度").textContent).toBe(correlation);
    expect(usePlayerStore.getState()).toMatchObject({ isPlaying: true, currentTime: 60 });
    fireEvent.click(screen.getByRole("button", { name: "继续分析" }));
    await advance(60);
    expect(bridge.invoke.mock.calls.length).toBeGreaterThan(calls);
  });

  it("冻结前未完成的帧会被丢弃，恢复时使用新的请求身份", async () => {
    let complete!: (value: ReturnType<typeof frame>) => void;
    bridge.invoke.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    render(<ImmersiveAnalysis />);
    await advance(0);
    const oldId = bridge.invoke.mock.calls[0]![1]!.request.requestId as string;
    fireEvent.click(screen.getByRole("button", { name: "冻结画面" }));
    complete(frame(oldId, 100, -1));
    await advance(100);
    expect(screen.getByLabelText("声道相关度")).toHaveTextContent("—");
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "继续分析" }));
    await advance(60);
    expect(screen.getByLabelText("声道相关度")).toHaveTextContent("+");
    expect(bridge.invoke.mock.calls[1]![1]!.request.requestId).not.toBe(oldId);
  });

  it("隐藏停止取帧和绘制；恢复可继续，暂停停止 IPC", async () => {
    render(<ImmersiveAnalysis />);
    await advance(120);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    fireEvent(document, new Event("visibilitychange"));
    const calls = bridge.invoke.mock.calls.length;
    const draws = vi.mocked(HTMLCanvasElement.prototype.getContext).mock.calls.length;
    await advance(500);
    expect(bridge.invoke).toHaveBeenCalledTimes(calls);
    expect(vi.mocked(HTMLCanvasElement.prototype.getContext).mock.calls.length).toBe(draws);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    fireEvent(document, new Event("visibilitychange"));
    await advance(80);
    expect(bridge.invoke.mock.calls.length).toBeGreaterThan(calls);
    act(() => usePlayerStore.setState({ isPlaying: false }));
    const pausedCalls = bridge.invoke.mock.calls.length;
    await advance(300);
    expect(bridge.invoke).toHaveBeenCalledTimes(pausedCalls);
  });

  it("切歌重建会话并等待旧请求退出，不把上一首的帧送给下一首", async () => {
    let complete!: (value: ReturnType<typeof frame>) => void;
    bridge.invoke.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    const { rerender } = render(<ImmersiveAnalysis key="track-a" />);
    await advance(0);
    const oldId = bridge.invoke.mock.calls[0]![1]!.request.requestId as string;
    rerender(<ImmersiveAnalysis key="track-b" />);
    await advance(100);
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("声道相关度")).toHaveTextContent("—");
    complete(frame(oldId, 100, -1));
    await advance(60);
    expect(screen.getByLabelText("声道相关度")).toHaveTextContent("+");
    expect(bridge.invoke.mock.calls[1]![1]!.request.sessionId).not.toBe(bridge.invoke.mock.calls[0]![1]!.request.sessionId);
  });

  it("进入沉浸分析时后台分析页让出轮询，退出后恢复原分析页", async () => {
    function Harness() {
      const open = useImmersiveStore((s) => s.isOpen);
      return <><AnalysisPage />{open && <ImmersiveAnalysis />}</>;
    }
    render(<Harness />);
    await advance(50);
    const backgroundSession = bridge.invoke.mock.calls[0]![1]!.request.sessionId;
    act(() => useImmersiveStore.getState().open());
    const atOpen = bridge.invoke.mock.calls.length;
    await advance(120);
    const foregroundCalls = bridge.invoke.mock.calls.slice(atOpen);
    expect(foregroundCalls.length).toBeGreaterThan(0);
    expect(foregroundCalls.every(([, args]) => args.request.sessionId !== backgroundSession && !args.demand.loudness)).toBe(true);
    act(() => useImmersiveStore.getState().close());
    await advance(70);
    expect(bridge.invoke.mock.calls.at(-1)?.[1].request.sessionId).toBe(backgroundSession);
  });

  it("高画质请求 1440 对采样，静态边框独立显示，并启用离屏图层与局部游标重绘", async () => {
    // jsdom 没有布局也没有 canvas：记录 fillRect 与 drawImage 来验证离屏缓存和局部重绘
    const rects: Array<{ canvas: HTMLCanvasElement | null; w: number; h: number }> = [];
    const draws: Array<{ target: HTMLCanvasElement; source: unknown }> = [];
    const clears: HTMLCanvasElement[] = [];
    const contexts = new WeakMap<HTMLCanvasElement, unknown>();
    const contextFor = (canvas: HTMLCanvasElement) => {
      let scale = 1;
      return new Proxy({}, {
        get: (_target, key) =>
          key === "setTransform" ? (a: number) => { scale = a; }
            : key === "getTransform" ? () => ({ a: scale, d: scale })
            : key === "fillRect" ? (_x: number, _y: number, w: number, h: number) => { rects.push({ canvas, w, h }); }
            : key === "drawImage" ? (source: unknown) => { draws.push({ target: canvas, source }); }
            : key === "clearRect" ? () => { clears.push(canvas); }
            : key === "measureText" ? () => ({ width: 10 })
            : typeof key === "string" && key.startsWith("create") ? () => ({ addColorStop() {} })
            : () => undefined,
        set: () => true,
      });
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
      if (!contexts.has(this)) contexts.set(this, contextFor(this));
      return contexts.get(this) as never;
    });
    // 2560×1440、系统缩放 150% 下实测的声场容器：约 238 px 见方
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(238);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(238);
    vi.stubGlobal("devicePixelRatio", 1.5);

    render(<ImmersiveAnalysis />);
    for (let step = 0; step < 6; step += 1) await advance(40);

    const requested = bridge.invoke.mock.calls
      .filter(([command]) => command === "get_analysis_frame")
      .map(([, args]) => (args as { demand: { fieldPoints: number } }).demand.fieldPoints);
    expect(requested.length).toBeGreaterThan(2);
    expect(new Set(requested)).toEqual(new Set([1440]));

    // 像素比 3（= 1.5 × 2）：缩到 150% 显示是整数比
    const field = screen.getByRole("img", { name: "左右声道矢量图" }) as HTMLCanvasElement;
    const spectrum = screen.getByRole("img", { name: /频谱，可用/ }) as HTMLCanvasElement;
    expect(field.width).toBe(238 * 3);
    expect(field.height).toBe(238 * 3);

    // 声场散点先绘入离屏帧缓存再合成到 field 上；每个点 4 个画布像素见方 = 2 个设备像素
    const fieldSources = new Set(draws.filter((d) => d.target === field).map((d) => d.source));
    expect(fieldSources.size).toBeGreaterThan(1);
    const scatterPoints = rects.filter((rect) => rect.canvas !== null && fieldSources.has(rect.canvas));
    expect(scatterPoints.length).toBeGreaterThan(0);
    for (const point of scatterPoints) {
      expect(point.w * 3).toBeCloseTo(4, 6);
      expect(point.h * 3).toBeCloseTo(4, 6);
    }

    // 冻结后移动频谱游标只重绘频谱画布，不连带重绘声场与电平
    fireEvent.click(screen.getByRole("button", { name: "冻结画面" }));
    await advance(50);
    const levels = document.querySelector(".immersive-levels canvas") as HTMLCanvasElement;
    const fieldClearsBeforeCursor = clears.filter((c) => c === field).length;
    const levelsClearsBeforeCursor = levels ? clears.filter((c) => c === levels).length : 0;
    const spectrumClearsBeforeCursor = clears.filter((c) => c === spectrum).length;
    fireEvent.keyDown(spectrum, { key: "ArrowRight" });
    await advance(25);
    expect(clears.filter((c) => c === spectrum).length).toBeGreaterThan(spectrumClearsBeforeCursor);
    expect(clears.filter((c) => c === field).length).toBe(fieldClearsBeforeCursor);
    if (levels) expect(clears.filter((c) => c === levels).length).toBe(levelsClearsBeforeCursor);
  });

  it("切换画质联动后端需求，动态层降分辨率而静态边框保持清晰，且不重建会话", async () => {
    const contexts = new WeakMap<HTMLCanvasElement, unknown>();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
      if (!contexts.has(this)) {
        let scale = 1;
        contexts.set(this, new Proxy({}, {
          get: (_target, key) => key === "setTransform" ? (a: number) => { scale = a; }
            : key === "getTransform" ? () => ({ a: scale, d: scale }) : () => undefined,
          set: () => true,
        }));
      }
      return contexts.get(this) as never;
    });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(238);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(238);
    vi.stubGlobal("devicePixelRatio", 3);
    render(<ImmersiveAnalysis />);
    await advance(260);
    const request = bridge.invoke.mock.calls[0]![1]!.request;
    act(() => useAnalysisSettingsStore.getState().setFieldQualityMode("eco"));
    await advance(100);
    const last = bridge.invoke.mock.calls.at(-1)![1]!;
    expect(last.request).toEqual(request);
    expect(last.demand).toMatchObject({ fieldPoints: 480, intervalMs: 16 });
    const dynamic = screen.getByRole("img", { name: "左右声道矢量图" }) as HTMLCanvasElement;
    const background = document.querySelector(".immersive-field-background") as HTMLCanvasElement;
    expect(dynamic.width).toBe(238 * 1.5);
    expect(background.width).toBe(238 * 3);
    expect(screen.getByLabelText("声道相关度")).not.toHaveTextContent("—");
  });

  it("固定 60 FPS 下持续超预算可自动降低散点数量，保持数据更新频率", async () => {
    const baseNow = performance.now.bind(performance);
    let workMs = 0;
    vi.spyOn(performance, "now").mockImplementation(() => baseNow() + workMs);
    const contexts = new WeakMap<HTMLCanvasElement, unknown>();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
      if (this.getAttribute("aria-label") === "左右声道矢量图") workMs += 12;
      if (!contexts.has(this)) {
        let scale = 1;
        contexts.set(this, new Proxy({}, {
          get: (_target, key) => key === "setTransform" ? (a: number) => { scale = a; }
            : key === "getTransform" ? () => ({ a: scale, d: scale }) : () => undefined,
          set: () => true,
        }));
      }
      return contexts.get(this) as never;
    });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(238);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(238);
    render(<ImmersiveAnalysis />);
    await advance(1800);
    const demands = bridge.invoke.mock.calls.map(([, args]) => args.demand.fieldPoints);
    expect(demands).toContain(960);
    expect(demands.at(-1)).toBe(480);
    expect(bridge.invoke.mock.calls.at(-1)![1]!.demand.intervalMs).toBe(16);
    const session = bridge.invoke.mock.calls[0]![1]!.request.sessionId;
    expect(bridge.invoke.mock.calls.every(([, args]) => args.request.sessionId === session)).toBe(true);
  });

  it.each([
    { name: "沉浸页", Component: ImmersiveAnalysis },
    { name: "普通分析页", Component: AnalysisPage },
  ])("$name 在减少动态效果、节能画质和 rAF 停止时，鼠标静止或移动都保持 60 FPS", async ({ Component }) => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("prefers-reduced-motion"), addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal("requestAnimationFrame", vi.fn());
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(238);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(238);
    const fields: number[] = [];
    const spectra: number[] = [];
    const contexts = new WeakMap<HTMLCanvasElement, unknown>();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
      const label = this.getAttribute("aria-label") ?? "";
      if (/左右声道矢量图|立体声声场散点/.test(label)) fields.push(performance.now());
      if (/频谱，可用|实时频谱曲线/.test(label)) spectra.push(performance.now());
      if (!contexts.has(this)) {
        let scale = 1;
        contexts.set(this, new Proxy({}, {
          get: (_target, key) => key === "setTransform" ? (a: number) => { scale = a; }
            : key === "getTransform" ? () => ({ a: scale, d: scale })
            : key === "measureText" ? () => ({ width: 10 })
            : typeof key === "string" && key.startsWith("create") ? () => ({ addColorStop() {} })
            : () => undefined,
          set: () => true,
        }));
      }
      return contexts.get(this) as never;
    });
    useAnalysisSettingsStore.getState().setFieldQualityMode("eco");
    render(<Component />);
    await advance(200);
    const fieldStart = fields.length;
    const spectrumStart = spectra.length;
    await advance(1000);
    expect(fields.length - fieldStart).toBeGreaterThanOrEqual(59);
    expect(fields.length - fieldStart).toBeLessThanOrEqual(61);
    expect(spectra.length - spectrumStart).toBeGreaterThanOrEqual(59);
    expect(spectra.length - spectrumStart).toBeLessThanOrEqual(61);
    const spectrum = screen.getByRole("img", { name: /频谱，可用|实时频谱曲线/ });
    const movingFieldStart = fields.length;
    const movingSpectrumStart = spectra.length;
    for (let i = 0; i < 100; i++) {
      fireEvent.pointerMove(spectrum, { clientX: i % 200 });
      fireEvent.mouseMove(spectrum, { clientX: i % 200 });
      await advance(5);
    }
    expect(fields.length - movingFieldStart).toBeGreaterThanOrEqual(29);
    expect(fields.length - movingFieldStart).toBeLessThanOrEqual(31);
    expect(spectra.length - movingSpectrumStart).toBeGreaterThanOrEqual(29);
    expect(spectra.length - movingSpectrumStart).toBeLessThanOrEqual(31);
    expect(requestAnimationFrame).not.toHaveBeenCalled();
    expect(bridge.invoke.mock.calls.at(-1)![1]!.demand.intervalMs).toBe(16);
  });

  it("纯浏览器不伪造分析数据，冻结、画质切换和键盘游标仍可使用", async () => {
    bridge.desktop = false;
    render(<ImmersiveAnalysis />);
    await advance(100);
    expect(bridge.invoke).not.toHaveBeenCalled();
    expect(screen.getByLabelText("声道相关度")).toHaveTextContent("—");
    const qualityBtn = screen.getByRole("button", { name: "画质：自动" });
    fireEvent.click(qualityBtn);
    expect(useAnalysisSettingsStore.getState().fieldQualityMode).toBe("high");
    expect(screen.getByRole("button", { name: "画质：高" })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("img", { name: /频谱，可用/ }), { key: "End" });
    await advance(50);
    expect(screen.getByText(/20.00 kHz \/ — dBFS/)).toBeInTheDocument();
  });
});
