import { useEffect, useRef, useState, type CSSProperties } from "react";

type RGB = [number, number, number];
export type CoverTheme = CSSProperties & Record<"--paper" | "--paper2" | "--stamp" | "--stamp-soft", string>;

function luminance(rgb: RGB) {
  const linear = (n: number) => {
    const c = n / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
}

function hex(rgb: RGB) {
  return "#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join("");
}

// 按色相分桶，避免互补色平均成灰。黑白、透明和低彩度像素不参与。
export function deriveCoverTheme(pixels: Uint8ClampedArray): CoverTheme | null {
  const bins = Array.from({ length: 24 }, () => ({ weight: 0, r: 0, g: 0, b: 0 }));
  for (let i = 0; i + 3 < pixels.length; i += 4) {
    const r = pixels[i]!, g = pixels[i + 1]!, b = pixels[i + 2]!;
    const high = Math.max(r, g, b);
    const low = Math.min(r, g, b);
    const chroma = high - low;
    if (chroma < 24 || pixels[i + 3]! < 128) continue;
    const hue = high === r ? (g - b) / chroma : high === g ? 2 + (b - r) / chroma : 4 + (r - g) / chroma;
    const bin = bins[(Math.round(hue * 4) + 24) % 24]!;
    bin.weight += chroma;
    bin.r += r - low;
    bin.g += g - low;
    bin.b += b - low;
  }
  const best = bins.reduce((a, b) => a.weight >= b.weight ? a : b);
  if (!best.weight) return null;

  // 保留色相，分别固定纸面与印色的 HSL 亮度、饱和度上限。
  function tint(light: number, saturation: number): RGB {
    const half = Math.min(light, 1 - light) * saturation;
    const channel = (n: number) => Math.round(255 * (light + half * (2 * n / best.weight - 1)));
    return [channel(best.r), channel(best.g), channel(best.b)];
  }
  const paper = tint(0.95, 0.42);
  const stamp = tint(0.28, 0.58);
  const background = luminance(paper) + 0.05;
  // --ink2 是歌词、译文与小号控件使用的次级墨色。
  if (background / (luminance(stamp) + 0.05) < 4.5 ||
      background / (luminance([110, 103, 92]) + 0.05) < 4.5) return null;
  return {
    "--paper": hex(paper),
    "--paper2": hex(tint(0.91, 0.30)),
    "--stamp": hex(stamp),
    "--stamp-soft": hex(tint(0.9, 0.38)),
  };
}

const cache = new Map<string, CoverTheme | null>();
const SIZE = 24;

function sample(image: HTMLImageElement, src: string) {
  // 本地 covers 文件名是后端保存时计算的内容哈希。其他来源用缩略图像素作键。
  const hash = /(?:^|[/\\]|%2F|%5C)([a-f0-9]{16})\.\w+$/i.exec(src)?.[1];
  const local = /^(asset:|https?:\/\/asset\.localhost\/)/i.test(src) && hash;
  if (local && cache.has(local)) return cache.get(local)!;

  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = SIZE;
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.drawImage(image, 0, 0, SIZE, SIZE);
  const pixels = context.getImageData(0, 0, SIZE, SIZE).data;
  const key = local || String.fromCharCode(...pixels);
  if (cache.has(key)) return cache.get(key)!;
  const theme = deriveCoverTheme(pixels);
  if (cache.size >= 96) cache.delete(cache.keys().next().value!);
  cache.set(key, theme);
  return theme;
}

export function useCoverTheme(src: string, enabled: boolean) {
  const imageRef = useRef<HTMLImageElement>(null);
  const [result, setResult] = useState<{ src: string; theme: CoverTheme | null }>();
  useEffect(() => {
    const image = imageRef.current;
    if (!enabled || !src || !image) return;
    let obsolete = false;
    void image.decode().then(() => {
      if (!obsolete) setResult({ src, theme: sample(image, src) });
    }).catch(() => {
      if (!obsolete) setResult({ src, theme: null });
    });
    return () => { obsolete = true; };
  }, [src, enabled]);
  return { imageRef, theme: enabled && result?.src === src ? result.theme : null };
}
