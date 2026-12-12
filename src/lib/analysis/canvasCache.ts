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
  history?: {
    canvas: HTMLCanvasElement;
    key: string;
    firstPoints: Float32Array | null;
    lastPoints: Float32Array | null;
    count: number;
  };
  slots: ScatterFrameSlot[];
  nextSlot: number;
  maxSlots: number;
  capacity: number;
  geometryKey: string;
  dedupMap: Uint16Array;
  dedupToken: number;
  hits: number;
  misses: number;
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
    capacity: Math.max(1, maxSlots),
    geometryKey: "",
    dedupMap: new Uint16Array(0),
    dedupToken: 0,
    hits: 0,
    misses: 0,
  };
}

/** 每个声场的像素缓存约束在 64MiB；几何变化释放旧像素缓冲，避免大面板积累整套旧尺寸。 */
export function configureScatterFrameCache(cache: ScatterFrameCache, w: number, h: number, scaleX: number, scaleY: number) {
  const pixelW = Math.max(1, Math.round(w * scaleX));
  const pixelH = Math.max(1, Math.round(h * scaleY));
  const key = `${pixelW}x${pixelH}`;
  if (key === cache.geometryKey) return;
  const pixels = pixelW * pixelH;
  // 留出历史合成图（4 字节/像素）和去重表（2 字节/像素）的空间。
  const maxSlots = Math.max(1, Math.floor((64 * 1024 * 1024 - pixels * 6) / (pixels * 4)));
  cache.maxSlots = Math.min(cache.capacity, maxSlots);
  for (const slot of cache.slots) { slot.canvas.width = 1; slot.canvas.height = 1; }
  cache.slots.length = 0;
  if (cache.history) { cache.history.canvas.width = 1; cache.history.canvas.height = 1; }
  cache.history = undefined;
  cache.nextSlot = 0;
  cache.dedupMap = new Uint16Array(0);
  cache.dedupToken = 0;
  cache.geometryKey = key;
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
  configureScatterFrameCache(cache, w, h, dynScaleX, dynScaleY);
  const key = `${pixelW}x${pixelH}|${w.toFixed(2)}x${h.toFixed(2)}|${maxPoints}|${styleKey}`;

  for (const slot of cache.slots) {
    if (slot.points === points && slot.key === key) {
      cache.hits++;
      return slot.canvas;
    }
  }

  cache.misses++;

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

  if (!slot) return null;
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

/**
 * 将历史余晖层（除最新帧外）预合成到单张离屏 historyCanvas，
 * 在数据帧间统一衰减历史层；独立静态显示层下动态合成只需历史层和最新帧。
 * source-over 重叠区域与逐层衰减并非逐像素等价，调整参数时需做视觉回归。
 */
export function getOrRenderScatterHistory(
  cache: ScatterFrameCache,
  history: readonly ScatterTrailSample[],
  refTimeMs: number,
  w: number,
  h: number,
  dynScaleX: number,
  dynScaleY: number,
  maxPoints: number,
  styleKey: string,
  baseAlpha: number,
  decayBase: number,
  intervalMs: number,
  minAlpha: number,
  getSlot: (sample: ScatterTrailSample, index: number) => HTMLCanvasElement | null
): HTMLCanvasElement | null {
  if (history.length === 0) return null;
  configureScatterFrameCache(cache, w, h, dynScaleX, dynScaleY);
  const pixelW = Math.max(1, Math.round(w * dynScaleX));
  const pixelH = Math.max(1, Math.round(h * dynScaleY));
  const firstPoints = history[0]!.points;
  const lastPoints = history[history.length - 1]!.points;
  const key = `${pixelW}x${pixelH}|${w.toFixed(2)}x${h.toFixed(2)}|${maxPoints}|${styleKey}|${refTimeMs.toFixed(2)}`;

  const current = cache.history;
  if (
    current &&
    current.key === key &&
    current.firstPoints === firstPoints &&
    current.lastPoints === lastPoints &&
    current.count === history.length
  ) {
    return current.canvas;
  }

  const canvas = current?.canvas ?? createOffscreenCanvas();
  if (!canvas) return null;
  const offCtx = canvas.getContext("2d");
  if (!offCtx) return null;
  if (canvas.width !== pixelW) canvas.width = pixelW;
  if (canvas.height !== pixelH) canvas.height = pixelH;

  offCtx.setTransform(pixelW / w, 0, 0, pixelH / h, 0, 0);
  offCtx.clearRect(0, 0, w, h);
  offCtx.save();
  for (let i = 0; i < history.length; i += 1) {
    const sample = history[i]!;
    if (!sample.points.length) continue;
    const ageFrames = Math.max(0, (refTimeMs - sample.capturedAtMs) / intervalMs);
    const alpha = baseAlpha * Math.pow(decayBase, ageFrames);
    if (alpha < minAlpha) continue;
    const slotCanvas = getSlot(sample, i);
    if (!slotCanvas) continue;
    offCtx.globalAlpha = alpha;
    offCtx.drawImage(slotCanvas, 0, 0, w, h);
  }
  offCtx.restore();

  cache.history = {
    canvas,
    key,
    firstPoints,
    lastPoints,
    count: history.length,
  };
  return canvas;
}
