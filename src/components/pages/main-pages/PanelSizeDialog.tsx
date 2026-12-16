import { useState } from "react";
import { createPortal } from "react-dom";
import { Dialog } from "@/components/ui/dialog";
import { arrange, panelRange, sizePanel, type LayoutNode, type MeterId } from "@/lib/analysis/splitTree";

const axes = ["width", "height"] as const;
type Axis = typeof axes[number];
type Unit = "px" | "%";

export function PanelSizeDialog({ root, layout, id, name, onApply, onClose }: {
  root: LayoutNode;
  layout: ReturnType<typeof arrange>;
  id: MeterId;
  name: string;
  onApply: (root: LayoutNode) => void;
  onClose: () => void;
}) {
  const { board, boxes } = layout;
  const box = boxes[id]!;
  const [unit, setUnit] = useState<Unit>("px");
  // 只保留手动输入。未编辑的轴和暂时固定的轴跟随窗口重新测量。
  const [edits, setEdits] = useState<Partial<Record<Axis, string>>>({});
  const ranges = { width: panelRange(layout, id, "width"), height: panelRange(layout, id, "height") };
  const format = (axis: Axis, px: number, u = unit) =>
    String(u === "px" ? px : Number((px * 100 / board[axis]).toFixed(2)));
  function input(axis: Axis) {
    return ranges[axis].min === ranges[axis].max ? undefined : edits[axis];
  }
  function pixels(axis: Axis) {
    const value = input(axis);
    if (value === undefined) return box[axis];
    const n = Number(value);
    return unit === "px" ? n : Math.round(n * board[axis] / 100);
  }
  function valid(axis: Axis) {
    const n = pixels(axis);
    return Number.isInteger(n) && n >= ranges[axis].min && n <= ranges[axis].max;
  }
  function switchUnit(u: Unit) {
    if (unit === u) return;
    const convert = (axis: Axis) => input(axis) !== undefined && valid(axis)
      ? format(axis, pixels(axis), u) : undefined;
    setEdits({ width: convert("width"), height: convert("height") });
    setUnit(u);
  }
  const next = axes.every(valid) ? sizePanel(root, layout, id, pixels("width"), pixels("height")) : null;
  const preview = next ? arrange(next, board.width, board.height) : layout;
  const actual = preview.boxes[id]!;

  return createPortal(
    <Dialog open onClose={onClose} aria-label={name + "尺寸"} className="max-w-[380px] rounded-none border-ink bg-card p-4">
      <form className="space-y-4 text-xs text-ink" onSubmit={e => {
        e.preventDefault();
        if (!next || next === root) return;
        onApply(next);
        onClose();
      }}>
        <div className="flex items-center gap-1">
          <h2 className="mr-auto font-serif text-base font-black">{name} · 设置尺寸</h2>
          {(["px", "%"] as const).map(u =>
            <button key={u} type="button" aria-pressed={unit === u}
              className={unit === u ? "analysis-command primary" : "analysis-command"}
              onClick={() => switchUnit(u)}>{u === "px" ? "像素" : "占比"}</button>
          )}
        </div>
        <div className="flex items-center gap-4">
          <svg aria-hidden="true" className="h-24 w-40 bg-paper" viewBox={`0 0 ${board.width} ${board.height}`}>
            {preview.order.map(key => {
              const b = preview.boxes[key]!;
              return <rect key={key} x={b.left} y={b.top} width={b.width} height={b.height}
                className={key === id ? "fill-stamp stroke-card" : "fill-line stroke-card"}
                strokeWidth={2} vectorEffect="non-scaling-stroke" />;
            })}
          </svg>
          <div className="text-ink2">
            <p>调整后</p>
            <output className="font-tw text-sm font-bold text-stamp">{actual.width} × {actual.height} px</output>
            <p className="mt-2">分析区 {board.width} × {board.height}</p>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          {axes.map(axis => {
            const { min, max } = ranges[axis];
            const label = axis === "width" ? "宽度" : "高度";
            return <label key={axis} className="grid gap-1 font-bold">
              {label} ({unit})
              <input type="number" aria-label={label} aria-invalid={!valid(axis)} disabled={min === max}
                className="min-w-0 border border-line bg-paper px-2 py-1 font-tw text-base outline-stamp disabled:opacity-60 aria-invalid:border-stamp"
                value={input(axis) ?? format(axis, box[axis])} step={unit === "px" ? 1 : "any"} onFocus={e => e.target.select()}
                onChange={e => setEdits({ ...edits, [axis]: e.target.value })} />
              <span className={valid(axis) ? "font-normal text-ink2" : "text-stamp"}>
                {min === max ? "随布局固定" : `${format(axis, min)} – ${format(axis, max)} ${unit}`}
              </span>
            </label>;
          })}
        </div>
        <p className="text-ink2">占比按整个分析区计算。窗口变化时按分屏比例缩放。</p>
        <div className="flex justify-end gap-2">
          <button className="analysis-command" type="button" onClick={onClose}>取消</button>
          <button className="analysis-command primary" disabled={!next || next === root}>应用尺寸</button>
        </div>
      </form>
    </Dialog>, document.body
  );
}
