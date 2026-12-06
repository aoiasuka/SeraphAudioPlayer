/** 仅供本地验证的入口，不进入发布包。使用真实组件和二进制解码，模拟器代替声卡。 */
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource/courier-prime/400.css";
import "@fontsource/noto-sans-sc/400.css";
import "../src/index.css";
import "../src/components/immersive/immersive.css";
import { ImmersiveAnalysis } from "../src/components/immersive/ImmersiveAnalysis";
import { AnalysisPage } from "../src/components/pages/main-pages/AnalysisPage";
import { createAnalysisSimulator } from "../src/lib/analysis/simulator";
import { encodeAnalysisFrame } from "../src/lib/analysis/wire.testutil";
import { usePlayerStore } from "../src/store/player";
import { useAnalysisSettingsStore } from "../src/store/analysisSettings";
import { getAnalysisPerformanceReport } from "../src/lib/analysis/performance";
import type { AnalysisDemand } from "../src/lib/analysis/polling";

localStorage.setItem("seraph.analysis.diagnostics", "1");
const simulator = createAnalysisSimulator();
let sequence = 0;
let stressMs = 0;
const requests: { request: { sessionId: string; requestId: string }; demand: AnalysisDemand }[] = [];
Object.assign(window, {
  __TAURI_INTERNALS__: {
    invoke: async (command: string, args: { request: { sessionId: string; requestId: string }; demand: AnalysisDemand }) => {
      if (command !== "get_analysis_frame") return undefined;
      requests.push(args);
      if (requests.length > 1000) requests.shift();
      const value = simulator.next((args.demand.intervalMs ?? 16) / 1000);
      const points = args.demand.fieldPoints ?? 480;
      const scatter = new Float32Array(points * 2);
      const now = performance.now() / 1000;
      for (let i = 0; i < points; i++) {
        const phase = i * 0.073 + now * 7;
        scatter[i * 2] = Math.sin(phase) * 0.65;
        scatter[i * 2 + 1] = Math.sin(phase + 0.9) * 0.6;
      }
      return encodeAnalysisFrame({ ...value, scatter, ...args.request, sequence: ++sequence });
    },
  },
  analysisPreview: { requests, report: getAnalysisPerformanceReport },
});

const originalGetContext = HTMLCanvasElement.prototype.getContext;
HTMLCanvasElement.prototype.getContext = function (...args: Parameters<typeof originalGetContext>) {
  if (stressMs && /左右声道矢量图|立体声声场散点/.test(this.getAttribute("aria-label") ?? "")) {
    const deadline = performance.now() + stressMs;
    while (performance.now() < deadline) { /* 模拟渲染线程压力。 */ }
  }
  return originalGetContext.apply(this, args);
} as typeof originalGetContext;
usePlayerStore.setState({ isPlaying: true, currentTime: 42 });
useAnalysisSettingsStore.getState().resetAnalysisSettings();

function Preview() {
  const [page, setPage] = useState("immersive");
  const [playing, setPlaying] = useState(true);
  const [stress, setStress] = useState(false);
  return <main className="immersive-player" style={{ padding: 24, height: "100vh", minHeight: 0, display: "flex", flexDirection: "column", gap: 20 }}>
    <nav style={{ display: "flex", gap: 24, flex: "none", fontSize: 12 }}>
      <button onClick={() => setPage("immersive")}>沉浸页</button>
      <button onClick={() => setPage("page")}>分析页</button>
      <button onClick={() => { usePlayerStore.setState({ isPlaying: !playing }); setPlaying(!playing); }}>{playing ? "暂停" : "播放"}</button>
      <button onClick={() => { stressMs = stress ? 0 : 18; setStress(!stress); }}>{stress ? "移除绘制压力" : "模拟绘制压力"}</button>
      <button onClick={() => useAnalysisSettingsStore.getState().setFieldQualityMode("auto")}>自动画质</button>
      <button onClick={() => useAnalysisSettingsStore.getState().setFieldQualityMode("high")}>高画质</button>
      <button onClick={() => useAnalysisSettingsStore.getState().setFieldQualityMode("balanced")}>均衡画质</button>
      <button onClick={() => useAnalysisSettingsStore.getState().setFieldQualityMode("eco")}>节能画质</button>
      <span>真实组件 · 合成音频帧 · 不打开声卡</span>
    </nav>
    {page === "immersive" ? <ImmersiveAnalysis /> : <div style={{ flex: 1, overflow: "auto", minHeight: 0 }}><AnalysisPage /></div>}
  </main>;
}

createRoot(document.getElementById("root")!).render(<Preview />);
