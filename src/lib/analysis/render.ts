/**
 * 声学分析五面板的 Canvas 渲染器（档案 / 打字机风）。
 *
 * 画法约定与 EqPage 频响曲线、design/visualizer-demo 一致：
 * 网格 = line 色 0.5px；参考线 = 墨灰虚线；主迹线 = 印章红 2px；
 * 高能量警示 = 印章红；数字一律等宽 Courier。
 */

import {
  configureScatterFrameCache,
  ensureStaticLayer,
  getOrRenderScatterHistory,
  getOrRenderScatterSlot,
  type ScatterFrameCache,
  type ScatterTrailSample,
  type StaticLayerCache,
} from "./canvasCache";
import { pageFieldPointSize } from "./fieldDensity";
import {
  FREQ_MAX,
  FREQ_MIN,
  HISTORY_ROWS,
  HISTORY_WINDOW_SEC,
  SPECTRUM_DB_FLOOR,
  clamp,
  scopeWindow,
  type AnalysisView,
} from "./types";

export interface ArchiveColors {
  ink: string;
  ink2: string;
  ink3: string;
  line: string;
  stamp: string;
  stampSoft: string;
  brown: string;
  paper2: string;
  card: string;
  goldDark: string;
}

const FALLBACK_COLORS: ArchiveColors = {
  ink: "#2b2722",
  ink2: "#6e675c",
  ink3: "#aaa193",
  line: "#d9d2c2",
  stamp: "#b5482a",
  stampSoft: "#f3e2dc",
  brown: "#7a5c3e",
  paper2: "#ece6d8",
  card: "#fbf9f3",
  goldDark: "#b48a12",
};

export function resolveArchiveColors(scope?: Element | null): ArchiveColors {
  if (typeof window === "undefined") return FALLBACK_COLORS;
  const style = getComputedStyle(scope ?? document.documentElement);
  const read = (name: string, fallback: string) =>
    style.getPropertyValue(name).trim() || fallback;
  return {
    ink: read("--ink", FALLBACK_COLORS.ink),
    ink2: read("--ink2", FALLBACK_COLORS.ink2),
    ink3: read("--ink3", FALLBACK_COLORS.ink3),
    line: read("--line", FALLBACK_COLORS.line),
    stamp: read("--stamp", FALLBACK_COLORS.stamp),
    stampSoft: read("--stamp-soft", FALLBACK_COLORS.stampSoft),
    brown: read("--brown", FALLBACK_COLORS.brown),
    paper2: read("--paper2", FALLBACK_COLORS.paper2),
    card: read("--card", FALLBACK_COLORS.card),
    goldDark: FALLBACK_COLORS.goldDark,
  };
}

