import { invoke } from "@/lib/tauri";
import { createSerialPoller } from "@/lib/serialPoller";
export const VISUALIZER_POLL_INTERVAL_MS = 16;
import type { AnalysisFrame } from "./types";
import { decodeAnalysisFrame, decodeSpectrumFrame, type SpectrumFrame } from "./wire";

// 侧栏与分析页共用槽位，切换组件时也不会叠加在途 IPC。
export const visualizerPoller = createSerialPoller();

export function createAnalysisSession() {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
}

export interface AnalysisDemand {
  spectrum: boolean;
  loudness: boolean;
  levels: boolean;
  field: boolean;
  scope: boolean;
  /** 声场散点每帧要多少对采样点（见 `fieldDensity.ts`）；不给时后端用默认档 480。 */
  fieldPoints?: number;
  /** 后台分析和取帧的周期；只影响可视化，不丢弃 PCM。 */
  intervalMs?: number;
}

export type AnalysisDemandSource = AnalysisDemand | (() => AnalysisDemand);
export interface VisualizerPollSample {
  ipcMs: number;
  decodeMs: number;
  outcome: "new" | "empty" | "duplicate" | "stale";
}
export interface VisualizerPollOptions {
  onPoll?: (sample: VisualizerPollSample) => void;
}

const demandKey = (demand?: AnalysisDemand) => demand
  ? `${+demand.spectrum}${+demand.loudness}${+demand.levels}${+demand.field}${+demand.scope}|${demand.fieldPoints ?? 480}|${demand.intervalMs ?? 16}`
  : "sidebar";

/**
 * 按需求周期串行轮询二进制帧（默认约 60fps）；画质变化读取新需求而不重建会话。
 * 请求身份对不上或序号没前进的帧（迟到、重复）不会交给 `onFrame`。
 */
export function pollVisualizer(
  command: "get_spectrum_frame",
  sessionId: string,
  onFrame: (frame: SpectrumFrame) => void,
  options?: VisualizerPollOptions,
): () => void;
export function pollVisualizer(
  command: "get_analysis_frame",
  sessionId: string,
  onFrame: (frame: AnalysisFrame) => void,
  demand: AnalysisDemandSource,
  options?: VisualizerPollOptions,
): () => void;
export function pollVisualizer(
  command: "get_spectrum_frame" | "get_analysis_frame",
  sessionId: string,
  onFrame: ((frame: SpectrumFrame) => void) | ((frame: AnalysisFrame) => void),
  demandOrOptions?: AnalysisDemandSource | VisualizerPollOptions,
  options?: VisualizerPollOptions,
) {
  const source = command === "get_analysis_frame" ? demandOrOptions as AnalysisDemandSource : undefined;
  const readDemand = () => typeof source === "function" ? source() : source;
  const onPoll = (command === "get_spectrum_frame" ? demandOrOptions as VisualizerPollOptions | undefined : options)?.onPoll;
  const decode = command === "get_spectrum_frame" ? decodeSpectrumFrame : decodeAnalysisFrame;
  // 重载已保证命令与回调成对；实现签名里的联合类型在这里收窄一次。
  const deliver = onFrame as (frame: SpectrumFrame | AnalysisFrame) => void;
  let lastSequence = -1;
  let failureLogged = false;
  return visualizerPoller.start({
    intervalMs: VISUALIZER_POLL_INTERVAL_MS,
    read: async (generation) => {
      const startedAt = performance.now();
      const demand = readDemand();
      const key = demandKey(demand);
      const requestId = `${sessionId}:${generation}`;
      const raw = await invoke<unknown>(command, {
        request: { sessionId, requestId },
        ...(demand ? { demand } : {}),
      });
      const decodedAt = performance.now();
      const frame = decode(raw);
      return { frame, requestId, key, startedAt, ipcMs: decodedAt - startedAt, decodeMs: performance.now() - decodedAt };
    },
    onData: ({ frame, requestId, key, startedAt, ipcMs, decodeMs }) => {
      const currentDemand = readDemand();
      const interval = Math.min(100, Math.max(16, currentDemand?.intervalMs ?? 16));
      const remaining = Math.max(0, interval - (performance.now() - startedAt));
      const report = (outcome: VisualizerPollSample["outcome"]) => onPoll?.({ ipcMs, decodeMs, outcome });
      if (key !== demandKey(currentDemand) || (frame && frame.requestId !== requestId)) {
        report("stale");
        return remaining;
      }
      if (!frame || frame.sequence <= lastSequence) {
        report(frame ? "duplicate" : "empty");
        // 后台还没产帧时不加速到 4ms 重试，避免供帧变慢反而增加 IPC 负载。
        return Math.max(8, remaining);
      }
      lastSequence = frame.sequence;
      deliver(frame);
      report("new");
      return remaining;
    },
    onError: (error) => {
      // 取帧失败或帧解不开时仪表只是停在原地；每轮轮询记一次，不按 30 fps 刷屏。
      if (failureLogged) return;
      failureLogged = true;
      console.warn(`Tauri command failed: ${command}`, error);
    },
  });
}
