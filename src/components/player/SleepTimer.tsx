import { Moon, X } from "lucide-react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Dialog } from "@/components/ui/dialog";
import { normalizeIpcError } from "@/lib/tauri";
import { formatSeconds } from "@/lib/format";
import { usePlayerStore } from "@/store/player";
import { setSleepTimer } from "@/store/player/plan";

export function SleepTimer() {
  const plan = usePlayerStore((s) => s.playbackQueuePreview);
  const sleep = plan?.sleep;
  const [open, setOpen] = useState(false);
  const [minutes, setMinutes] = useState("45");
  const [now, setNow] = useState(Date.now);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (sleep?.remainingMs == null) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [sleep]);

  const remaining = sleep?.remainingMs == null ? "" :
    formatSeconds(Math.ceil(Math.max(0, sleep.remainingMs - Math.max(0, now - (plan?.receivedAt ?? now))) / 1000));
  const status = sleep?.title ? `播完《${sleep.title}》停止` : remaining;
  const submit = async (value: number | null, end = false) => {
    setSaving(true);
    setError("");
    try {
      await setSleepTimer(value, end);
      setOpen(false);
    } catch (err) {
      setError(normalizeIpcError(err).message);
    } finally {
      setSaving(false);
    }
  };

  return <>
    <button type="button" aria-label="睡眠定时" aria-haspopup="dialog" aria-expanded={open}
      title={status || "睡眠定时"} onClick={() => { setError(""); setOpen(true); }}
      className={`flex h-8 items-center gap-1 font-tw text-xs hover:text-stamp ${sleep ? "text-stamp" : "text-ink"}`}>
      <Moon size={16} />{sleep && <span className="max-w-20 truncate">{sleep.title || remaining}</span>}
    </button>
    {open && createPortal(<Dialog open onClose={() => setOpen(false)}>
      <div className="flex items-center justify-between">
        <h2 className="font-serif text-xl font-bold">睡眠定时</h2>
        <button aria-label="关闭睡眠定时面板" onClick={() => setOpen(false)}><X size={18} /></button>
      </div>
      <p className="my-3 text-xs leading-5 text-ink2">暂停期间继续计时。到时停止播放，播放器保持打开。</p>
      {sleep && <div className="mb-4 flex items-center justify-between gap-2 border-y border-line py-3 text-sm text-stamp">
        <span className="truncate" title={status}>{sleep.title ? status : `剩余 ${remaining}`}</span>
        <button className="shrink-0 underline" disabled={saving} onClick={() => void submit(null)}>取消定时</button>
      </div>}
      <fieldset className="space-y-3 text-sm" disabled={saving}>
        <div className="grid grid-cols-3 gap-3">
          {[15, 30, 60].map((n) => <button key={n} className="stamp-btn py-2" onClick={() => void submit(n)}>{n} 分钟</button>)}
        </div>
        <form className="flex items-center gap-3" onSubmit={(e) => { e.preventDefault(); void submit(Number(minutes)); }}>
          <label className="flex flex-1 items-center gap-2">自定义
            <input type="number" required min={1} max={1440} step={1} aria-label="自定义分钟数" value={minutes}
              onChange={(e) => setMinutes(e.target.value)} className="w-20 border border-line bg-paper p-2 font-tw" />分钟
          </label>
          <button className="stamp-btn px-4 py-2">开始计时</button>
        </form>
        <button className="w-full bg-ink py-2.5 text-paper" onClick={() => void submit(null, true)}>播完当前曲目停止</button>
      </fieldset>
      {error && <p role="alert" className="mt-3 text-xs text-stamp">{error}</p>}
    </Dialog>, document.body)}
  </>;
}
