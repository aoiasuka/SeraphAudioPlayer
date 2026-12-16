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
  /** 分隔线位置及可推至的极限，均为整块分析区内的坐标。 */
  position: number;
  span: number;
  min: number;
  max: number;
  firstMin: number;
  secondMin: number;
  parent?: Divider;
  /** 仅用于本次布局计算的同轴子分隔线。 */
  children: Divider[];
}

export const startOf = (d: Divider) => d.horizontal ? d.left : d.top;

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

// 平铺绝对坐标，重排时保留每个仪表的 DOM、Canvas 和渲染缓存。
export function arrange(root: LayoutNode, width: number, height: number) {
  const boxes: Partial<Record<MeterId, Rect>> = {};
  const axes: Partial<Record<MeterId, { width?: Divider; height?: Divider }>> = {};
  const dividers: Divider[] = [];
  const [minW, minH] = minimum(root);
  const board = { left: 0, top: 0, width: Math.max(minW, width), height: Math.max(minH, height) };
  function visit(n: LayoutNode, rect: Rect, xParent?: Divider, yParent?: Divider) {
    if (n.type === "leaf") {
      if (n.visible) {
        boxes[n.meterId] = rect;
        axes[n.meterId] = { width: xParent, height: yParent };
      }
      return;
    }
    const horizontal = n.direction === "horizontal";
    const axis = horizontal ? 0 : 1;
    const min = minimum(n.first)[axis];
    const end = minimum(n.second)[axis];
    if (!min || !end) return visit(min ? n.first : n.second, rect, xParent, yParent);
    const span = (horizontal ? rect.width : rect.height) - 1;
    const offset = Math.max(min, Math.min(span - end, Math.round(span * n.ratio)));
    const edge = offset + 1;
    // 同轴祖先的可移动距离也是当前分隔线可以借用的空间。
    const parent = horizontal ? xParent : yParent;
    const start = horizontal ? rect.left : rect.top;
    const position = start + offset;
    let low = 0, high = (horizontal ? board.width : board.height) - 1;
    for (let p = parent; p; p = p.parent) {
      if (p.position < position) low = Math.max(low, p.min + 1);
      else high = Math.min(high, p.max - 1);
    }
    const d: Divider = {
      ...rect, id: n.id, horizontal, position, span, min: low + min, max: high - end,
      firstMin: min, secondMin: end, parent, children: [],
    };
    parent?.children.push(d);
    dividers.push(d);
    const px = horizontal ? d : xParent, py = horizontal ? yParent : d;
    visit(n.first, horizontal ? { ...rect, width: offset } : { ...rect, height: offset }, px, py);
    visit(n.second, horizontal
      ? { ...rect, left: rect.left + edge, width: span - offset }
      : { ...rect, top: rect.top + edge, height: span - offset }, px, py);
  }
  visit(root, board);
  const order = (Object.keys(boxes) as MeterId[]).sort((a, b) =>
    boxes[a]!.top - boxes[b]!.top || boxes[a]!.left - boxes[b]!.left);
  return { boxes, dividers, order, minW, minH, board, axes };
}

function transform(n: LayoutNode, fn: (node: LayoutNode) => LayoutNode): LayoutNode {
  const next = fn(n);
  if (next !== n || n.type === "leaf") return next;
  const first = transform(n.first, fn), second = transform(n.second, fn);
  return first === n.first && second === n.second ? n : { ...n, first, second };
}

// 均分只重置当前分屏的比例，空间不足时由 arrange 约束，不挤动其他分屏。
export function balance(root: LayoutNode, d: Divider) {
  return transform(root, n => n.type === "split" && n.id === d.id && n.ratio !== 0.5 ? { ...n, ratio: 0.5 } : n);
}

// 同一外层分隔线两侧的子分隔线不能越过它相互吸附，即使可移动范围相交。
function oppositeBranches(a: Divider, b: Divider) {
  for (let p = a.parent; p; p = p.parent) {
    if ((a.position < p.position) === (b.position < p.position)) continue;
    for (let q = b.parent; q; q = q.parent) {
      if (p === q) return true;
    }
  }
  return false;
}

/** 只对齐不同行或列中可以同时到达目标位置的平行分隔线。 */
export function alignmentTarget(d: Divider, position: number, dividers: Divider[]) {
  let match: Divider | undefined;
  for (const other of dividers) {
    if (d.horizontal !== other.horizontal || other.position < d.min || other.position > d.max) continue;
    const separate = d.horizontal
      ? d.top + d.height <= other.top || other.top + other.height <= d.top
      : d.left + d.width <= other.left || other.left + other.width <= d.left;
    if (!separate || Math.abs(other.position - position) > 4 || oppositeBranches(d, other)) continue;
    if (!match || Math.abs(other.position - position) < Math.abs(match.position - position)) match = other;
  }
  return match;
}

