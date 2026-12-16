import { describe, expect, it } from "vitest";
import {
  applyAnalysisFrame,
  createAnalysisView,
  resetAnalysisSession,
  stepAnalysisView,
} from "./view";
import {
  ANALYSIS_BIN_COUNT,
  SPECTRUM_DB_FLOOR,
  type AnalysisFrame,
} from "./types";

function frame(overrides: Partial<AnalysisFrame> = {}): AnalysisFrame {
  return {
    spectrum: new Array(ANALYSIS_BIN_COUNT).fill(0),
    peakLeft: 0,
    peakRight: 0,
    rmsLeft: 0,
    rmsRight: 0,
    momentaryLufs: null,
    shortTermLufs: null,
    integratedLufs: null,
    loudnessRangeLu: null,
    truePeakDb: null,
    truePeakMaxDb: null,
    correlation: 0,
    scatter: [],
    waveform: [],
    sampleRate: 48000,
    ...overrides,
  };
}

describe("analysis view ballistics (v0.4.6)", () => {
  it("maps normalized spectrum toward dB targets with fast attack", () => {
    const view = createAnalysisView();
    // 连续摄入满幅 bin：显示值应快速逼近 0dB
    let now = 1;
    for (let i = 0; i < 30; i += 1) {
      now += 0.033;
      applyAnalysisFrame(view, frame({ spectrum: new Array(ANALYSIS_BIN_COUNT).fill(1) }), now);
    }
    expect(view.spectrumDb[10]!).toBeGreaterThan(-3);
    expect(view.hasData).toBe(true);
  });

  it("holds level peaks then falls back after the hold window", () => {
    const view = createAnalysisView();
    // 一记 -6dBFS 峰值
    applyAnalysisFrame(view, frame({ peakLeft: 0.5, rmsLeft: 0.3 }), 1);
    stepAnalysisView(view, 1.016);
    const heldDb = view.levels.l.holdDb;
    expect(heldDb).toBeGreaterThan(-7);

    // 1.4s 保持期内不回落
    stepAnalysisView(view, 2.0);
    expect(view.levels.l.holdDb).toBeCloseTo(heldDb, 5);

    // 保持期过后以 14dB/s 回落
    stepAnalysisView(view, 2.6);
    stepAnalysisView(view, 2.7);
    expect(view.levels.l.holdDb).toBeLessThan(heldDb - 1);
  });

  it("raises the clip flag near full scale and clears it after 3s", () => {
    const view = createAnalysisView();
    applyAnalysisFrame(view, frame({ peakLeft: 0.999 }), 1);
    expect(view.levels.clip).toBe(true);

    stepAnalysisView(view, 2);
    expect(view.levels.clip).toBe(true);
    stepAnalysisView(view, 4.2);
    expect(view.levels.clip).toBe(false);
  });

  it("does not flag clip for peaks that merely sit close to full scale", () => {
    // -0.5 dBFS：现代母带的常见峰值，没有削波
    const view = createAnalysisView();
    applyAnalysisFrame(view, frame({ peakLeft: 0.944, peakRight: 0.944 }), 1);
    expect(view.levels.clip).toBe(false);
  });

  it("advances the spectrogram at 90ms per row regardless of the step cadence", () => {
    const rowsOver = (stepSec: number, seconds: number) => {
      const view = createAnalysisView();
      applyAnalysisFrame(view, frame(), 1);
      stepAnalysisView(view, 1);
      const before = view.historyHead;
      let rows = 0;
      let previous = before;
      for (let t = 1 + stepSec; t <= 1 + seconds + 1e-9; t += stepSec) {
        stepAnalysisView(view, t);
        rows += (view.historyHead - previous + view.history.length) % view.history.length;
        previous = view.historyHead;
      }
      return rows;
    };
    // 播放时的绘制节拍（60Hz 屏上每两帧一次）与待机节拍（每五帧一次）
    // 9 秒应写 100 行；此前按节拍取整时分别是 90 行与 54 行。±1 留给浮点累加
    for (const cadence of [1 / 30, 1 / 12]) {
      expect(rowsOver(cadence, 9)).toBeGreaterThanOrEqual(99);
      expect(rowsOver(cadence, 9)).toBeLessThanOrEqual(101);
    }
  });

  it("does not replay a burst of rows after a long gap between steps", () => {
    const view = createAnalysisView();
    applyAnalysisFrame(view, frame(), 1);
    stepAnalysisView(view, 1);
    const before = view.historyHead;
    stepAnalysisView(view, 31); // 窗口隐藏 30 秒后恢复
    expect((view.historyHead - before + view.history.length) % view.history.length).toBe(1);
  });

  it("pushes spectrogram history rows on the 90ms cadence", () => {
    const view = createAnalysisView();
    applyAnalysisFrame(view, frame({ spectrum: new Array(ANALYSIS_BIN_COUNT).fill(1) }), 1);
    const headBefore = view.historyHead;
    stepAnalysisView(view, 1.0);
    stepAnalysisView(view, 1.05); // 未到 90ms，不推进
    const headAfterFirst = view.historyHead;
    stepAnalysisView(view, 1.15); // 距上次 ≥90ms，推进一行
    expect(headAfterFirst).not.toBe(headBefore); // 首次 step 立即建行
    expect(view.historyHead).toBe((headAfterFirst + 1) % view.history.length);
  });

  it("decays spectrum toward the floor when frames stop arriving", () => {
    const view = createAnalysisView();
    applyAnalysisFrame(view, frame({ spectrum: new Array(ANALYSIS_BIN_COUNT).fill(1) }), 1);
    stepAnalysisView(view, 1.016);
    const liveDb = view.spectrumDb[5]!;

    // 断流 2 秒：显示值应明显滑向地板
    let now = 1.3;
    for (let i = 0; i < 120; i += 1) {
      now += 0.016;
      stepAnalysisView(view, now);
    }
    expect(view.spectrumDb[5]!).toBeLessThan(liveDb - 20);
    expect(view.spectrumDb[5]!).toBeGreaterThanOrEqual(SPECTRUM_DB_FLOOR);
  });

  it("切歌清空所有信号、削波和历史，保留响度目标", () => {
    const view = createAnalysisView();
    view.loud.target = -23;
    applyAnalysisFrame(view, frame({
      peakLeft: 1, rmsLeft: 0.7, momentaryLufs: -9, shortTermLufs: -9,
      spectrum: [1], scatter: [1, -1], waveform: [32000, 0],
    }), 1);
    stepAnalysisView(view, 1.02);
    const version = view.historyVersion;
    expect(view.levels.clip).toBe(true);
    resetAnalysisSession(view);
    const fresh = createAnalysisView();
    fresh.loud.target = -23;
    fresh.historyVersion = version + 1;
    expect(view).toEqual(fresh);
  });

  it("重新预热时清空短窗读数", () => {
    const view = createAnalysisView();
    applyAnalysisFrame(view, frame({ momentaryLufs: -10, shortTermLufs: -12 }), 1);
    applyAnalysisFrame(view, frame(), 2);
    stepAnalysisView(view, 2.1);
    expect(view.loud.m).toBeNull();
    expect(view.loud.s).toBeNull();
  });

  it("keeps session values on null frames and clears them on session reset", () => {
    const view = createAnalysisView();
    applyAnalysisFrame(
      view,
      frame({ integratedLufs: -14.2, loudnessRangeLu: 6.1, truePeakMaxDb: -0.4 }),
      1
    );
    // 后续帧字段为 null（数据不足）时保持上次值
    applyAnalysisFrame(view, frame(), 1.05);
    expect(view.loud.i).toBeCloseTo(-14.2, 5);
    expect(view.loud.tpMax).toBeCloseTo(-0.4, 5);

    resetAnalysisSession(view);
    expect(view.loud.i).toBe(null);
    expect(view.loud.lra).toBe(null);
    expect(view.loud.tpMax).toBe(null);
  });
});

