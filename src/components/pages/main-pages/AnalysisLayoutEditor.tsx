import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import {
  arrange, clamp, move, resize, zoneAt, type Divider, type LayoutNode, type MeterId, type Rect, type Zone,
} from "@/lib/analysis/splitTree";
import "./analysis-layout.css";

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
};
const zones = { center: "交换", left: "向左分屏", right: "向右分屏", top: "向上分屏", bottom: "向下分屏" };
function preview(box: Rect, zone: Zone) {
  const { width, height } = box;
  switch (zone) {
    case "left": return { ...box, width: width / 2 };
    case "right": return { ...box, left: box.left + width / 2, width: width / 2 };
    case "top": return { ...box, height: height / 2 };
    case "bottom": return { ...box, top: box.top + height / 2, height: height / 2 };
    default: return box;
  }
}

export function useSplitBoard(root: LayoutNode, commit: (n: LayoutNode) => void, locked: boolean, solo: MeterId | null) {
  const viewport = useRef<HTMLDivElement>(null);
  const board = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [draft, setDraft] = useState<LayoutNode | null>(null);
  const [drop, setDrop] = useState<{ rect: Rect; zone: Zone } | null>(null);
  const drag = useRef<Gesture | null>(null);
  const { order, boxes, dividers, minW, minH } = arrange(draft ?? root, size.width, size.height);
  const enabled = !locked && !solo;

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
    drag.current = { action, x: e.clientX, y: e.clientY, pointer: e.pointerId, root };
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
      const target = order.find(id => {
        const b = boxes[id]!;
        return id !== a && x >= b.left && x < b.left + b.width && y >= b.top && y < b.top + b.height;
      });
      if (target && Math.hypot(dx, dy) >= 4) {
        const box = boxes[target]!;
        const zone = zoneAt(box, x, y, a, target);
        if (finish) next = move(root, a, target, zone);
        else setDrop({ zone, rect: preview(box, zone) });
      } else setDrop(null);
    } else {
      const offset = clamp(a, a.offset + (a.horizontal ? dx : dy));
      if (offset !== a.offset) next = resize(root, a, offset);
      if (!finish) setDraft(next);
    }
    if (finish) {
      cancel();
      if (next) commit(next);
    }
  }

  const panel = (id: MeterId) => ({
    style: solo ? (solo === id ? { inset: 0 } : { display: "none" }) : boxes[id],
    compact: (solo ? size.width : boxes[id]?.width ?? 0) < 316,
    no: "NO." + String(order.indexOf(id) + 1).padStart(2, "0"),
    onDragStart: enabled ? (e: PointerEvent) => start(e, id) : undefined,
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

  const overlay = <>
    {enabled && dividers.map(d => (
      <div key={d.id} role="separator" tabIndex={0} className="analysis-divider"
        aria-label={d.horizontal ? "调整左右分屏" : "调整上下分屏"}
        aria-orientation={d.horizontal ? "vertical" : "horizontal"}
        aria-valuenow={d.offset} aria-valuemin={d.min} aria-valuemax={d.max}
        style={d.horizontal
          ? { left: d.left + d.offset - 4, top: d.top, width: 9, height: d.height }
          : { left: d.left, top: d.top + d.offset - 4, width: d.width, height: 9 }}
        onPointerDown={e => start(e, d)}
        onKeyDown={e => {
          const keys = d.horizontal ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"];
          if (!keys.includes(e.key)) return;
          e.preventDefault();
          const offset = clamp(d, d.offset + (keys[0] === e.key ? -8 : 8));
          if (offset !== d.offset) commit(resize(root, d, offset));
        }}
      />
    ))}
    {drop && <div className="analysis-preview" style={drop.rect}><span>{zones[drop.zone]}</span></div>}
  </>;
  return { viewport, boardProps, panel, overlay, order };
}