function hexAlpha(hex: string, alpha: number): string {
  const value = hex.replace("#", "");
  const expanded =
    value.length === 3 ? value.replace(/./g, "$&$&") : value.padEnd(6, "0");
  const parsed = Number.parseInt(expanded.slice(0, 6), 16);
  const r = (parsed >> 16) & 255;
  const g = (parsed >> 8) & 255;
  const b = parsed & 255;
  return `rgba(${r},${g},${b},${alpha})`;
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const LOG_MIN = Math.log10(FREQ_MIN);
const LOG_MAX = Math.log10(FREQ_MAX);
const TW9 = '9px "Courier Prime","Courier New",monospace';
const TW10 = 'bold 10px "Courier Prime","Courier New",monospace';

const freqToX = (logF: number, x0: number, x1: number) =>
  x0 + ((logF - LOG_MIN) / (LOG_MAX - LOG_MIN)) * (x1 - x0);

const binLogF = (index: number, count: number) =>
  LOG_MIN + (index / (count - 1)) * (LOG_MAX - LOG_MIN);

export const binFreq = (index: number, count: number) =>
  Math.pow(10, binLogF(index, count));

export const formatFreq = (freq: number) =>
  freq >= 1000
    ? `${(freq / 1000).toFixed(freq % 1000 === 0 ? 0 : 1)}k`
    : `${Math.round(freq)}`;

/** 画布 DPR 适配；jsdom（测试）无 2D 上下文时返回 null 跳过绘制 */
export function prepCanvas(
  canvas: HTMLCanvasElement,
  cachedSize?: { w: number; h: number },
  minimumPixelRatio = 1,
  pixelRatioOverride?: number
): { ctx: CanvasRenderingContext2D; w: number; h: number } | null {
  // 尺寸优先取 ResizeObserver 缓存，避免渲染循环每帧读 clientWidth 强制 layout
  let w: number;
  let h: number;
  if (cachedSize) {
    w = cachedSize.w;
    h = cachedSize.h;
  } else {
    const parent = canvas.parentElement;
    if (!parent) return null;
    w = parent.clientWidth;
    h = parent.clientHeight;
  }
  if (w < 40 || h < 30) return null;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const dpr = pixelRatioOverride !== undefined && Number.isFinite(pixelRatioOverride) && pixelRatioOverride > 0
    ? pixelRatioOverride
    : Math.max(window.devicePixelRatio || 1, minimumPixelRatio);
  const width = Math.max(1, Math.round(w * dpr));
  const height = Math.max(1, Math.round(h * dpr));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  // CSS 网格可能产生小数尺寸；按实际像素尺寸映射，避免取整后再拉伸。
  ctx.setTransform(width / w, 0, 0, height / h, 0, 0);
  return { ctx, w, h };
}

/**
 * Catmull-Rom 样条路径（转三次贝塞尔）：让频谱 / 山脊迹线摆脱折线感。
 * 假定 ctx 已 beginPath；`connect` 为 true 时用 lineTo 接入首点（供填充路径
 * 与已有子路径相连），否则 moveTo 起笔。陡变处的轻微过冲由调用方 clip 兜住。
 */
export function traceSmoothPath(
  ctx: CanvasRenderingContext2D,
  xAt: (index: number) => number,
  yAt: (index: number) => number,
  count: number,
  connect = false
) {
  if (count < 2) return;
  if (connect) ctx.lineTo(xAt(0), yAt(0));
  else ctx.moveTo(xAt(0), yAt(0));
  if (count === 2) {
    ctx.lineTo(xAt(1), yAt(1));
    return;
  }
  for (let i = 0; i < count - 1; i += 1) {
    const prev = Math.max(0, i - 1);
    const next2 = Math.min(count - 1, i + 2);
    const x1 = xAt(i);
    const y1 = yAt(i);
    const x2 = xAt(i + 1);
    const y2 = yAt(i + 1);
    ctx.bezierCurveTo(
      x1 + (x2 - xAt(prev)) / 6,
      y1 + (y2 - yAt(prev)) / 6,
      x2 - (xAt(next2) - x1) / 6,
      y2 - (yAt(next2) - y1) / 6,
      x2,
      y2
    );
  }
}

// ============================================================
// 响度：目标偏差标尺
// ============================================================
export function drawLoudnessDeviationBar(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  view: AnalysisView,
  colors: ArchiveColors
) {
  ctx.clearRect(0, 0, w, h);
  const x0 = 6;
  const x1 = w - 6;
  const mid = h / 2 - 4;
  const devX = (lu: number) => lerp(x0, x1, (clamp(lu, -9, 9) + 9) / 18);

  ctx.font = TW9;
  ctx.textAlign = "center";
  ctx.fillStyle = colors.ink3;
  ctx.strokeStyle = colors.line;
  ctx.lineWidth = 1;
  for (const lu of [-9, -6, -3, 0, 3, 6, 9]) {
    const x = devX(lu);
    ctx.beginPath();
    ctx.moveTo(x, mid - 8);
    ctx.lineTo(x, mid + 8);
    ctx.stroke();
    if (Math.abs(lu) !== 6) ctx.fillText(lu > 0 ? `+${lu}` : `${lu}`, x, h - 2);
  }
  ctx.strokeStyle = hexAlpha(colors.ink3, 0.7);
  ctx.beginPath();
  ctx.moveTo(x0, mid);
  ctx.lineTo(x1, mid);
  ctx.stroke();
  // 目标线（鎏金）
  ctx.strokeStyle = colors.goldDark;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(devX(0), mid - 11);
  ctx.lineTo(devX(0), mid + 11);
  ctx.stroke();

  const { m, i, target } = view.loud;
  if (m !== null) {
    const devM = m - target;
    ctx.fillStyle = hexAlpha(colors.ink, 0.28);
    ctx.fillRect(
      Math.min(devX(0), devX(devM)),
      mid + 4,
      Math.abs(devX(devM) - devX(0)),
      3
    );
  }
  if (i !== null) {
    const devI = i - target;
    ctx.fillStyle =
      devI > 1 ? colors.stamp : devI < -1 ? hexAlpha(colors.ink, 0.55) : colors.brown;
    ctx.fillRect(
      Math.min(devX(0), devX(devI)),
      mid - 6,
      Math.abs(devX(devI) - devX(0)),
      6
    );
  }
}

// ============================================================
// 电平表（分行条表 / 模拟 VU 表）
// ============================================================
const LEVEL_SCALE = [0, -3, -6, -9, -12, -18, -24, -30, -40, -50, -60];
const LEVEL_LABELED = new Set([0, -6, -12, -24, -40, -60]);
const LEVEL_LABELED_NARROW = new Set([0, -12, -24, -40, -60]);

export interface LevelsMeterOptions {
  showPeak: boolean;
  showRms: boolean;
}

interface LevelsRow {
  label: string;
  kind: "peak" | "rms";
  ch: AnalysisView["levels"]["l"];
  groupEnd: boolean;
}

function drawLevelsMeterBg(
  ctx: CanvasRenderingContext2D,
  h: number,
  rows: readonly LevelsRow[],
  colors: ArchiveColors,
  x0: number,
  x1: number,
  labelW: number,
  top: number,
  bottom: number,
  rowH: number,
  groupGap: number,
  rowGap: number
) {
  const dbX = (db: number) => lerp(x1, x0, clamp(-db, 0, 60) / 60);

  // 底部 dB 刻度 + 贯穿网格
  ctx.font = TW9;
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  const labels = x1 - x0 < 140 ? LEVEL_LABELED_NARROW : LEVEL_LABELED;
  for (const db of LEVEL_SCALE) {
    const x = dbX(db);
    ctx.strokeStyle = colors.line;
    ctx.lineWidth = labels.has(db) ? 1 : 0.5;
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, bottom + 3);
    ctx.stroke();
    if (labels.has(db)) {
      ctx.fillStyle = colors.ink2;
      ctx.fillText(String(db), x, h - 3);
    }
  }

  let y = top;
  const redX = dbX(-6);
  for (const row of rows) {
    ctx.fillStyle = colors.paper2;
    ctx.fillRect(x0, y, x1 - x0, rowH);
    ctx.fillStyle = colors.stampSoft;
    ctx.fillRect(redX, y, x1 - redX, rowH);
    ctx.save();
    ctx.beginPath();
    ctx.rect(redX, y, x1 - redX, rowH);
    ctx.clip();
    ctx.strokeStyle = hexAlpha(colors.stamp, 0.35);
    ctx.lineWidth = 1;
    for (let sx = redX - rowH; sx < x1; sx += 5) {
      ctx.beginPath();
      ctx.moveTo(sx, y + rowH + 2);
      ctx.lineTo(sx + rowH + 4, y - 2);
      ctx.stroke();
    }
    ctx.restore();

    ctx.strokeStyle = colors.ink;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x0, y, x1 - x0, rowH);

    ctx.font = TW9;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.fillStyle = row.kind === "peak" ? colors.brown : colors.ink2;
    ctx.fillText(row.label, labelW, y + rowH / 2);
    ctx.textBaseline = "alphabetic";

    y += rowH + (row.groupEnd ? groupGap : rowGap);
  }
}

/** PEAK 与 RMS 分行的水平条表：静态底槽、红区斜线与刻度离屏缓存。 */
export function drawLevelsMeter(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  view: AnalysisView,
  colors: ArchiveColors,
  options: LevelsMeterOptions,
  bgCacheRef?: { current: StaticLayerCache | undefined }
) {
  ctx.clearRect(0, 0, w, h);

  const rows: LevelsRow[] = [];
  for (const [tag, ch] of [
    ["L", view.levels.l],
    ["R", view.levels.r],
  ] as const) {
    if (options.showPeak)
      rows.push({ label: `${tag}·PEAK`, kind: "peak", ch, groupEnd: false });
    if (options.showRms)
      rows.push({ label: `${tag}·RMS`, kind: "rms", ch, groupEnd: false });
    if (rows.length > 0) rows[rows.length - 1]!.groupEnd = true;
  }

  const labelW = 52;
  const x0 = labelW + 6;
  const x1 = w - 8;
  const compact = rows.length === 4 && h < 72;
  const top = compact ? 3 : 6;
  const axisH = compact ? 13 : 16;
  const bottom = h - axisH;
  if (x1 <= x0 || bottom <= top) return;
  const dbX = (db: number) => lerp(x1, x0, clamp(-db, 0, 60) / 60);

  if (rows.length === 0) {
    ctx.font = TW10;
    ctx.textAlign = "center";
    ctx.fillStyle = colors.ink3;
    ctx.fillText("PEAK / RMS 行均已隐藏", w / 2, h / 2);
    return;
  }

  // 行布局：声道分组之间留大间隔
  const groupGap = compact ? 5 : 10;
  const rowGap = compact ? 2 : 4;
  const gaps = rows.reduce(
    (sum, row, index) =>
      sum + (index === rows.length - 1 ? 0 : row.groupEnd ? groupGap : rowGap),
    0
  );
  const rowH = (bottom - top - gaps) / rows.length;
  if (rowH <= 0) return;

  const transform = ctx.getTransform();
  const scaleX = transform.a || 1;
  const scaleY = transform.d || 1;
  if (bgCacheRef) {
    const key = `${w.toFixed(2)}x${h.toFixed(2)}|${scaleX.toFixed(4)}x${scaleY.toFixed(4)}|${options.showPeak}|${options.showRms}|${colors.ink}|${colors.paper2}|${colors.stamp}`;
    const layer = ensureStaticLayer(bgCacheRef.current, w, h, scaleX, scaleY, key, (offCtx) => {
      drawLevelsMeterBg(offCtx, h, rows, colors, x0, x1, labelW, top, bottom, rowH, groupGap, rowGap);
    });
    if (layer) {
      bgCacheRef.current = layer.cache;
      ctx.drawImage(layer.cache.canvas, 0, 0, w, h);
    } else {
      drawLevelsMeterBg(ctx, h, rows, colors, x0, x1, labelW, top, bottom, rowH, groupGap, rowGap);
    }
  } else {
    drawLevelsMeterBg(ctx, h, rows, colors, x0, x1, labelW, top, bottom, rowH, groupGap, rowGap);
  }

  let y = top;
  for (const row of rows) {
    const { ch, kind } = row;
    if (kind === "peak") {
      // 峰值条（浅棕）+ 峰值保持竖线
      ctx.fillStyle = hexAlpha(colors.brown, 0.4);
      ctx.fillRect(x0, y, dbX(ch.peakDb) - x0, rowH);
      ctx.strokeStyle = ch.holdDb > -6 ? colors.stamp : colors.brown;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(dbX(ch.holdDb), y - 2);
      ctx.lineTo(dbX(ch.holdDb), y + rowH + 2);
      ctx.stroke();
    } else {
      // RMS 条（实墨）
      ctx.fillStyle = hexAlpha(colors.ink, 0.85);
      ctx.fillRect(x0, y, dbX(ch.rmsDb) - x0, rowH);
    }

    ctx.strokeStyle = colors.ink;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x0, y, x1 - x0, rowH);

    y += rowH + (row.groupEnd ? groupGap : rowGap);
  }
}

