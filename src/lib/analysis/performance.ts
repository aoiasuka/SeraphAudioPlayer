import type { FieldQualityTier } from "./fieldDensity";
import type { VisualizerPollSample } from "./polling";

export interface AnalysisDrawSample {
  nowMs: number;
  refreshIntervalMs: number;
  targetIntervalMs: number;
  frameGapMs: number;
  drawMs: number;
  spectrumMs: number;
  fieldMs: number;
  levelsMs: number;
  tier: FieldQualityTier;
  pixelRatio: number;
  points: number;
  cacheHits: number;
  cacheMisses: number;
}

export interface AnalysisPerformanceRow extends AnalysisDrawSample {
  frames: number;
  droppedFrames: number;
  drawP95Ms: number;
  ipcMs: number;
  decodeMs: number;
  polls: number;
  freshFrames: number;
  duplicateFrames: number;
  emptyFrames: number;
  staleFrames: number;
}

const reports = new Map<string, AnalysisPerformanceRow[]>();

/** 诊断开启后可从控制台导出最近 30 秒；默认关闭，不写逐帧日志、不更新 React。 */
export function getAnalysisPerformanceReport() {
  return Object.fromEntries([...reports].map(([scope, rows]) => [scope, rows.map((row) => ({ ...row }))]));
}

export function createAnalysisPerformance(scope: "immersive" | "page") {
  let enabled = false;
  try { enabled = globalThis.localStorage?.getItem("seraph.analysis.diagnostics") === "1"; } catch { /* 存储不可用时跳过诊断。 */ }
  if (enabled && typeof window !== "undefined") {
    Object.assign(window, { seraphAnalysisPerformance: getAnalysisPerformanceReport });
  }
  const rows: AnalysisPerformanceRow[] = [];
  if (enabled) reports.set(scope, rows);
  let startedAt = 0;
  let lastLogAt = -Infinity;
  let frames = 0;
  let droppedFrames = 0;
  let drawTotal = 0;
  let spectrumTotal = 0;
  let fieldTotal = 0;
  let levelsTotal = 0;
  const durations: number[] = [];
  let polls = 0;
  let ipcTotal = 0;
  let decodeTotal = 0;
  const outcomes = { new: 0, duplicate: 0, empty: 0, stale: 0 };

  return {
    enabled,
    poll(sample: VisualizerPollSample) {
      if (!enabled) return;
      polls++;
      ipcTotal += sample.ipcMs;
      decodeTotal += sample.decodeMs;
      outcomes[sample.outcome]++;
    },
    draw(sample: AnalysisDrawSample) {
      if (!enabled) return;
      if (!startedAt) startedAt = sample.nowMs;
      // 不把恢复窗口的长间隔算成渲染掉帧。
      if (sample.frameGapMs < 500 && sample.frameGapMs > sample.targetIntervalMs * 1.5) droppedFrames++;
      frames++;
      drawTotal += sample.drawMs;
      spectrumTotal += sample.spectrumMs;
      fieldTotal += sample.fieldMs;
      levelsTotal += sample.levelsMs;
      if (durations.length < 256) durations.push(sample.drawMs);
      if (sample.nowMs - startedAt < 1000) return;
      durations.sort((a, b) => a - b);
      const row: AnalysisPerformanceRow = {
        ...sample, frames, droppedFrames,
        drawMs: drawTotal / frames, spectrumMs: spectrumTotal / frames,
        fieldMs: fieldTotal / frames, levelsMs: levelsTotal / frames,
        drawP95Ms: durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.95))] ?? 0,
        ipcMs: polls ? ipcTotal / polls : 0, decodeMs: polls ? decodeTotal / polls : 0,
        polls, freshFrames: outcomes.new, duplicateFrames: outcomes.duplicate,
        emptyFrames: outcomes.empty, staleFrames: outcomes.stale,
      };
      rows.push(row);
      if (rows.length > 30) rows.shift();
      if (sample.nowMs - lastLogAt >= 5000) {
        // 现有发布版日志转发会收集 warn；显式诊断才启用，五秒一条。
        console.warn(`[声学分析性能/${scope}] ${JSON.stringify(row)}`);
        lastLogAt = sample.nowMs;
      }
      startedAt = sample.nowMs;
      frames = droppedFrames = drawTotal = spectrumTotal = fieldTotal = levelsTotal = 0;
      polls = ipcTotal = decodeTotal = 0;
      outcomes.new = outcomes.duplicate = outcomes.empty = outcomes.stale = 0;
      durations.length = 0;
    },
  };
}
