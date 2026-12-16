import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import {
  alignmentTarget, arrange, balance, move, outerEdge, resize, startOf, zoneAt,
  type Divider, type LayoutNode, type MeterId, type Rect,
} from "@/lib/analysis/splitTree";
import "./analysis-layout.css";
import { PanelSizeDialog } from "./PanelSizeDialog";

export const labels: Record<MeterId, string> = {
  loudness: "响度", levels: "电平表", spectrum: "频谱",
  spectrogram: "频谱瀑布", scope: "示波器", field: "声场",
};

type Gesture = {
  pointer: number;
  x: number;
  y: number;
  root: LayoutNode;
  action: MeterId | Divider;
  dividers: Divider[];
  group?: Divider[];
  previewKey?: string;
};
const zones = { center: "交换", left: "向左分屏", right: "向右分屏", top: "向上分屏", bottom: "向下分屏" };
const edges = { left: "左侧整列", right: "右侧整列", top: "顶部整行", bottom: "底部整行" };

function dimensions(d: Divider) {
  const first = d.position - startOf(d);
  return `${first} / ${d.span - first} px`;
}

export function useSplitBoard(root: LayoutNode, commit: (n: LayoutNode) => void, locked: boolean, solo: MeterId | null) {
  const viewport = useRef<HTMLDivElement>(null);
  const board = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [draft, setDraft] = useState<{ root: LayoutNode; aligned?: string; group?: Divider[] } | null>(null);
  const [sizing, setSizing] = useState<MeterId | null>(null);
  const [drop, setDrop] = useState<{ rect: Rect; label: string } | null>(null);
  const reveal = useRef<MeterId | null>(null);
  const drag = useRef<Gesture | null>(null);
  const layout = arrange(draft?.root ?? root, size.width, size.height);
  const { order, boxes, dividers, minW, minH } = layout;
  const enabled = !locked && !solo;

  useLayoutEffect(() => {
    if (!reveal.current) return;
    board.current?.querySelector(`[data-panel="${reveal.current}"]`)?.scrollIntoView?.({
      block: "nearest", inline: "nearest",
    });
    reveal.current = null;
  }, [root]);

  function cancel() {
    drag.current = null;
    setDrop(null);
    setDraft(null);
  }
  useLayoutEffect(() => {
    const el = viewport.current!;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      setSize({ width: el.clientWidth || rect.width, height: el.clientHeight || rect.height });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useEffect(() => { setSizing(null); }, [root, enabled]);
  useEffect(() => {
    cancel();
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") cancel(); };
    window.addEventListener("keydown", escape);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("keydown", escape);
      window.removeEventListener("blur", cancel);
    };
  }, [root, enabled, size]);

  function start(e: PointerEvent, action: Gesture["action"]) {
    if (!enabled || drag.current || e.button !== 0 || (e.target as Element).closest("button,select,input")) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const group = e.shiftKey && typeof action !== "string"
      ? dividers.filter(d => d.horizontal === action.horizontal && d.position === action.position)
      : undefined;
    drag.current = { action, x: e.clientX, y: e.clientY, pointer: e.pointerId, root, dividers, group };
    if (group && group.length > 1) setDraft({ root, group });
  }
  function update(e: PointerEvent, finish: boolean) {
    const g = drag.current;
    if (!g || g.pointer !== e.pointerId || g.root !== root || !enabled) return;
    const dx = e.clientX - g.x, dy = e.clientY - g.y;
    const a = g.action;
    let next: LayoutNode | null = null;
    if (typeof a === "string") {
      const rect = board.current!.getBoundingClientRect();
      const x = e.clientX - rect.left, y = e.clientY - rect.top;
      const { scrollLeft, scrollTop } = viewport.current!;
      const vx = x - scrollLeft, vy = y - scrollTop;
      const inside = vx >= 0 && vx < size.width && vy >= 0 && vy < size.height;
      const edge = outerEdge(vx, vy, size.width, size.height);
      const target = edge ? "board" : order.find(id => {
        const b = boxes[id]!;
        return id !== a && x >= b.left && x < b.left + b.width && y >= b.top && y < b.top + b.height;
      });
      if (inside && target && order.length > 1 && Math.hypot(dx, dy) >= (edge ? 8 : 4)) {
        const zone = target === "board" ? edge! : zoneAt(boxes[target]!, x, y);
        // 指针在同一个落点内移动时，不重建分屏树或重绘六个面板。
        const key = `${target}/${zone}/${scrollLeft}/${scrollTop}`;
        if (!finish && g.previewKey === key) return;
        g.previewKey = key;
        next = move(root, a, target, zone);
        if (finish) reveal.current = a;
        else {
          const layout = arrange(next, size.width, size.height);
          const box = layout.boxes[a]!;
          const overflow = layout.minW > size.width || layout.minH > size.height;
          // 预览跟随松手后的可见范围，避免落点跑到滚动区外。
          const width = Math.min(box.width, size.width), height = Math.min(box.height, size.height);
          const left = Math.max(scrollLeft, Math.min(box.left, scrollLeft + size.width - width));
          const top = Math.max(scrollTop, Math.min(box.top, scrollTop + size.height - height));
          const label = edge ? edges[edge] : zones[zone];
          setDrop({ rect: { left, top, width, height }, label: overflow ? label + " · 需滚动" : label });
        }
      } else {
        g.previewKey = undefined;
        setDrop(null);
      }
    } else {
      const raw = a.position + Math.round(a.horizontal ? dx : dy);
      const match = !e.altKey && raw !== a.position && !g.group
        ? alignmentTarget(a, raw, g.dividers) : undefined;
      const position = Math.min(a.max, Math.max(a.min, match?.position ?? raw));
      const key = `${position}/${match?.id ?? ""}`;
      if (!finish && g.previewKey === key) return;
      g.previewKey = key;
      // 推动共同的外层分屏时，吸附目标也要保持在原坐标，不能随外层等比移动。
      next = resize(root, a, position, match ? [a, match] : g.group);
      if (!finish) setDraft({ root: next, aligned: match?.id, group: g.group });
    }
    if (finish) {
      cancel();
      if (next && next !== root) commit(next);
    }
  }

  const panel = (id: MeterId) => ({
    style: solo ? (solo === id ? { inset: 0 } : { display: "none" }) : boxes[id],
    compact: (solo ? size.width : boxes[id]?.width ?? 0) < 316,
    no: "NO." + String(order.indexOf(id) + 1).padStart(2, "0"),
    onDragStart: enabled ? (e: PointerEvent) => start(e, id) : undefined,
    onEditSize: enabled && order.length > 1 ? () => { if (!drag.current) setSizing(id); } : undefined,
  });

  const boardProps = {
    ref: board,
    className: "analysis-board",
    "data-unlocked": enabled || undefined,
    style: solo ? undefined : { minWidth: minW, minHeight: minH },
    onPointerMove: (e: PointerEvent) => update(e, false),
    onPointerUp: (e: PointerEvent) => update(e, true),
    onPointerCancel: cancel,
    onLostPointerCapture: cancel,
  };

  function adjust(d: Divider, position: number | "equal") {
    const next = position === "equal" ? balance(root, d) : resize(root, d, position);
    if (next !== root) commit(next);
  }

  const overlay = <>
    {enabled && dividers.map(d => (
      <div key={d.id} role="separator" tabIndex={0} className="analysis-divider"
        data-aligned={draft?.aligned === d.id || undefined}
        data-linked={draft?.group?.some(line => line.id === d.id) || undefined}
        aria-label={d.horizontal ? "调整左右分屏" : "调整上下分屏"}
        aria-orientation={d.horizontal ? "vertical" : "horizontal"}
        aria-valuenow={d.position} aria-valuemin={d.min} aria-valuemax={d.max}
        aria-valuetext={dimensions(d)}
        title="Shift 拖动已对齐的分隔线，Alt 取消吸附，双击均分。方向键移动 8 px，Shift + 方向键微调 1 px"
        style={d.horizontal
          ? { left: d.position - 4, top: d.top, width: 9, height: d.height }
          : { left: d.left, top: d.position - 4, width: d.width, height: 9 }}
        onPointerDown={e => start(e, d)}
        onDoubleClick={() => adjust(d, "equal")}
        onKeyDown={e => {
          const keys = d.horizontal ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"];
          if (drag.current || ![...keys, "Home", "End", "Enter"].includes(e.key)) return;
          e.preventDefault();
          const step = e.shiftKey ? 1 : 8;
          if (e.key === "Home") adjust(d, d.min);
          else if (e.key === "End") adjust(d, d.max);
          else if (e.key === "Enter") adjust(d, "equal");
          else adjust(d, d.position + (keys[0] === e.key ? -step : step));
        }}
      >
        <span className="analysis-dimensions" aria-hidden="true">{dimensions(d)}</span>
      </div>
    ))}
    {drop && <div className="analysis-preview" style={drop.rect}><span>{drop.label}</span></div>}
    {enabled && sizing && boxes[sizing] && <PanelSizeDialog
      root={root} layout={layout} id={sizing} name={labels[sizing]}
      onClose={() => setSizing(null)} onApply={commit}
    />}
  </>;
  return { viewport, boardProps, panel, overlay, order };
}
