// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureScatterFrameCache, createScatterFrameCache, getOrRenderScatterSlot } from "./canvasCache";

afterEach(() => vi.restoreAllMocks());

describe("声场帧缓存", () => {
  it("同一采样和几何只光栅化一次，几何改变后释放旧像素缓冲", () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ setTransform() {}, clearRect() {} } as never);
    const cache = createScatterFrameCache(24);
    const points = new Float32Array([0.1, 0.2]);
    const painter = vi.fn();
    const first = getOrRenderScatterSlot(cache, points, 238, 238, 3, 3, 1440, "ink", painter)!;
    expect(getOrRenderScatterSlot(cache, points, 238, 238, 3, 3, 1440, "ink", painter)).toBe(first);
    expect(painter).toHaveBeenCalledTimes(1);
    expect(cache.hits).toBe(1);
    configureScatterFrameCache(cache, 238, 238, 1.5, 1.5);
    expect(first.width).toBe(1);
    expect(first.height).toBe(1);
    expect(cache.slots).toHaveLength(0);
    const next = getOrRenderScatterSlot(cache, points, 238, 238, 1.5, 1.5, 480, "ink", painter)!;
    expect(next.width).toBe(357);
    expect(painter).toHaveBeenCalledTimes(2);
  });

  it("大面板限制缓存容量，缩小后恢复配置容量", () => {
    const cache = createScatterFrameCache(38);
    configureScatterFrameCache(cache, 1200, 600, 2, 2);
    const pixels = 2400 * 1200;
    expect(cache.maxSlots).toBeLessThan(38);
    expect(pixels * (cache.maxSlots * 4 + 6)).toBeLessThanOrEqual(64 * 1024 * 1024);
    configureScatterFrameCache(cache, 200, 200, 1.5, 1.5);
    expect(cache.maxSlots).toBe(38);
  });
});
