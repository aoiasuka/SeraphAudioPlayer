import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FolderPlus, Folders, X } from "lucide-react";
import { Dialog } from "@/components/ui/dialog";
import { invoke, isTauriRuntime, listen, normalizeIpcError } from "@/lib/tauri";
import { usePlayerStore } from "@/store/player";

const filters = { duplicates: "疑似重复", cover: "缺封面", lyrics: "缺歌词", metadata: "缺元数据" };
const kinds = { added: "新增", moved: "移动", modified: "修改", missing: "缺失", offline: "磁盘离线", unreadable: "无法读取" };
type Filter = keyof typeof filters;
type Kind = keyof typeof kinds;
interface Config { roots: { path: string; paused: boolean }[]; automatic: boolean }
interface Item { id: string; path: string; title: string; group?: string }
interface Report { checked: number; reused: number; rows: { path: string; kind: Kind; old?: string }[] }
const button = "stamp-btn px-3 py-1.5 text-xs font-bold disabled:opacity-40";
const primary = "bg-ink text-paper px-4 py-2 font-bold hover:bg-stamp disabled:opacity-40";
const pageSize = 80;

export function LibraryManager() {
  const [open, setOpen] = useState(false);
  return <>
    <button className={button + " inline-flex items-center gap-2"} onClick={() => setOpen(true)}>
      <Folders size={14} />目录管理
    </button>
    {open && createPortal(<Manager onClose={() => setOpen(false)} />, document.body)}
  </>;
}

