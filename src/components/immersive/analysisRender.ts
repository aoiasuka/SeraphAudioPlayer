import { clamp, LEVEL_DB_FLOOR, SPECTRUM_DB_FLOOR, type AnalysisView } from "@/lib/analysis/types";
import { FIELD_TRAIL_DECAY_MS, IMMERSIVE_FIELD_TRAIL_ALPHA, immersiveFieldPointSize } from "@/lib/analysis/fieldDensity";
import {
  createScatterFrameCache,
  configureScatterFrameCache,
  ensureStaticLayer,
  getOrRenderScatterHistory,
  getOrRenderScatterSlot,
  type ScatterFrameCache,
  type ScatterTrailSample,
  type StaticLayerCache,
} from "@/lib/analysis/canvasCache";
import { formatFreq, type ArchiveColors, type SpectrumGeometry } from "@/lib/analysis/render";

const FONT = '10px "Courier Prime", "Courier New", monospace';
const FIELD_TRAIL_ALPHA = IMMERSIVE_FIELD_TRAIL_ALPHA;
export const IMMERSIVE_FIELD_TRAIL_FRAMES = FIELD_TRAIL_ALPHA.length;
export const IMMERSIVE_FIELD_TRAIL_POOL_SIZE = Math.ceil((1000 / 3) / 16) + 2;
const FIELD_TRAIL_POOL_SIZE = IMMERSIVE_FIELD_TRAIL_POOL_SIZE;
const TRAIL_DECAY_BASE = Math.exp(-1 / FIELD_TRAIL_DECAY_MS);
const TRAIL_FRAME_INTERVAL_MS = 1;
const TRAIL_MIN_ALPHA = 0.015;

export type { StaticLayerCache };
export type FieldTrailSample = ScatterTrailSample;
export type ImmersiveFieldCache = ScatterFrameCache;

export interface ImmersiveFieldDrawOptions {
  cache?: ImmersiveFieldCache;
  maxPoints?: number;
  trailFrames?: number;
  dynamicPixelRatio?: number;
  nowMs?: number;
  trailMs?: number;
  /** 静态边框由独立显示画布承载，动态层只合成散点。 */
  background?: boolean;
}

export function createImmersiveFieldCache(): ImmersiveFieldCache {
  return createScatterFrameCache(FIELD_TRAIL_POOL_SIZE);
}

function drawImmersiveFieldStatic(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  colors: ArchiveColors
) {
  ctx.strokeStyle = colors.line;
  ctx.lineWidth = 0.75;
  ctx.beginPath();
  ctx.moveTo(cx - size, cy);
  ctx.lineTo(cx + size, cy);
  ctx.moveTo(cx, cy - size);
  ctx.lineTo(cx, cy + size);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(cx, cy - size);
  ctx.lineTo(cx + size, cy);
  ctx.lineTo(cx, cy + size);
  ctx.lineTo(cx - size, cy);
  ctx.closePath();
  ctx.strokeStyle = colors.ink;
  ctx.lineWidth = 1.1;
  ctx.stroke();

  ctx.font = '11px "Courier Prime", "Courier New", monospace';
  ctx.fillStyle = colors.ink;
  ctx.textAlign = "center";
  ctx.fillText("+L", cx - size / 2 - 14, cy - size / 2 - 8);
  ctx.fillText("+R", cx + size / 2 + 14, cy - size / 2 - 8);
}

/** 独立静态显示层：只在尺寸、DPI 或主题变化时绘制。 */
export function drawImmersiveFieldBackground(ctx: CanvasRenderingContext2D, w: number, h: number, colors: ArchiveColors) {
  ctx.clearRect(0, 0, w, h);
  drawImmersiveFieldStatic(ctx, w / 2, h / 2, Math.max(10, Math.min(w, h) / 2 - 10), colors);
}

