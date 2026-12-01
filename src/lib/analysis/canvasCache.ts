export interface StaticLayerCache {
  canvas: HTMLCanvasElement;
  key: string;
}

export interface ScatterTrailSample {
  points: Float32Array;
  capturedAtMs: number;
}

interface ScatterFrameSlot {
  canvas: HTMLCanvasElement;
  points: Float32Array | null;
  key: string;
}

export interface ScatterFrameCache {
  bg?: StaticLayerCache;
  slots: ScatterFrameSlot[];
  nextSlot: number;
  maxSlots: number;
  dedupMap: Uint16Array;
  dedupToken: number;
}

export function createOffscreenCanvas(): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  return document.createElement("canvas");
}

export function createScatterFrameCache(maxSlots = 20): ScatterFrameCache {
  return {
    slots: [],
    nextSlot: 0,
    maxSlots: Math.max(1, maxSlots),
    dedupMap: new Uint16Array(0),
    dedupToken: 0,
  };
}

/**
 * 静态底图离屏缓存：尺寸、缩放比或主题色变化时才重建并重绘，
 * 避免网格、边框与刻度文字在每帧渲染中反复光栅化。
 */
export function ensureStaticLayer(
  cache: StaticLayerCache | undefined,
  w: number,
  h: number,
  scaleX: number,
  scaleY: number,
  key: string,
  painter: (ctx: CanvasRenderingContext2D) => void
): { cache: StaticLayerCache; ctx: CanvasRenderingContext2D } | null {
  const target = cache ?? (() => {
    const canvas = createOffscreenCanvas();
    return canvas ? { canvas, key: "" } : null;
  })();
  if (!target) return null;
  const offCtx = target.canvas.getContext("2d");
  if (!offCtx) return null;
  const pixelW = Math.max(1, Math.round(w * scaleX));
  const pixelH = Math.max(1, Math.round(h * scaleY));
  if (target.key !== key || target.canvas.width !== pixelW || target.canvas.height !== pixelH) {
    if (target.canvas.width !== pixelW) target.canvas.width = pixelW;
    if (target.canvas.height !== pixelH) target.canvas.height = pixelH;
    offCtx.setTransform(pixelW / w, 0, 0, pixelH / h, 0, 0);
    offCtx.clearRect(0, 0, w, h);
    painter(offCtx);
    target.key = key;
  }
  return { cache: target, ctx: offCtx };
}

/**
 * 按帧缓存散点离屏图层（环形槽位复用），并在帧内按像素格去重，
 * 让高刷合成只需极轻量的 drawImage 叠加。
 */
export function getOrRenderScatterSlot(
  cache: ScatterFrameCache,
  points: Float32Array,
  w: number,
  h: number,
  dynScaleX: number,
  dynScaleY: number,
  maxPoints: number,
  styleKey: string,
  drawFrame: (
    ctx: CanvasRenderingContext2D,
    effScaleX: number,
    effScaleY: number,
    dedup: { map: Uint16Array; token: number; backingW: number; backingH: number }
  ) => void
): HTMLCanvasElement | null {
  const pixelW = Math.max(1, Math.round(w * dynScaleX));
  const pixelH = Math.max(1, Math.round(h * dynScaleY));
  const key = `${pixelW}x${pixelH}|${w.toFixed(2)}x${h.toFixed(2)}|${maxPoints}|${styleKey}`;

  for (const slot of cache.slots) {
    if (slot.points === points && slot.key === key) {
      return slot.canvas;
    }
  }

  let slot: ScatterFrameSlot | undefined;
  if (cache.slots.length < cache.maxSlots) {
    const canvas = createOffscreenCanvas();
    if (!canvas) return null;
    slot = { canvas, points: null, key: "" };
    cache.slots.push(slot);
  } else {
    slot = cache.slots[cache.nextSlot];
    cache.nextSlot = (cache.nextSlot + 1) % cache.maxSlots;
  }

  const offCtx = slot.canvas.getContext("2d");
  if (!offCtx) return null;
  if (slot.canvas.width !== pixelW) slot.canvas.width = pixelW;
  if (slot.canvas.height !== pixelH) slot.canvas.height = pixelH;

  const required = pixelW * pixelH;
  if (cache.dedupMap.length < required) {
    cache.dedupMap = new Uint16Array(required);
    cache.dedupToken = 0;
  }
  cache.dedupToken += 1;
  if (cache.dedupToken >= 0xffff) {
    cache.dedupMap.fill(0);
    cache.dedupToken = 1;
  }

  const effScaleX = pixelW / w;
  const effScaleY = pixelH / h;
  offCtx.setTransform(effScaleX, 0, 0, effScaleY, 0, 0);
  offCtx.clearRect(0, 0, w, h);
  drawFrame(offCtx, effScaleX, effScaleY, {
    map: cache.dedupMap,
    token: cache.dedupToken,
    backingW: pixelW,
    backingH: pixelH,
  });
  slot.points = points;
  slot.key = key;
  return slot.canvas;
}