/** VU 刻度非线性位置：-20..0 占 76% 弧长，0..+3 占 24%（模拟表盘惯例）。 */
const vuPos = (vu: number) => {
  const value = clamp(vu, -20, 3);
  return value <= 0 ? (0.76 * (value + 20)) / 20 : 0.76 + (0.24 * value) / 3;
};

const VU_ARC_SPAN = (100 * Math.PI) / 180;
const VU_TICKS = [-20, -10, -7, -5, -3, -2, -1, 0, 1, 2, 3];
const VU_LABELED = new Set([-20, -10, -7, -5, -3, 0, 3]);
const VU_LABELED_MEDIUM = new Set([-20, -10, -5, 0, 3]);
const VU_LABELED_SMALL = new Set([-20, -10, 0, 3]);
/** 0 VU 参考电平（EBU R68 语义：0 VU = -18 dBFS） */
export const VU_REF_DBFS = -18;

/** 模拟 VU 双表盘（L/R）：300ms 表针弹道在 view.vuDb，绘制只负责表盘与指针。 */
export function drawVuMeter(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  view: AnalysisView,
  colors: ArchiveColors
) {
  ctx.clearRect(0, 0, w, h);
  const gap = 10;
  const dialW = (w - gap) / 2;
  // 小表盘把数字置于弧线外，避开指针，并为两端的 -20 和 +3 留白。
  const available = Math.min(dialW * 0.46, h * 0.82);
  const compact = available < 60;
  const labelRadius = compact ? Math.min(dialW / 2 - 2, h - 24) : available - 15;
  const radius = compact ? labelRadius - 10 : available;
  if (radius <= 7) return;
  const labels = labelRadius < 52 ? VU_LABELED_SMALL : labelRadius < 108 ? VU_LABELED_MEDIUM : VU_LABELED;
  const dials = [
    { x: 0, ch: view.levels.l, tag: "L" },
    { x: dialW + gap, ch: view.levels.r, tag: "R" },
  ];

  for (const dial of dials) {
    const { x, ch, tag } = dial;
    const vu = clamp(ch.vuDb - VU_REF_DBFS, -20, 3);
    const cx = x + dialW / 2;
    // 高面板时表盘垂直居中，扁面板时贴底
    const pivotY = Math.min(h - 12, (h + radius) / 2 + 14);
    const angleAt = (value: number) =>
      -Math.PI / 2 - VU_ARC_SPAN / 2 + vuPos(value) * VU_ARC_SPAN;

    // 表盘卡片
    ctx.fillStyle = colors.card;
    ctx.fillRect(x, 0, dialW, h);
    ctx.strokeStyle = colors.ink;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x, 0, dialW, h);

    // 主弧 + 红区弧（0 VU 以上）
    const arcAt = (value: number) => angleAt(value);
    ctx.strokeStyle = colors.ink;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(cx, pivotY, radius, arcAt(-20), arcAt(0));
    ctx.stroke();
    ctx.strokeStyle = colors.stamp;
    ctx.lineWidth = 2.6;
    ctx.beginPath();
    ctx.arc(cx, pivotY, radius, arcAt(0), arcAt(3));
    ctx.stroke();

    // 刻度线与标签
    ctx.font = TW9;
    ctx.textAlign = "center";
    for (const tick of VU_TICKS) {
      const angle = angleAt(tick);
      const major = labels.has(tick);
      const inner = radius - (major ? 7 : 4);
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      ctx.strokeStyle = tick >= 0 ? colors.stamp : colors.ink;
      ctx.lineWidth = major ? 1.4 : 0.8;
      ctx.beginPath();
      ctx.moveTo(cx + cos * inner, pivotY + sin * inner);
      ctx.lineTo(cx + cos * radius, pivotY + sin * radius);
      ctx.stroke();
      if (major) {
        ctx.fillStyle = tick >= 0 ? colors.stamp : colors.ink2;
        ctx.fillText(
          tick > 0 ? `+${tick}` : String(tick),
          cx + cos * labelRadius,
          pivotY + sin * labelRadius + 3
        );
      }
    }

    // 指针 + 枢轴铆钉
    const needleAngle = angleAt(vu);
    ctx.strokeStyle = colors.ink;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(cx, pivotY);
    ctx.lineTo(
      cx + Math.cos(needleAngle) * radius * 0.94,
      pivotY + Math.sin(needleAngle) * radius * 0.94
    );
    ctx.stroke();
    ctx.fillStyle = colors.ink;
    ctx.beginPath();
    ctx.arc(cx, pivotY, 3.5, 0, Math.PI * 2);
    ctx.fill();

    // 通道标 / VU 字样 / OVER 灯
    ctx.font = TW10;
    ctx.fillStyle = colors.ink2;
    ctx.textAlign = "left";
    ctx.fillText(tag, x + 7, 14);
    ctx.textAlign = "center";
    ctx.fillStyle = colors.ink3;
    if (!compact) ctx.fillText("VU", cx, pivotY - radius * 0.32);
    const over = vu > 0;
    ctx.beginPath();
    ctx.arc(x + dialW - 12, 11, 4, 0, Math.PI * 2);
    if (over) {
      ctx.fillStyle = colors.stamp;
      ctx.fill();
    } else {
      ctx.strokeStyle = colors.line;
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }
  }
}

// ============================================================
// 声场（极坐标 / 李萨如 + 相关度）
// ============================================================
export type SoundFieldMode = "polar" | "lissajous";
const TRAIL_ALPHA = [0.8, 0.5, 0.34, 0.22, 0.14, 0.08];
const PAGE_TRAIL_DECAY_BASE = 0.65;
const PAGE_TRAIL_INTERVAL_MS = 1000 / 30;
const PAGE_TRAIL_MIN_ALPHA = 0.02;
const CORRELATION_WIDTH = 48;