function drawScatterPoints(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  scaleX: number,
  scaleY: number,
  color: string,
  points: Float32Array,
  maxPoints: number,
  dedup?: { map: Uint16Array; token: number; backingW: number; backingH: number }
) {
  const cx = w / 2;
  const cy = h / 2;
  const size = Math.max(10, Math.min(w, h) / 2 - 10);
  const pointSize = immersiveFieldPointSize(size);
  const pointPixels = Math.max(1, Math.round(Math.min(scaleX, scaleY) * pointSize));
  const pointW = pointPixels / scaleX;
  const pointH = pointPixels / scaleY;
  // 数学菱形内界裁剪：替代非轴对齐 ctx.clip()，同时保证点边缘不压到边框线上。
  const maxDiamondOffset = Math.max(0, size - Math.max(pointW, pointH) * 0.5);
  const totalPairs = points.length >> 1;
  if (totalPairs === 0) return;
  const drawLimit = Math.min(totalPairs, Math.max(1, maxPoints));
  const stride = totalPairs > drawLimit ? totalPairs / drawLimit : 1;

  ctx.fillStyle = color;
  for (let sampleIdx = 0; sampleIdx < drawLimit; sampleIdx += 1) {
    const pairIndex = stride === 1 ? sampleIdx : Math.floor(sampleIdx * stride);
    const index = pairIndex * 2;
    if (index + 1 >= points.length) break;
    // 与分析页保持相同的 L/R 幅度映射，不对安静片段自动放大增益。
    const gx = (points[index + 1]! - points[index]!) / Math.SQRT2 / 1.35 * size;
    const gy = (points[index]! + points[index + 1]!) / Math.SQRT2 / 1.35 * size;
    if (Math.abs(gx) + Math.abs(gy) > maxDiamondOffset) continue;
    const px = Math.round((cx + gx - pointW / 2) * scaleX);
    const py = Math.round((cy - gy - pointH / 2) * scaleY);
    if (dedup) {
      if (px < 0 || px >= dedup.backingW || py < 0 || py >= dedup.backingH) continue;
      const cell = py * dedup.backingW + px;
      if (dedup.map[cell] === dedup.token) continue;
      dedup.map[cell] = dedup.token;
    }
    ctx.fillRect(px / scaleX, py / scaleY, pointW, pointH);
  }
}

