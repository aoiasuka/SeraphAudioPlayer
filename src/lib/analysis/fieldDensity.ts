/**
 * 声场散点的密度参数（沉浸页与分析页共用）。
 *
 * 散点稀不稀，主要不取决于画布多大，而取决于音乐本身：声场宽、电平高的曲目会把点铺满
 * 整个菱形，同样多的墨就显得稀。所以这里不按画布分档，而是让墨量本身够用——每帧多取
 * 真实采样（后端按 `fieldPoints` 抽取，不是把同一批点复制几遍）、余晖留得更久、点略大。
 *
 * 2026-11-28 的教训：上一版按画布的 CSS 尺寸分三档（480 / 960 / 1440），门槛是半径
 * 152 px。可是系统缩放 150% 的 2560×1440 显示器上，沉浸页的声场半径只有约 110 px，
 * 永远到不了第二档——改了等于没改。**调这些参数要看图**：`scripts/field-preview.html`
 * 的预览页按真实的映射与像素对齐渲染改前改后（见项目 CLAUDE.md）。
 *
 * 下面的 `extent` 都是声场图形的「半径」：菱形的半对角线、或半圆的半径，CSS 像素。
 */
import { clamp } from "./types";

/**
 * 沉浸页每帧向后端要多少对采样点。等于后端的上限（`seraph_visualizer::analysis::
 * MAX_SCATTER_PAIRS`）：44.1 kHz 下一帧约 1455 个样本，几乎全取。
 */
export const IMMERSIVE_FIELD_POINTS = 1440;

/** 分析页每帧要多少对。那里的点本来就大（2.2 px 起），1440 在窄声场下会糊成一条。 */
export const PAGE_FIELD_POINTS = 960;

/**
 * 沉浸页余晖各帧的不透明度，最新的一帧在前：0.7 × 0.8^k，共 10 帧（约 1/3 秒）。
 * 加起来相当于 3.1 帧的墨量；此前是 6 帧、衰减很快（0.85 → 0.36 → 0.16…），只相当于 1.5 帧。
 */
export const IMMERSIVE_FIELD_TRAIL_ALPHA: readonly number[] = Array.from(
  { length: 10 },
  (_, age) => Number((0.7 * 0.8 ** age).toFixed(3))
);

/** 沉浸页的点径（CSS 像素）：最小 1.4，随画布放大，封顶 2.6。 */
export function immersiveFieldPointSize(extent: number): number {
  return clamp(extent / 78, 1.4, 2.6);
}

/** 分析页的点径：最小 2.2（原来的固定值），面板放大后随之增大，封顶 3.4。 */
export function pageFieldPointSize(extent: number): number {
  return clamp(extent / 60, 2.2, 3.4);
}

/**
 * 声场画布的像素比：不低于 2 倍（小画布上的斜线、文字和散点要靠超采样保持清晰），
 * 并且是设备像素比的**整数倍**。
 *
 * 此前直接取 `max(设备像素比, 2)`：系统缩放 150% 时画布按 2 倍绘制、再被浏览器缩到
 * 1.5 倍显示，每个 2 像素的点落在 1.5 个设备像素上，被插值得又淡又虚。取整数倍
 * （150% → 3 倍，125% → 2.5 倍）之后缩小是整数比，点的边缘落在设备像素上。
 */
export function fieldPixelRatio(devicePixelRatio: number): number {
  const dpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  return dpr * Math.ceil(2 / dpr);
}

export type FieldQualityTier = "high" | "balanced" | "eco";
export type FieldQualityMode = "auto" | FieldQualityTier;

export interface FieldQualityProfile {
  tier: FieldQualityTier;
  maxPoints: number;
  trailFrames: number;
  /** 动态散点层像素比上限；null 表示沿用 `fieldPixelRatio(dpr)`。 */
  maxPixelRatio: number | null;
  /** 余晖以时间定义，与后台供帧频率无关。 */
  trailMs: number;
  /** 各画质档均保持约 60Hz 供帧，只调整散点与像素成本。 */
  dataIntervalMs: number;
}

/** 等效于旧版 30Hz 下每帧乘 0.8；用毫秒保持跨刷新率一致。 */
export const FIELD_TRAIL_DECAY_MS = -(1000 / 30) / Math.log(0.8);

export const FIELD_QUALITY_PROFILES: Record<FieldQualityTier, FieldQualityProfile> = {
  high: {
    tier: "high",
    maxPoints: IMMERSIVE_FIELD_POINTS,
    trailFrames: IMMERSIVE_FIELD_TRAIL_ALPHA.length,
    maxPixelRatio: null,
    trailMs: 1000 / 3,
    dataIntervalMs: 16,
  },
  balanced: {
    tier: "balanced",
    maxPoints: PAGE_FIELD_POINTS,
    trailFrames: 6,
    maxPixelRatio: 2,
    trailMs: 200,
    dataIntervalMs: 16,
  },
  eco: {
    tier: "eco",
    maxPoints: 480,
    trailFrames: 4,
    maxPixelRatio: 1.5,
    trailMs: 400 / 3,
    dataIntervalMs: 16,
  },
};

