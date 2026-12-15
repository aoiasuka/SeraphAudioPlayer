export const meterIds = ["loudness", "levels", "field", "spectrum", "scope", "spectrogram"] as const;
export type MeterId = typeof meterIds[number];
export type Zone = "center" | "left" | "right" | "top" | "bottom";
export interface LeafNode {
  type: "leaf";
  id: string;
  meterId: MeterId;
  visible: boolean;
}
export interface SplitNode {
  type: "split";
  id: string;
  direction: "horizontal" | "vertical";
  ratio: number;
  first: LayoutNode;
  second: LayoutNode;
}
export type LayoutNode = LeafNode | SplitNode;
export interface Rect { left: number; top: number; width: number; height: number }
export interface Divider extends Rect {
  id: string;
  horizontal: boolean;
  offset: number;
  span: number;
  min: number;
  max: number;
}

export function leaf(meterId: MeterId, visible = true): LeafNode {
  return { type: "leaf", id: meterId, meterId, visible };
}
export function split(id: string, direction: SplitNode["direction"], first: LayoutNode, second: LayoutNode, ratio = 0.5): SplitNode {
  return { type: "split", id, direction, first, second, ratio };
}

// 只重建允许的字段，限制导入深度，拒绝重复节点和缺失仪表。
export function parseTree(input: unknown): LayoutNode | null {
  const ids = new Set<string>();
  const meters = new Set<MeterId>();
  function visit(value: unknown, depth: number): LayoutNode | null {
    if (!value || typeof value !== "object" || depth >= meterIds.length) return null;
    const n = value as LayoutNode;
    if (typeof n.id !== "string" || !n.id.trim() || ids.has(n.id)) return null;
    ids.add(n.id);
    if (n.type === "leaf") {
      if (!meterIds.includes(n.meterId) || meters.has(n.meterId) || typeof n.visible !== "boolean") return null;
      meters.add(n.meterId);
      return { ...leaf(n.meterId, n.visible), id: n.id };
    }
    if (n.type !== "split" || !["horizontal", "vertical"].includes(n.direction) ||
        !Number.isFinite(n.ratio) || n.ratio <= 0 || n.ratio >= 1) return null;
    const a = visit(n.first, depth + 1);
    const b = visit(n.second, depth + 1);
    return a && b && split(n.id, n.direction, a, b, n.ratio);
  }
  const root = visit(input, 0);
  return meters.size === meterIds.length ? root : null;
}

export function leaves(n: LayoutNode): LeafNode[] {
  return n.type === "leaf" ? [n] : [...leaves(n.first), ...leaves(n.second)];
}

export function visibility(root: LayoutNode) {
  return Object.fromEntries(leaves(root).map(n => [n.meterId, n.visible])) as Record<MeterId, boolean>;
}

// 响度三列读数和电平表下方的模式按钮需要额外空间。
const sizes: Record<MeterId, [number, number]> = {
  loudness: [224, 206], spectrum: [240, 120], spectrogram: [240, 120],
  levels: [172, 160], scope: [160, 120], field: [184, 140],
};
export function minimum(n: LayoutNode): [number, number] {
  if (n.type === "leaf") return n.visible ? sizes[n.meterId] : [0, 0];
  const [aw, ah] = minimum(n.first);
  const [bw, bh] = minimum(n.second);
  if (!aw || !bw) return [aw + bw, ah + bh];
  return n.direction === "horizontal"
    ? [aw + bw + 1, Math.max(ah, bh)]
    : [Math.max(aw, bw), ah + bh + 1];
}

export const clamp = (d: Divider, value: number) => Math.max(d.min, Math.min(d.max, value));

// 平铺绝对坐标，重排时保留每个仪表的 DOM、Canvas 和渲染缓存。
export function arrange(root: LayoutNode, width: number, height: number) {
  const boxes: Partial<Record<MeterId, Rect>> = {};
  const dividers: Divider[] = [];
  const [minW, minH] = minimum(root);
  function visit(n: LayoutNode, rect: Rect) {
    if (n.type === "leaf") {
      if (n.visible) boxes[n.meterId] = rect;
      return;
    }
    const horizontal = n.direction === "horizontal";
    const axis = horizontal ? 0 : 1;
    const min = minimum(n.first)[axis];
    const end = minimum(n.second)[axis];
    if (!min || !end) return visit(min ? n.first : n.second, rect);
    const span = (horizontal ? rect.width : rect.height) - 1;
    const max = span - end;
    const offset = Math.max(min, Math.min(max, Math.round(span * n.ratio)));
    const edge = offset + 1;
    dividers.push({ ...rect, id: n.id, horizontal, offset, span, min, max });
    visit(n.first, horizontal ? { ...rect, width: offset } : { ...rect, height: offset });
    visit(n.second, horizontal
      ? { ...rect, left: rect.left + edge, width: span - offset }
      : { ...rect, top: rect.top + edge, height: span - offset });
  }
  visit(root, { left: 0, top: 0, width: Math.max(minW, width), height: Math.max(minH, height) });
  const order = (Object.keys(boxes) as MeterId[]).sort((a, b) =>
    boxes[a]!.top - boxes[b]!.top || boxes[a]!.left - boxes[b]!.left);
  return { boxes, dividers, order, minW, minH };
}

function transform(n: LayoutNode, fn: (node: LayoutNode) => LayoutNode): LayoutNode {
  const next = fn(n);
  if (next !== n || n.type === "leaf") return next;
  return { ...n, first: transform(n.first, fn), second: transform(n.second, fn) };
}
export function resize(root: LayoutNode, d: Divider, offset: number) {
  const ratio = clamp(d, offset) / d.span;
  return transform(root, n => n.type === "split" && n.id === d.id ? { ...n, ratio } : n);
}
export function show(root: LayoutNode, id: MeterId, visible: boolean) {
  return transform(root, n => n.type === "leaf" && n.meterId === id ? { ...n, visible } : n);
}

export function zoneAt(box: Rect, x: number, y: number, source: MeterId, target: MeterId): Zone {
  const dx = (x - box.left) / box.width;
  const dy = (y - box.top) / box.height;
  const distance = Math.min(dx, dy, 1 - dx, 1 - dy);
  if (distance >= 0.25) return "center";
  const side = Math.min(dx, 1 - dx) <= Math.min(dy, 1 - dy);
  const axis = side ? 0 : 1;
  if ((side ? box.width : box.height) < sizes[source][axis] + sizes[target][axis] + 1 ||
      (side ? box.height < sizes[source][1] : box.width < sizes[source][0])) return "center";
  return side ? (dx < 0.5 ? "left" : "right") : (dy < 0.5 ? "top" : "bottom");
}

export function move(root: LayoutNode, source: MeterId, target: MeterId, zone: Zone) {
  if (source === target) return root;
  const items = leaves(root);
  const a = items.find(n => n.meterId === source);
  const b = items.find(n => n.meterId === target);
  if (!a?.visible || !b?.visible) return root;
  if (zone === "center") return transform(root, n => n === a ? b : n === b ? a : n);

  // 折叠原父节点，复用其唯一 ID，不改变其他分支的比例。
  let parentId = "";
  const rest = transform(root, n => {
    if (n.type !== "split" || (n.first !== a && n.second !== a)) return n;
    parentId = n.id;
    return n.first === a ? n.second : n.first;
  });
  const before = zone === "left" || zone === "top";
  const direction = zone === "left" || zone === "right" ? "horizontal" : "vertical";
  return transform(rest, n => n === b ? split(parentId, direction, before ? a : b, before ? b : a) : n);
}
