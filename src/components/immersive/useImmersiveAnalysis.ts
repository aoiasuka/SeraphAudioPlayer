import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import {
  createAdaptiveFieldQuality,
  fieldPixelRatio,
  resolveDynamicFieldPixelRatio,
  type FieldQualityMode,
} from "@/lib/analysis/fieldDensity";
import { createAnalysisFrameClock } from "@/lib/analysis/frameClock";
import { createAnalysisPerformance } from "@/lib/analysis/performance";
import { createAnalysisSession, pollVisualizer } from "@/lib/analysis/polling";
import { applyAnalysisFrame, createAnalysisView, stepAnalysisView } from "@/lib/analysis/view";
import { ANALYSIS_BIN_COUNT, SPECTRUM_DB_FLOOR, LEVEL_DB_FLOOR } from "@/lib/analysis/types";
import { binFreq, prepCanvas, resolveArchiveColors, spectrumBinFromX, type SpectrumGeometry } from "@/lib/analysis/render";
import type { CoverTheme } from "./coverTheme";
import { formatSeconds } from "@/lib/format";
import { isTauriRuntime } from "@/lib/tauri";
import { usePlayerStore } from "@/store/player";
import {
  createImmersiveFieldCache,
  drawImmersiveField,
  drawImmersiveFieldBackground,
  drawImmersiveLevels,
  drawImmersiveSpectrum,
  IMMERSIVE_FIELD_TRAIL_POOL_SIZE,
  levelLabel,
  type FieldTrailSample,
  type StaticLayerCache,
} from "./analysisRender";

const TEXT_UPDATE_INTERVAL_MS = 125;
const TRAIL_EXPIRE_MS = 1000 / 3;
const MAX_TRAIL_SAMPLES = IMMERSIVE_FIELD_TRAIL_POOL_SIZE;

