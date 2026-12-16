// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { drawLevelsMeter, drawSoundField, drawVuMeter, prepCanvas, resolveArchiveColors } from "./render";
import { createAnalysisView } from "./view";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function canvasWithContext() {
  const canvas = document.createElement("canvas");
  const setTransform = vi.fn();
  vi.spyOn(canvas, "getContext").mockReturnValue({ setTransform } as unknown as CanvasRenderingContext2D);
  return { canvas, setTransform };
}

it("紧凑电平表的四条读数完整保留，底部给刻度留出空间", () => {
  const strokeRect = vi.fn(), fillText = vi.fn();
  const ctx = {
    clearRect: vi.fn(), save: vi.fn(), restore: vi.fn(), fillRect: vi.fn(), strokeRect, fillText,
    beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), rect: vi.fn(), clip: vi.fn(),
    getTransform: () => ({ a: 1, d: 1 }),
  } as unknown as CanvasRenderingContext2D;
  drawLevelsMeter(ctx, 156, 60, createAnalysisView(), resolveArchiveColors(), { showPeak: true, showRms: true });
  // 背景底槽和前景动态条共用同一组行坐标。
  expect(new Set(strokeRect.mock.calls.map(([, y]) => y)).size).toBe(4);
  for (const [, y, , height] of strokeRect.mock.calls) {
    expect(height).toBeGreaterThan(0);
    expect(y + height).toBeLessThanOrEqual(60 - 13);
  }
  const ticks = fillText.mock.calls.filter(([, , y]) => y === 57).map(([text]) => text);
  expect(ticks).toEqual(["0", "-12", "-24", "-40", "-60"]);
});

it.each([
  { w: 156, h: 69, labels: ["-20", "-10", "0", "+3"], showVU: false },
  { w: 320, h: 100, labels: ["-20", "-10", "-5", "0", "+3"], showVU: true },
  { w: 640, h: 240, labels: ["-20", "-10", "-7", "-5", "-3", "0", "+3"], showVU: true },
])("VU 表盘在 $w × $h 下保留关键刻度，数字不重叠", ({ w, h, labels, showVU }) => {
  const fillText = vi.fn<(text: string, x: number, y: number) => void>();
  const ctx = {
    clearRect: vi.fn(), fillRect: vi.fn(), strokeRect: vi.fn(), fillText, arc: vi.fn(),
    beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), fill: vi.fn(),
  } as unknown as CanvasRenderingContext2D;
  drawVuMeter(ctx, w, h, createAnalysisView(), resolveArchiveColors());
  const ticks = fillText.mock.calls.filter(([text]) => Number.isFinite(Number(text)));
  expect(ticks.map(([text]) => text)).toEqual([...labels, ...labels]);
  // 9px 等宽字体每字符约 5.4px。
  let right = 0;
  for (const [text, x, y] of ticks) {
    const half = text.length * 2.7;
    expect(x - half).toBeGreaterThan(right);
    expect(y).toBeGreaterThan(9);
    right = x + half;
  }
  expect(right).toBeLessThan(w);
  expect(fillText.mock.calls.some(([text]) => text === "VU")).toBe(showVU);
});

