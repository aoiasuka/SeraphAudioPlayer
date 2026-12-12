import { useEffect, useRef } from "react";
import type { Track } from "@/types/track";

/** 播放进度重绘间隔（约 20 fps）。 */
const ANIMATION_FRAME_MS = 48;
const BAR_COUNT = 96;
const SIDE_PADDING = 0;
const CSS_HEIGHT = 32;
// 档案风配色：已播=档案棕 (--brown #7a5c3e)，未播=墨色淡 (--ink #2b2722)
const CYAN = [122, 92, 62] as const;
const SLATE = [43, 39, 34] as const;
const CYAN_RGB = CYAN.join(", ");
const SLATE_RGB = SLATE.join(", ");

function getProgressTicks(barCount: number, h: number) {
  // 长短刻度表示时间比例，视觉形状不再冒充真实音频波形。
  return Array.from({ length: barCount }, (_, index) => h * (index % 8 === 0 ? 0.65 : 0.35));
}

function mixColor(
  from: readonly [number, number, number],
  to: readonly [number, number, number],
  amount: number
) {
  const t = Math.max(0, Math.min(1, amount));
  return from.map((value, index) =>
    Math.round(value + ((to[index] ?? value) - value) * t)
  );
}

/**
 * Canvas 时间刻度进度条，使用已播 / 未播双色渐变。
 */
