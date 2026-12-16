import { VISUALIZER_POLL_INTERVAL_MS } from "@/lib/analysis/polling";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  binFreq,
  drawLevelsMeter,
  drawLoudnessDeviationBar,
  drawOscilloscope,
  drawSoundField,
  drawSoundFieldBackground,
  drawSpectrogram,
  drawSpectrumChart,
  drawVuMeter,
  formatFreq,
  prepCanvas,
  resolveArchiveColors,
  spectrumBinFromX,
  type ArchiveColors,
  type SpectrumGeometry,
} from "@/lib/analysis/render";
import { createAnalysisSimulator } from "@/lib/analysis/simulator";
import {
  applyAnalysisFrame,
  createAnalysisView,
  resetAnalysisSession,
  stepAnalysisView,
} from "@/lib/analysis/view";
import {
  ANALYSIS_BIN_COUNT,
  HISTORY_ROWS,
  HISTORY_WINDOW_SEC,
  scopeWindow,
  LEVEL_DB_FLOOR,
  SPECTRUM_DB_FLOOR,
} from "@/lib/analysis/types";
import { isTauriRuntime } from "@/lib/tauri";
import {
  PAGE_FIELD_POINTS,
  createAdaptiveFieldQuality,
  resolveDynamicFieldPixelRatio,
  type FieldQualityMode,
} from "@/lib/analysis/fieldDensity";
import { createAnalysisFrameClock } from "@/lib/analysis/frameClock";
import { createAnalysisPerformance } from "@/lib/analysis/performance";
import {
  createScatterFrameCache,
  type ScatterTrailSample,
  type StaticLayerCache,
} from "@/lib/analysis/canvasCache";
import { createAnalysisSession, pollVisualizer, visualizerPoller } from "@/lib/analysis/polling";
import { cn } from "@/lib/utils";
import {
  useAnalysisSettingsStore,
  type AnalysisPanelId,
} from "@/store/analysisSettings";
import { usePlayerStore } from "@/store/player";
import { useImmersiveStore } from "@/store/immersive";
import { labels, useSplitBoard } from "./AnalysisLayoutEditor";
import { LayoutLock, LayoutMenu, LayoutNotice } from "./AnalysisLayoutControls";

const POLL_INTERVAL_MS = VISUALIZER_POLL_INTERVAL_MS;
const PAGE_TRAIL_SLOTS = Math.ceil(280 / POLL_INTERVAL_MS) * 2 + 2;

const fmt1 = (value: number | null) => (value === null ? "--.-" : value.toFixed(1));

/** 面板套壳：档案编号 + 标题 + 右侧实时读数位 */
function Panel({
  id, onDragStart, onEditSize, compact,
  no,
  title,
  help,
  metaRef,
  metaText,
  actions,
  bodyClassName,
  onToggleSolo,
  className,
  style,
  children,
}: {
  id: AnalysisPanelId;
  onDragStart?: React.PointerEventHandler;
  onEditSize?: () => void;
  compact: boolean;
  no: string;
  help?: string;
  title: string;
  metaRef?: React.MutableRefObject<HTMLSpanElement | null>;
  metaText?: string;
  actions?: React.ReactNode;
  bodyClassName?: string;
  onToggleSolo: () => void;
  className?: string;
  style?: React.CSSProperties;
  children: React.ReactNode;
}) {
  return (
    <section
      data-panel={id}
      data-compact={compact || undefined}
      onContextMenu={event => {
        if (!onEditSize || (event.target as Element).closest("button, select, input")) return;
        event.preventDefault();
        onEditSize();
      }}
      onDoubleClick={event => { if ((event.target as Element).closest("canvas")) onToggleSolo(); }}
      style={style}
      className={cn(
        "absolute grid min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)] overflow-hidden bg-card",
        className
      )}
    >
      <header
        onPointerDown={onDragStart}
        className="flex shrink-0 select-none items-center gap-1.5 border-b-[1.5px] border-line px-2 py-1"
        onDoubleClick={(event) => {
          if (!(event.target as Element).closest("button")) onToggleSolo();
        }}
      >
        <span className="shrink-0 bg-ink px-1.5 py-0.5 font-tw text-[9px] font-bold tracking-[2px] text-paper">
          {no}
        </span>
        <h2
          data-short={labels[id]}
          title={`${title} · ${onEditSize ? "拖动调整布局，右键或按 F2 设置尺寸。" : ""}双击或按 Enter 切换 Solo`}
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.repeat) onToggleSolo();
            if (event.key === "F2" && onEditSize) { event.preventDefault(); onEditSize(); }
          }}
          className="cursor-pointer truncate font-tw text-[10px] font-bold tracking-[1px] text-ink2 hover:text-stamp focus-visible:outline-stamp"
        >
          {title}
        </h2>
        {help && (
          <div className="group">
            <button
              type="button"
              aria-label="响度积分说明"
              aria-describedby="loudness-help"
              className="grid size-4 place-items-center rounded-full border border-ink3 font-tw text-[11px] font-bold leading-none text-ink2 hover:text-stamp focus-visible:outline-stamp"
            >?</button>
            <span
              id="loudness-help"
              role="tooltip"
              className="pointer-events-none invisible absolute inset-x-2 top-7 z-10 bg-ink px-3 py-2 text-xs leading-relaxed text-paper group-hover:visible group-focus-within:visible"
            >{help}</span>
          </div>
        )}
        {(metaText || metaRef) && <span
          ref={metaRef}
          className={cn("ml-auto truncate font-tw text-[10px] font-bold text-brown", actions && "min-w-0 shrink-[3]")}
        >
          {metaText ?? ""}
        </span>}
        {actions && <div className="ml-auto flex shrink-0 gap-1">{actions}</div>}
      </header>
      <div className={cn("flex flex-col p-2", help ? "flex-auto justify-evenly" : "min-h-0 flex-1", bodyClassName)}>
        {children}
      </div>
    </section>
  );
}