describe("声场散点与竖向相关度表", () => {
  function renderField(trail: Float32Array[], corr?: number) {
    const fillRect = vi.fn<(x: number, y: number, w: number, h: number) => void>();
    const fillText = vi.fn();
    const ctx = {
      clearRect: vi.fn(), save: vi.fn(), restore: vi.fn(), fillRect, fillText,
      getTransform: () => ({ a: 1, d: 1 }),
    } as unknown as CanvasRenderingContext2D;
    const view = createAnalysisView();
    view.stereo.corr = corr ?? 0;
    drawSoundField(ctx, 248, 200, view, resolveArchiveColors(), "lissajous", trail,
      corr !== undefined, { background: false });
    return { rects: fillRect.mock.calls, labels: fillText.mock.calls };
  }

  it("静音居中，弱信号半径取 0.62 次幂，满幅信号保留在菱形内", () => {
    const { rects } = renderField([new Float32Array([0, 0, 0.25, 0.25, 1, 1, -1, 1])]);
    const [center, weak, peak, side] = rects;
    expect(center![0] + center![2] / 2).toBeCloseTo(124);
    expect(center![1] + center![3] / 2).toBeCloseTo(100);
    expect(weak![0]).toBeCloseTo(center![0]);
    expect((center![1] - weak![1]) / (center![1] - peak![1])).toBeCloseTo(0.25 ** 0.62);
    expect(side![0] - center![0]).toBeCloseTo(center![1] - peak![1]);
  });

  it("纸色只覆盖历史层，表占右侧 48px，正负读数分别从中心上下延伸", () => {
    const sample = new Float32Array([0, 0]);
    const { rects, labels } = renderField([sample, sample], -1);
    expect(rects[1]).toEqual([0, 0, 200, 200]);
    expect(rects[2]![0] + rects[2]![2] / 2).toBeCloseTo(100);
    expect(rects[3]).toEqual([212, 93.5, 6, 81.5]);
    expect(labels).toEqual([["ρ-1.00", 224, 193]]);
    expect(renderField([], 1).rects[0]).toEqual([212, 12, 6, 81.5]);
    expect(renderField([]).labels).toHaveLength(0);
  });
});

describe("分析画布的像素密度", () => {
  it("独立动态层允许低于原生 DPR，静态层仍可保留原生精度", () => {
    vi.stubGlobal("devicePixelRatio", 3);
    const { canvas } = canvasWithContext();
    prepCanvas(canvas, { w: 300, h: 140 }, 1, 1.5);
    expect(canvas.width).toBe(450);
    expect(canvas.height).toBe(210);
  });
  it("125% 系统缩放下，小声场仍提供至少两倍绘制精度", () => {
    vi.stubGlobal("devicePixelRatio", 1.25);
    const { canvas } = canvasWithContext();
    prepCanvas(canvas, { w: 300, h: 140 }, 2);
    expect(canvas.width).toBe(600);
    expect(canvas.height).toBe(280);
  });

  it("高分屏使用原生精度，不受两倍下限约束", () => {
    vi.stubGlobal("devicePixelRatio", 3);
    const { canvas } = canvasWithContext();
    prepCanvas(canvas, { w: 300, h: 140 }, 2);
    expect(canvas.width).toBe(900);
    expect(canvas.height).toBe(420);
  });

  it("小数网格尺寸精确映射到完整像素边界，避免二次拉伸", () => {
    vi.stubGlobal("devicePixelRatio", 1.25);
    const { canvas, setTransform } = canvasWithContext();
    const size = { w: 301.3, h: 139.7 };
    prepCanvas(canvas, size);
    const [scaleX, , , scaleY] = setTransform.mock.calls[0]!;
    expect(scaleX * size.w).toBeCloseTo(canvas.width, 10);
    expect(scaleY * size.h).toBeCloseTo(canvas.height, 10);
  });

  it("尺寸不变时复用像素缓冲，跨缩放比例后重建", () => {
    vi.stubGlobal("devicePixelRatio", 1.25);
    const { canvas } = canvasWithContext();
    const setWidth = vi.spyOn(canvas, "width", "set");
    const setHeight = vi.spyOn(canvas, "height", "set");
    const size = { w: 300, h: 140 };
    prepCanvas(canvas, size, 2);
    prepCanvas(canvas, size, 2);
    expect(setWidth).toHaveBeenCalledTimes(1);
    expect(setHeight).toHaveBeenCalledTimes(1);
    vi.stubGlobal("devicePixelRatio", 3);
    prepCanvas(canvas, size, 2);
    expect(setWidth).toHaveBeenCalledTimes(2);
    expect(setHeight).toHaveBeenCalledTimes(2);
    expect(canvas.width).toBe(900);
    expect(canvas.height).toBe(420);
  });
});
