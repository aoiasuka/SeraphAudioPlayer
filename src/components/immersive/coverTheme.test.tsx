// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { deriveCoverTheme, useCoverTheme } from "./coverTheme";

function Cover({ src, enabled = true }: { src: string; enabled?: boolean }) {
  const { theme, imageRef } = useCoverTheme(src, enabled);
  return <section style={theme ?? undefined}>{src && <img key={src} src={src} ref={imageRef} />}</section>;
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("中性色和透明封面沿用纸色，高饱和封面得到浅色纸面和深色印色", () => {
  for (const gray of [0, 128, 255]) {
    expect(deriveCoverTheme(new Uint8ClampedArray([gray, gray, gray, 255]))).toBeNull();
  }
  expect(deriveCoverTheme(new Uint8ClampedArray([255, 0, 0, 0]))).toBeNull();
  expect(deriveCoverTheme(new Uint8ClampedArray([0, 255, 255, 255]))).toMatchObject({
    "--paper": "#edf8f8", "--stamp": "#1e7171",
  });
});

it("丢弃迟到结果，跨曲复用内容哈希，读取失败、无封面和关闭时恢复纸色", async () => {
  let release!: () => void;
  const slow = new Promise<void>((resolve) => { release = resolve; });
  const decode = vi.fn().mockResolvedValue(undefined).mockReturnValueOnce(slow);
  const img = HTMLImageElement.prototype;
  const original = Object.getOwnPropertyDescriptor(img, "decode");
  Object.defineProperty(img, "decode", { value: decode, configurable: true });
  const drawImage = vi.fn();
  const canvas = { drawImage, getImageData: () => ({ data: new Uint8ClampedArray([0, 255, 255, 255]) }) };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(canvas as unknown as CanvasRenderingContext2D);
  const art = "http://asset.localhost/covers/1234567890abcdef.jpg";
  try {
    const { container, rerender } = render(<Cover src="slow" enabled={false} />);
    const stamp = () => container.querySelector("section")!.style.getPropertyValue("--stamp");
    expect(decode).not.toHaveBeenCalled();
    rerender(<Cover src="slow" />);
    await act(async () => rerender(<Cover src={art} />));
    expect(stamp()).toBe("#1e7171");
    await act(async () => release());
    expect(stamp()).toBe("#1e7171");
    await act(async () => rerender(<Cover src="http://asset.localhost/other/1234567890abcdef.png" />));
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(document.documentElement.style.getPropertyValue("--stamp")).toBe("");
    decode.mockRejectedValueOnce(new Error("无法解码"));
    await act(async () => rerender(<Cover src="broken" />));
    expect(stamp()).toBe("");
    await act(async () => rerender(<Cover src={art} />));
    expect(stamp()).toBe("#1e7171");
    rerender(<Cover src="" />);
    expect(stamp()).toBe("");
    rerender(<Cover src={art} enabled={false} />);
    expect(stamp()).toBe("");
  } finally {
    if (original) Object.defineProperty(img, "decode", original);
    else Reflect.deleteProperty(img, "decode");
  }
});
