import { describe, expect, it } from "vitest";
import { presets } from "./layoutProfiles";
import {
  alignmentTarget, arrange, leaf, leaves, meterIds, minimum, move, outerEdge, panelRange, parseTree,
  resize, show, sizePanel, split, zoneAt,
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
        expect(arrange(n, 960, 600).dividers.find(v => v.id === d.id)?.position).toBe(offset < 0 ? d.min : d.max);
      }
    }
  });

  it("边缘按最近方向命中，小面板也能重新分屏", () => {
    const box: Rect = { left: 0, top: 0, width: 800, height: 400 };
    const hit = (x: number, y: number, rect = box) => zoneAt(rect, x, y);
    expect(hit(199, 200)).toBe("left");
    expect(hit(200, 200)).toBe("center");
    expect(hit(650, 200)).toBe("right");
    expect(hit(100, 5)).toBe("top");
    expect(hit(400, 399)).toBe("bottom");
    expect(hit(1, 200, { ...box, width: 480 })).toBe("left");
    expect(hit(400, 1, { ...box, height: 240 })).toBe("top");
    expect(outerEdge(15, 6, 800, 400)).toBe("top");
    expect(outerEdge(799, 200, 800, 400)).toBe("right");
    expect(outerEdge(-1, 200, 800, 400)).toBeNull();
    expect(outerEdge(16, 200, 800, 400)).toBeNull();
  });

  it.each(["left", "right", "top", "bottom"] as const)("贴到外沿 %s 独占一行或一列，保留隐藏节点", zone => {
    for (const p of presets) for (const source of meterIds) {
      const n = move(p.root, source, "board", zone);
      const box = arrange(n, 1200, 900).boxes[source];
      if (!box) {
        expect(n).toBe(p.root);
        continue;
      }
      expect(box).toMatchObject(zone === "left" || zone === "right" ? { height: 900 } : { width: 1200 });
      expect(zone === "left" ? box.left : zone === "right" ? 1200 - box.left - box.width :
        zone === "top" ? box.top : 900 - box.top - box.height).toBe(0);
      checkTree(n, 320, 200);
      checkTree(n, 1200, 900);
    }
  });

  it("三行仪表拖动下方横线时，只有中间行达到最小高度后才推动上方横线", () => {
    const tree = split("lower", "vertical",
      split("upper", "vertical",
        split("top", "horizontal", leaf("field"), leaf("spectrogram"), 0.29),
        split("middle", "horizontal", leaf("levels"), leaf("scope"), 0.26)),
      split("bottom", "horizontal", leaf("loudness"), leaf("spectrum"), 0.23), 0.6);
    const { dividers, boxes } = arrange(tree, 1400, 900);
    const lower = dividers.find(d => d.id === "lower")!;
    const upper = dividers.find(d => d.id === "upper")!;
    const limit = upper.position + 1 + minimum(leaf("levels"))[1];
    for (const position of [lower.position + 60, lower.position - 60, limit, limit - 1, lower.min]) {
      const next = resize(tree, lower, position);
      const layout = arrange(next, 1400, 900);
      expect(layout.boxes.field!.height).toBe(upper.position + Math.min(0, position - limit));
      expect(layout.boxes.loudness!.top).toBe(position + 1);
      for (const id of meterIds) expect(layout.boxes[id]!.width).toBe(boxes[id]!.width);
      checkTree(next, 1400, 900);
    }
  });

  it("内层分隔线先用自身空间，再推动外层，反向拖动也能到达极限", () => {
    const get = (n: LayoutNode, id: string) => arrange(n, 960, 600).dividers.find(d => d.id === id)!;
    const d = get(root, "stereo");
    const local = resize(root, d, 530);
    expect(get(local, "bottom").position).toBe(get(root, "bottom").position);
    const pushed = resize(root, d, 400);
    expect(get(pushed, "bottom").position).toBe(239);
    expect(get(pushed, "stereo").position).toBe(400);
    expect(get(pushed, "top").position).toBe(get(root, "top").position);
    const nested = move(move(move(root, "levels", "board", "right"), "scope", "board", "left"), "field", "board", "right");
    for (const divider of arrange(nested, 1800, 900).dividers) {
      for (const pos of [divider.min, divider.max, Math.round((divider.min + divider.max) / 2)]) {
        const next = resize(nested, divider, pos);
        checkTree(next, 1800, 900);
        expect(arrange(next, 1800, 900).dividers.find(v => v.id === divider.id)?.position).toBe(pos);
      }
    }
  });

  it("拒绝重复节点和无效比例", () => {
    if (root.type !== "split") throw new Error();
    expect(parseTree({ ...root, first: root.second })).toBeNull();
    for (const ratio of [0, 1, NaN, Infinity, "0.5"]) expect(parseTree({ ...root, ratio })).toBeNull();
  });

  it("错开的两行分属左右两列时，不能跨过中间的整列分隔线吸附", () => {
    const tree = split("columns", "horizontal",
      split("left", "vertical",
        split("upper", "horizontal", leaf("spectrum"), leaf("levels")), leaf("field"), 0.4),
      split("right", "vertical", leaf("spectrogram"),
        split("lower", "horizontal", leaf("scope"), leaf("loudness")), 0.7),
      0.25);
    const { dividers } = arrange(tree, 1700, 800);
    const upper = dividers.find(d => d.id === "upper")!;
    const lower = dividers.find(d => d.id === "lower")!;
    expect(upper.top + upper.height).toBeLessThan(lower.top);
    expect(upper.max).toBeGreaterThan(lower.position);
    expect(alignmentTarget(upper, lower.position, dividers)).toBeUndefined();
    checkTree(resize(tree, upper, lower.position), 1700, 800);
  });

  it("联合拖动采用共同范围，右侧分隔线只在示波器缩到最小宽度后移动", () => {
    const before = arrange(root, 960, 600);
    const lines = before.dividers.filter(d => d.horizontal && d.position === 320);
    expect(lines).toHaveLength(2);
    for (const position of [0, 410, 960]) {
      const next = resize(root, lines[0]!, position, lines);
      const { boxes } = arrange(next, 960, 600);
      expect(boxes.loudness!.width).toBe(Math.max(224, Math.min(614, position)));
      expect(boxes.levels!.width).toBe(boxes.loudness!.width);
      const minLeft = boxes.scope!.left + minimum(leaf("scope"))[0] + 1;
      expect(boxes.field!.left).toBe(Math.max(before.boxes.field!.left, minLeft));
      checkTree(next, 960, 600);
    }
  });

  it("精调可达到双轴的最小和最大尺寸，中间面板能同时移动两条边", () => {
    const nested = move(move(root, "levels", "board", "left"), "scope", "board", "right");
    for (const tree of [...presets.map(p => p.root), nested]) {
      const layout = arrange(tree, 1500, 900);
      for (const id of layout.order) {
        const { width, height } = layout.boxes[id]!;
        expect(sizePanel(tree, layout, id, width, height)).toBe(tree);
        for (const limit of ["min", "max"] as const) {
          const w = panelRange(layout, id, "width")[limit];
          const h = panelRange(layout, id, "height")[limit];
          const next = sizePanel(tree, layout, id, w, h);
          expect(arrange(next, 1500, 900).boxes[id]).toMatchObject({ width: w, height: h });
          checkTree(next, 1500, 900);
        }
      }
    }
  });
});