function correlationScale(w: number, h: number) {
  return { x: w - CORRELATION_WIDTH + 10, top: 12, bottom: h - 25 };
}

function lissajousRadius(width: number, height: number) {
  return Math.max(10, Math.min(width, height) / 2 - 7);
}

export interface SoundFieldRenderOptions {
  cache?: ScatterFrameCache;
  maxPoints?: number;
  trailFrames?: number;
  dynamicPixelRatio?: number;
  nowMs?: number;
  trailMs?: number;
  background?: boolean;
}

function drawSoundFieldBg(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  colors: ArchiveColors,
  mode: SoundFieldMode,
  showCorrelation: boolean
) {
  const plotW = w - (showCorrelation ? CORRELATION_WIDTH : 0);
  if (h < 40 || plotW < 40) return;

  if (mode === "polar") {
    const cx = plotW / 2;
    const cy = h - 10;
    const radius = Math.max(10, Math.min(plotW * 0.42, h - 26));
    ctx.strokeStyle = colors.ink;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, Math.PI, 0);
    ctx.stroke();
    ctx.strokeStyle = colors.line;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.arc(cx, cy, radius / 2, Math.PI, 0);
    ctx.stroke();
    ctx.setLineDash([]);
    for (let deg = -90; deg <= 90; deg += 30) {
      const angle = (deg * Math.PI) / 180;
      const strong = deg === -45 || deg === 45;
      ctx.strokeStyle = strong
        ? hexAlpha(colors.ink, 0.75)
        : hexAlpha(colors.ink3, 0.5);
      ctx.lineWidth = strong ? 1 : 0.5;
      ctx.beginPath();
      ctx.moveTo(
        cx + Math.sin(angle) * radius * 0.12,
        cy - Math.cos(angle) * radius * 0.12
      );
      ctx.lineTo(cx + Math.sin(angle) * radius, cy - Math.cos(angle) * radius);
      ctx.stroke();
    }
    ctx.strokeStyle = colors.ink;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(cx - radius, cy);
    ctx.lineTo(cx + radius, cy);
    ctx.stroke();
    ctx.font = TW10;
    ctx.fillStyle = colors.ink2;
    ctx.textAlign = "center";
    const angleL = (-45 * Math.PI) / 180;
    const angleR = (45 * Math.PI) / 180;
    ctx.fillText(
      "L",
      cx + Math.sin(angleL) * (radius + 11),
      cy - Math.cos(angleL) * (radius + 11) + 3
    );
    ctx.fillText(
      "R",
      cx + Math.sin(angleR) * (radius + 11),
      cy - Math.cos(angleR) * (radius + 11) + 3
    );
    ctx.font = TW9;
    ctx.fillStyle = colors.ink3;
    ctx.fillText("MONO", cx, cy - radius - 8);
  } else {
    const cx = plotW / 2;
    const cyc = h / 2;
    const size = lissajousRadius(plotW, h);
    ctx.strokeStyle = colors.ink;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(cx, cyc - size);
    ctx.lineTo(cx + size, cyc);
    ctx.lineTo(cx, cyc + size);
    ctx.lineTo(cx - size, cyc);
    ctx.closePath();
    ctx.stroke();
    ctx.strokeStyle = hexAlpha(colors.ink3, 0.5);
    ctx.lineWidth = 0.5;
    ctx.beginPath();
    ctx.moveTo(cx - size, cyc);
    ctx.lineTo(cx + size, cyc);
    ctx.moveTo(cx, cyc - size);
    ctx.lineTo(cx, cyc + size);
    ctx.stroke();
    ctx.font = TW10;
    ctx.fillStyle = colors.ink2;
    ctx.textAlign = "center";
    ctx.fillText("+L", cx - size / 2 - 12, cyc - size / 2 - 6);
    ctx.fillText("+R", cx + size / 2 + 12, cyc - size / 2 - 6);
  }

  if (!showCorrelation || h < 64) return;
  const { x, top, bottom } = correlationScale(w, h);
  ctx.strokeStyle = colors.line;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(plotW + 0.5, 0);
  ctx.lineTo(plotW + 0.5, h);
  ctx.stroke();
  ctx.strokeRect(x, top, 10, bottom - top);
  ctx.font = TW10;
  ctx.textAlign = "left";
  for (const tick of [1, 0.5, 0, -0.5, -1]) {
    const y = lerp(top, bottom, (1 - tick) / 2);
    ctx.strokeStyle = tick === 0 ? colors.ink : colors.ink3;
    ctx.beginPath();
    ctx.moveTo(tick === 0 ? x - 3 : x + 10, y);
    ctx.lineTo(x + 14, y);
    ctx.stroke();
    if (Number.isInteger(tick)) {
      ctx.fillStyle = tick < 0 ? colors.stamp : colors.ink2;
      ctx.fillText(tick === 1 ? "+1" : String(tick), x + 17, y + 3);
    }
  }
}

export function drawSoundFieldBackground(ctx: CanvasRenderingContext2D, w: number, h: number, colors: ArchiveColors, mode: SoundFieldMode, showCorrelation: boolean) {
  ctx.clearRect(0, 0, w, h);
  drawSoundFieldBg(ctx, w, h, colors, mode, showCorrelation);
}

function drawSoundFieldPoints(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  scaleX: number,
  scaleY: number,
  colors: ArchiveColors,
  mode: SoundFieldMode,
  showCorrelation: boolean,
  pts: Float32Array,
  maxPoints: number,
  highlightPeakEdge: boolean,
  dedup?: { map: Uint16Array; token: number; backingW: number; backingH: number }
) {
  const plotW = w - (showCorrelation ? CORRELATION_WIDTH : 0);
  if (h < 40 || plotW < 40 || pts.length < 2) return;
  const totalPairs = pts.length >> 1;
  const drawLimit = Math.min(totalPairs, Math.max(1, maxPoints));
  const stride = totalPairs > drawLimit ? totalPairs / drawLimit : 1;

  if (mode === "polar") {
    const cx = plotW / 2;
    const cy = h - 10;
    const radius = Math.max(10, Math.min(plotW * 0.42, h - 26));
    const dot = pageFieldPointSize(radius);
    ctx.fillStyle = colors.ink;
    for (let sampleIdx = 0; sampleIdx < drawLimit; sampleIdx += 1) {
      const pairIndex = stride === 1 ? sampleIdx : Math.floor(sampleIdx * stride);
      const k = pairIndex * 2;
      if (k + 1 >= pts.length) break;
      const left = pts[k]!;
      const right = pts[k + 1]!;
      const gx = (right - left) / Math.SQRT2;
      const gy = (left + right) / Math.SQRT2;
      const r = Math.min(1, Math.hypot(gx, gy) / 1.35);
      const phi = Math.atan2(gx, Math.abs(gy));
      const x = cx + Math.sin(phi) * r * radius - dot / 2;
      const y = cy - Math.cos(phi) * r * radius - dot / 2;
      const hot = highlightPeakEdge && r > 0.82;
      if (dedup && !hot) {
        const px = Math.round(x * scaleX);
        const py = Math.round(y * scaleY);
        if (px < 0 || px >= dedup.backingW || py < 0 || py >= dedup.backingH) continue;
        const cell = py * dedup.backingW + px;
        if (dedup.map[cell] === dedup.token) continue;
        dedup.map[cell] = dedup.token;
      }
      if (hot) ctx.fillStyle = colors.stamp;
      ctx.fillRect(x, y, dot, dot);
      if (hot) ctx.fillStyle = colors.ink;
    }
  } else {
    const cx = plotW / 2;
    const cyc = h / 2;
    const size = lissajousRadius(plotW, h);
    const dot = pageFieldPointSize(size);
    const maxDiamond = size - dot;
    ctx.fillStyle = colors.ink;
    for (let sampleIdx = 0; sampleIdx < drawLimit; sampleIdx += 1) {
      const pairIndex = stride === 1 ? sampleIdx : Math.floor(sampleIdx * stride);
      const k = pairIndex * 2;
      if (k + 1 >= pts.length) break;
      const left = pts[k]!;
      const right = pts[k + 1]!;
      const gx = (right - left) / 2;
      const gy = (left + right) / 2;
      // 同一增益保持相位方向。半径映射到 r^0.62，强信号沿原方向收至菱形边缘。
      const r = Math.hypot(gx, gy);
      const gain = r === 0 ? 0 : maxDiamond * Math.min(
        Math.pow(r, 0.62) / r, 1 / (Math.abs(gx) + Math.abs(gy))
      );
      const x = cx + gx * gain - dot / 2;
      const y = cyc - gy * gain - dot / 2;
      if (dedup) {
        const px = Math.round(x * scaleX);
        const py = Math.round(y * scaleY);
        if (px < 0 || px >= dedup.backingW || py < 0 || py >= dedup.backingH) continue;
        const cell = py * dedup.backingW + px;
        if (dedup.map[cell] === dedup.token) continue;
        dedup.map[cell] = dedup.token;
      }
      ctx.fillRect(x, y, dot, dot);
    }
  }
}