/** 声场：静态层高清晰度缓存 + 散点按帧离屏缓存与像素格去重 + 数学菱形裁剪。 */
export function drawImmersiveField(
  ctx: CanvasRenderingContext2D, w: number, h: number,
  colors: ArchiveColors, trail: readonly (Float32Array | FieldTrailSample)[],
  options: ImmersiveFieldDrawOptions = {},
) {
  ctx.clearRect(0, 0, w, h);
  if (w < 40 || h < 40) return;
  const cx = w / 2, cy = h / 2;
  const size = Math.max(10, Math.min(w, h) / 2 - 10);
  const transform = ctx.getTransform();
  const scaleX = transform.a || 1, scaleY = transform.d || 1;
  const cache = options.cache;
  const maxPoints = options.maxPoints ?? Number.MAX_SAFE_INTEGER;
  const dynRatio = options.dynamicPixelRatio && options.dynamicPixelRatio > 0
    ? options.dynamicPixelRatio : Math.min(scaleX, scaleY);
  const dynScaleX = Math.min(scaleX, dynRatio);
  const dynScaleY = Math.min(scaleY, dynRatio);
  if (cache) configureScatterFrameCache(cache, w, h, dynScaleX, dynScaleY);
  const maxTrailFrames = Math.min(cache?.maxSlots ?? FIELD_TRAIL_POOL_SIZE, Math.max(1, options.trailFrames ?? FIELD_TRAIL_ALPHA.length));
  const nowMs = options.nowMs;

  if (options.background !== false && cache) {
    const bgKey = `${w.toFixed(2)}x${h.toFixed(2)}|${scaleX.toFixed(4)}x${scaleY.toFixed(4)}|${colors.line}|${colors.ink}`;
    const bgLayer = ensureStaticLayer(cache.bg, w, h, scaleX, scaleY, bgKey, (offCtx) => {
      drawImmersiveFieldStatic(offCtx, cx, cy, size, colors);
    });
    if (bgLayer) {
      cache.bg = bgLayer.cache;
      ctx.drawImage(bgLayer.cache.canvas, 0, 0, w, h);
    } else {
      drawImmersiveFieldStatic(ctx, cx, cy, size, colors);
    }
  } else if (options.background !== false) {
    drawImmersiveFieldStatic(ctx, cx, cy, size, colors);
  }

  let start = Math.max(0, trail.length - maxTrailFrames);
  if (nowMs !== undefined && options.trailMs !== undefined) {
    while (start < trail.length) {
      const entry = trail[start]!;
      if (entry instanceof Float32Array || nowMs - entry.capturedAtMs <= options.trailMs) break;
      start++;
    }
  }
  const visibleCount = trail.length - start;
  if (visibleCount <= 0) return;

  const sliceEnd = trail.length;
  const lastEntry = trail[sliceEnd - 1];
  if (cache && nowMs !== undefined && !(lastEntry instanceof Float32Array)) {
    const timedSlice = trail.slice(start, sliceEnd) as ScatterTrailSample[];
    const latest = timedSlice[timedSlice.length - 1]!;
    const history = timedSlice.slice(0, -1);
    const getSlot = (sample: ScatterTrailSample) =>
      getOrRenderScatterSlot(
        cache,
        sample.points,
        w,
        h,
        dynScaleX,
        dynScaleY,
        maxPoints,
        colors.ink,
        (offCtx, effScaleX, effScaleY, dedup) => {
          drawScatterPoints(offCtx, w, h, effScaleX, effScaleY, colors.ink, sample.points, maxPoints, dedup);
        }
      );

    const deltaFrames = Math.max(0, (nowMs - latest.capturedAtMs) / TRAIL_FRAME_INTERVAL_MS);
    const decayFactor = Math.pow(TRAIL_DECAY_BASE, deltaFrames);
    if (decayFactor >= TRAIL_MIN_ALPHA) {
      ctx.save();
      if (history.length > 0) {
        const historyCanvas = getOrRenderScatterHistory(
          cache,
          history,
          latest.capturedAtMs,
          w,
          h,
          dynScaleX,
          dynScaleY,
          maxPoints,
          colors.ink,
          FIELD_TRAIL_ALPHA[0]!,
          TRAIL_DECAY_BASE,
          TRAIL_FRAME_INTERVAL_MS,
          TRAIL_MIN_ALPHA,
          getSlot
        );
        if (historyCanvas) {
          ctx.globalAlpha = decayFactor;
          ctx.drawImage(historyCanvas, 0, 0, w, h);
        }
      }
      if (latest.points.length) {
        const latestAlpha = FIELD_TRAIL_ALPHA[0]! * decayFactor;
        if (latestAlpha >= TRAIL_MIN_ALPHA) {
          const latestCanvas = getSlot(latest);
          if (latestCanvas) {
            ctx.globalAlpha = latestAlpha;
            ctx.drawImage(latestCanvas, 0, 0, w, h);
          }
        }
      }
      ctx.restore();
    }
    return;
  }

  ctx.save();
  for (let frame = start; frame < trail.length; frame += 1) {
    const entry = trail[frame]!;
    const isSample = !(entry instanceof Float32Array);
    const points = isSample ? entry.points : entry;
    if (!points.length) continue;

    let alpha: number;
    if (isSample && nowMs !== undefined) {
      const ageFrames = Math.max(0, (nowMs - entry.capturedAtMs) / TRAIL_FRAME_INTERVAL_MS);
      alpha = FIELD_TRAIL_ALPHA[0]! * Math.pow(TRAIL_DECAY_BASE, ageFrames);
    } else {
      alpha = FIELD_TRAIL_ALPHA[trail.length - 1 - frame] ?? 0;
    }
    if (alpha < TRAIL_MIN_ALPHA) continue;

    ctx.globalAlpha = alpha;
    const layerCanvas = cache
      ? getOrRenderScatterSlot(
          cache,
          points,
          w,
          h,
          dynScaleX,
          dynScaleY,
          maxPoints,
          colors.ink,
          (offCtx, effScaleX, effScaleY, dedup) => {
            drawScatterPoints(offCtx, w, h, effScaleX, effScaleY, colors.ink, points, maxPoints, dedup);
          }
        )
      : null;
    if (layerCanvas) {
      ctx.drawImage(layerCanvas, 0, 0, w, h);
    } else {
      drawScatterPoints(ctx, w, h, scaleX, scaleY, colors.ink, points, maxPoints);
    }
  }
  ctx.restore();
}

export function levelLabel(value: number, hasData: boolean) {
  if (!hasData) return "—";
  return value <= LEVEL_DB_FLOOR + 0.1 ? "−∞" : value.toFixed(1);
}

