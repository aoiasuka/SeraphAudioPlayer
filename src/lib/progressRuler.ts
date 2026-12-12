export const RULER_HEIGHT = 32;
export const RULER_SIDE_PADDING = 1;
export const RULER_STEP = 6;
export const RULER_BASELINE = 26;

/** 固定视觉密度；末端不足一格的空间保留留白，不拉伸齿距。 */
export function getRulerTicks(width: number) {
  const usableWidth = Math.max(0, width - RULER_SIDE_PADDING * 2);
  return Array.from({ length: Math.floor(usableWidth / RULER_STEP) + 1 }, (_, index) => ({
    x: RULER_SIDE_PADDING + index * RULER_STEP,
    height: index % 10 === 0 ? 14 : index % 5 === 0 ? 9 : 6,
    major: index % 10 === 0,
  }));
}

export function rulerTimeFromClientX(clientX: number, left: number, width: number, duration: number) {
  const usableWidth = width - RULER_SIDE_PADDING * 2;
  if (usableWidth <= 0 || !Number.isFinite(clientX) || !Number.isFinite(duration) || duration <= 0) return null;
  const ratio = Math.max(0, Math.min(1, (clientX - left - RULER_SIDE_PADDING) / usableWidth));
  return ratio * duration;
}
