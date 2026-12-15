import { describe, expect, it } from "vitest";
import { presets } from "./layoutProfiles";
import {
  arrange, leaves, meterIds, minimum, move, parseTree, resize, show, zoneAt,
  type LayoutNode, type Rect,
} from "./splitTree";

const root = presets[0].root;
function checkTree(n: LayoutNode, w: number, h: number) {
  const { boxes, order, dividers, minW, minH } = arrange(n, w, h);
  expect(parseTree(n)).toEqual(n);
  expect(dividers).toHaveLength(Math.max(0, order.length - 1));
  if (!order.length) return;
  let area = dividers.reduce((sum, d) => sum + (d.horizontal ? d.height : d.width), 0);
  for (const [i, id] of order.entries()) {
    const a = boxes[id]!;
    const [mw, mh] = minimum(leaves(n).find(l => l.meterId === id)!);
    expect(a.width).toBeGreaterThanOrEqual(mw);
    expect(a.height).toBeGreaterThanOrEqual(mh);
    area += a.width * a.height;
    for (const other of order.slice(i + 1)) {
      const b = boxes[other]!;
      expect(a.left + a.width <= b.left || b.left + b.width <= a.left ||
        a.top + a.height <= b.top || b.top + b.height <= a.top).toBe(true);
    }
  }
  expect(area).toBe(Math.max(w, minW) * Math.max(h, minH));
}

describe("分屏树", () => {
  it("四套预设的仪表数量和隐藏归位", () => {
    expect(presets.map(p => arrange(p.root, 960, 600).order.length)).toEqual([6, 2, 3, 4]);
    for (const p of presets) checkTree(p.root, 960, 600);
    const hidden = show(show(root, "spectrum", false), "spectrogram", false);
    expect(arrange(hidden, 960, 600).boxes.loudness?.width).toBe(960);
    expect(show(show(hidden, "spectrum", true), "spectrogram", true)).toEqual(root);
  });

  it("全部 64 种显隐组合在小窗口和大窗口下保持最小尺寸、无重叠无留白", () => {
    for (let mask = 0; mask < 64; mask++) {
      const n = meterIds.reduce((tree, id, i) => show(tree, id, !!(mask & (1 << i))), root);
      checkTree(n, 320, 200);
      checkTree(n, 1600, 900);
    }
  });

  it.each(["left", "right", "top", "bottom", "center"] as const)("任意仪表移动到 %s 后归一化", zone => {
    for (const source of meterIds) for (const target of meterIds) {
      const n = move(root, source, target, zone);
      checkTree(n, 1280, 720);
      if (source === target) expect(n).toBe(root);
      else if (zone === "center") expect(move(n, source, target, zone)).toEqual(root);
      else {
        const { boxes } = arrange(n, 1280, 720);
        const a = boxes[source]!, b = boxes[target]!;
        if (zone === "left") expect(a.left + a.width + 1).toBe(b.left);
        if (zone === "right") expect(b.left + b.width + 1).toBe(a.left);
        if (zone === "top") expect(a.top + a.height + 1).toBe(b.top);
        if (zone === "bottom") expect(b.top + b.height + 1).toBe(a.top);
      }
    }
  });

  it("嵌套分屏拖到极限时约束两侧子树", () => {
    for (const d of arrange(root, 960, 600).dividers) {
      for (const offset of [-1000, 10000]) {
        const n = resize(root, d, offset);
        checkTree(n, 960, 600);
        expect(arrange(n, 960, 600).dividers.find(v => v.id === d.id)?.offset).toBe(offset < 0 ? d.min : d.max);
      }
    }
  });

  it("边缘按最近方向命中，空间不足时降级交换", () => {
    const box: Rect = { left: 0, top: 0, width: 800, height: 400 };
    const hit = (x: number, y: number, rect = box) => zoneAt(rect, x, y, "spectrum", "spectrogram");
    expect(hit(199, 200)).toBe("left");
    expect(hit(200, 200)).toBe("center");
    expect(hit(650, 200)).toBe("right");
    expect(hit(100, 5)).toBe("top");
    expect(hit(400, 399)).toBe("bottom");
    expect(hit(1, 200, { ...box, width: 480 })).toBe("center");
    expect(hit(400, 1, { ...box, height: 240 })).toBe("center");
  });

  it("拒绝重复节点和无效比例", () => {
    if (root.type !== "split") throw new Error();
    expect(parseTree({ ...root, first: root.second })).toBeNull();
    for (const ratio of [0, 1, NaN, Infinity, "0.5"]) expect(parseTree({ ...root, ratio })).toBeNull();
  });
});