export function drawSoundField(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  view: AnalysisView,
  colors: ArchiveColors,
  mode: SoundFieldMode,
  trail: readonly (Float32Array | ScatterTrailSample)[],
  showCorrelation = true,
  options: SoundFieldRenderOptions = {}
) {
  ctx.clearRect(0, 0, w, h);
  const plotW = w - (showCorrelation ? CORRELATION_WIDTH : 0);
  if (h < 40 || plotW < 40) return;

  const transform = ctx.getTransform();
  const scaleX = transform.a || 1;
  const scaleY = transform.d || 1;
  const maxPoints = options.maxPoints ?? Number.MAX_SAFE_INTEGER;
  const dynRatio = options.dynamicPixelRatio && options.dynamicPixelRatio > 0
    ? options.dynamicPixelRatio : Math.min(scaleX, scaleY);
  const dynScaleX = Math.min(scaleX, dynRatio);
  const dynScaleY = Math.min(scaleY, dynRatio);
  if (options.cache) configureScatterFrameCache(options.cache, w, h, dynScaleX, dynScaleY);
  // 极坐标的峰值高亮需要两套槽位，丽萨如可直接复用上一帧。大画布槽位不足时直接绘制余晖。
  const cache = mode === "lissajous" && options.cache && options.cache.maxSlots < 3
    ? undefined : options.cache;
  const slotsPerFrame = mode === "polar" ? 2 : 1;
  const requestedFrames = Math.max(1, options.trailFrames ?? TRAIL_ALPHA.length);
  const maxTrailFrames = cache
    ? Math.min(Math.max(1, Math.floor(cache.maxSlots / slotsPerFrame)), requestedFrames)
    : requestedFrames;
  const nowMs = options.nowMs;
  // 仅给历史墨迹罩一层半透明纸色。动态层的空白区域保持透明，底图和最新帧仍然清晰。
  const fadeHistory = () => {
    if (mode !== "lissajous") return;
    ctx.save();
    ctx.globalCompositeOperation = "source-atop";
    ctx.globalAlpha = 0.24;
    ctx.fillStyle = colors.card;
    ctx.fillRect(0, 0, plotW, h);
    ctx.restore();
  };

  if (options.background !== false && cache) {
    const bgKey = `${w.toFixed(2)}x${h.toFixed(2)}|${scaleX.toFixed(4)}x${scaleY.toFixed(4)}|${mode}|${showCorrelation}|${colors.ink}|${colors.line}`;
    const bgLayer = ensureStaticLayer(cache.bg, w, h, scaleX, scaleY, bgKey, (offCtx) => {
      drawSoundFieldBg(offCtx, w, h, colors, mode, showCorrelation);
    });
    if (bgLayer) {
      cache.bg = bgLayer.cache;
      ctx.drawImage(bgLayer.cache.canvas, 0, 0, w, h);
    } else {
      drawSoundFieldBg(ctx, w, h, colors, mode, showCorrelation);
    }
  } else if (options.background !== false) {
    drawSoundFieldBg(ctx, w, h, colors, mode, showCorrelation);
  }

  let start = Math.max(0, trail.length - maxTrailFrames);
  if (nowMs !== undefined && options.trailMs !== undefined) {
    while (start < trail.length) {
      const entry = trail[start]!;
      if (entry instanceof Float32Array || nowMs - entry.capturedAtMs <= options.trailMs) break;
      start++;
    }
  }
  const lastEntry = trail[trail.length - 1];
  if (cache && trail.length > start && nowMs !== undefined && !(lastEntry instanceof Float32Array)) {
    const timedSlice = trail.slice(start) as ScatterTrailSample[];
    const latest = timedSlice[timedSlice.length - 1]!;
    const history = timedSlice.slice(0, -1);
    const getSlot = (sample: ScatterTrailSample, index: number) => {
      const highlightPeakEdge = mode === "polar" && index === timedSlice.length - 1;
      const styleKey = `${mode}|${showCorrelation}|${highlightPeakEdge ? 1 : 0}|${colors.ink}|${colors.stamp}`;
      return getOrRenderScatterSlot(
        cache,
        sample.points,
        w,
        h,
        dynScaleX,
        dynScaleY,
        maxPoints,
        styleKey,
        (offCtx, effScaleX, effScaleY, dedup) => {
          drawSoundFieldPoints(offCtx, w, h, effScaleX, effScaleY, colors, mode, showCorrelation, sample.points, maxPoints, highlightPeakEdge, dedup);
        }
      );
    };

    const deltaFrames = Math.max(0, (nowMs - latest.capturedAtMs) / PAGE_TRAIL_INTERVAL_MS);
    const decayFactor = Math.pow(PAGE_TRAIL_DECAY_BASE, deltaFrames);
    if (decayFactor >= PAGE_TRAIL_MIN_ALPHA) {
      ctx.save();
      if (history.length > 0) {
        const histStyleKey = `${mode}|${showCorrelation}|0|${colors.ink}|${colors.stamp}`;
        const historyCanvas = getOrRenderScatterHistory(
          cache,
          history,
          latest.capturedAtMs,
          w,
          h,
          dynScaleX,
          dynScaleY,
          maxPoints,
          histStyleKey,
          TRAIL_ALPHA[0]!,
          PAGE_TRAIL_DECAY_BASE,
          PAGE_TRAIL_INTERVAL_MS,
          PAGE_TRAIL_MIN_ALPHA,
          (sample, idx) => getSlot(sample, idx)
        );
        if (historyCanvas) {
          ctx.globalAlpha = decayFactor;
          ctx.drawImage(historyCanvas, 0, 0, w, h);
          fadeHistory();
        }
      }
      if (latest.points.length) {
        const latestAlpha = TRAIL_ALPHA[0]! * decayFactor;
        if (latestAlpha >= PAGE_TRAIL_MIN_ALPHA) {
          const latestCanvas = getSlot(latest, timedSlice.length - 1);
          if (latestCanvas) {
            ctx.globalAlpha = latestAlpha;
            ctx.drawImage(latestCanvas, 0, 0, w, h);
          }
        }
      }
      ctx.restore();
    }
  } else {
    ctx.save();
    for (let g = start; g < trail.length; g += 1) {
      const entry = trail[g]!;
      const isSample = !(entry instanceof Float32Array);
      const pts = isSample ? entry.points : entry;
      if (!pts.length) continue;

      const age = trail.length - 1 - g;
      let alpha: number;
      if (isSample && nowMs !== undefined) {
        const ageFrames = Math.max(0, (nowMs - entry.capturedAtMs) / PAGE_TRAIL_INTERVAL_MS);
        alpha = TRAIL_ALPHA[0]! * Math.pow(PAGE_TRAIL_DECAY_BASE, ageFrames);
      } else {
        alpha = TRAIL_ALPHA[age] ?? 0.06;
      }
      if (alpha < PAGE_TRAIL_MIN_ALPHA) continue;

      if (age === 0 && g > start) fadeHistory();
      const highlightPeakEdge = mode === "polar" && age === 0;
      const styleKey = `${mode}|${showCorrelation}|${highlightPeakEdge ? 1 : 0}|${colors.ink}|${colors.stamp}`;
      ctx.globalAlpha = alpha;
      const layerCanvas = cache
        ? getOrRenderScatterSlot(
            cache,
            pts,
            w,
            h,
            dynScaleX,
            dynScaleY,
            maxPoints,
            styleKey,
            (offCtx, effScaleX, effScaleY, dedup) => {
              drawSoundFieldPoints(offCtx, w, h, effScaleX, effScaleY, colors, mode, showCorrelation, pts, maxPoints, highlightPeakEdge, dedup);
            }
          )
        : null;
      if (layerCanvas) {
        ctx.drawImage(layerCanvas, 0, 0, w, h);
      } else {
        drawSoundFieldPoints(ctx, w, h, scaleX, scaleY, colors, mode, showCorrelation, pts, maxPoints, highlightPeakEdge);
      }
    }
    ctx.restore();
  }

  if (!showCorrelation || h < 64) return;
  const corr = clamp(view.stereo.corr, -1, 1);
  const { x, top, bottom } = correlationScale(w, h);
  const midY = (top + bottom) / 2;
  const corrY = lerp(top, bottom, (1 - corr) / 2);
  ctx.fillStyle = corr >= 0 ? hexAlpha(colors.ink, 0.78) : hexAlpha(colors.stamp, 0.9);
  ctx.fillRect(x + 2, Math.min(midY, corrY), 6, Math.abs(corrY - midY));
  ctx.fillRect(x - 2, corrY - 1, 14, 2);
  ctx.font = TW10;
  ctx.textAlign = "center";
  ctx.fillStyle = corr < 0 ? colors.stamp : colors.ink;
  ctx.fillText(`ρ${corr >= 0 ? "+" : ""}${corr.toFixed(2)}`, w - CORRELATION_WIDTH / 2, h - 7);
}

