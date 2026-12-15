import { ChevronDown, Lock, LockOpen, Redo2, Trash2, Undo2 } from "lucide-react";
import { useEffect, useState } from "react";
import { arrange, type LayoutNode } from "@/lib/analysis/splitTree";
import { presets } from "@/lib/analysis/layoutProfiles";
import { useAnalysisSettingsStore } from "@/store/analysisSettings";

function Thumbnail({ root }: { root: LayoutNode }) {
  const { boxes, order, minW, minH } = arrange(root, 960, 600);
  return <svg aria-hidden="true" viewBox={`0 0 ${Math.max(960, minW)} ${Math.max(600, minH)}`} className="w-full">
    {order.map(id => {
      const box = boxes[id]!;
      return <rect key={id} x={box.left + 12} y={box.top + 12} width={box.width - 24} height={box.height - 24}
        fill="currentColor" opacity={id === "spectrum" || id === "field" ? 0.95 : 0.55} />;
    })}
  </svg>;
}

export function LayoutMenu({ open, toggle, close }: { open: boolean; toggle: () => void; close: () => void }) {
  const s = useAnalysisSettingsStore();
  const [name, setName] = useState("");
  const choices = [...presets, ...s.layouts];
  const duplicate = choices.some(p => p.name === name.trim());
  const active = choices.find(p => p.id === s.activePresetId)!;
  const select = (id: string) => { s.selectLayout(id); close(); };
  return <>
    <button type="button" aria-expanded={open} onClick={toggle}
      className="analysis-command flex max-w-[145px] items-center gap-1">
      <span className="truncate">{active.name}</span><ChevronDown size={13} />
    </button>
    {open && <div className="absolute right-0 top-8 z-40 max-h-[min(65vh,460px)] w-[352px] overflow-y-auto border border-ink bg-card p-3 text-xs shadow-md">
      <div className="mb-3 grid grid-cols-4 gap-2">
        {presets.map(p => <button type="button" key={p.id} onClick={() => select(p.id)}
          className="grid gap-1 border border-transparent p-1 text-[11px] font-bold text-ink2 hover:bg-paper2 aria-pressed:border-stamp aria-pressed:text-stamp"
          aria-pressed={active.id === p.id}>
          <Thumbnail root={p.root} />{p.name}
        </button>)}
      </div>
      {s.layouts.map(p => <div key={p.id} className="flex items-center border-t border-line">
        <button type="button" className="flex min-w-0 flex-1 items-center gap-2 py-1 hover:text-stamp aria-pressed:text-stamp"
          aria-pressed={active.id === p.id} onClick={() => select(p.id)}>
          <span className="w-10 shrink-0"><Thumbnail root={p.root} /></span><span className="truncate">{p.name}</span>
        </button>
        <button type="button" className="p-2 hover:text-stamp" aria-label={"删除" + p.name} onClick={() => s.deleteLayout(p.id)}>
          <Trash2 size={14} />
        </button>
      </div>)}
      <form className="flex gap-2 border-y border-line py-2" onSubmit={e => {
        e.preventDefault();
        if (!name.trim() || duplicate) return;
        s.saveLayout(name);
        setName("");
        close();
      }}>
        <input aria-label="布局名称" maxLength={40} value={name} onChange={e => setName(e.target.value)}
          className="min-w-0 flex-1 border border-line bg-paper px-2" placeholder="布局名称" />
        <button type="submit" className="analysis-command primary"
          title={duplicate ? "该布局名称已存在" : undefined} disabled={!name.trim() || duplicate}>保存为我的布局</button>
      </form>
      <div className="mt-2 flex gap-1">
        <button type="button" className="analysis-command flex items-center gap-1" disabled={!s.past.length} onClick={s.undo}><Undo2 size={13} />撤销</button>
        <button type="button" className="analysis-command flex items-center gap-1" disabled={!s.future.length} onClick={s.redo}><Redo2 size={13} />重做</button>
        <button type="button" className="analysis-command ml-auto" onClick={() => select("monitor")}>恢复默认布局</button>
      </div>
    </div>}
  </>;
}

export function LayoutLock() {
  const { locked, toggleLock } = useAnalysisSettingsStore();
  const title = locked ? "解锁布局" : "锁定布局";
  return <button type="button" className="analysis-command" aria-label={title} title={title} aria-pressed={locked} onClick={toggleLock}>
    {locked ? <Lock size={15} /> : <LockOpen size={15} />}
  </button>;
}

export function LayoutNotice() {
  const { warning, dismissWarning } = useAnalysisSettingsStore();
  useEffect(() => {
    if (!warning) return;
    const timer = setTimeout(dismissWarning, 6000);
    return () => clearTimeout(timer);
  }, [warning, dismissWarning]);
  return warning && <div role="status" className="absolute inset-x-3 bottom-3 z-10 mx-auto w-fit bg-ink px-4 py-2 text-xs text-paper">
    {warning}<button type="button" className="ml-3" aria-label="关闭提示" onClick={dismissWarning}>×</button>
  </div>;
}
