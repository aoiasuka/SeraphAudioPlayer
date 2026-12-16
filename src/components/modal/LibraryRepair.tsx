import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FolderSearch, X } from "lucide-react";
import { Dialog } from "@/components/ui/dialog";
import { invoke, isTauriRuntime, listen, normalizeIpcError } from "@/lib/tauri";
import { usePlayerStore } from "@/store/player";

const reasons = {
  missing: "文件缺失",
  offline: "卷离线，请连接磁盘后重试",
  denied: "无权读取，请检查权限后重试",
  unreadable: "无法读取，请检查文件后重试",
};
interface Broken {
  id: string;
  title: string;
  oldPath: string;
  issue: keyof typeof reasons;
  fingerprint: string | null;
  candidates: string[];
  ambiguous: boolean;
}
interface Report { revision: number; rows: Broken[]; skipped: number }
interface Progress { job: string; checked: number; total: number; scanned: number; matched: number }
interface Choice { path: string; fingerprint: string; manual: boolean }
const button = "stamp-btn px-3 py-2 text-xs font-bold disabled:opacity-40";
const columns = "grid grid-cols-[1fr_1.15fr_155px] gap-5 px-3 py-3";

export function LibraryRepair() {
  const [visible, setVisible] = useState(false);
  const [report, setReport] = useState<Report | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [busy, setBusy] = useState<"scan" | "saving" | "file" | null>(null);
  const [error, setError] = useState("");
  const [directory, setDirectory] = useState<string | null>(null);
  const current = useRef<string | null>(null);
  const cancel = () => {
    const job = current.current;
    current.current = null;
    if (job) void invoke("cancel_library_check", { job }).catch(console.warn);
  };
  useEffect(() => cancel, []);

  const scan = async (folder: string | null) => {
    const job = crypto.randomUUID();
    current.current = job;
    setBusy("scan");
    setProgress(null);
    setError("");
    setChoices({});
    setReport(null);
    setDirectory(folder);
    let unlisten: (() => void) | undefined;
    try {
      if (!isTauriRuntime()) throw new Error("请在桌面端检查本地曲库");
      unlisten = await listen<Progress>("seraph://repair-progress", (p) => {
        if (p.job === current.current) setProgress(p);
      });
      if (current.current !== job) return;
      const result = await invoke<Report>("check_library_files", { job, directory: folder });
      if (current.current === job) setReport(result);
    } catch (err) {
      if (current.current === job) setError(normalizeIpcError(err).message);
    } finally {
      unlisten?.();
      if (current.current === job) {
        current.current = null;
        setBusy(null);
      }
    }
  };

  const choose = (id: string, value: Choice | null) => {
    setChoices((old) => {
      const next = { ...old };
      if (value) next[id] = value;
      else delete next[id];
      return next;
    });
  };
  const locate = async (row?: Broken) => {
    setError("");
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const path = await open({ directory: !row, title: row ? `定位《${row.title}》` : "选择搜索目录" });
      if (!path) return;
      if (!row) return void scan(path);
      setBusy("file");
      const fingerprint = await invoke<string>("inspect_replacement", { path });
      choose(row.id, { path, fingerprint, manual: true });
    } catch (err) {
      setError(normalizeIpcError(err).message);
    } finally {
      if (row) setBusy(null);
    }
  };
  const rows = report?.rows ?? [];
  const unique = rows.filter((row) => !row.ambiguous && row.candidates.length === 1 && row.fingerprint);
  const changes = rows.flatMap(({ id, oldPath }) => choices[id] ? [{ id, oldPath, ...choices[id] }] : []);
  const manual = changes.filter((change) => change.manual).length;
  const save = async () => {
    setBusy("saving");
    setError("");
    try {
      await invoke("repair_library_files", { revision: report?.revision, changes });
      await usePlayerStore.getState().loadBackendLibrary(changes.map(change => change.id));
      usePlayerStore.getState().showNotification(`已修复 ${changes.length} 首曲目`);
      setVisible(false);
    } catch (err) {
      setError(normalizeIpcError(err).message);
    } finally {
      setBusy(null);
    }
  };
  const close = () => {
    if (busy === "saving" || busy === "file") return;
    cancel();
    setVisible(false);
  };
  return <>
    <button className="stamp-btn inline-flex items-center gap-2 px-3 py-1.5 text-xs font-bold"
      onClick={() => { setVisible(true); void scan(null); }}>
      <FolderSearch size={14} />检查失效文件
    </button>
    {visible && createPortal(<Dialog open onClose={close} className="flex max-h-[88vh] max-w-5xl flex-col gap-4 text-xs text-ink">
      <header className="flex items-center justify-between">
        <h2 className="font-serif text-xl font-bold">检查失效文件</h2>
        <button aria-label="关闭检查" disabled={busy === "saving" || busy === "file"} onClick={close}><X size={18} /></button>
      </header>
      {directory && <p className="truncate font-tw text-ink2" title={directory}>搜索目录　{directory}</p>}
      {busy === "scan" ? <div className="flex items-center justify-between gap-4 bg-paper p-4">
        <span role="status">{progress
          ? `已检查 ${progress.checked} / ${progress.total} 首${directory ? `　已扫描 ${progress.scanned} 个文件，匹配 ${progress.matched} 个` : ""}`
          : "正在检查本地曲目…"}</span>
        <button className={button} onClick={() => { cancel(); setBusy(null); setError("检查已取消，曲库未改动。"); }}>取消扫描</button>
      </div> : <div className="flex flex-wrap items-center gap-3">
        {report && <strong className="mr-auto">{rows.length ? `发现 ${rows.length} 首无法读取的曲目` : "所有本地曲目均可读取"}</strong>}
        {!!report?.skipped && <span className="text-stamp">{report.skipped} 项无法读取，已跳过</span>}
        <button className={button} disabled={!!busy} onClick={() => void scan(directory)}>重新检查</button>
        {rows.some((row) => row.issue === "missing" && row.fingerprint) &&
          <button className={button} disabled={!!busy} onClick={() => void locate()}>选择搜索目录</button>}
      </div>}
      {!!rows.length && <>
        <div className="min-h-0 overflow-auto border border-line">
          <div className={`${columns} sticky top-0 bg-paper2 font-bold`}><span>曲目 / 原路径</span><span>新路径</span><span>匹配依据</span></div>
          <fieldset disabled={!!busy}>
            {rows.map((row) => {
              const choice = choices[row.id];
              return <div key={row.id} className={`${columns} select-text border-t border-line leading-5 ${choice ? "bg-paper" : ""}`}>
                <div className="min-w-0">
                  <strong>{row.title}</strong>
                  <p className="break-all font-tw text-ink2">{row.oldPath}</p>
                  <p className="text-stamp">{reasons[row.issue]}</p>
                </div>
                {row.issue === "missing" ? <>
                  <div className="min-w-0 space-y-1">
                    {row.candidates.map((path) => <label className="flex cursor-pointer items-start gap-2" key={path}>
                      <input className="mt-1 accent-stamp" type="checkbox" checked={choice?.path === path && !choice.manual}
                        onChange={(e) => choose(row.id, e.target.checked ? { path, fingerprint: row.fingerprint!, manual: false } : null)} />
                      <span className="break-all font-tw">{path}</span>
                    </label>)}
                    {choice?.manual && <p className="break-all font-tw">{choice.path}</p>}
                    <button className="font-bold text-stamp underline" onClick={() => void locate(row)}>手动定位</button>
                    {choice?.manual && <button className="ml-3 underline" onClick={() => choose(row.id, null)}>撤销</button>}
                  </div>
                  <div>{choice?.manual
                    ? <strong className="text-stamp">{row.fingerprint === choice.fingerprint ? "手动定位 · SHA-256 一致" : "手动定位 · 无一致指纹，请核对内容"}</strong>
                    : row.ambiguous ? "多条原记录指纹相同，请核实占用"
                    : row.candidates.length > 1 ? `SHA-256 一致 · ${row.candidates.length} 个副本，请选一个`
                    : row.candidates.length ? "SHA-256 唯一匹配"
                    : !row.fingerprint ? "没有可靠指纹，仅可手动定位"
                    : directory ? "未找到一致指纹，可手动定位" : "待搜索完整文件指纹"}</div>
                </> : <span className="col-span-2 text-ink2">保留原记录</span>}
              </div>;
            })}
          </fieldset>
        </div>
        <footer className="flex flex-wrap items-center justify-between gap-3">
          <button className={button} disabled={!!busy || !unique.length} onClick={() => {
            const next = { ...choices };
            for (const row of unique) next[row.id] ??= { path: row.candidates[0]!, fingerprint: row.fingerprint!, manual: false };
            setChoices(next);
          }}>选择全部唯一匹配（{unique.length}）</button>
          <span className="text-ink2">{manual ? `含 ${manual} 首手动定位，请确认是原曲目` : "仅更新曲库，不移动或删除文件"}</span>
          <button disabled={!!busy || !changes.length} className="bg-stamp px-4 py-2 font-bold text-white disabled:opacity-40"
            onClick={() => void save()}>{busy === "saving" ? "正在复核并保存…" : `确认修复 ${changes.length} 首`}</button>
        </footer>
      </>}
      {error && <p role="alert" className="text-stamp">{error}</p>}
    </Dialog>, document.body)}
  </>;
}
