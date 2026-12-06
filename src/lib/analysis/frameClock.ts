export const ANALYSIS_FRAME_INTERVAL_MS = 1000 / 60;

/** 两处分析页固定 60 FPS。独立定时器驱动，不依赖鼠标事件或 rAF 回调频率。 */
export function createAnalysisFrameClock() {
  let lastDraw: number | null = null;
  let nextDraw: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const due = (nowMs: number) => nextDraw === null || nowMs + 0.01 >= nextDraw;
  const cancel = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const resetDraw = () => {
    lastDraw = null;
    nextDraw = null;
  };

  const request = (callback: (nowMs: number) => void) => {
    if (timer !== null) return;
    const nowMs = performance.now();
    // 对齐绝对截止时间，绘制耗时不累加到下一帧；多个唤醒合并为一个定时器。
    const delay = Math.max(0, Math.ceil((nextDraw ?? nowMs) - nowMs));
    timer = setTimeout(() => {
      timer = null;
      const time = performance.now();
      if (!due(time)) {
        request(callback);
        return;
      }
      callback(time);
    }, delay);
  };

  return {
    interval: () => ANALYSIS_FRAME_INTERVAL_MS,
    due,
    request,
    cancel,
    commit(nowMs: number) {
      const gap = lastDraw === null ? ANALYSIS_FRAME_INTERVAL_MS : nowMs - lastDraw;
      lastDraw = nowMs;
      let deadline = (nextDraw ?? nowMs) + ANALYSIS_FRAME_INTERVAL_MS;
      // 错过的帧直接跳过，只画最新状态，避免卡顿后密集补画。
      if (deadline <= nowMs) {
        deadline += (Math.floor((nowMs - deadline) / ANALYSIS_FRAME_INTERVAL_MS) + 1) * ANALYSIS_FRAME_INTERVAL_MS;
      }
      nextDraw = deadline;
      return gap;
    },
    resetDraw,
    reset() {
      cancel();
      resetDraw();
    },
  };
}