describe("暂停后的频谱收尾", () => {
  const settleSpectrum = (db: number) => {
    const view = createAnalysisView();
    const data = frame({ spectrum: new Array(ANALYSIS_BIN_COUNT).fill((db - SPECTRUM_DB_FLOOR) / -SPECTRUM_DB_FLOOR) });
    for (let i = 0; i <= 60; i++) {
      const now = 1 + i / 60;
      applyAnalysisFrame(view, data, now);
      stepAnalysisView(view, now);
    }
    return view;
  };

  it.each([30, 60, 144])("%i FPS 下从最高位置暂停，峰值线平滑回落并在 1–2 秒内收到底", (fps) => {
    const view = settleSpectrum(0);
    expect(view.peakHoldDb[0]!).toBeGreaterThan(-0.01);
    let settledAt: number | null = null;
    let previous = view.peakHoldDb[0]!;
    for (let i = 1; i <= fps * 2; i++) {
      const elapsed = i / fps;
      stepAnalysisView(view, 2 + elapsed);
      for (let bin = 0; bin < ANALYSIS_BIN_COUNT; bin++) {
        expect(view.peakHoldDb[bin]!).toBeGreaterThanOrEqual(view.spectrumDb[bin]!);
        expect(view.peakHoldDb[bin]!).toBeGreaterThanOrEqual(SPECTRUM_DB_FLOOR);
      }
      expect(view.peakHoldDb[0]!).toBeLessThanOrEqual(previous + 0.00001);
      previous = view.peakHoldDb[0]!;
      if (elapsed > 0.4 && elapsed < 0.6) {
        expect(previous).toBeLessThan(-5);
        expect(previous).toBeGreaterThan(SPECTRUM_DB_FLOOR + 1);
      }
      if (settledAt === null && previous <= SPECTRUM_DB_FLOOR + 0.15) settledAt = elapsed;
    }
    expect(settledAt).toBeGreaterThan(1);
    expect(settledAt).toBeLessThan(1.6);
    expect(view.peakHoldDb[0]!).toBe(SPECTRUM_DB_FLOOR);
    expect(view.spectrumDb[0]!).toBe(SPECTRUM_DB_FLOOR);
  });

  it("播放中的静音片段仍保持慢速峰值回落", () => {
    const view = settleSpectrum(-12);
    const held = view.peakHoldDb[0]!;
    for (let i = 1; i <= 60; i++) {
      const now = 2 + i / 60;
      applyAnalysisFrame(view, frame(), now); // 持续收到真实静音帧，未发生暂停/断流
      stepAnalysisView(view, now);
    }
    expect(view.peakHoldDb[0]!).toBeCloseTo(held - 3.5, 3);
    expect(view.spectrumDb[0]!).toBeLessThan(-70);
  });

  it("短暂的数据间隔不会触发暂停的快速收尾", () => {
    const view = settleSpectrum(-12);
    const held = view.peakHoldDb[0]!;
    for (let i = 1; i <= 12; i++) stepAnalysisView(view, 2 + i / 60);
    expect(view.peakHoldDb[0]!).toBeCloseTo(held, 3);
    expect(view.spectrumDb[0]!).toBeCloseTo(-12, 3);
  });

  it("暂停收尾期间恢复播放，重新跟随新频谱并退出快速回落", () => {
    const view = settleSpectrum(0);
    for (let i = 1; i <= 48; i++) stepAnalysisView(view, 2 + i / 60);
    const pausedPeak = view.peakHoldDb[0]!;
    applyAnalysisFrame(view, frame({ spectrum: new Array(ANALYSIS_BIN_COUNT).fill(1) }), 2.8);
    stepAnalysisView(view, 2.8 + 1 / 60);
    expect(view.peakHoldDb[0]!).toBeGreaterThan(pausedPeak + 5);
    expect(view.peakHoldDb[0]!).toBeGreaterThanOrEqual(view.spectrumDb[0]!);
    for (let i = 2; i <= 60; i++) {
      const now = 2.8 + i / 60;
      applyAnalysisFrame(view, frame({ spectrum: new Array(ANALYSIS_BIN_COUNT).fill(1) }), now);
      stepAnalysisView(view, now);
    }
    expect(view.peakHoldDb[0]!).toBeGreaterThan(-0.01);
  });
});

