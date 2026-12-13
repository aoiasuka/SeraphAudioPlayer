import { useRef, useState } from "react";
import { useWaveform } from "@/hooks/useWaveform";
import { formatSeconds } from "@/lib/format";
import { rulerTimeFromClientX } from "@/lib/progressRuler";
import { usePlayerStore } from "@/store/player";
import type { Track } from "@/types/track";

const KEY_STEPS: Record<string, number> = { ArrowLeft: -5, ArrowDown: -5, ArrowRight: 5, ArrowUp: 5, PageDown: -30, PageUp: 30 };

export function PrecisionProgress({ track, enabled = true, accent }: { track: Track; enabled?: boolean; accent?: string }) {
  const currentTime = usePlayerStore((s) => s.currentTime);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const seek = usePlayerStore((s) => s.seek);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ pointerId: number; time: number } | null>(null);
  const [dragTime, setDragTime] = useState<number | null>(null);
  const [hoverTime, setHoverTime] = useState<number | null>(null);
  const duration = Number.isFinite(track.duration) && track.duration > 0 ? track.duration : 0;
  const rawTime = dragTime ?? currentTime;
  const time = Number.isFinite(rawTime) ? Math.max(0, duration ? Math.min(rawTime, duration) : rawTime) : 0;
  const previewTime = dragTime ?? hoverTime;
  const currentLabel = formatSeconds(time);
  const durationLabel = duration ? formatSeconds(duration) : "--:--";
  useWaveform(canvasRef, { track, currentTime: time, isPlaying: isPlaying && dragTime === null, enabled, accent, previewTime, dragging: dragTime !== null, previewFromTime: currentTime });

  const timeAt = (clientX: number) => {
    const rect = trackRef.current?.getBoundingClientRect();
    return rect ? rulerTimeFromClientX(clientX, rect.left, rect.width, duration) : null;
  };
  const cancelDrag = () => {
    dragRef.current = null;
    setDragTime(null);
    setHoverTime(null);
  };

  return (
    <div className="precision-progress" data-dragging={dragTime !== null || undefined}>
      <time className="precision-elapsed">{currentLabel}</time>
      <div ref={trackRef} className="precision-progress-track">
        <canvas ref={canvasRef} aria-hidden="true" />
        {duration > 0 && previewTime !== null && (
          <output className="precision-progress-preview" aria-hidden="true" style={{ left: `clamp(27px, ${previewTime / duration * 100}%, calc(100% - 27px))` }}>
            {formatSeconds(previewTime)}
          </output>
        )}
        <input
          type="range" min={0} max={duration || 1} step="any"
          value={duration ? time : 0} disabled={!duration} tabIndex={duration ? 0 : -1}
          aria-label="播放进度" aria-orientation="horizontal" aria-disabled={!duration}
          aria-valuemin={0} aria-valuemax={duration} aria-valuenow={duration ? time : 0}
          aria-valuetext={`${currentLabel} / ${durationLabel}`}
          onPointerDown={(event) => {
            if (!duration || (typeof event.button === "number" && event.button !== 0) || event.isPrimary === false || dragRef.current) return;
            event.preventDefault();
            event.currentTarget.focus();
            const next = timeAt(event.clientX) ?? time;
            dragRef.current = { pointerId: event.pointerId, time: next };
            event.currentTarget.setPointerCapture?.(event.pointerId);
            setDragTime(next);
            setHoverTime(null);
          }}
          onPointerMove={(event) => {
            if (!duration) return;
            if (dragRef.current && dragRef.current.pointerId !== event.pointerId) return;
            const next = timeAt(event.clientX);
            if (next === null) return;
            if (dragRef.current) {
              dragRef.current.time = next;
              setDragTime(next);
            } else if (event.pointerType !== "touch") setHoverTime(next);
          }}
          onPointerLeave={() => { if (!dragRef.current) setHoverTime(null); }}
          onPointerUp={(event) => {
            if (!dragRef.current || dragRef.current.pointerId !== event.pointerId) return;
            const next = timeAt(event.clientX) ?? dragRef.current.time;
            cancelDrag();
            if (event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
            seek(next);
          }}
          onPointerCancel={cancelDrag} onLostPointerCapture={cancelDrag} onBlur={cancelDrag}
          onChange={(event) => {
            const next = Number(event.currentTarget.value);
            if (dragRef.current) {
              dragRef.current.time = next;
              setDragTime(next);
            } else seek(next);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" && dragRef.current) {
              event.preventDefault();
              event.stopPropagation();
              cancelDrag();
              return;
            }
            if (!duration) return;
            const target = event.key === "Home" ? 0 : event.key === "End" ? duration
              : event.key in KEY_STEPS ? time + KEY_STEPS[event.key]! : null;
            if (target === null) return;
            event.preventDefault();
            cancelDrag();
            seek(Math.max(0, Math.min(duration, target)));
          }}
        />
      </div>
      <time className="precision-duration">{durationLabel}</time>
    </div>
  );
}