function ModeTab({
  active,
  label,
  onClick,
  compact,
}: {
  active: boolean;
  label: string;
  onClick: () => void;
  compact?: boolean;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "border-[1.5px] px-2.5 py-0.5 font-tw text-[10px] font-bold tracking-[1.5px] transition-colors",
        compact && "px-1 py-0 tracking-normal",
        active
          ? "border-ink bg-ink text-paper"
          : "border-line bg-card text-ink2 hover:border-ink hover:text-ink"
      )}
    >
      {label}
    </button>
  );
}

/** 设置浮层里的档案风勾选行 */
function SettingToggle({
  label,
  checked,
  onChange,
  indent,
}: {
  label: string;
  checked: boolean;
  onChange: (value: boolean) => void;
  indent?: boolean;
}) {
  return (
    <label
      className={cn(
        "flex cursor-pointer items-center gap-2 py-0.5 font-tw text-[11px] text-ink2 hover:text-ink",
        indent && "pl-5"
      )}
    >
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="sr-only"
      />
      <span
        aria-hidden
        className={cn(
          "flex h-3.5 w-3.5 shrink-0 items-center justify-center border-[1.5px] border-ink text-[9px] font-bold leading-none",
          checked ? "bg-ink text-paper" : "bg-card text-transparent"
        )}
      >
        ×
      </span>
      <span className="truncate">{label}</span>
    </label>
  );
}

/**
 * 声学分析页：响度（EBU R128）/ 电平（条表·VU）/ 声场 / 频谱 / 瀑布 / 示波器
 * 六仪表。桌面运行时由播放输出的真实样本驱动（get_analysis_frame ~30fps 轮询）；
 * 纯浏览器开发模式回退到内置模拟信号源。面板可见性与显示内容由
 * 声学分析设置（页眉「仪表」浮层）控制并持久化。
 */
