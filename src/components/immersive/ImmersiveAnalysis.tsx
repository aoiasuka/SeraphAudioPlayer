import { useState } from "react";
import type { FieldQualityMode } from "@/lib/analysis/fieldDensity";
import { useAnalysisSettingsStore } from "@/store/analysisSettings";
import { usePlayerStore } from "@/store/player";
import { useImmersiveAnalysis } from "./useImmersiveAnalysis";
import type { CoverTheme } from "./coverTheme";

const QUALITY_MODES: readonly FieldQualityMode[] = ["auto", "high", "balanced", "eco"];
const QUALITY_LABELS: Record<FieldQualityMode, string> = {
  auto: "画质：自动",
  high: "画质：高",
  balanced: "画质：均衡",
  eco: "画质：节能",
};

export function ImmersiveAnalysis({ theme }: { theme?: CoverTheme | null }) {
  const playing = usePlayerStore((s) => s.isPlaying);
  const qualityMode = useAnalysisSettingsStore((s) => s.fieldQualityMode);
  const setQualityMode = useAnalysisSettingsStore((s) => s.setFieldQualityMode);
  const [frozen, setFrozen] = useState(false);
  const analysis = useImmersiveAnalysis(playing, frozen, qualityMode, theme);
  const cycleQuality = () => {
    const next = QUALITY_MODES[(QUALITY_MODES.indexOf(qualityMode) + 1) % QUALITY_MODES.length];
    setQualityMode(next ?? "auto");
  };
  return (
    <div className="immersive-analysis">
      <section className="immersive-spectrum" aria-label="频谱分析">
        <header className="immersive-analysis-heading">
          <h2>频谱分析 <small>/ SPECTRUM</small></h2>
          <div className="immersive-analysis-actions">
            <button type="button" onClick={cycleQuality} aria-pressed={qualityMode !== "auto"} title="切换声场画质档位（自动 / 高 / 均衡 / 节能）">{QUALITY_LABELS[qualityMode]}</button>
            <button aria-pressed={frozen} onClick={() => setFrozen((value) => !value)}>{frozen ? "继续分析" : "冻结画面"}</button>
          </div>
        </header>
        <div className="immersive-spectrum-legend"><span><i className="immersive-legend-bar" />瞬时频谱</span><span><i className="immersive-legend-peak" />峰值保持</span><span ref={analysis.frameTimeRef}>FRAME / --:--</span></div>
        <div className="immersive-canvas"><canvas ref={analysis.spectrumRef} tabIndex={0} role="img" aria-label="频谱，可用左右方向键查看频段" aria-describedby="immersive-spectrum-readout" onPointerMove={analysis.onPointerMove} onPointerLeave={analysis.onPointerLeave} onKeyDown={analysis.onKeyDown} /></div>
        <div className="immersive-analysis-readout"><output id="immersive-spectrum-readout" ref={analysis.frequencyRef}>20 Hz — 20 kHz · dBFS</output><span ref={analysis.statusRef}>等待音频信号</span></div>
      </section>
      <div className="immersive-analysis-bottom">
        <section className="immersive-field" aria-label="立体声场">
          <header className="immersive-analysis-heading"><h3>立体声场</h3><span>STEREO FIELD</span></header>
          <div className="immersive-field-body"><div className="immersive-canvas"><canvas ref={analysis.fieldBackgroundRef} aria-hidden="true" className="immersive-field-background" /><canvas ref={analysis.fieldRef} role="img" aria-label="左右声道矢量图" /></div><div className="immersive-correlation"><output aria-label="声道相关度" ref={analysis.correlationRef}>—</output><small>声道相关度</small></div></div>
        </section>
        <section className="immersive-levels" aria-label="声道电平">
          <header className="immersive-analysis-heading"><h3>声道电平</h3><span>RMS / PEAK · dBFS</span></header>
          <div className="immersive-canvas"><canvas ref={analysis.levelsRef} aria-hidden="true" /></div>
          <output ref={analysis.levelsTextRef} className="sr-only" aria-label="左右声道电平">等待音频信号</output>
        </section>
      </div>
    </div>
  );
}