describe("analysis view v0.4.8 additions", () => {
  it("splits interleaved i16 waveform into L/R and derives the window length", () => {
    const view = createAnalysisView();
    // 交错 [L=+满幅, R=-半幅] × 4 点
    const waveform = [32767, -16384, 32767, -16384, 32767, -16384, 32767, -16384];
    applyAnalysisFrame(view, frame({ waveform, sampleRate: 48000 }), 1);

    expect(view.wave.points).toBe(4);
    expect(view.wave.l[0]!).toBeCloseTo(1, 3);
    expect(view.wave.r[0]!).toBeCloseTo(-0.5, 2);
    expect(view.wave.windowSec).toBeCloseTo(4 / 48000, 8);
  });

  it("drives the VU needle with ~300ms ballistics toward the rms level", () => {
    const view = createAnalysisView();
    // 0 VU = -18 dBFS 的稳态正弦 RMS
    const rms = Math.pow(10, -18 / 20);
    let now = 1;
    // 60ms：表针应仍明显低于目标
    for (let i = 0; i < 2; i += 1) {
      now += 0.03;
      applyAnalysisFrame(view, frame({ rmsLeft: rms, peakLeft: rms }), now);
    }
    expect(view.levels.l.vuDb).toBeLessThan(-19);
    // 再 600ms：应收敛到 -18 dBFS 附近
    for (let i = 0; i < 20; i += 1) {
      now += 0.03;
      applyAnalysisFrame(view, frame({ rmsLeft: rms, peakLeft: rms }), now);
    }
    expect(view.levels.l.vuDb).toBeGreaterThan(-18.5);
    expect(view.levels.l.vuDb).toBeLessThan(-17.5);
  });

  it("bumps historyVersion each time the spectrogram advances a row", () => {
    const view = createAnalysisView();
    applyAnalysisFrame(view, frame({ spectrum: new Array(ANALYSIS_BIN_COUNT).fill(1) }), 1);
    const before = view.historyVersion;
    stepAnalysisView(view, 1.0);
    stepAnalysisView(view, 1.05); // 未到 90ms 不推进
    const afterFirst = view.historyVersion;
    stepAnalysisView(view, 1.15);
    expect(afterFirst).toBe(before + 1);
    expect(view.historyVersion).toBe(before + 2);
  });

  it("fades the waveform toward zero when frames stop arriving", () => {
    const view = createAnalysisView();
    applyAnalysisFrame(view, frame({ waveform: [32767, 32767] }), 1);
    stepAnalysisView(view, 1.016);
    let now = 1.3;
    for (let i = 0; i < 120; i += 1) {
      now += 0.016;
      stepAnalysisView(view, now);
    }
    expect(Math.abs(view.wave.l[0]!)).toBeLessThan(0.05);
  });

  it("rAF 步进在两次 IPC 帧之间按 144Hz 细粒度平滑逼近目标", () => {
    const view = createAnalysisView();
    applyAnalysisFrame(view, frame({ spectrum: new Array(ANALYSIS_BIN_COUNT).fill(0), rmsLeft: 0 }), 1);
    stepAnalysisView(view, 1.007);
    applyAnalysisFrame(view, frame({ spectrum: new Array(ANALYSIS_BIN_COUNT).fill(1), rmsLeft: 0.5 }), 1.016);

    const before = view.spectrumDb[0]!;
    const rmsBefore = view.levels.l.rmsDb;
    stepAnalysisView(view, 1.023); // +7ms (144Hz 一帧)
    const mid = view.spectrumDb[0]!;
    const rmsMid = view.levels.l.rmsDb;
    stepAnalysisView(view, 1.030); // 再 +7ms
    expect(mid).toBeGreaterThan(before);
    expect(view.spectrumDb[0]!).toBeGreaterThan(mid);
    expect(rmsMid).toBeGreaterThan(rmsBefore);
    expect(view.levels.l.rmsDb).toBeGreaterThan(rmsMid);
  });
});