export function useImmersiveAnalysis(playing: boolean, frozen: boolean, qualityMode: FieldQualityMode = "auto", theme?: CoverTheme | null) {
  const [context] = useState(() => ({
    view: createAnalysisView(),
    sessionId: createAnalysisSession(),
    trail: [] as FieldTrailSample[],
    lastScatterSource: null as Float32Array | null,
    frameTime: 0,
    fieldCache: createImmersiveFieldCache(),
    spectrumBg: { current: undefined as StaticLayerCache | undefined },
    levelsBg: { current: undefined as StaticLayerCache | undefined },
    quality: createAdaptiveFieldQuality({ slowDrawMs: 12, mode: qualityMode }),
    clock: createAnalysisFrameClock(),
    performance: createAnalysisPerformance("immersive"),
  }));
  const spectrumRef = useRef<HTMLCanvasElement>(null);
  const fieldRef = useRef<HTMLCanvasElement>(null);
  const fieldBackgroundRef = useRef<HTMLCanvasElement>(null);
  const levelsRef = useRef<HTMLCanvasElement>(null);
  const frequencyRef = useRef<HTMLOutputElement>(null);
  const correlationRef = useRef<HTMLOutputElement>(null);
  const statusRef = useRef<HTMLSpanElement>(null);
  const frameTimeRef = useRef<HTMLSpanElement>(null);
  const levelsTextRef = useRef<HTMLOutputElement>(null);
  const geometryRef = useRef<SpectrumGeometry>({ x0: 0, x1: 1 });
  const cursorRef = useRef<number | null>(null);
  const playingRef = useRef(playing);
  const frozenRef = useRef(frozen);
  playingRef.current = playing;
  frozenRef.current = frozen;

  const scheduleRef = useRef<(options?: { immediate?: boolean; spectrumOnly?: boolean }) => void>();

  useEffect(() => {
    let disposed = false;
    let backgroundKey = "";
    let lastTextAt = -Infinity;
    let lastMetaKey = "";
    let dirtyFull = true;
    let forceFull = true;
    let dirtySpectrum = true;
    const sizes = new Map<Element, { w: number; h: number }>();
    const colors = resolveArchiveColors(spectrumRef.current);
    let spectrumMs = 0;
    let fieldMs = 0;
    let levelsMs = 0;

    const setText = (node: HTMLElement | null, value: string) => {
      if (node && node.textContent !== value) node.textContent = value;
    };
    const draw = (ref: RefObject<HTMLCanvasElement>, painter: (ctx: CanvasRenderingContext2D, w: number, h: number) => void, minimumPixelRatio = 1, pixelRatioOverride?: number) => {
      const canvas = ref.current;
      if (!canvas?.parentElement) return;
      const start = context.performance.enabled ? performance.now() : 0;
      const prepared = prepCanvas(canvas, sizes.get(canvas.parentElement), minimumPixelRatio, pixelRatioOverride);
      if (prepared) painter(prepared.ctx, prepared.w, prepared.h);
      if (context.performance.enabled) {
        const elapsed = performance.now() - start;
        if (ref === spectrumRef) spectrumMs += elapsed;
        else if (ref === levelsRef) levelsMs += elapsed;
        else fieldMs += elapsed;
      }
    };

    const updateFrequencyReadout = () => {
      const { view } = context;
      const bin = cursorRef.current;
      if (bin === null) {
        setText(frequencyRef.current, "20 Hz — 20 kHz · dBFS");
        return;
      }
      const frequency = binFreq(bin, ANALYSIS_BIN_COUNT);
      const label = frequency >= 1000 ? `${(frequency / 1000).toFixed(2)} kHz` : `${Math.round(frequency)} Hz`;
      const db = view.spectrumDb[bin] ?? SPECTRUM_DB_FLOOR;
      setText(frequencyRef.current, `${label} / ${view.hasData ? db <= SPECTRUM_DB_FLOOR + 0.1 ? `≤ ${SPECTRUM_DB_FLOOR}` : db.toFixed(1) : "—"} dBFS`);
    };

    const updateStatusReadouts = (time: number, force: boolean) => {
      const { view } = context;
      const isPlaying = playingRef.current;
      const isFrozen = frozenRef.current;
      const metaKey = `${isPlaying}|${isFrozen}|${view.hasData}`;
      if (!force && metaKey === lastMetaKey && time - lastTextAt < TEXT_UPDATE_INTERVAL_MS) return;
      lastMetaKey = metaKey;
      lastTextAt = time;

      setText(frameTimeRef.current, `FRAME / ${view.hasData ? formatSeconds(context.frameTime) : "--:--"}`);
      setText(statusRef.current, isFrozen ? "FROZEN / 已冻结" : !isPlaying ? "PAUSED / 已暂停" : view.hasData && time / 1000 - view.lastFrameAt < 1 ? "LIVE / 实时" : "等待音频信号");
      const correlation = view.stereo.corr;
      setText(correlationRef.current, view.hasData ? `${correlation >= 0 ? "+" : ""}${correlation.toFixed(2)}` : "—");
      correlationRef.current?.parentElement?.classList.toggle("is-negative", view.hasData && correlation < 0);
      setText(levelsTextRef.current, `左声道 RMS ${levelLabel(view.levels.l.rmsDb, view.hasData)}，峰值 ${levelLabel(view.levels.l.holdDb, view.hasData)}；右声道 RMS ${levelLabel(view.levels.r.rmsDb, view.hasData)}，峰值 ${levelLabel(view.levels.r.holdDb, view.hasData)} dBFS`);
    };

    const clearPending = () => context.clock.cancel();

    const requestFrame = () => {
      if (!disposed && document.visibilityState !== "hidden") {
        context.clock.request(render);
      }
    };

    const render = (time: number) => {
      if (disposed || document.visibilityState === "hidden") return;
      const isPlaying = playingRef.current;
      const isFrozen = frozenRef.current;
      const qualityProfile = context.quality.current();
      const clock = context.clock;
      const interval = clock.interval();

      const dueForFull = forceFull || clock.due(time);
      if (!dueForFull) {
        requestFrame();
        return;
      }
      if (dirtySpectrum && !dirtyFull && isFrozen) {
        // 游标与音频共用 60 FPS 节奏，冻结时只重画频谱。
        clock.commit(time);
        dirtySpectrum = false;
        draw(spectrumRef, (ctx, w, h) => {
          geometryRef.current = drawImmersiveSpectrum(ctx, w, h, context.view, colors, cursorRef.current, context.spectrumBg);
        });
        updateFrequencyReadout();
        if (dirtyFull || (!isFrozen && context.view.hasData && (isPlaying || context.trail.length > 0))) {
          requestFrame();
        }
        return;
      }

      const drawStart = performance.now();
      spectrumMs = fieldMs = levelsMs = 0;
      const frameGapMs = clock.commit(time);
      const wasForced = forceFull;
      dirtyFull = false;
      forceFull = false;
      dirtySpectrum = false;

      const { view, trail } = context;
      if (!isFrozen) {
        stepAnalysisView(view, time / 1000);
        const latestSource = view.stereo.pts;
        if (latestSource.length > 0 && latestSource !== context.lastScatterSource && isPlaying) {
          context.lastScatterSource = latestSource;
          trail.push({ points: latestSource, capturedAtMs: time });
          if (trail.length > MAX_TRAIL_SAMPLES) trail.shift();
        }
        while (trail.length > 0 && time - trail[0]!.capturedAtMs > TRAIL_EXPIRE_MS) {
          trail.shift();
        }
      }

      const dynamicFieldRatio = resolveDynamicFieldPixelRatio(window.devicePixelRatio, qualityProfile.maxPixelRatio);

      // 静态边框保持高精度，但只在尺寸/DPI 改变时绘制；动态显示层直接使用降档后的分辨率。
      draw(fieldBackgroundRef, (ctx, w, h) => {
        const key = `${w}|${h}|${fieldPixelRatio(window.devicePixelRatio)}|${colors.line}|${colors.ink}`;
        if (key !== backgroundKey) {
          drawImmersiveFieldBackground(ctx, w, h, colors);
          backgroundKey = key;
        }
      }, fieldPixelRatio(window.devicePixelRatio));

      draw(spectrumRef, (ctx, w, h) => {
        geometryRef.current = drawImmersiveSpectrum(ctx, w, h, view, colors, cursorRef.current, context.spectrumBg);
      });
      draw(fieldRef, (ctx, w, h) => drawImmersiveField(ctx, w, h, colors, trail, {
        cache: context.fieldCache,
        maxPoints: qualityProfile.maxPoints,
        trailFrames: MAX_TRAIL_SAMPLES,
        trailMs: qualityProfile.trailMs,
        dynamicPixelRatio: dynamicFieldRatio,
        nowMs: time,
        background: false,
      }), 1, dynamicFieldRatio);
      draw(levelsRef, (ctx, w, h) => drawImmersiveLevels(ctx, w, h, view, colors, context.levelsBg));

      updateFrequencyReadout();
      updateStatusReadouts(time, false);
      if (context.performance.enabled) context.performance.draw({
        nowMs: time, refreshIntervalMs: interval, targetIntervalMs: interval, frameGapMs,
        drawMs: performance.now() - drawStart, spectrumMs, fieldMs, levelsMs,
        tier: qualityProfile.tier, pixelRatio: dynamicFieldRatio, points: Math.min(qualityProfile.maxPoints, view.stereo.count),
        cacheHits: context.fieldCache.hits, cacheMisses: context.fieldCache.misses,
      });

      if (isPlaying && !isFrozen && view.hasData && !wasForced) {
        context.quality.record({
          drawMs: performance.now() - drawStart,
          frameGapMs,
          targetIntervalMs: interval,
          upgradeTargetIntervalMs: interval,
          nowMs: time,
        });
      }

      // 无数据、冻结或暂停且余晖衰尽后停帧；新的音频帧、尺寸和游标仍能唤醒绘制。
      const decaying = view.peakHoldDb.some((value) => value > SPECTRUM_DB_FLOOR + 0.15)
        || view.levels.l.holdDb > LEVEL_DB_FLOOR + 0.15 || view.levels.r.holdDb > LEVEL_DB_FLOOR + 0.15
        || trail.length > 0;
      if (!isFrozen && view.hasData && (isPlaying || decaying)) {
        requestFrame();
      }
    };

    function schedule(options: { immediate?: boolean; spectrumOnly?: boolean } = {}) {
      if (disposed || document.visibilityState === "hidden") return;
      if (options.spectrumOnly) {
        dirtySpectrum = true;
        requestFrame();
        return;
      }
      dirtyFull = true;
      if (options.immediate !== false) {
        forceFull = true;
        context.clock.resetDraw();
        requestFrame();
      } else {
        requestFrame();
      }
    }

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) sizes.set(entry.target, { w: entry.contentRect.width, h: entry.contentRect.height });
      schedule({ immediate: true });
    });
    for (const ref of [spectrumRef, fieldRef, levelsRef]) {
      const parent = ref.current?.parentElement;
      if (parent) {
        sizes.set(parent, { w: parent.clientWidth, h: parent.clientHeight });
        observer.observe(parent);
      }
    }
    const onVisibilityChange = () => {
      clearPending();
      if (document.visibilityState !== "hidden") {
        context.clock.reset();
        context.quality.reset();
        schedule({ immediate: true });
      }
    };
    const onResize = () => {
      context.clock.reset();
      context.quality.reset();
      schedule({ immediate: true });
    };
    scheduleRef.current = schedule;
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("resize", onResize);
    schedule({ immediate: true });
    return () => {
      disposed = true;
      clearPending();
      observer.disconnect();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("resize", onResize);
      if (scheduleRef.current === schedule) scheduleRef.current = undefined;
    };
  }, [context, theme]);

  useEffect(() => {
    context.quality.setMode(qualityMode);
    scheduleRef.current?.({ immediate: true });
  }, [context, qualityMode]);

  useEffect(() => {
    context.quality.reset();
    context.clock.reset();
    scheduleRef.current?.({ immediate: true });
  }, [context, playing, frozen]);

  useEffect(() => {
    // 桌面只显示真实引擎帧；浏览器无音频后端时保持等待状态。
    if (!isTauriRuntime() || !playing || frozen) return;
    return pollVisualizer("get_analysis_frame", context.sessionId, (frame) => {
      const nowMs = performance.now();
      applyAnalysisFrame(context.view, frame, nowMs / 1000);
      context.frameTime = usePlayerStore.getState().currentTime;
      if (frame.scatter.length >= 2) {
        const latest = context.view.stereo.pts;
        context.lastScatterSource = latest;
        context.trail.push({ points: latest, capturedAtMs: nowMs });
        if (context.trail.length > MAX_TRAIL_SAMPLES) context.trail.shift();
      }
      scheduleRef.current?.({ immediate: false });
    }, () => ({ spectrum: true, loudness: false, levels: true, field: true, scope: false,
      fieldPoints: context.quality.current().maxPoints, intervalMs: context.quality.current().dataIntervalMs }),
    { onPoll: (sample) => context.performance.poll(sample) });
  }, [context, playing, frozen]);

  const onPointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
    cursorRef.current = spectrumBinFromX(event.clientX - event.currentTarget.getBoundingClientRect().left, geometryRef.current, ANALYSIS_BIN_COUNT);
    scheduleRef.current?.({ spectrumOnly: true });
  };
  const onPointerLeave = () => {
    cursorRef.current = null;
    scheduleRef.current?.({ spectrumOnly: true });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLCanvasElement>) => {
    let bin = cursorRef.current ?? Math.floor(ANALYSIS_BIN_COUNT / 2);
    if (event.key === "ArrowLeft") bin -= 1;
    else if (event.key === "ArrowRight") bin += 1;
    else if (event.key === "Home") bin = 0;
    else if (event.key === "End") bin = ANALYSIS_BIN_COUNT - 1;
    else return;
    event.preventDefault();
    cursorRef.current = Math.max(0, Math.min(ANALYSIS_BIN_COUNT - 1, bin));
    scheduleRef.current?.({ spectrumOnly: true });
  };
  return { spectrumRef, fieldRef, fieldBackgroundRef, levelsRef, frequencyRef, correlationRef, statusRef, frameTimeRef, levelsTextRef, onPointerMove, onPointerLeave, onKeyDown };
}
