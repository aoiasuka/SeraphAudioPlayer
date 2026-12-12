import { describe, expect, it } from "vitest";
import { getRulerTicks, rulerTimeFromClientX } from "./progressRuler";

describe("精密标尺的密度和连续时间映射", () => {
  it.each([122, 482, 1001])("宽度 %ipx 下保持 6px 齿距及三级刻度", (width) => {
    const ticks = getRulerTicks(width);
    expect(ticks).toHaveLength(Math.floor((width - 2) / 6) + 1);
    expect(ticks[0]).toMatchObject({ height: 14, major: true });
    expect(ticks[5]).toMatchObject({ height: 9, major: false });
    expect(ticks[10]).toMatchObject({ height: 14, major: true });
    ticks.slice(1).forEach((tick, i) => expect(tick.x - ticks[i]!.x).toBe(6));
    expect(ticks.at(-1)!.x).toBeLessThanOrEqual(width - 1);
  });
  it("两端钳制、亚像素映射不会吸附到刻度", () => {
    expect(rulerTimeFromClientX(0, 100, 602, 200)).toBe(0);
    expect(rulerTimeFromClientX(800, 100, 602, 200)).toBe(200);
    expect(rulerTimeFromClientX(251.75, 100, 602, 200)).toBeCloseTo(50.25);
    expect(rulerTimeFromClientX(101, 100, 602, 200)).toBe(0);
    expect(rulerTimeFromClientX(701, 100, 602, 200)).toBe(200);
  });
  it("无可用宽度、未知时长或无效指针坐标时不定位", () => {
    expect(rulerTimeFromClientX(120, 100, 0, 200)).toBeNull();
    expect(rulerTimeFromClientX(120, 100, 602, 0)).toBeNull();
    expect(rulerTimeFromClientX(NaN, 100, 602, 200)).toBeNull();
  });
});