// 在原始坐标系合并各分隔线对共同祖先的约束，再一次性换算比例。
// 逐个改比例会使后续分隔线仍引用移动前的边界。
function applyPositions(root: LayoutNode, targets: Map<Divider, number>) {
  const positions = new Map(targets);
  for (const [d, target] of targets) {
    for (let p = d.parent; p; p = p.parent) {
      const current = positions.get(p) ?? p.position;
      positions.set(p, p.position < d.position
        ? Math.min(current, target - (d.min - p.min))
        : Math.max(current, target + (p.max - d.max)));
    }
  }
  const ratios = new Map<string, number>();
  // 从外向内传递新边界。未被拖动的线保留原坐标，只有相邻空间不足时才推移。
  function place(d: Divider, start: number, end: number) {
    const desired = positions.get(d) ?? d.position;
    const next = Math.max(start + d.firstMin, Math.min(end - d.secondMin, desired));
    if (next !== d.position || start !== startOf(d) || end - start !== d.span) {
      ratios.set(d.id, (next - start) / (end - start));
    }
    for (const child of d.children) {
      if (child.position < d.position) place(child, start, next - 1);
      else place(child, next + 1, end);
    }
  }
  for (const d of positions.keys()) {
    if (!d.parent) place(d, startOf(d), startOf(d) + d.span);
  }
  if (!ratios.size) return root;
  function apply(n: LayoutNode): LayoutNode {
    if (n.type === "leaf") return n;
    const first = apply(n.first), second = apply(n.second);
    const ratio = ratios.get(n.id) ?? n.ratio;
    return first === n.first && second === n.second && ratio === n.ratio ? n : { ...n, first, second, ratio };
  }
  return apply(root);
}

export function resize(root: LayoutNode, d: Divider, position: number, group: Divider[] = [d]) {
  const min = Math.max(...group.map(line => line.min));
  const max = Math.min(...group.map(line => line.max));
  const target = Math.max(min, Math.min(max, Math.round(position)));
  if (target === d.position) return root;
  return applyPositions(root, new Map(group.map(line => [line, target])));
}

type Arrangement = ReturnType<typeof arrange>;

/** 最近的同轴分隔线控制尺寸。其行程用尽后，还可以向另一侧扩展。 */
export function panelRange(layout: Arrangement, id: MeterId, axis: "width" | "height") {
  const box = layout.boxes[id]!;
  const d = layout.axes[id]![axis];
  if (!d) return { min: box[axis], max: box[axis] };
  const first = (axis === "width" ? box.left : box.top) < d.position;
  let opposite = d.parent;
  while (opposite && (opposite.position < d.position) !== first) opposite = opposite.parent;
  const boundary = first ? startOf(d) : startOf(d) + d.span;
  const limit = !opposite ? boundary : first ? opposite.min + 1 : opposite.max - 1;
  return {
    min: first ? d.min - limit : limit - d.max,
    max: first ? d.max - limit : limit - d.min,
    d, first, opposite, boundary,
  };
}

export function sizePanel(root: LayoutNode, layout: Arrangement, id: MeterId, width: number, height: number) {
  const targets = new Map<Divider, number>();
  for (const axis of ["width", "height"] as const) {
    const range = panelRange(layout, id, axis);
    const { d, first, opposite, boundary } = range;
    const value = axis === "width" ? width : height;
    if (!d || !Number.isFinite(value)) continue;
    const length = Math.max(range.min, Math.min(range.max, Math.round(value)));
    const pos = first ? Math.min(d.max, boundary + length) : Math.max(d.min, boundary - length);
    targets.set(d, pos);
    if (opposite) targets.set(opposite, first ? pos - length - 1 : pos + length + 1);
  }
  return applyPositions(root, targets);
}
export function show(root: LayoutNode, id: MeterId, visible: boolean) {
  return transform(root, n => n.type === "leaf" && n.meterId === id ? { ...n, visible } : n);
}

// 命中只取决于指针位置。移走源仪表后可用空间会变化，由 arrange 统一约束新布局。
export function zoneAt(box: Rect, x: number, y: number): Zone {
  const dx = (x - box.left) / box.width;
  const dy = (y - box.top) / box.height;
  const distance = Math.min(dx, dy, 1 - dx, 1 - dy);
  if (distance >= 0.25) return "center";
  const side = Math.min(dx, 1 - dx) <= Math.min(dy, 1 - dy);
  return side ? (dx < 0.5 ? "left" : "right") : (dy < 0.5 ? "top" : "bottom");
}

export function outerEdge(x: number, y: number, width: number, height: number) {
  const distances = [x, width - x, y, height - y];
  const nearest = Math.min(...distances);
  if (nearest < 0 || nearest >= 16) return null;
  return (["left", "right", "top", "bottom"] as const)[distances.indexOf(nearest)]!;
}

export function move(root: LayoutNode, source: MeterId, target: MeterId | "board", zone: Zone) {
  if (source === target) return root;
  const items = leaves(root);
  const a = items.find(n => n.meterId === source);
  const b = items.find(n => n.meterId === target);
  if (!a?.visible || (target !== "board" && !b?.visible)) return root;
  if (zone === "center") return b ? transform(root, n => n === a ? b : n === b ? a : n) : root;
  if (target === "board" && !items.some(n => n !== a && n.visible)) return root;

  // 折叠原父节点，复用其唯一 ID，不改变其他分支的比例。
  let parentId = "";
  const rest = transform(root, n => {
    if (n.type !== "split" || (n.first !== a && n.second !== a)) return n;
    parentId = n.id;
    return n.first === a ? n.second : n.first;
  });
  const before = zone === "left" || zone === "top";
  const direction = zone === "left" || zone === "right" ? "horizontal" : "vertical";
  // 贴外沿时给新行或列 1/3 的空间，余下区域沿用原有分屏。
  if (target === "board") return before
    ? split(parentId, direction, a, rest, 1 / 3)
    : split(parentId, direction, rest, a, 2 / 3);
  return transform(rest, n => n === b ? split(parentId, direction, before ? a : n, before ? n : a) : n);
}
