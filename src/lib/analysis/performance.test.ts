// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAnalysisPerformance, getAnalysisPerformanceReport, type AnalysisDrawSample } from "./performance";

const sample: AnalysisDrawSample = {
  nowMs: 0, refreshIntervalMs: 1000 / 144, targetIntervalMs: 1000 / 144, frameGapMs: 1000 / 144,
  drawMs: 2, spectrumMs: 0.3, fieldMs: 1.2, levelsMs: 0.2, tier: "high", pixelRatio: 3,
  points: 1440, cacheHits: 10, cacheMisses: 2,
};

afterEach(() => { localStorage.removeItem("seraph.analysis.diagnostics"); vi.restoreAllMocks(); });

describe("声学分析性能记录", () => {
  it("默认关闭，记录调用不会写日志", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const recorder = createAnalysisPerformance("page");
    expect(recorder.enabled).toBe(false);
    recorder.draw({ ...sample, nowMs: 5000 });
    expect(warn).not.toHaveBeenCalled();
  });

  it("启用后汇总取帧与绘制，限制最近 30 秒和五秒一次日志", () => {
    localStorage.setItem("seraph.analysis.diagnostics", "1");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const recorder = createAnalysisPerformance("immersive");
    for (let time = 16; time < 36_000; time += 16) {
      recorder.poll({ ipcMs: 1, decodeMs: 0.1, outcome: "new" });
      recorder.draw({ ...sample, nowMs: time, frameGapMs: 1000 / 144 });
    }
    const rows = getAnalysisPerformanceReport().immersive!;
    expect(rows).toHaveLength(30);
    expect(rows.at(-1)).toMatchObject({ droppedFrames: 0, drawP95Ms: 2, ipcMs: 1, freshFrames: 63 });
    expect(warn.mock.calls.length).toBeLessThanOrEqual(8);
    // 导出的是副本，调用方不能修改内部历史。
    rows[0]!.drawMs = 999;
    expect(getAnalysisPerformanceReport().immersive![0]!.drawMs).toBe(2);
  });
});