// ============================================================
// 频谱
// ============================================================
const SPECTRUM_MINOR = [30, 40, 60, 80, 150, 300, 400, 600, 800, 1500, 3000, 4000, 6000, 8000, 15000];
const SPECTRUM_MAJOR = [50, 100, 1000, 10000, 20000];
const frequencyAxis = (width: number) => ({ x0: 6, x1: width - 36 });

function drawFrequencyLabels(ctx: CanvasRenderingContext2D, width: number, height: number, colors: ArchiveColors) {
  const { x0, x1 } = frequencyAxis(width);
  ctx.font = TW9;
  ctx.textAlign = "center";
  ctx.fillStyle = colors.ink2;
  for (const freq of SPECTRUM_MAJOR) {
    if (width < 360 && (freq === 50 || freq === 10000)) continue;
    ctx.fillText(formatFreq(freq), freqToX(Math.log10(freq), x0, x1), height - 4);
  }
}

export interface SpectrumGeometry {
  x0: number;
  x1: number;
}

export interface SpectrumChartOptions {
  showPeakHold: boolean;
}

function drawSpectrumChartBg(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  colors: ArchiveColors
) {
  const dbY = (db: number) =>
    lerp(y0, y1, clamp(-db, 0, -SPECTRUM_DB_FLOOR) / -SPECTRUM_DB_FLOOR);

  ctx.strokeStyle = hexAlpha(colors.line, 0.55);
  ctx.lineWidth = 0.5;
  ctx.beginPath();
  for (const freq of SPECTRUM_MINOR) {
    const x = freqToX(Math.log10(freq), x0, x1);
    ctx.moveTo(x, y0);
    ctx.lineTo(x, y1);
  }
  ctx.stroke();

  ctx.strokeStyle = hexAlpha(colors.ink3, 0.55);
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (const freq of SPECTRUM_MAJOR) {
    const x = freqToX(Math.log10(freq), x0, x1);
    ctx.moveTo(x, y0);
    ctx.lineTo(x, y1);
  }
  ctx.stroke();

  ctx.font = TW9;
  ctx.textAlign = "left";
  ctx.lineWidth = 0.5;
  for (let db = 0; db >= SPECTRUM_DB_FLOOR; db -= 12) {
    const y = dbY(db);
    ctx.strokeStyle = db === 0 ? hexAlpha(colors.ink3, 0.7) : hexAlpha(colors.line, 0.7);
    ctx.beginPath();
    ctx.moveTo(x0, y);
    ctx.lineTo(x1, y);
    ctx.stroke();
    if (db % 24 === 0) {
      ctx.fillStyle = colors.ink3;
      ctx.fillText(String(db), x1 + 4, y + 3);
    }
  }
  drawFrequencyLabels(ctx, w, h, colors);
}