export function AnalysisPage() {
  const immersiveOpen = useImmersiveStore((s) => s.isOpen);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const currentTrackId = usePlayerStore((s) => s.currentTrack()?.id ?? null);
  // 曲目身份是会话生命周期键：切歌必须换新 ID，不能沿用旧请求的身份。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const sessionId = useMemo(() => createAnalysisSession(), [currentTrackId]);

  const settings = useAnalysisSettingsStore();
  const pageRef = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<"settings" | "layout" | null>(null);
  const settingsOpen = menu === "settings";
  const settingsBoxRef = useRef<HTMLDivElement | null>(null);
  const { panels, levelsMode, fieldMode, spectrogramMode, scopeSplit } = settings;
  const {
    loudnessTarget, loudnessShowDeviation, levelsShowPeak, levelsShowRms,
    fieldShowCorrelation, spectrumShowPeakHold, scopeTrigger, fieldQualityMode,
    setPanelVisible,
  } = settings;
  const [solo, setSolo] = useState<AnalysisPanelId | null>(null);
  const scrollBeforeSolo = useRef({ top: 0, left: 0 });
  const { viewport, boardProps, panel, overlay, order } = useSplitBoard(
    settings.root, settings.setRoot, settings.locked || immersiveOpen, solo
  );
  const visibleCount = order.length;
  const editingEnabled = !solo && !settings.locked && !immersiveOpen;
  useEffect(() => {
    if (!editingEnabled) return;
    const onHistoryKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.altKey || !(e.ctrlKey || e.metaKey)) return;
      const key = e.key.toLowerCase();
      if (key !== "z" && (key !== "y" || e.shiftKey)) return;
      const target = e.target;
      if (!(target instanceof HTMLElement) ||
          (target !== document.body && !pageRef.current?.contains(target)) ||
          target.isContentEditable || target.closest("input, textarea, select, [contenteditable]") ||
          document.querySelector('[role="dialog"], [role="menu"]')) return;
      e.preventDefault();
      if (e.repeat) return;
      const state = useAnalysisSettingsStore.getState();
      if (key === "y" || e.shiftKey) {
        if (state.future.length) state.redo();
      } else if (state.past.length) state.undo();
    };
    window.addEventListener("keydown", onHistoryKey);
    return () => window.removeEventListener("keydown", onHistoryKey);
  }, [editingEnabled]);

  const compactLoudness = panel("loudness").compact;
  const panelProps = (id: AnalysisPanelId) => ({
    id, ...panel(id),
    onToggleSolo: () => {
      if (!solo) scrollBeforeSolo.current = {
        top: viewport.current?.scrollTop ?? 0, left: viewport.current?.scrollLeft ?? 0,
      };
      setSolo(solo === id ? null : id);
    },
  });

  useLayoutEffect(() => {
    if (viewport.current) {
      viewport.current.scrollTop = solo ? 0 : scrollBeforeSolo.current.top;
      viewport.current.scrollLeft = solo ? 0 : scrollBeforeSolo.current.left;
    }
  }, [solo, viewport]);

  useEffect(() => {
    if (!solo || immersiveOpen) return;
    const exit = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSolo(null);
    };
    window.addEventListener("keydown", exit);
    return () => window.removeEventListener("keydown", exit);
  }, [solo, immersiveOpen]);

  // 指针预览会频繁重渲染，历史缓冲和声场缓存只在挂载时分配一次。
  const [view] = useState(createAnalysisView);
  const colorsRef = useRef<ArchiveColors | null>(null);
  const trailRef = useRef<ScatterTrailSample[]>([]);
  const lastScatterSourceRef = useRef<Float32Array | null>(null);
  const cursorBinRef = useRef<number | null>(null);
  const spectrumGeomRef = useRef<SpectrumGeometry | null>(null);
  const spectrumBgRef = useRef<StaticLayerCache | undefined>(undefined);
  const levelsBgRef = useRef<StaticLayerCache | undefined>(undefined);
  const [fieldCache] = useState(() => createScatterFrameCache(PAGE_TRAIL_SLOTS));
  const [clock] = useState(createAnalysisFrameClock);
  const [analysisPerformance] = useState(() => createAnalysisPerformance("page"));
  const [fieldQuality] = useState(() => createAdaptiveFieldQuality({ slowDrawMs: 14, mode: fieldQualityMode }));
  const heatCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const spectroCacheRef = useRef<{ canvas: HTMLCanvasElement; key: string } | null>(
    null
  );
  const lastTextAtRef = useRef(-Infinity);
  const wakeLoopRef = useRef<((spectrumOnly?: boolean, immediate?: boolean) => void) | null>(null);

  useEffect(() => {
    fieldQuality.setMode(fieldQualityMode);
    clock.resetDraw();
    wakeLoopRef.current?.();
  }, [clock, fieldQuality, fieldQualityMode]);

  // 设置项经 ref 供渲染循环读取（不重建 rAF 循环）
  const optsRef = useRef({
    fieldMode,
    fieldShowCorrelation,
    spectrogramMode,
    levelsMode,
    levelsShowPeak,
    levelsShowRms,
    spectrumShowPeakHold,
    scopeSplit,
    scopeTrigger,
    solo,
    standby: false,
    visibleCount,
  });
  optsRef.current.fieldMode = fieldMode;
  optsRef.current.fieldShowCorrelation = fieldShowCorrelation;
  optsRef.current.spectrogramMode = spectrogramMode;
  optsRef.current.levelsMode = levelsMode;
  optsRef.current.levelsShowPeak = levelsShowPeak;
  optsRef.current.levelsShowRms = levelsShowRms;
  optsRef.current.spectrumShowPeakHold = spectrumShowPeakHold;
  optsRef.current.scopeSplit = scopeSplit;
  optsRef.current.scopeTrigger = scopeTrigger;
  optsRef.current.solo = solo;
  optsRef.current.visibleCount = visibleCount;

  const loudBarCanvas = useRef<HTMLCanvasElement | null>(null);
  const levelsCanvas = useRef<HTMLCanvasElement | null>(null);
  const fieldCanvas = useRef<HTMLCanvasElement | null>(null);
  const fieldBackgroundCanvas = useRef<HTMLCanvasElement | null>(null);
  const spectrumCanvas = useRef<HTMLCanvasElement | null>(null);
  const cascadeCanvas = useRef<HTMLCanvasElement | null>(null);
  const scopeCanvas = useRef<HTMLCanvasElement | null>(null);

  const loudMeta = useRef<HTMLSpanElement | null>(null);
  const scopeMeta = useRef<HTMLSpanElement | null>(null);
  const spectrumMeta = useRef<HTMLSpanElement | null>(null);
  const readouts = useRef<Record<string, HTMLElement | null>>({});
  const setReadout = (key: string) => (el: HTMLElement | null) => {
    readouts.current[key] = el;
  };

  view.loud.target = loudnessTarget;

  // 画布容器尺寸：ResizeObserver 缓存，渲染循环零 layout 读取
  const sizesRef = useRef(new WeakMap<Element, { w: number; h: number }>());
  const roRef = useRef<ResizeObserver | null>(null);
  const observeBox = (el: HTMLDivElement | null) => {
    if (!el || typeof ResizeObserver === "undefined") return;
    roRef.current ??= new ResizeObserver((entries) => {
      for (const entry of entries) {
        sizesRef.current.set(entry.target, {
          w: entry.contentRect.width,
          h: entry.contentRect.height,
        });
      }
      wakeLoopRef.current?.();
    });
    roRef.current.observe(el);
  };
  useEffect(() => () => roRef.current?.disconnect(), []);

  const standby = isTauriRuntime() && !isPlaying;
  optsRef.current.standby = standby;

  useEffect(() => {
    clock.resetDraw();
    fieldQuality.reset();
    wakeLoopRef.current?.();
  }, [clock, fieldQuality, standby, solo, visibleCount, fieldMode, fieldShowCorrelation, spectrogramMode, levelsMode, levelsShowPeak, levelsShowRms, spectrumShowPeakHold, scopeSplit, scopeTrigger, loudnessTarget]);

  // 数据泵：桌面轮询后端；纯浏览器用模拟器
  useEffect(() => {
    if (visibleCount === 0 || immersiveOpen) return undefined;
    const deliver = (frame: Parameters<typeof applyAnalysisFrame>[1]) => {
      const nowMs = performance.now();
      applyAnalysisFrame(view, frame, nowMs / 1000);
      if (panels.field && (!optsRef.current.solo || optsRef.current.solo === "field") && frame.scatter.length >= 2) {
        lastScatterSourceRef.current = view.stereo.pts;
        trailRef.current.push({ points: view.stereo.pts, capturedAtMs: nowMs });
        if (trailRef.current.length > PAGE_TRAIL_SLOTS) trailRef.current.shift();
      }
      wakeLoopRef.current?.(false, false);
    };
    if (isTauriRuntime()) {
      if (!isPlaying) return undefined;
      return pollVisualizer("get_analysis_frame", sessionId,
        deliver, () => {
          // 同一轮询动态切换，保留响度积分与已开启的瀑布历史。
          const focus = optsRef.current.solo;
          const field = panels.field && (!focus || focus === "field");
          const quality = fieldQuality.current();
          return {
            spectrum: panels.spectrogram || (panels.spectrum && (!focus || focus === "spectrum")),
            loudness: panels.loudness,
            levels: panels.levels && (!focus || focus === "levels"),
            field,
            scope: panels.scope && (!focus || focus === "scope"),
            fieldPoints: field ? Math.min(PAGE_FIELD_POINTS, quality.maxPoints) : 0,
            intervalMs: quality.dataIntervalMs,
          };
        }, { onPoll: (sample) => analysisPerformance.poll(sample) });
    }
    const simulator = createAnalysisSimulator();
    return visualizerPoller.start({
      intervalMs: POLL_INTERVAL_MS,
      read: async () => simulator.next(POLL_INTERVAL_MS / 1000),
      onData: deliver,
    });
  }, [view, fieldQuality, isPlaying, sessionId, panels.spectrum, panels.spectrogram, panels.loudness, panels.levels, panels.field, panels.scope, visibleCount, immersiveOpen, analysisPerformance]);

  // 换曲目：后端通过 sessionId 原子切换会话，前端同步清空显示。
  useLayoutEffect(() => {
    resetAnalysisSession(view);
    trailRef.current = [];
    lastScatterSourceRef.current = null;
    lastTextAtRef.current = -Infinity;
    wakeLoopRef.current?.();
  }, [view, currentTrackId]);

  // 设置浮层外点关闭
  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!settingsBoxRef.current?.contains(event.target as Node)) setMenu(null);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setMenu(null); };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  // 渲染循环：节流步进弹道学 + 画可见画布 + 刷新数字读数
  useEffect(() => {
    if (immersiveOpen) return;
    let disposed = false;
    let forceDraw = true;
    let backgroundKey = "";
    let backgroundNode: HTMLCanvasElement | null = null;
    let spectrumMs = 0;
    let fieldMs = 0;
    let levelsMs = 0;
    const requestFrame = () => {
      if (!disposed && document.visibilityState !== "hidden") clock.request(renderLoop);
    };

    const drawCanvas = (
      id: AnalysisPanelId,
      canvasRef: React.RefObject<HTMLCanvasElement | null>,
      painter: (ctx: CanvasRenderingContext2D, w: number, h: number) => void,
      pixelRatioOverride?: number
    ) => {
      if (optsRef.current.solo && optsRef.current.solo !== id) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const startedAt = analysisPerformance.enabled ? performance.now() : 0;
      const size = canvas.parentElement
        ? sizesRef.current.get(canvas.parentElement)
        : undefined;
      const prepared = prepCanvas(canvas, size, 1, pixelRatioOverride);
      if (!prepared) return;
      painter(prepared.ctx, prepared.w, prepared.h);
      if (analysisPerformance.enabled) {
        const elapsed = performance.now() - startedAt;
        if (canvasRef === spectrumCanvas) spectrumMs += elapsed;
        else if (canvasRef === levelsCanvas) levelsMs += elapsed;
        else if (canvasRef === fieldCanvas || canvasRef === fieldBackgroundCanvas) fieldMs += elapsed;
      }
    };

    const updateSpectrumCursorMeta = (view: ReturnType<typeof createAnalysisView>) => {
      if (spectrumMeta.current) {
        const bin = cursorBinRef.current;
        spectrumMeta.current.textContent =
          bin === null
            ? `${ANALYSIS_BIN_COUNT} BANDS · 20Hz–20kHz`
            : `${formatFreq(binFreq(bin, ANALYSIS_BIN_COUNT))} Hz · ${(view.spectrumDb[bin] ?? SPECTRUM_DB_FLOOR).toFixed(1)} dB`;
      }
    };

    const renderLoop = (nowMs: number) => {
      if (disposed || document.visibilityState === "hidden") return;
      const now = nowMs / 1000;
      const opts = optsRef.current;
      if (opts.visibleCount === 0) return;
      const colors = (colorsRef.current ??= resolveArchiveColors());
      const qualityProfile = fieldQuality.current();
      const targetIntervalMs = clock.interval();
      const due = forceDraw || clock.due(nowMs);

      if (!due) {
        requestFrame();
        return;
      }
      const wasForced = forceDraw;
      forceDraw = false;
      const frameGapMs = clock.commit(nowMs);

      const drawStart = performance.now();
      spectrumMs = fieldMs = levelsMs = 0;
      stepAnalysisView(view, now);

      // 声场余晖：按真实时间窗口（约 250ms）保持分帧离屏缓存
      const trail = trailRef.current;
      if ((!opts.solo || opts.solo === "field") && !opts.standby && view.stereo.pts.length > 0 && view.stereo.pts !== lastScatterSourceRef.current) {
        lastScatterSourceRef.current = view.stereo.pts;
        trail.push({ points: view.stereo.pts, capturedAtMs: nowMs });
        if (trail.length > PAGE_TRAIL_SLOTS) trail.shift();
      }
      while (trail.length > 0 && nowMs - trail[0]!.capturedAtMs > 280) {
        trail.shift();
      }

      drawCanvas("loudness", loudBarCanvas, (ctx, w, h) =>
        drawLoudnessDeviationBar(ctx, w, h, view, colors)
      );
      drawCanvas("levels", levelsCanvas, (ctx, w, h) => {
        if (opts.levelsMode === "vu") {
          drawVuMeter(ctx, w, h, view, colors);
        } else {
          drawLevelsMeter(ctx, w, h, view, colors, {
            showPeak: opts.levelsShowPeak,
            showRms: opts.levelsShowRms,
          }, levelsBgRef);
        }
      });
      const dynRatio = resolveDynamicFieldPixelRatio(window.devicePixelRatio || 1, qualityProfile.maxPixelRatio);
      const pageMaxPoints = Math.min(PAGE_FIELD_POINTS, qualityProfile.maxPoints);
      drawCanvas("field", fieldBackgroundCanvas, (ctx, w, h) => {
        const key = `${w}|${h}|${window.devicePixelRatio}|${opts.fieldMode}|${opts.fieldShowCorrelation}|${colors.ink}|${colors.line}`;
        if (backgroundKey !== key || backgroundNode !== fieldBackgroundCanvas.current) {
          drawSoundFieldBackground(ctx, w, h, colors, opts.fieldMode, opts.fieldShowCorrelation);
          backgroundKey = key;
          backgroundNode = fieldBackgroundCanvas.current;
        }
      });
      drawCanvas("field", fieldCanvas, (ctx, w, h) =>
        drawSoundField(
          ctx,
          w,
          h,
          view,
          colors,
          opts.fieldMode,
          trail,
          opts.fieldShowCorrelation,
          {
            cache: fieldCache,
            maxPoints: pageMaxPoints,
            trailFrames: PAGE_TRAIL_SLOTS,
            trailMs: Math.min(280, qualityProfile.trailMs),
            dynamicPixelRatio: dynRatio,
            nowMs,
            background: false,
          }
        )
      , dynRatio);
      drawCanvas("spectrum", spectrumCanvas, (ctx, w, h) => {
        spectrumGeomRef.current = drawSpectrumChart(
          ctx,
          w,
          h,
          view,
          colors,
          cursorBinRef.current,
          { showPeakHold: opts.spectrumShowPeakHold },
          spectrumBgRef
        );
      });
      drawCanvas("scope", scopeCanvas, (ctx, w, h) =>
        drawOscilloscope(ctx, w, h, view, colors, {
          split: opts.scopeSplit,
          trigger: opts.scopeTrigger,
        })
      );
      drawCanvas("spectrogram", cascadeCanvas, (ctx, w, h) => {
        // 瀑布离屏缓存：仅在走纸推进 / 模式 / 尺寸变化时重绘（~11fps），其余帧 blit
        const dpr = window.devicePixelRatio || 1;
        const key = `${view.historyVersion}|${opts.spectrogramMode}|${w}x${h}|${dpr}`;
        let cache = spectroCacheRef.current;
        if (!cache) {
          cache = { canvas: document.createElement("canvas"), key: "" };
          spectroCacheRef.current = cache;
        }
        if (cache.key !== key) {
          const cacheW = Math.max(1, Math.round(w * dpr));
          const cacheH = Math.max(1, Math.round(h * dpr));
          if (cache.canvas.width !== cacheW || cache.canvas.height !== cacheH) {
            cache.canvas.width = cacheW;
            cache.canvas.height = cacheH;
          }
          const cacheCtx = cache.canvas.getContext("2d");
          if (!cacheCtx) return;
          cacheCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
          heatCanvasRef.current ??= document.createElement("canvas");
          drawSpectrogram(
            cacheCtx,
            w,
            h,
            view,
            colors,
            opts.spectrogramMode,
            heatCanvasRef.current
          );
          cache.key = key;
        }
        ctx.clearRect(0, 0, w, h);
        ctx.drawImage(cache.canvas, 0, 0, w, h);
      });

      if (!opts.standby && view.hasData && !wasForced) {
        fieldQuality.record({
          drawMs: performance.now() - drawStart,
          frameGapMs,
          targetIntervalMs,
          upgradeTargetIntervalMs: targetIntervalMs,
          nowMs,
        });
      }
      if (analysisPerformance.enabled) analysisPerformance.draw({
        nowMs, refreshIntervalMs: targetIntervalMs, targetIntervalMs, frameGapMs,
        drawMs: performance.now() - drawStart, spectrumMs, fieldMs, levelsMs,
        tier: qualityProfile.tier, pixelRatio: dynRatio, points: Math.min(pageMaxPoints, view.stereo.count),
        cacheHits: fieldCache.hits, cacheMisses: fieldCache.misses,
      });

      if (!opts.solo || opts.solo === "spectrum") updateSpectrumCursorMeta(view);
      if ((!opts.solo || opts.solo === "scope") && scopeMeta.current) {
        const { seconds } = scopeWindow(view.wave, opts.scopeTrigger);
        const duration = seconds ? (seconds * 1000).toFixed(1) + "MS" : "--";
        const text = duration + (opts.scopeTrigger ? " 锁相" : " 走带");
        if (scopeMeta.current.textContent !== text) scopeMeta.current.textContent = text;
      }

      // 非游标数字读数节流至 ~8Hz，减少高频 DOM textContent 刷新
      if (nowMs - lastTextAtRef.current >= 125) {
        lastTextAtRef.current = nowMs;
        const nodes = readouts.current;
        const set = (key: string, text: string) => {
          const el = nodes[key];
          if (el && el.textContent !== text) el.textContent = text;
        };
        set("loudM", fmt1(view.loud.m));
        set("loudS", fmt1(view.loud.s));
        set("loudI", fmt1(view.loud.i));
        set("loudLra", view.loud.lra === null ? "-.-" : view.loud.lra.toFixed(1));
        set("loudTp", fmt1(view.loud.tpMax));
        set("peakL", fmt1(view.levels.l.holdDb));
        set("peakR", fmt1(view.levels.r.holdDb));
        set("rmsL", fmt1(view.levels.l.rmsDb));
        set("rmsR", fmt1(view.levels.r.rmsDb));

        const over = view.loud.tpMax !== null && view.loud.tpMax > -1;
        nodes.overFlag?.classList.toggle("bg-stamp", over);
        nodes.overFlag?.classList.toggle("border-stamp", over);
        nodes.overFlag?.classList.toggle("text-paper", over);
        nodes.clipFlag?.classList.toggle("bg-stamp", view.levels.clip);
        nodes.clipFlag?.classList.toggle("border-stamp", view.levels.clip);
        nodes.clipFlag?.classList.toggle("text-paper", view.levels.clip);

        if (loudMeta.current) {
          const dev = view.loud.i === null ? null : view.loud.i - view.loud.target;
          loudMeta.current.textContent =
            dev === null ? "" : `Δ TARGET ${dev >= 0 ? "+" : ""}${dev.toFixed(1)} LU`;
        }
      }
      const decaying = trail.length > 0 || view.wave.points > 0 || view.stereo.pts.length > 0
        || view.peakHoldDb.some((value) => value > SPECTRUM_DB_FLOOR + 0.15)
        || view.levels.l.holdDb > LEVEL_DB_FLOOR + 0.15 || view.levels.r.holdDb > LEVEL_DB_FLOOR + 0.15;
      if (view.hasData && (!opts.standby || decaying)) requestFrame();
    };
    wakeLoopRef.current = (spectrumOnly, immediate = true) => {
      if (!spectrumOnly && immediate) {
        forceDraw = true;
        clock.resetDraw();
      }
      requestFrame();
    };
    const onVisibilityChange = () => {
      clock.reset();
      fieldQuality.reset();
      forceDraw = true;
      requestFrame();
    };
    const onResize = () => {
      clock.reset();
      fieldQuality.reset();
      wakeLoopRef.current?.();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("resize", onResize);
    onVisibilityChange();

    return () => {
      disposed = true;
      wakeLoopRef.current = null;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("resize", onResize);
      clock.cancel();
    };
  }, [view, fieldCache, clock, fieldQuality, immersiveOpen, analysisPerformance]);

  return (
    <div ref={pageRef} className="relative flex min-h-0 min-w-0 flex-1 flex-col gap-3">
      <header className="relative z-10 shrink-0">
        <span className="file-tab">FILE — ANALYSIS SUITE</span>
        <div className="folder-card flex min-h-[48px] flex-wrap items-center gap-3 whitespace-nowrap px-4 py-2">
          <h1 className="mr-auto font-serif text-[22px] font-black leading-none text-ink">声学分析</h1>
          {standby && (
            <span title="播放后实时运行" className="border border-dashed border-brown px-2 py-0.5 font-tw text-[10px] font-bold tracking-wider text-brown">
              待机 HOLD
            </span>
          )}
          <div
            ref={settingsBoxRef}
            className="relative flex max-w-full flex-wrap items-center gap-1.5"
          >
            {!solo && <LayoutMenu open={menu === "layout"} close={() => setMenu(null)}
              toggle={() => setMenu(menu === "layout" ? null : "layout")} />}
            {solo && (
              <button
                type="button"
                onClick={() => setSolo(null)}
                className="border border-ink bg-ink px-2.5 py-0.5 font-tw text-[10px] font-bold tracking-wider text-paper hover:bg-ink2"
              >
                退出 SOLO · ESC
              </button>
            )}
            {solo ? null : (
              <button
                type="button"
                aria-expanded={settingsOpen}
                onClick={() => setMenu(settingsOpen ? null : "settings")}
                className={cn(
                  "border-[1.5px] px-2.5 py-0.5 font-tw text-[10px] font-bold tracking-[1.5px] transition-colors",
                  settingsOpen
                    ? "border-ink bg-ink text-paper"
                    : "border-ink bg-card text-ink hover:bg-paper2"
                )}
              >
                仪表 ▾
              </button>
            )}
            {!solo && <LayoutLock />}
            {settingsOpen ? (
              <div className="absolute right-0 top-8 z-40 max-h-[min(60vh,460px)] w-[300px] overflow-y-auto border-[1.5px] border-ink bg-card p-3 shadow-[4px_4px_0_rgba(43,39,34,0.18)]">
                <p className="mb-2 border-b-[1.5px] border-line pb-1.5 font-tw text-[10px] font-bold tracking-[2px] text-ink2">
                  ANALYSIS SETTINGS · 显示内容
                </p>
                <div className="space-y-2">
                  <div>
                    <SettingToggle
                      label="LOUDNESS · 响度"
                      checked={panels.loudness}
                      onChange={(v) => setPanelVisible("loudness", v)}
                    />
                    {panels.loudness ? (
                      <SettingToggle
                        indent
                        label="目标偏差标尺行"
                        checked={loudnessShowDeviation}
                        onChange={settings.setLoudnessShowDeviation}
                      />
                    ) : null}
                  </div>
                  <div>
                    <SettingToggle
                      label="LEVELS · 电平表"
                      checked={panels.levels}
                      onChange={(v) => setPanelVisible("levels", v)}
                    />
                    {panels.levels && levelsMode === "bar" ? (
                      <>
                        <SettingToggle
                          indent
                          label="PEAK 峰值行"
                          checked={levelsShowPeak}
                          onChange={settings.setLevelsShowPeak}
                        />
                        <SettingToggle
                          indent
                          label="RMS 均方根行"
                          checked={levelsShowRms}
                          onChange={settings.setLevelsShowRms}
                        />
                      </>
                    ) : null}
                  </div>
                  <div>
                    <SettingToggle
                      label="SOUND FIELD · 声场"
                      checked={panels.field}
                      onChange={(v) => setPanelVisible("field", v)}
                    />
                    {panels.field ? (
                      <SettingToggle
                        indent
                        label="相关度表（ρ）"
                        checked={fieldShowCorrelation}
                        onChange={settings.setFieldShowCorrelation}
                      />
                    ) : null}
                  </div>
                  <div>
                    <SettingToggle
                      label="SPECTRUM · 频谱"
                      checked={panels.spectrum}
                      onChange={(v) => setPanelVisible("spectrum", v)}
                    />
                    {panels.spectrum ? (
                      <SettingToggle
                        indent
                        label="峰值保持虚线"
                        checked={spectrumShowPeakHold}
                        onChange={settings.setSpectrumShowPeakHold}
                      />
                    ) : null}
                  </div>
                  <SettingToggle
                    label="SPECTROGRAM · 频谱瀑布"
                    checked={panels.spectrogram}
                    onChange={(v) => setPanelVisible("spectrogram", v)}
                  />
                  <div>
                    <SettingToggle
                      label="OSCILLOSCOPE · 示波器"
                      checked={panels.scope}
                      onChange={(v) => setPanelVisible("scope", v)}
                    />
                    {panels.scope ? (
                      <>
                        <SettingToggle
                          indent
                          label="触发对齐（锁相稳定波形）"
                          checked={scopeTrigger}
                          onChange={settings.setScopeTrigger}
                        />
                        <SettingToggle
                          indent
                          label="L/R 分离显示"
                          checked={scopeSplit}
                          onChange={settings.setScopeSplit}
                        />
                      </>
                    ) : null}
                  </div>
                </div>
                <div className="mt-3 border-t-[1.5px] border-line pt-2.5">
                  <p className="mb-1.5 font-tw text-[9px] font-bold tracking-[1.5px] text-ink3">
                    RENDER QUALITY · 声场画质
                  </p>
                  <div className="grid grid-cols-4 gap-1">
                    {([
                      ["auto", "自动"],
                      ["high", "高"],
                      ["balanced", "均衡"],
                      ["eco", "节能"],
                    ] as Array<[FieldQualityMode, string]>).map(([modeKey, label]) => (
                      <ModeTab
                        key={modeKey}
                        active={fieldQualityMode === modeKey}
                        label={label}
                        onClick={() => settings.setFieldQualityMode(modeKey)}
                      />
                    ))}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => settings.resetAnalysisSettings(true)}
                  className="mt-3 w-full border-[1.5px] border-line px-2 py-1 font-tw text-[10px] font-bold tracking-[1.5px] text-ink2 transition-colors hover:border-ink hover:text-ink"
                >
                  恢复默认设置
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </header>

      <LayoutNotice />
      <div ref={viewport} className="min-h-0 min-w-0 flex-1 overflow-auto">
        {visibleCount === 0 ? (
          <div className="flex h-full items-center justify-center border border-dashed border-line text-xs text-ink3">
            全部面板已隐藏，请从右上角「仪表」恢复
          </div>
        ) : (
          <div {...boardProps}>
            {panels.loudness ? (
              <Panel
                {...panelProps("loudness")}
                title="LOUDNESS · 响度"
                metaRef={loudMeta}
                help="积分仅累计本次页面内响度仪表开启时的播放片段。切换曲目后重新累计。"
                className="overflow-y-auto grid-rows-[auto_minmax(min-content,1fr)]"
              >
                <div className="grid grid-cols-3 gap-1 whitespace-nowrap border-b border-line pb-1.5 text-center font-tw font-bold text-ink3">
                  {([
                    ["loudS", "SHORT TERM", "短期", "LUFS · 3S"],
                    ["loudI", "INTEGRATED", "整体", "LUFS"],
                    ["loudM", "MOMENTARY", "瞬时", "LUFS · 400MS"],
                  ] as const).map(([key, label, name, unit]) => (
                    <div key={key} className="flex flex-col items-center">
                      <span className={cn("text-[9px]", !compactLoudness && "tracking-[1px]")}>{label}</span>
                      <span className="text-[11px] leading-tight text-ink2">{name}</span>
                      <span
                        ref={setReadout(key)}
                        className={cn(
                          "flex h-[clamp(32px,2.5vw,44px)] items-center leading-none tabular-nums",
                          key === "loudI"
                            ? compactLoudness ? "text-[21px] text-stamp" : "text-[clamp(29px,2vw,40px)] text-stamp"
                            : compactLoudness ? "text-[17px] text-ink" : "text-[clamp(21px,1.4vw,27px)] text-ink"
                        )}
                      >--.-</span>
                      <span className="text-[9px] tracking-wider">{unit}</span>
                    </div>
                  ))}
                </div>
                <div className={cn(
                  "flex items-center justify-between gap-1 whitespace-nowrap py-1.5 font-tw text-ink2",
                  compactLoudness ? "text-[8px]" : "text-[10px]"
                )}>
                  <span>
                    LRA <b ref={setReadout("loudLra")} className="text-ink">-.-</b> LU
                  </span>
                  <span>
                    TRUE PEAK{" "}
                    <b ref={setReadout("loudTp")} className="text-ink">--.-</b> dBTP≈
                  </span>
                  <span
                    ref={setReadout("overFlag")}
                    className="border-[1.5px] border-line px-1.5 py-0.5 font-tw text-[9px] font-bold tracking-[2px] text-ink3 transition-colors"
                  >
                    OVER
                  </span>
                </div>
                {loudnessShowDeviation ? (
                  <div className={cn(
                    "flex items-center border-t border-line pt-1",
                    compactLoudness ? "gap-1" : "gap-3"
                  )}>
                    <label className="flex shrink-0 flex-col gap-0.5 font-tw text-[9px] font-bold tracking-[1px] text-ink3">
                      TARGET 目标
                      <select
                        value={loudnessTarget}
                        onChange={(event) =>
                          settings.setLoudnessTarget(Number(event.target.value))
                        }
                        className={cn(
                          "h-6 cursor-pointer border-[1.5px] border-line bg-card font-tw font-bold text-ink2 outline-none transition-colors hover:border-ink focus:border-ink",
                          compactLoudness ? "w-[104px] px-0.5 text-[10px] tracking-normal" : "px-1.5 text-[11px]"
                        )}
                        aria-label="响度目标"
                      >
                        <option value={-14}>-14 · 流媒体</option>
                        <option value={-16}>-16 · 播客</option>
                        <option value={-23}>-23 · EBU 广播</option>
                        <option value={-9}>-9 · 母带参考</option>
                      </select>
                    </label>
                    <div
                      ref={observeBox}
                      className="relative h-[40px] min-w-[100px] flex-1"
                    >
                      <canvas
                        ref={loudBarCanvas}
                        className="absolute inset-0 h-full w-full"
                        role="img"
                        aria-label="整体响度相对目标的偏差标尺"
                      />
                    </div>
                  </div>
                ) : null}
              </Panel>
            ) : null}

            {panels.levels ? (
              <Panel
                {...panelProps("levels")}
                title="LEVELS · 电平表"
                metaText={
                  levelsMode === "vu" ? "VU · 0VU = -18 dBFS" : "dBFS · PEAK+RMS"
                }
              >
                <div className="analysis-level-readout flex flex-wrap items-center justify-between gap-1 pb-1 font-tw text-[10px] font-bold text-ink3">
                  <span>
                    PEAK{" "}
                    <b ref={setReadout("peakL")} className="text-[12px] text-ink">--.-</b>{" "}
                    / <b ref={setReadout("peakR")} className="text-[12px] text-ink">--.-</b>
                  </span>
                  <span>
                    RMS{" "}
                    <b ref={setReadout("rmsL")} className="text-[12px] text-ink">--.-</b>{" "}
                    / <b ref={setReadout("rmsR")} className="text-[12px] text-ink">--.-</b>
                  </span>
                  <span
                    ref={setReadout("clipFlag")}
                    className="border-[1.5px] border-line px-1.5 py-0.5 text-[9px] tracking-[2px] text-ink3 transition-colors"
                  >
                    CLIP
                  </span>
                </div>
                <div ref={observeBox} className="relative min-h-0 flex-1">
                  <canvas
                    ref={levelsCanvas}
                    className="absolute inset-0 h-full w-full"
                    role="img"
                    aria-label={
                      levelsMode === "vu"
                        ? "左右声道模拟 VU 表盘，0 VU 对应 -18 dBFS"
                        : "左右声道峰值与均方根电平行，红区为 -6 dBFS 以上"
                    }
                  />
                </div>
                <div className="flex items-center justify-between gap-2 pt-1">
                  <div className="flex gap-1.5">
                    <ModeTab
                      active={levelsMode === "bar"}
                      label="BAR"
                      onClick={() => settings.setLevelsMode("bar")}
                    />
                    <ModeTab
                      active={levelsMode === "vu"}
                      label="VU"
                      onClick={() => settings.setLevelsMode("vu")}
                    />
                  </div>
                  <span className="analysis-secondary truncate font-tw text-[9px] tracking-[1px] text-ink3">
                    {levelsMode === "vu"
                      ? "300MS 表针弹道 · 超 0VU 亮灯"
                      : "PEAK / RMS 分行 · 保持 1.4S"}
                  </span>
                </div>
              </Panel>
            ) : null}

            {/* 频谱 */}
            {panels.spectrum ? (
              <Panel
                {...panelProps("spectrum")}
                title="SPECTRUM · 频谱"
                metaRef={spectrumMeta}
              >
                <div ref={observeBox} className="relative min-h-0 flex-1">
                  <canvas
                    ref={spectrumCanvas}
                    className="absolute inset-0 h-full w-full cursor-crosshair"
                    role="img"
                    aria-label="实时频谱曲线，对数频轴 20Hz 至 20kHz，含峰值保持虚线"
                    tabIndex={0}
                    onFocus={() => { cursorBinRef.current ??= 0; wakeLoopRef.current?.(true); }}
                    onBlur={() => { cursorBinRef.current = null; wakeLoopRef.current?.(true); }}
                    onKeyDown={(event) => {
                      const step = event.shiftKey ? 10 : 1;
                      const current = cursorBinRef.current ?? 0;
                      const next = event.key === "Home" ? 0 : event.key === "End" ? ANALYSIS_BIN_COUNT - 1
                        : event.key === "ArrowLeft" ? current - step : event.key === "ArrowRight" ? current + step : null;
                      if (next === null) return;
                      event.preventDefault();
                      cursorBinRef.current = Math.max(0, Math.min(ANALYSIS_BIN_COUNT - 1, next));
                      wakeLoopRef.current?.(true);
                    }}
                    onMouseMove={(event) => {
                      const geometry = spectrumGeomRef.current;
                      if (!geometry) return;
                      const rect = event.currentTarget.getBoundingClientRect();
                      cursorBinRef.current = spectrumBinFromX(
                        event.clientX - rect.left,
                        geometry,
                        ANALYSIS_BIN_COUNT
                      );
                      wakeLoopRef.current?.(true);
                    }}
                    onMouseLeave={() => {
                      cursorBinRef.current = null;
                      wakeLoopRef.current?.(true);
                    }}
                  />
                </div>
              </Panel>
            ) : null}

            {/* 频谱瀑布 */}
            {panels.spectrogram ? (
              <Panel
                {...panelProps("spectrogram")}
                title="SPECTROGRAM · 频谱瀑布"
                bodyClassName="py-0"
                metaText={spectrogramMode === "ridge"
                  ? `窗口 ≈${HISTORY_WINDOW_SEC.toFixed(1)}S · ${HISTORY_ROWS} 帧 × ${ANALYSIS_BIN_COUNT} 频点`
                  : "色带：纸 → 浅褐 → 棕 → 印章红 → 墨"}
                actions={<>
                  <ModeTab compact active={spectrogramMode === "ridge"} label="RIDGE" onClick={() => settings.setSpectrogramMode("ridge")} />
                  <ModeTab compact active={spectrogramMode === "heat"} label="HEAT" onClick={() => settings.setSpectrogramMode("heat")} />
                </>}
              >
                <div ref={observeBox} className="relative min-h-0 flex-1">
                  <canvas
                    ref={cascadeCanvas}
                    className="absolute inset-0 h-full w-full"
                    role="img"
                    aria-label="频谱瀑布：山脊模式为逐帧频谱线堆叠，热图模式为时间-频率能量色图"
                  />
                </div>
              </Panel>
            ) : null}

            {/* 示波器：时间域波形 */}
            {panels.scope ? (
              <Panel
                {...panelProps("scope")}
                title="OSCILLOSCOPE · 示波器"
                actions={<ModeTab compact active={scopeSplit} label={scopeSplit ? "分离" : "叠加"}
                  onClick={() => settings.setScopeSplit(!scopeSplit)} />}
                metaRef={scopeMeta}
              >
                <div ref={observeBox} className="relative min-h-0 flex-1">
                  <canvas
                    ref={scopeCanvas}
                    className="absolute inset-0 h-full w-full"
                    role="img"
                    aria-label="时间域波形示波器：左声道墨色、右声道印章红"
                  />
                </div>
              </Panel>
            ) : null}

            {/* 声场（近方形，极坐标不变形） */}
            {panels.field ? (
              <Panel
                {...panelProps("field")}
                title="SOUND FIELD · 声场"
                bodyClassName="p-0"
                actions={<>
                  <ModeTab compact active={fieldMode === "polar"} label="POLAR" onClick={() => settings.setFieldMode("polar")} />
                  <ModeTab compact active={fieldMode === "lissajous"} label="LISSAJOUS" onClick={() => settings.setFieldMode("lissajous")} />
                </>}
              >
                <div ref={observeBox} className="relative min-h-0 flex-1">
                  <canvas ref={fieldBackgroundCanvas} className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden="true" />
                  <canvas
                    ref={fieldCanvas}
                    className="absolute inset-0 h-full w-full"
                    role="img"
                    aria-label={fieldShowCorrelation ? "立体声声场散点与相关度表" : "立体声声场散点"}
                  />
                </div>
              </Panel>
            ) : null}
            {overlay}
          </div>
        )}
      </div>
    </div>
  );
}