function drawImmersiveSpectrumBg(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  colors: ArchiveColors
) {
  const yForDb = (db: number) => y0 + clamp(db / SPECTRUM_DB_FLOOR, 0, 1) * (y1 - y0);
  const xForFreq = (freq: number) => x0 + Math.log10(freq / 20) / 3 * (x1 - x0);
  ctx.font = FONT;
  ctx.lineWidth = 0.5;
  ctx.textAlign = "right";
  ctx.strokeStyle = colors.line;
  ctx.fillStyle = colors.ink2;
  ctx.setLineDash([1, 4]);
  for (let db = 0; db >= SPECTRUM_DB_FLOOR; db -= 12) {
    const y = yForDb(db);
    ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x1, y); ctx.stroke();
    ctx.fillText(String(db), x0 - 9, y + 3);
  }
  ctx.setLineDash([]);
  const frequencies = w < 480 ? [20, 100, 500, 2000, 10000, 20000] : [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
  ctx.textAlign = "center";
  ctx.beginPath();
  for (const frequency of frequencies) {
    const x = xForFreq(frequency);
    ctx.moveTo(x, y0);
    ctx.lineTo(x, y1);
    ctx.fillText(formatFreq(frequency), x, h - 7);
  }
  ctx.stroke();
}

/** 沉浸稿的柱形频谱。静态网格离屏缓存，仅随尺寸/配色变化重画。 */
export function drawImmersiveSpectrum(
  ctx: CanvasRenderingContext2D, w: number, h: number,
  view: AnalysisView, colors: ArchiveColors, cursorBin: number | null,
  bgCacheRef?: { current: StaticLayerCache | undefined },
): SpectrumGeometry {
  ctx.clearRect(0, 0, w, h);
  const x0 = 34;
  const x1 = Math.max(x0 + 1, w - 16);
  const y0 = 10;
  const y1 = Math.max(y0 + 1, h - 24);
  const yForDb = (db: number) => y0 + clamp(db / SPECTRUM_DB_FLOOR, 0, 1) * (y1 - y0);

  const transform = ctx.getTransform();
  const scaleX = transform.a || 1;
  const scaleY = transform.d || 1;
  if (bgCacheRef) {
    const bgKey = `${w.toFixed(2)}x${h.toFixed(2)}|${scaleX.toFixed(4)}x${scaleY.toFixed(4)}|${colors.line}|${colors.ink2}`;
    const layer = ensureStaticLayer(bgCacheRef.current, w, h, scaleX, scaleY, bgKey, (offCtx) => {
      drawImmersiveSpectrumBg(offCtx, w, h, x0, x1, y0, y1, colors);
    });
    if (layer) {
      bgCacheRef.current = layer.cache;
      ctx.drawImage(layer.cache.canvas, 0, 0, w, h);
    } else {
      drawImmersiveSpectrumBg(ctx, w, h, x0, x1, y0, y1, colors);
    }
  } else {
    drawImmersiveSpectrumBg(ctx, w, h, x0, x1, y0, y1, colors);
  }

  const count = view.spectrumDb.length;
  const step = (x1 - x0) / count;
  const xForBin = (index: number) => x0 + index / (count - 1) * (x1 - x0);
  if (view.hasData) {
    ctx.fillStyle = colors.brown;
    ctx.globalAlpha = 0.58;
    const barW = Math.max(1, step * 0.66);
    for (let index = 0; index < count; index += 1) {
      const y = yForDb(view.spectrumDb[index]!);
      const rawX = xForBin(index) - step * 0.33;
      const bx = Math.max(x0, rawX);
      const bw = Math.min(x1, rawX + barW) - bx;
      if (bw > 0) ctx.fillRect(bx, y, bw, y1 - y);
    }
    ctx.globalAlpha = 1;
    ctx.strokeStyle = colors.stamp;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    for (let index = 0; index < count; index += 1) {
      const x = xForBin(index), y = yForDb(view.peakHoldDb[index]!);
      if (index === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
  } else {
    ctx.fillStyle = colors.ink2;
    ctx.textAlign = "center";
    ctx.font = '12px "Noto Sans SC", sans-serif';
    ctx.fillText("等待音频信号", (x0 + x1) / 2, (y0 + y1) / 2);
  }

  if (cursorBin !== null) {
    const x = xForBin(cursorBin);
    ctx.strokeStyle = colors.ink2;
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 3]);
    ctx.beginPath(); ctx.moveTo(x, y0); ctx.lineTo(x, y1); ctx.stroke();
    ctx.setLineDash([]);
    if (view.hasData) {
      ctx.fillStyle = colors.stamp;
      ctx.beginPath(); ctx.arc(x, yForDb(view.spectrumDb[cursorBin]!), 2.5, 0, Math.PI * 2); ctx.fill();
    }
  }
  return { x0, x1 };
}

