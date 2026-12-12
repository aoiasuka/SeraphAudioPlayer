import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAnalysisFrameClock } from "./frameClock";

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("固定 60 FPS 分析刷新时钟", () => {
  it("rAF 不回调且没有鼠标输入时仍持续每秒绘制 60 帧", async () => {
    const raf = vi.fn();
    vi.stubGlobal("requestAnimationFrame", raf);
    const clock = createAnalysisFrameClock();
    const times: number[] = [];
    const draw = (time: number) => {
      times.push(time);
      clock.commit(time);
      clock.request(draw);
    };
    clock.request(draw);
    await vi.advanceTimersByTimeAsync(1000);
    expect(times.filter((time) => time < 1000)).toHaveLength(60);
    expect(times.at(-1)).toBeGreaterThanOrEqual(983);
    expect(raf).not.toHaveBeenCalled();
    clock.cancel();
  });

  it("绘制耗时与整数毫秒定时误差不会累积成 30 FPS", async () => {
    const clock = createAnalysisFrameClock();
    const times: number[] = [];
    const draw = (time: number) => {
      times.push(time);
      clock.commit(time);
      setTimeout(() => clock.request(draw), 5); // 模拟每帧 5ms 的处理成本
    };
    clock.request(draw);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(times.filter((time) => time < 10_000)).toHaveLength(600);
    const gaps = times.slice(1).map((time, i) => time - times[i]!);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(17);
    clock.cancel();
  });

  it("大量鼠标或音频唤醒合并到下一帧，不提高绘制频率", async () => {
    const clock = createAnalysisFrameClock();
    const draw = vi.fn((time: number) => clock.commit(time));
    clock.commit(0);
    for (let i = 0; i < 100; i++) clock.request(draw);
    await vi.advanceTimersByTimeAsync(16);
    expect(draw).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(draw).toHaveBeenCalledTimes(1);
  });

  it("长时间阻塞后跳过过期帧，不在恢复时密集补画", () => {
    const clock = createAnalysisFrameClock();
    clock.commit(0);
    expect(clock.due(505)).toBe(true);
    expect(clock.commit(505)).toBe(505);
    expect(clock.due(505)).toBe(false);
    expect(clock.due(510)).toBe(false);
    expect(clock.due(517)).toBe(true);
    expect(clock.interval()).toBeCloseTo(1000 / 60);
  });

  it("隐藏或卸载取消待绘帧，恢复立即运行且仍使用 60 FPS", async () => {
    const clock = createAnalysisFrameClock();
    const draw = vi.fn((time: number) => clock.commit(time));
    clock.request(draw);
    clock.cancel();
    await vi.advanceTimersByTimeAsync(1000);
    expect(draw).not.toHaveBeenCalled();
    clock.reset();
    clock.request(draw);
    await vi.advanceTimersByTimeAsync(0);
    expect(draw).toHaveBeenCalledTimes(1);
    clock.request(draw);
    await vi.advanceTimersByTimeAsync(17);
    expect(draw).toHaveBeenCalledTimes(2);
  });
});