function Manager({ onClose }: { onClose: () => void }) {
  const [folders, setFolders] = useState<Config>({ roots: [], automatic: false });
  const [filter, setFilter] = useState<Filter | null>(null);
  const [preview, setPreview] = useState<Report | null>(null);
  const [kind, setKind] = useState<Kind | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [selected, setSelected] = useState(new Set<string>());
  const [page, setPage] = useState(0);
  const [progress, setProgress] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const job = useRef("");
  const request = useRef(0);
  const rows = useMemo(() => preview?.rows.filter(row => !kind || row.kind === kind) ?? [], [preview, kind]);
  const counts = useMemo(() => {
    const totals = new Map<Kind, number>();
    for (const row of preview?.rows ?? []) totals.set(row.kind, (totals.get(row.kind) ?? 0) + 1);
    return totals;
  }, [preview]);
  const changes = (counts.get("added") ?? 0) + (counts.get("modified") ?? 0) + (counts.get("moved") ?? 0);
  const offset = page * pageSize;
  const length = preview ? rows.length : items.length;
  const cancellable = busy === "扫描中" || busy === "补全中";
  const canFill = filter && filter !== "duplicates";
  const enabled = folders.roots.filter(r => !r.paused).length;

  function discard() {
    request.current++;
    if (job.current) void invoke("cancel_library_scan", { job: job.current }).catch(console.warn);
    job.current = "";
  }
  useEffect(() => {
    let disposed = false;
    if (isTauriRuntime()) {
      void invoke<Config>("managed_folders", { action: "list" }).then(value => {
        if (!disposed) setFolders(value);
      }).catch(e => { if (!disposed) setError(normalizeIpcError(e).message); });
    }
    return () => { disposed = true; discard(); };
  }, []);

  async function run(label: string, fn: (valid: () => boolean) => Promise<void>) {
    const ticket = ++request.current;
    const valid = () => request.current === ticket;
    setBusy(label);
    setProgress("");
    setError("");
    setMessage("");
    try {
      if (!isTauriRuntime()) throw new Error("请在桌面端管理本地音乐目录");
      await fn(valid);
    } catch (e) {
      if (valid()) {
        setError(normalizeIpcError(e).message);
        if (job.current) {
          void invoke("cancel_library_scan", { job: job.current }).catch(console.warn);
          job.current = "";
          setPreview(null);
        }
      }
    } finally {
      if (valid()) setBusy("");
    }
  }

  function configure(action: string, path?: string) {
    void run("更新目录", async valid => {
      if (action === "add") {
        const { open } = await import("@tauri-apps/plugin-dialog");
        const dir = await open({ directory: true, title: "选择音乐目录" });
        if (!dir || !valid()) return;
        path = dir;
      }
      const next = await invoke<Config>("managed_folders", { action, path });
      if (valid()) setFolders(next);
    });
  }

  async function inspect(value: Filter, valid: () => boolean) {
    const result = await invoke<Item[]>("inspect_library", { filter: value });
    if (valid()) {
      setPage(0);
      setSelected(new Set());
      setItems(result);
    }
  }
  function switchView(value: Filter | null) {
    setFilter(value);
    setItems([]);
    setPage(0);
    setSelected(new Set());
    setMessage("");
    setError("");
    if (value) void run("检查中", valid => inspect(value, valid));
  }
  function scan() {
    void run(filter ? "补全中" : "扫描中", async valid => {
      const id = crypto.randomUUID();
      job.current = id;
      const stop = await listen<[string, number, number]>("seraph://scan-progress", ([key, n, total]) => {
        if (valid() && id === key) setProgress(total ? n + " / " + total : "已发现 " + n + " 首");
      });
      try {
        if (!valid()) return;
        if (filter) {
          const changed = await invoke<number>("complete_library", {
            job: id, filter, ids: [...selected], lyricsFolder: usePlayerStore.getState().lyricsFolder,
          });
          if (!valid()) return;
          job.current = "";
          setMessage("已更新 " + changed + " 首，未找到可用内容的曲目保持原样。");
          await inspect(filter, valid);
        } else {
          const report = await invoke<Report>("preview_library_scan", { job: id });
          if (!valid()) return;
          setKind(null);
          setPage(0);
          setPreview(report);
        }
      } finally { stop(); }
    });
  }

  function confirm() {
    void run("保存中", async valid => {
      const count = await invoke<number>("apply_library_scan", { job: job.current });
      if (!valid()) return;
      job.current = "";
      setPreview(null);
      setMessage("扫描已保存，更新 " + count + " 首。缺失和离线记录均已保留。");
    });
  }

  const close = () => { if (busy !== "保存中") onClose(); };
  return <Dialog open onClose={close} className="flex h-[80vh] max-h-[740px] max-w-4xl flex-col gap-4 text-xs text-ink">
    <header className="flex items-center justify-between gap-4 border-b-2 border-ink pb-3">
      <h2 className="font-serif text-xl font-bold">{preview ? "变更预览" : "音乐目录与曲库维护"}</h2>
      <button aria-label="关闭目录管理" disabled={busy === "保存中"} onClick={close}><X size={18} /></button>
    </header>
    {!preview ? <nav className="flex flex-wrap gap-2" aria-label="曲库工具">
      {([null, ...Object.keys(filters)] as (Filter | null)[]).map(value =>
        <button key={value ?? "folders"} className={filter === value ? primary : button} disabled={!!busy}
          aria-pressed={filter === value} onClick={() => switchView(value)}>{value ? filters[value] : "受管目录"}</button>)}
    </nav> : <div className="flex flex-wrap gap-2">
      <button className={kind ? button : primary} onClick={() => { setKind(null); setPage(0); }}>全部 {preview.rows.length}</button>
      {([...counts.keys()]).map(value => <button key={value} className={kind === value ? primary : button}
        onClick={() => { setKind(value); setPage(0); }}>{kinds[value]} {counts.get(value)}</button>)}
    </div>}
    {error && <p className="text-stamp" role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}
    {preview ? <p className="text-ink2">已检查 {preview.checked} 首，跳过 {preview.reused} 首未变化文件。仅应用新增、移动和修改，保留缺失与离线记录。</p>
      : filter ? <div className="flex items-center justify-between gap-4 text-ink2">
        <p>{filter === "duplicates" ? "相同 SHA-256 指纹的文件排在一起，仅供核对，不会删除。"
          : filter === "lyrics" ? "查找同名歌词、内嵌歌词及设置中的歌词目录，保留固定歌词。"
          : filter === "cover" ? "提取内嵌封面或同目录的 cover、folder、front 图片，仅补空缺。"
          : "从标签和文件名补充曲名、艺术家、专辑、年份或音轨号，不覆盖已有值。"}</p>
        {canFill && !!items.length && <button className={button + " shrink-0"} disabled={!!busy}
          onClick={() => setSelected(new Set(selected.size === items.length ? [] : items.map(t => t.id)))}>
          {selected.size === items.length ? "取消全选" : "全选"} {items.length} 首</button>}
      </div> : <div className="flex items-center justify-between gap-3">
        <div><strong>受管目录 {enabled} / {folders.roots.length}</strong>
          <p className="mt-1 text-ink2">扫描包含子目录。暂停或移除目录会保留文件、收藏与歌单。</p></div>
        <button className={button + " inline-flex items-center gap-2"} disabled={!!busy} onClick={() => configure("add")}><FolderPlus size={15} />添加目录</button>
      </div>}
    <div className="min-h-0 flex-1 overflow-y-auto border-y border-line bg-paper" key={String(filter) + kind + page}>
      {preview ? rows.slice(offset, offset + pageSize).map((row, i) =>
        <div className="flex gap-4 border-b border-line p-3" key={i}>
          <strong className="w-16 shrink-0 text-stamp">{kinds[row.kind]}</strong>
          <div className="select-text break-all font-tw">{row.old && <div className="text-ink2">{row.old} →</div>}{row.path}</div>
        </div>) : filter ? items.slice(offset, offset + pageSize).map(item =>
        <label key={item.id} className="flex items-center gap-3 border-b border-line p-3 hover:bg-paper2">
          {canFill ? <input className="accent-stamp" type="checkbox" disabled={!!busy} checked={selected.has(item.id)} onChange={e => {
            const next = new Set(selected);
            if (e.target.checked) next.add(item.id); else next.delete(item.id);
            setSelected(next);
          }} /> : <span className="select-text font-tw font-bold text-stamp" title={item.group}>{item.group?.slice(0, 12)}</span>}
          <span className="select-text break-all"><strong>{item.title}</strong><br /><span className="font-tw text-ink2">{item.path}</span></span>
        </label>) : folders.roots.map(root =>
        <div className="flex items-center gap-3 border-b border-line p-3" key={root.path}>
          <span className="shrink-0 font-bold text-stamp">{root.paused ? "已暂停" : "已启用"}</span>
          <span className="min-w-0 flex-1 select-text break-all font-tw">{root.path}</span>
          <button className={button} disabled={!!busy} onClick={() => configure(root.paused ? "resume" : "pause", root.path)}>{root.paused ? "恢复" : "暂停"}</button>
          <button className={button} disabled={!!busy} onClick={() => configure("remove", root.path)}>移除</button>
        </div>)}
      {!busy && !error && (preview || filter ? !length : !folders.roots.length) &&
        <p className="grid h-full place-items-center text-ink2">{preview ? "没有发现变更" : filter ? "没有符合条件的曲目" : "添加音乐目录后，点击「增量扫描」核对变更。"}</p>}
    </div>
    {length > pageSize && <div className="flex items-center justify-end gap-3">
      <span>{offset + 1} – {Math.min(offset + pageSize, length)} / {length}</span>
      <button className={button} disabled={!page} onClick={() => setPage(page - 1)}>上一页</button>
      <button className={button} disabled={offset + pageSize >= length} onClick={() => setPage(page + 1)}>下一页</button>
    </div>}
    <footer className="flex items-center justify-between gap-4">
      {busy ? <>
        <strong role="status">{busy}　{progress}</strong>
        {cancellable && <button className={button} onClick={() => { discard(); setBusy(""); setMessage("已请求取消"); }}>取消任务</button>}
      </> : preview ? <>
        <button className={button} onClick={() => { discard(); setPreview(null); }}>放弃预览</button>
        <button className={primary} onClick={confirm}>{changes ? "应用变更 " + changes + " 首" : "保存扫描记录"}</button>
      </> : filter ? <>
        <span>共 {items.length} 首</span>
        {canFill && <button className={primary} disabled={!selected.size} onClick={scan}>补全所选 {selected.size} 首</button>}
      </> : <>
        <label className="flex items-center gap-2"><input type="checkbox" checked={folders.automatic} className="accent-stamp"
          onChange={e => configure(e.target.checked ? "enable" : "disable")} />自动监听并应用变更
          <span className="text-ink2">启用后自动补扫，连续变更合并处理</span></label>
        <button className={primary} disabled={!enabled} onClick={scan}>增量扫描</button>
      </>}
    </footer>
  </Dialog>;
}