export function useWaveform(
  canvasRef: React.RefObject<HTMLCanvasElement | null>,
  options: {
    track: Track | null;
    currentTime: number;
    isPlaying: boolean;
    enabled?: boolean;
  }
) {
  const { track, currentTime, isPlaying, enabled = true } = options;
  const playbackRef = useRef({ currentTime, isPlaying });
  const reducedMotionRef = useRef(false);
  const scheduleDrawRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const wasPlaying = playbackRef.current.isPlaying;
    playbackRef.current = { currentTime, isPlaying };

    if (!isPlaying || (!wasPlaying && isPlaying) || reducedMotionRef.current) {
      scheduleDrawRef.current?.();
    }
  }, [currentTime, isPlaying]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !track || !enabled) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const canvasEl = canvas;
    const context = ctx;
    const activeTrack = track;
    const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    reducedMotionRef.current = motionQuery.matches;

    let raf = 0;
    let cssWidth = 0;
    let cssHeight = CSS_HEIGHT;
    let dpr = window.devicePixelRatio || 1;
    let baseline = getProgressTicks(BAR_COUNT, cssHeight);

    const resize = () => {
      const parent = canvasEl.parentElement;
      if (!parent) return;
      const nextDpr = window.devicePixelRatio || 1;
      const nextCssWidth = Math.max(0, parent.clientWidth - SIDE_PADDING * 2);
      const nextCssHeight = CSS_HEIGHT;
      const nextWidth = Math.round(nextCssWidth * nextDpr);
      const nextHeight = Math.round(nextCssHeight * nextDpr);

      cssWidth = nextCssWidth;
      cssHeight = nextCssHeight;
      dpr = nextDpr;
      baseline = getProgressTicks(BAR_COUNT, cssHeight);

      if (canvasEl.width !== nextWidth) canvasEl.width = nextWidth;
      if (canvasEl.height !== nextHeight) canvasEl.height = nextHeight;
      canvasEl.style.width = `${cssWidth}px`;
      canvasEl.style.height = `${cssHeight}px`;
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    let lastDrawAt = 0;

    function draw(time = 0) {
      if (cssWidth <= 0 || document.visibilityState === "hidden") {
        raf = 0;
        return;
      }
      // 播放进度按 20 fps 重绘；拖拽等主动触发的绘制不受节流影响。
      if (time - lastDrawAt < ANIMATION_FRAME_MS) {
        raf = requestAnimationFrame(draw);
        return;
      }
      lastDrawAt = time;

      context.clearRect(0, 0, cssWidth, cssHeight);

      const hasDuration = activeTrack.duration > 0;
      const { currentTime: latestTime } =
        playbackRef.current;
      const ratio = hasDuration
        ? Math.max(0, Math.min(1, latestTime / activeTrack.duration))
        : 0;
      const barWidth = cssWidth / BAR_COUNT;
      const fadeStart = ratio - 0.014;
      const fadeEnd = ratio + 0.038;

      if (!hasDuration) {
        context.fillStyle = `rgba(${CYAN_RGB}, 0.13)`;
      } else {
        const colorAt = (barRatio: number) => {
          if (barRatio <= fadeStart) {
            return `rgba(${CYAN_RGB}, ${(0.68 + barRatio * 0.22).toFixed(3)})`;
          }
          if (barRatio >= fadeEnd) {
            return `rgba(${SLATE_RGB}, 0.18)`;
          }
          const fade = (barRatio - fadeStart) / (fadeEnd - fadeStart);
          const [r, g, b] = mixColor(CYAN, SLATE, fade);
          const alpha = 0.66 + (0.18 - 0.66) * fade;
          return `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`;
        };
        const gradient = context.createLinearGradient(0, 0, cssWidth, 0);
        gradient.addColorStop(0, colorAt(0));
        if (fadeStart > 0 && fadeStart < 1) gradient.addColorStop(fadeStart, colorAt(fadeStart));
        if (fadeEnd > 0 && fadeEnd < 1) gradient.addColorStop(fadeEnd, colorAt(fadeEnd));
        gradient.addColorStop(1, colorAt(1));
        context.fillStyle = gradient;
      }

      const radius = 2;
      const w = Math.max(2, barWidth - 3);
      const ctxWithRound = context as CanvasRenderingContext2D & {
        roundRect?: (
          x: number,
          y: number,
          w: number,
          h: number,
          r: number
        ) => void;
      };
      const hasRoundRect = typeof ctxWithRound.roundRect === "function";

      context.beginPath();
      for (let i = 0; i < BAR_COUNT; i++) {
        const baseValue = baseline[i] ?? 0;
        const barH = Math.max(3, Math.min(cssHeight, baseValue));

        const x = i * barWidth;
        const y = (cssHeight - barH) / 2;
        const xx = x + 1.5;
        if (hasRoundRect) {
          ctxWithRound.roundRect!(xx, y, w, barH, radius);
        } else {
          context.rect(xx, y, w, barH);
        }
      }
      context.fill();

      if (playbackRef.current.isPlaying && !reducedMotionRef.current) {
        raf = requestAnimationFrame(draw);
      } else {
        raf = 0;
      }
    }

    const scheduleDraw = () => {
      lastDrawAt = 0;
      cancelAnimationFrame(raf);
      raf = document.visibilityState === "hidden" ? 0 : requestAnimationFrame(draw);
    };

    const onMotionChange = () => {
      reducedMotionRef.current = motionQuery.matches;
      scheduleDraw();
    };

    const handleResize = () => {
      resize();
      scheduleDraw();
    };

    resize();
    window.addEventListener("resize", handleResize);
    document.addEventListener("visibilitychange", scheduleDraw);
    motionQuery.addEventListener("change", onMotionChange);
    const parentElement = canvasEl.parentElement;
    const resizeObserver =
      typeof ResizeObserver === "undefined" || !parentElement
        ? null
        : new ResizeObserver(handleResize);

    if (resizeObserver && parentElement) {
      resizeObserver.observe(parentElement);
    }
    scheduleDrawRef.current = scheduleDraw;
    scheduleDraw();

    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", handleResize);
      document.removeEventListener("visibilitychange", scheduleDraw);
      motionQuery.removeEventListener("change", onMotionChange);
      resizeObserver?.disconnect();
      if (scheduleDrawRef.current === scheduleDraw) {
        scheduleDrawRef.current = null;
      }
    };
  }, [canvasRef, track, enabled]);
}

export const WAVEFORM_SIDE_PADDING = SIDE_PADDING;