export function drawSpectrumChart(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  view: AnalysisView,
  colors: ArchiveColors,
  cursorBin: number | null,
  options: SpectrumChartOptions = { showPeakHold: true },
  bgCacheRef?: { current: StaticLayerCache | undefined }
): SpectrumGeometry {
  ctx.clearRect(0, 0, w, h);
  const { x0, x1 } = frequencyAxis(w);
  const y0 = 6;
  const y1 = h - 17;
  const dbY = (db: number) =>
    lerp(y0, y1, clamp(-db, 0, -SPECTRUM_DB_FLOOR) / -SPECTRUM_DB_FLOOR);

  const transform = ctx.getTransform();
  const scaleX = transform.a || 1;
  const scaleY = transform.d || 1;
  if (bgCacheRef) {
    const key = `${w.toFixed(2)}x${h.toFixed(2)}|${scaleX.toFixed(4)}x${scaleY.toFixed(4)}|${colors.line}|${colors.ink2}|${colors.ink3}`;
    const layer = ensureStaticLayer(bgCacheRef.current, w, h, scaleX, scaleY, key, (offCtx) => {
      drawSpectrumChartBg(offCtx, w, h, x0, x1, y0, y1, colors);
    });
    if (layer) {
      bgCacheRef.current = layer.cache;
      ctx.drawImage(layer.cache.canvas, 0, 0, w, h);
    } else {
      drawSpectrumChartBg(ctx, w, h, x0, x1, y0, y1, colors);
    }
  } else {
    drawSpectrumChartBg(ctx, w, h, x0, x1, y0, y1, colors);
  }

  const count = view.spectrumDb.length;
  const xStep = (x1 - x0) / Math.max(1, count - 1);
  const px = (index: number) => x0 + index * xStep;

  // 迹线区 clip：样条平滑在陡变处的轻微过冲不越出坐标区
  ctx.save();
  ctx.beginPath();
  ctx.rect(x0, y0 - 1, x1 - x0, y1 - y0 + 2);
  ctx.clip();

  // 峰值保持（墨灰虚线，样条平滑）
  if (options.showPeakHold) {
    ctx.strokeStyle = hexAlpha(colors.ink2, 0.75);
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    traceSmoothPath(ctx, px, (i) => dbY(view.peakHoldDb[i]!), count);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // 主频谱迹线 + 淡填充（样条平滑）
  ctx.beginPath();
  ctx.moveTo(x0, y1);
  traceSmoothPath(ctx, px, (i) => dbY(view.spectrumDb[i]!), count, true);
  ctx.lineTo(x1, y1);
  ctx.closePath();
  ctx.fillStyle = hexAlpha(colors.stamp, 0.08);
  ctx.fill();
  ctx.strokeStyle = colors.stamp;
  ctx.lineWidth = 2;
  ctx.beginPath();
  traceSmoothPath(ctx, px, (i) => dbY(view.spectrumDb[i]!), count);
  ctx.stroke();
  ctx.restore();

  // 游标
  if (cursorBin !== null && cursorBin >= 0 && cursorBin < count) {
    const cx = px(cursorBin);
    const cy = dbY(view.spectrumDb[cursorBin]!);
    ctx.strokeStyle = hexAlpha(colors.ink, 0.8);
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.moveTo(cx, y0);
    ctx.lineTo(cx, y1);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = colors.stamp;
    ctx.beginPath();
    ctx.arc(cx, cy, 3.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = colors.card;
    ctx.lineWidth = 1.2;
    ctx.stroke();
  }
  return { x0, x1 };
}

export function spectrumBinFromX(
  x: number,
  geometry: SpectrumGeometry,
  binCount: number
): number {
  const ratio = clamp((x - geometry.x0) / (geometry.x1 - geometry.x0), 0, 1);
  return Math.round(ratio * (binCount - 1));
}

// ============================================================
// 频谱瀑布（山脊 / 热图）
// ============================================================
export type SpectrogramMode = "ridge" | "heat";

/** 热图色带：纸 → 浅褐 → 棕 → 印章红 → 墨（墨渍渗纸档案色阶） */
const HEAT_STOPS: Array<[number, number, number, number]> = [
  [0, 0xfb, 0xf9, 0xf3],
  [0.3, 0xec, 0xdf, 0xc4],
  [0.52, 0xcb, 0xb4, 0x89],
  [0.68, 0x9a, 0x7a, 0x52],
  [0.8, 0x7a, 0x5c, 0x3e],
  [0.9, 0xb5, 0x48, 0x2a],
  [1, 0x2b, 0x27, 0x22],
];

const HEAT_LUT = (() => {
  const lut = new Uint8ClampedArray(256 * 3);
  for (let v = 0; v < 256; v += 1) {
    const t = v / 255;
    let s0 = HEAT_STOPS[0]!;
    let s1 = HEAT_STOPS[HEAT_STOPS.length - 1]!;
    for (let k = 0; k < HEAT_STOPS.length - 1; k += 1) {
      if (t >= HEAT_STOPS[k]![0] && t <= HEAT_STOPS[k + 1]![0]) {
        s0 = HEAT_STOPS[k]!;
        s1 = HEAT_STOPS[k + 1]!;
        break;
      }
    }
    const f = (t - s0[0]!) / Math.max(1e-6, s1[0]! - s0[0]!);
    lut[v * 3] = lerp(s0[1]!, s1[1]!, f);
    lut[v * 3 + 1] = lerp(s0[2]!, s1[2]!, f);
    lut[v * 3 + 2] = lerp(s0[3]!, s1[3]!, f);
  }
  return lut;
})();

const ridgeNorm = (db: number) =>
  clamp((db - SPECTRUM_DB_FLOOR + -6) / (-SPECTRUM_DB_FLOOR - 6), 0, 1);

/** 山脊行绘制的复用缓冲（山脊值 / y 坐标），避免每行分配 */
const ridgeVs = new Float32Array(256);
const ridgeYs = new Float32Array(256);

export function drawSpectrogram(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  view: AnalysisView,
  colors: ArchiveColors,
  mode: SpectrogramMode,
  heatCanvas: HTMLCanvasElement
) {
  ctx.clearRect(0, 0, w, h);
  const rows = HISTORY_ROWS;
  const count = view.spectrumDb.length;

  const { x0, x1 } = frequencyAxis(w);
  const y0 = 4;
  const y1 = h - 17;
  if (x1 <= x0 || y1 <= y0) return;

  if (mode === "ridge") {
    const topY = Math.max(8, h * 0.12);
    const botY = y1;
    for (let k = 0; k < rows; k += 1) {
      const row = view.history[(view.historyHead + 1 + k) % rows]!;
      const depth = k / (rows - 1);
      // 深度只改变振幅、线宽与明暗，所有历史帧沿同一对数频轴绘制。
      const base = lerp(topY, botY, depth);
      const amp = lerp(0.11, 0.24, depth) * h;
      for (let i = 0; i < count; i += 1) {
        const v = Math.pow(ridgeNorm(row[i]!), 1.3);
        ridgeVs[i] = v;
        ridgeYs[i] = base - v * amp;
      }
      const rx = (i: number) => lerp(x0, x1, i / (count - 1));
      const ry = (i: number) => ridgeYs[i]!;
      // 遮挡填充（样条平滑，与墨线同轨）
      ctx.beginPath();
      ctx.moveTo(x0, base);
      traceSmoothPath(ctx, rx, ry, count, true);
      ctx.lineTo(x1, base);
      ctx.closePath();
      ctx.fillStyle = colors.card;
      ctx.fill();
      // 墨线
      ctx.strokeStyle = hexAlpha(colors.ink, lerp(0.16, 0.85, depth));
      ctx.lineWidth = lerp(0.6, 1.3, depth);
      ctx.beginPath();
      traceSmoothPath(ctx, rx, ry, count);
      ctx.stroke();
      // 高能量段描印章红（按连续段样条描摹）
      ctx.strokeStyle = hexAlpha(colors.stamp, lerp(0.14, 0.8, depth));
      ctx.lineWidth = lerp(0.7, 1.5, depth);
      let segStart = -1;
      for (let i = 0; i <= count; i += 1) {
        const hot = i < count && ridgeVs[i]! > 0.52;
        if (hot && segStart < 0) segStart = i;
        if (!hot && segStart >= 0) {
          const segLen = i - segStart;
          if (segLen >= 2) {
            const offset = segStart;
            ctx.beginPath();
            traceSmoothPath(
              ctx,
              (j) => rx(offset + j),
              (j) => ry(offset + j),
              segLen
            );
            ctx.stroke();
          }
          segStart = -1;
        }
      }
    }
  } else {
    const offCtx = heatCanvas.getContext("2d");
    if (!offCtx) return;
    if (heatCanvas.width !== count || heatCanvas.height !== rows) {
      heatCanvas.width = count;
      heatCanvas.height = rows;
    }
    const image = offCtx.createImageData(count, rows);
    for (let k = 0; k < rows; k += 1) {
      const row = view.history[(view.historyHead + 1 + k) % rows]!;
      for (let i = 0; i < count; i += 1) {
        // 热图专用地板 -66dB + gamma 1.25：底噪回归纸色
        const v = Math.round(
          Math.pow(clamp((row[i]! + 66) / 66, 0, 1), 1.25) * 255
        );
        const offset = (k * count + i) * 4;
        image.data[offset]! = HEAT_LUT[v * 3]!;
        image.data[offset + 1]! = HEAT_LUT[v * 3 + 1]!;
        image.data[offset + 2]! = HEAT_LUT[v * 3 + 2]!;
        image.data[offset + 3] = 255;
      }
    }
    offCtx.putImageData(image, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    // 首尾频点的像素中心与折线端点对齐。
    ctx.drawImage(heatCanvas, 0.5, 0, count - 1, rows, x0, y0, x1 - x0, y1 - y0);
    ctx.strokeStyle = colors.ink;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
  }

  ctx.strokeStyle = hexAlpha(colors.ink3, 0.45);
  ctx.lineWidth = 0.75;
  ctx.beginPath();
  for (const freq of SPECTRUM_MAJOR) {
    const x = freqToX(Math.log10(freq), x0, x1);
    ctx.moveTo(x, y0);
    ctx.lineTo(x, y1 + 3);
  }
  ctx.stroke();
  drawFrequencyLabels(ctx, w, h, colors);
  ctx.textAlign = "left";
  ctx.fillStyle = colors.ink3;
  ctx.fillText("NOW", x1 + 5, y1 - 2);
  ctx.fillText(`-${HISTORY_WINDOW_SEC.toFixed(1)}S`, x1 + 5, y0 + 8);
}

// ============================================================
// 示波器（时间域波形）
// ============================================================
export interface OscilloscopeOptions {
  /** L/R 上下分离显示（false = 叠加） */
  split: boolean;
  /** 零交叉触发对齐：显示最新半窗并锁定上升沿，稳定周期波形 */
  trigger: boolean;
}

export function drawOscilloscope(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  view: AnalysisView,
  colors: ArchiveColors,
  options: OscilloscopeOptions
) {
  ctx.clearRect(0, 0, w, h);
  const x0 = 6;
  const x1 = w - 8;
  const yTop = 6;
  const yBot = h - 16;
  if (x1 <= x0 || yBot <= yTop) return;
  const { l, r, points } = view.wave;

  const midOverlay = (yTop + yBot) / 2;
  const midL = options.split ? yTop + (yBot - yTop) * 0.26 : midOverlay;
  const midR = options.split ? yTop + (yBot - yTop) * 0.76 : midOverlay;
  const amp = options.split
    ? (yBot - yTop) * 0.22
    : ((yBot - yTop) / 2) * 0.92;

  // 中线与满幅参考
  const drawBaseline = (mid: number) => {
    ctx.strokeStyle = hexAlpha(colors.ink3, 0.7);
    ctx.lineWidth = 0.5;
    ctx.beginPath();
    ctx.moveTo(x0, mid);
    ctx.lineTo(x1, mid);
    ctx.stroke();
    ctx.strokeStyle = hexAlpha(colors.line, 0.8);
    ctx.setLineDash([3, 4]);
    for (const sign of [-1, 1]) {
      ctx.beginPath();
      ctx.moveTo(x0, mid + sign * amp);
      ctx.lineTo(x1, mid + sign * amp);
      ctx.stroke();
    }
    ctx.setLineDash([]);
  };
  drawBaseline(midL);
  if (options.split) drawBaseline(midR);

  if (points < 2) {
    ctx.font = TW10;
    ctx.textAlign = "center";
    ctx.fillStyle = colors.ink3;
    ctx.fillText("NO SIGNAL · 无信号", w / 2, midOverlay - 6);
    return;
  }

  // 触发窗口：显示最新半窗，向前搜最近的 L 声道上升零交叉锁相
  let start = 0;
  const { count: win, seconds: dispSec } = scopeWindow(view.wave, options.trigger);
  if (win < points) {
    start = points - win;
    for (let i = start; i >= 1; i -= 1) {
      if (l[i - 1]! <= 0 && l[i]! > 0) {
        start = i;
        break;
      }
    }
  }

  // 时间竖网格（约 4~8 格）
  if (dispSec > 0) {
    const stepMs = dispSec * 1000 > 34 ? 10 : 5;
    const totalMs = dispSec * 1000;
    ctx.strokeStyle = hexAlpha(colors.line, 0.55);
    ctx.lineWidth = 0.5;
    ctx.font = TW9;
    ctx.textAlign = "center";
    ctx.fillStyle = colors.ink3;
    for (let ms = stepMs; ms < totalMs; ms += stepMs) {
      const x = lerp(x1, x0, ms / totalMs);
      ctx.beginPath();
      ctx.moveTo(x, yTop);
      ctx.lineTo(x, yBot);
      ctx.stroke();
      ctx.fillText(`-${ms}`, x, h - 4);
    }
    ctx.textAlign = "right";
    ctx.fillText("0ms", x1, h - 4);
  }

  // 迹线：L 墨、R 印章红
  const drawTrace = (
    data: Float32Array,
    mid: number,
    style: string,
    width: number
  ) => {
    ctx.strokeStyle = style;
    ctx.lineWidth = width;
    ctx.lineJoin = "round";
    ctx.beginPath();
    for (let k = 0; k < win; k += 1) {
      const x = lerp(x0, x1, k / (win - 1));
      const y = mid - clamp(data[start + k]!, -1.05, 1.05) * amp;
      if (k === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  };
  drawTrace(l, midL, hexAlpha(colors.ink, 0.9), 1.6);
  drawTrace(r, midR, hexAlpha(colors.stamp, options.split ? 0.9 : 0.72), 1.3);

  // 通道图例
  ctx.font = TW9;
  ctx.textAlign = "left";
  if (options.split) {
    ctx.fillStyle = colors.ink2;
    ctx.fillText("L", x0 + 2, midL - amp - 3);
    ctx.fillStyle = colors.stamp;
    ctx.fillText("R", x0 + 2, midR - amp - 3);
  } else {
    ctx.fillStyle = colors.ink2;
    ctx.fillText("L 墨", x0 + 2, yTop + 9);
    ctx.fillStyle = colors.stamp;
    ctx.fillText("R 红", x0 + 30, yTop + 9);
  }
}