function drawImmersiveLevelsBg(
  ctx: CanvasRenderingContext2D,
  h: number,
  x0: number,
  x1: number,
  rowHeight: number,
  colors: ArchiveColors
) {
  const dbToX = (db: number) => x0 + clamp((db + 60) / 60, 0, 1) * (x1 - x0);
  ctx.font = FONT;
  ctx.fillStyle = colors.ink2;
  ctx.textAlign = "left";
  ctx.strokeStyle = colors.paper2;
  ctx.setLineDash([3, 2]);
  for (let index = 0; index < 2; index += 1) {
    const labelY = index * rowHeight + 17;
    const barY = labelY + 10;
    const barH = Math.max(5, Math.min(11, rowHeight - 30));
    const midY = barY + barH / 2;
    ctx.fillText(index === 0 ? "L" : "R", x0, labelY);
    ctx.lineWidth = barH;
    ctx.beginPath();
    ctx.moveTo(x0, midY);
    ctx.lineTo(x1, midY);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  for (const db of [-60, -36, -12, 0]) {
    ctx.textAlign = db === -60 ? "left" : db === 0 ? "right" : "center";
    ctx.fillText(String(db), dbToX(db), h - 2);
  }
}

/** 横向双声道表：静态底槽与刻度离屏缓存，动态条单次虚线描边。 */
export function drawImmersiveLevels(
  ctx: CanvasRenderingContext2D, w: number, h: number,
  view: AnalysisView, colors: ArchiveColors,
  bgCacheRef?: { current: StaticLayerCache | undefined },
) {
  ctx.clearRect(0, 0, w, h);
  const x0 = 0, x1 = w - 2;
  const rowHeight = Math.max(20, (h - 21) / 2);
  const dbToX = (db: number) => x0 + clamp((db + 60) / 60, 0, 1) * (x1 - x0);

  const transform = ctx.getTransform();
  const scaleX = transform.a || 1;
  const scaleY = transform.d || 1;
  if (bgCacheRef) {
    const bgKey = `${w.toFixed(2)}x${h.toFixed(2)}|${scaleX.toFixed(4)}x${scaleY.toFixed(4)}|${colors.ink2}|${colors.paper2}`;
    const layer = ensureStaticLayer(bgCacheRef.current, w, h, scaleX, scaleY, bgKey, (offCtx) => {
      drawImmersiveLevelsBg(offCtx, h, x0, x1, rowHeight, colors);
    });
    if (layer) {
      bgCacheRef.current = layer.cache;
      ctx.drawImage(layer.cache.canvas, 0, 0, w, h);
    } else {
      drawImmersiveLevelsBg(ctx, h, x0, x1, rowHeight, colors);
    }
  } else {
    drawImmersiveLevelsBg(ctx, h, x0, x1, rowHeight, colors);
  }

  ctx.font = FONT;
  [view.levels.l, view.levels.r].forEach((channel, index) => {
    const labelY = index * rowHeight + 17;
    const barY = labelY + 10;
    const barH = Math.max(5, Math.min(11, rowHeight - 30));
    ctx.fillStyle = colors.ink2;
    ctx.textAlign = "right";
    ctx.fillText(levelLabel(channel.rmsDb, view.hasData), x1, labelY);

    if (view.hasData) {
      const activeEnd = Math.min(x1, dbToX(channel.rmsDb));
      if (activeEnd > x0) {
        const midY = barY + barH / 2;
        ctx.strokeStyle = colors.brown;
        ctx.globalAlpha = 0.75;
        ctx.lineWidth = barH;
        ctx.setLineDash([3, 2]);
        ctx.beginPath();
        ctx.moveTo(x0, midY);
        ctx.lineTo(activeEnd, midY);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
      }
      if (channel.holdDb > -60) {
        ctx.fillStyle = colors.stamp;
        ctx.fillRect(Math.min(x1 - 1, dbToX(channel.holdDb)), barY - 3, 1, barH + 6);
      }
    }
  });
}
