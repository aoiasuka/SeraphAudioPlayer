import { useEffect, useRef } from "react";
import { getRulerTicks, RULER_BASELINE, RULER_HEIGHT, RULER_SIDE_PADDING } from "@/lib/progressRuler";
import type { Track } from "@/types/track";

/** 共享的精密标尺：刻度保持离散，播放针按播放时钟连续移动。 */
export function useWaveform(
  canvasRef: React.RefObject<HTMLCanvasElement | null>,
  options: {
    track: Track | null;
    currentTime: number;
    isPlaying: boolean;
    enabled?: boolean;
    accent?: string;
    previewTime?: number | null;
    dragging?: boolean;
    previewFromTime?: number;
  }
) {
  const { track, currentTime, isPlaying, enabled = true, previewTime = null, dragging = false, previewFromTime = currentTime } = options;
  const playbackRef = useRef({ currentTime, isPlaying, updatedAt: performance.now() });
  const previewRef = useRef({ previewTime, dragging, previewFromTime });
  const scheduleDrawRef = useRef<(() => void) | null>(null);
  const duration = track?.duration ?? 0;
  const trackId = track?.id;
  const accent = options.accent;

  useEffect(() => {
    playbackRef.current = { currentTime, isPlaying, updatedAt: performance.now() };
    scheduleDrawRef.current?.();
  }, [currentTime, isPlaying, trackId]);
  useEffect(() => {
    previewRef.current = { previewTime, dragging, previewFromTime };
    scheduleDrawRef.current?.();
  }, [previewTime, dragging, previewFromTime]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !trackId || !enabled) return;
    const context = canvas.getContext("2d");
    if (!context) return;
    const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    const stamp = accent || getComputedStyle(canvas).getPropertyValue("--stamp").trim() || "#b5482a";
    let raf = 0;
    let width = 0;
    let dpr = window.devicePixelRatio || 1;
    let ticks = getRulerTicks(0);
    const hasDuration = Number.isFinite(duration) && duration > 0;

    const resize = () => {
      width = canvas.parentElement?.clientWidth ?? 0;
      dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(RULER_HEIGHT * dpr);
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      ticks = getRulerTicks(width);
    };
    const draw = (now: number) => {
      raf = 0;
      if (width <= 0 || document.visibilityState === "hidden") return;
      if (dpr !== (window.devicePixelRatio || 1)) resize();
      const playback = playbackRef.current;
      const preview = previewRef.current;
      // 在后端事件之间补时；事件中断时最多外推 1 秒，暂停和拖拽立即停止补时。
      const elapsed = playback.isPlaying && !motionQuery.matches
        ? Math.min(1, Math.max(0, now - playback.updatedAt) / 1000) : 0;
      const time = Number.isFinite(playback.currentTime) ? playback.currentTime + elapsed : 0;
      const usableWidth = Math.max(0, width - RULER_SIDE_PADDING * 2);
      const xAtTime = (seconds: number) => RULER_SIDE_PADDING + (hasDuration ? Math.max(0, Math.min(1, seconds / duration)) : 0) * usableWidth;
      const playheadX = xAtTime(time);
      const previewX = preview.previewTime === null ? null : xAtTime(preview.previewTime);
      const fromX = xAtTime(preview.previewFromTime);
      const pixelY = Math.round(RULER_BASELINE * dpr) / dpr;

      context.clearRect(0, 0, width, RULER_HEIGHT);
      context.fillStyle = "rgba(43, 39, 34, 0.12)";
      context.fillRect(0, pixelY, width, 1 / dpr);
      for (const tick of ticks) {
        const played = hasDuration && tick.x <= playheadX;
        const inPreview = previewX !== null && tick.x >= Math.min(fromX, previewX) && tick.x <= Math.max(fromX, previewX);
        context.fillStyle = inPreview ? (played ? "#6b5e50" : "#b5a99a")
          : played ? (tick.major ? "#6b5e50" : "#8e7f6e")
          : tick.major ? "rgba(43, 39, 34, 0.30)" : "#d9d3c7";
        const tickWidth = tick.major ? 1.5 : 1;
        const x = Math.round((tick.x - tickWidth / 2) * dpr) / dpr;
        context.fillRect(x, pixelY - tick.height, tickWidth, tick.height);
      }
      if (hasDuration) {
        if (previewX !== null && !preview.dragging) {
          context.strokeStyle = stamp;
          context.globalAlpha = 0.42;
          context.lineWidth = 1;
          context.setLineDash([2, 2]);
          context.beginPath();
          context.moveTo(previewX, 6);
          context.lineTo(previewX, 29);
          context.stroke();
          context.setLineDash([]);
          context.globalAlpha = 1;
        }
        context.fillStyle = stamp;
        // 亚像素坐标连续移动，绝不按刻度格吸附。
        context.fillRect(playheadX - 0.75, 8, 1.5, 20);
        context.beginPath();
        context.arc(playheadX, 8, preview.dragging ? 2 : 1.5, 0, Math.PI * 2);
        context.fill();
      }
      if (playback.isPlaying && !motionQuery.matches) raf = requestAnimationFrame(draw);
    };
    const scheduleDraw = () => {
      cancelAnimationFrame(raf);
      raf = document.visibilityState === "hidden" ? 0 : requestAnimationFrame(draw);
    };
    const handleResize = () => { resize(); scheduleDraw(); };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(handleResize);
    if (canvas.parentElement) observer?.observe(canvas.parentElement);
    resize();
    scheduleDrawRef.current = scheduleDraw;
    scheduleDraw();
    window.addEventListener("resize", handleResize);
    document.addEventListener("visibilitychange", scheduleDraw);
    motionQuery.addEventListener("change", scheduleDraw);
    return () => {
      cancelAnimationFrame(raf);
      observer?.disconnect();
      window.removeEventListener("resize", handleResize);
      document.removeEventListener("visibilitychange", scheduleDraw);
      motionQuery.removeEventListener("change", scheduleDraw);
      if (scheduleDrawRef.current === scheduleDraw) scheduleDrawRef.current = null;
    };
  }, [canvasRef, trackId, duration, enabled, accent]);
}

export const WAVEFORM_SIDE_PADDING = RULER_SIDE_PADDING;
