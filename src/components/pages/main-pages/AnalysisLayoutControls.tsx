import { ChevronDown, Copy, Lock, LockOpen, Pencil, Redo2, Trash2, Undo2 } from "lucide-react";
import { useEffect, useState } from "react";
import { arrange, type LayoutNode } from "@/lib/analysis/splitTree";
import { presets, type NamedLayout } from "@/lib/analysis/layoutProfiles";
import { availableLayoutName, layoutModified, useAnalysisSettingsStore } from "@/store/analysisSettings";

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

function PersonalLayout({ item, select }: { item: NamedLayout; select: (id: string) => void }) {
  const s = useAnalysisSettingsStore();
  const [edit, setEdit] = useState<"rename" | "copy" | null>(null);
  const [name, setName] = useState("");
  const active = s.activePresetId === item.id;
  const valid = availableLayoutName(s.layouts, name);
  const modified = active && layoutModified(s, item);
  const icon = "shrink-0 p-1.5 hover:bg-paper2 hover:text-stamp focus-visible:outline-stamp";
  if (edit) return (
    <form className="flex gap-1 border-t border-line py-1" onSubmit={e => {
      e.preventDefault();
      if (!valid) return;
      if (edit === "rename") s.renameLayout(item.id, name);
      else s.copyLayout(item.id, name);
      setEdit(null);
    }}>
      <input autoFocus aria-label={edit === "rename" ? "新布局名称" : "副本名称"} maxLength={40}
        value={name} onChange={e => setName(e.target.value)} onFocus={e => e.target.select()}
        onKeyDown={e => {
          if (e.key === "Escape") { e.stopPropagation(); setEdit(null); }
        }}
        className="min-w-0 flex-1 border border-line bg-paper px-2 outline-stamp" />
      <button className="analysis-command primary" title={valid ? undefined : "请输入未使用的名称"}
        disabled={!valid}>{edit === "rename" ? "重命名" : "保存副本"}</button>
      <button type="button" className="analysis-command" onClick={() => setEdit(null)}>取消</button>
    </form>
  );
  return <div className="border-t border-line">
    <div className="flex items-center">
      <button type="button" className="flex min-w-0 flex-1 items-center gap-2 py-1 hover:text-stamp aria-pressed:text-stamp"
        title={item.name} aria-pressed={active} onClick={() => select(item.id)}>
        <span className="w-10 shrink-0"><Thumbnail root={item.root} /></span><span className="truncate">{item.name}</span>
      </button>
      <button type="button" className={icon} title="重命名" aria-label={"重命名" + item.name}
        onClick={() => { setName(item.name); setEdit("rename"); }}><Pencil size={14} /></button>
      <button type="button" className={icon} title="复制已保存的布局" aria-label={"复制" + item.name}
        onClick={() => {
          let i = 1, copyName;
          do {
            const suffix = i === 1 ? " 副本" : " 副本 " + i;
            copyName = item.name.slice(0, 40 - suffix.length) + suffix;
            i++;
          } while (!availableLayoutName(s.layouts, copyName));
          setName(copyName);
          setEdit("copy");
        }}><Copy size={14} /></button>
      <button type="button" className={icon} title="删除" aria-label={"删除" + item.name}
        onClick={() => s.deleteLayout(item.id)}><Trash2 size={14} /></button>
    </div>
    {modified && <div className="mb-1 flex items-center justify-between bg-paper2 px-2 py-1 text-[11px] text-ink2">
      当前调整尚未保存到此方案
      <button type="button" className="analysis-command" onClick={s.overwriteLayout}>覆盖保存</button>
    </div>}
  </div>;
}

export function LayoutMenu({ open, toggle, close }: { open: boolean; toggle: () => void; close: () => void }) {
  const s = useAnalysisSettingsStore();
  const [name, setName] = useState("");
  const choices = [...presets, ...s.layouts];
  const duplicate = !!name.trim() && !availableLayoutName(s.layouts, name);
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
      {s.layouts.map(p => <PersonalLayout key={p.id} item={p} select={select} />)}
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
        <button type="button" className="analysis-command flex items-center gap-1" title={s.locked ? undefined : "Ctrl + Z"} disabled={!s.past.length} onClick={s.undo}><Undo2 size={13} />撤销</button>
        <button type="button" className="analysis-command flex items-center gap-1" title={s.locked ? undefined : "Ctrl + Y 或 Ctrl + Shift + Z"} disabled={!s.future.length} onClick={s.redo}><Redo2 size={13} />重做</button>
        <button type="button" className="analysis-command ml-auto" onClick={() => select("monitor")}>恢复默认布局</button>
      </div>
      {!s.locked && <div className="mt-2 whitespace-normal text-[11px] leading-relaxed text-ink2">
        <p>拖标题到中央交换，靠边分屏，最外沿独占整行或整列。</p>
        <p>右键仪表设置尺寸。双击分隔线均分，Shift + 方向键微调。</p>
        <p>按住 Shift 联动拖拽已对齐的分隔线，Alt 取消吸附。</p>
      </div>}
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