const TIER_ORDER: readonly FieldQualityTier[] = ["high", "balanced", "eco"];

export function resolveDynamicFieldPixelRatio(
  devicePixelRatio: number,
  maxPixelRatio: number | null
): number {
  const base = fieldPixelRatio(devicePixelRatio);
  if (maxPixelRatio === null || !Number.isFinite(maxPixelRatio) || maxPixelRatio <= 0) {
    return base;
  }
  return Math.min(base, maxPixelRatio);
}

export interface AdaptiveFieldQualityOptions {
  mode?: FieldQualityMode;
  /** 绘制耗时绝对上限，同时还受目标周期 60% 的相对预算约束。 */
  slowDrawMs?: number;
  evaluationWindowMs?: number;
  downgradeCooldownMs?: number;
  upgradeStableMs?: number;
  upgradeCooldownMs?: number;
}

/**
 * 声场自适应画质控制器：优先保障流畅度与交互跟手，
 * 同时感知 JS 绘图耗时和 GPU/合成器导致的帧间隔拉长；
 * 支持固定画质档位或自动升降档。
 */
export function createAdaptiveFieldQuality(options: AdaptiveFieldQualityOptions = {}) {
  const slowDrawMs = options.slowDrawMs ?? 16;
  const windowMs = options.evaluationWindowMs ?? 500;
  const downgradeCooldownMs = options.downgradeCooldownMs ?? 500;
  const upgradeStableMs = options.upgradeStableMs ?? 10_000;
  const upgradeCooldownMs = options.upgradeCooldownMs ?? 10_000;

  let mode: FieldQualityMode = options.mode ?? "auto";
  let tierIndex = mode === "auto" ? 0 : TIER_ORDER.indexOf(mode);
  let windowStart: number | null = null;
  let samples = 0;
  let slowSamples = 0;
  let smoothSince: number | null = null;
  let canUpgrade = true;
  let previousTarget = 0;
  let lastTierChangeAt = -Infinity;

  const resetWindow = () => {
    windowStart = null;
    samples = 0;
    slowSamples = 0;
    canUpgrade = true;
  };

  const activeProfile = (): FieldQualityProfile =>
    mode === "auto" ? FIELD_QUALITY_PROFILES[TIER_ORDER[tierIndex]!] : FIELD_QUALITY_PROFILES[mode];

  return {
    current(): FieldQualityProfile {
      return activeProfile();
    },
    mode(): FieldQualityMode {
      return mode;
    },
    setMode(nextMode: FieldQualityMode) {
      mode = nextMode;
      resetWindow();
      smoothSince = null;
      if (nextMode !== "auto") {
        tierIndex = TIER_ORDER.indexOf(nextMode);
      }
    },
    reset() {
      resetWindow();
      smoothSince = null;
      previousTarget = 0;
    },
    record(sample: { drawMs: number; frameGapMs: number; targetIntervalMs: number; upgradeTargetIntervalMs?: number; nowMs: number }): FieldQualityProfile {
      if (mode !== "auto") return activeProfile();
      const { drawMs, frameGapMs, targetIntervalMs, nowMs } = sample;
      if (!Number.isFinite(drawMs + frameGapMs + targetIntervalMs + nowMs) || targetIntervalMs <= 0 || frameGapMs >= 500) {
        resetWindow();
        smoothSince = null;
        return activeProfile();
      }
      if (Math.abs(previousTarget - targetIntervalMs) > 0.5) {
        resetWindow();
        smoothSince = null;
      }
      previousTarget = targetIntervalMs;
      windowStart ??= nowMs;
      const dropped = frameGapMs > targetIntervalMs * 1.5;
      const slow = dropped || drawMs > Math.min(slowDrawMs, targetIntervalMs * 0.6);
      samples++;
      if (slow) slowSamples++;
      // 低 JS 耗时也可能出现调度/合成掉帧，不能再要求 drawMs >8 才识别。
      const upgradeBudget = sample.upgradeTargetIntervalMs ?? targetIntervalMs;
      canUpgrade &&= !dropped && drawMs < Math.min(slowDrawMs * 0.35, upgradeBudget * 0.35);
      if (nowMs - windowStart < windowMs || samples < 6) return activeProfile();

      if (slowSamples / samples > 0.2) {
        smoothSince = null;
        if (tierIndex < TIER_ORDER.length - 1 && nowMs - lastTierChangeAt >= downgradeCooldownMs) {
          tierIndex++;
          lastTierChangeAt = nowMs;
        }
      } else if (canUpgrade && tierIndex > 0) {
        smoothSince ??= windowStart;
        if (nowMs - smoothSince >= upgradeStableMs && nowMs - lastTierChangeAt >= upgradeCooldownMs) {
          tierIndex--;
          smoothSince = null;
          lastTierChangeAt = nowMs;
        }
      } else {
        smoothSince = null;
      }
      resetWindow();
      return activeProfile();
    },
  };
}
