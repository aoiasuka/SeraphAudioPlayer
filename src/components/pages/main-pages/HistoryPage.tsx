import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Pause, Play, Trash2 } from "lucide-react";
import { Dialog } from "@/components/ui/dialog";
import { useVirtualRows } from "@/hooks/useVirtualRows";
import { formatSeconds } from "@/lib/format";
import { trackIndexById } from "@/lib/trackIndex";
import { DAY } from "@/lib/smartPlaylists";
import { usePlayerStore } from "@/store/player";
import { clearHistory, setRecordingPaused, useListening, type Listen } from "@/store/listening";
import { TrackRows } from "./TrackRows";

export function localDate(time: number) {
  const date = new Date(time);
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0")].join("-");
}

export function useNow() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

export function HistoryNote({ now }: { now: number }) {
  const since = useListening(s => s.since);
  const paused = useListening(s => s.paused);
  const error = useListening(s => s.error);
  return <span className="font-tw text-[11px] text-ink2">
    {now - since < 30 * DAY && <>统计始于 {localDate(since)}</>}
    {paused && <strong className="ml-2 text-stamp">记录已暂停</strong>}
    {error && <strong role="alert" className="ml-2 text-stamp">本机历史读写失败，记录可能不完整</strong>}
  </span>;
}

function summarize(rows: Listen[], date: string) {
  const days = new Map<string, number>();
  const filtered = [];
  const ids = new Set<string>();
  let duration = 0;
  for (const row of rows) {
    const key = localDate(row.startedAt);
    days.set(key, (days.get(key) ?? 0) + row.listenedMs);
    if (date && date !== key) continue;
    filtered.push(row);
    ids.add(row.trackId);
    duration += row.listenedMs;
  }
  return { days, filtered, ids, duration };
}

const action = "stamp-btn inline-flex h-8 items-center gap-1.5 px-2.5 font-tw text-xs font-bold";

export function RecentPage() {
  const { active, finished, paused, ready } = useListening();
  const playlist = usePlayerStore(s => s.playlist);
  const [date, setDate] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [songs, setSongs] = useState(false);
  const now = useNow();
  const today = localDate(now);
  const stats = useMemo(() => summarize(finished, date), [finished, date]);
  const current = active && (!date || localDate(active.startedAt) === date) ? active : null;
  const count = stats.filtered.length + Number(!!current);
  const id = current?.trackId;
  const indices = trackIndexById(playlist);
  const tracks = useMemo(() => {
    const ids = id ? new Set([id, ...stats.ids]) : stats.ids;
    return [...ids].flatMap(key => {
      const index = indices.get(key);
      return index === undefined ? [] : [playlist[index]!];
    });
  }, [id, stats, indices, playlist]);
  const rows = useVirtualRows(count, 51, { mountKey: songs });
  const week = Array.from({ length: 7 }, (_, index) => {
    const day = new Date(now);
    day.setDate(day.getDate() - 6 + index);
    const key = localDate(day.getTime());
    return { key, ms: (stats.days.get(key) ?? 0) + (active && localDate(active.startedAt) === key ? active.listenedMs : 0) };
  });
  const peak = Math.max(1, ...week.map(day => day.ms));
  const offset = current ? 1 : 0;
  const visible = stats.filtered.slice(Math.max(0, rows.start - offset), rows.end - offset);
  if (current && !rows.start) visible.unshift(current);
  const chooseDate = (key: string) => {
    setDate(key);
    rows.scrollToTop();
  };
  const toggle = () => {
    const state = usePlayerStore.getState();
    setRecordingPaused(!paused, state.isPlaying ? state.currentTrack() : null, state.manualSelection);
  };

  return <>
    <div className="mb-3 flex flex-wrap items-center gap-2">
      <input type="date" aria-label="起播日期" max={today} value={date} onChange={e => chooseDate(e.target.value)}
        className="h-8 border border-line bg-card px-2 font-tw text-xs" />
      <button className={action} onClick={() => chooseDate("")} aria-pressed={!date}>全部日期</button>
      <button className={action + " ml-auto"} onClick={toggle}>
        {paused ? <Play size={13}/> : <Pause size={13}/>}{paused ? "恢复记录" : "暂停记录"}
      </button>
      <button disabled={!active && !finished.length} onClick={() => setConfirm(true)}
        className="inline-flex h-8 items-center gap-1 px-2 text-xs text-stamp hover:underline disabled:opacity-40">
        <Trash2 size={13}/>清空历史
      </button>
    </div>
    <div className={"mb-3 flex flex-wrap items-center gap-x-4 gap-y-2 border-y border-ink bg-card px-3 py-2 " + (songs ? "[@media(max-height:720px)]:hidden" : "")}>
      <div>
        <div className="font-tw text-[11px] text-ink2">{date || "全部日期"} · {count} 次播放 · {stats.ids.size + Number(!!id && !stats.ids.has(id))} 首</div>
        <div className="font-tw text-2xl font-bold leading-tight">{formatSeconds((stats.duration + (current?.listenedMs ?? 0)) / 1000)}
          <span className="ml-2 text-[11px] font-normal text-ink2">收听时长</span></div>
        <HistoryNote now={now}/>
      </div>
      <div className="flex min-w-[205px] flex-1 gap-1.5 [@media(max-height:680px)]:hidden" aria-label="近七天收听时长">
        {week.map(({ key, ms }) => <button key={key} title={key + " · " + formatSeconds(ms / 1000)}
          onClick={() => chooseDate(key)} aria-pressed={date === key}
          className="group flex min-w-0 flex-1 flex-col gap-1 font-tw text-[10px] text-ink2 hover:text-stamp aria-pressed:text-stamp">
          <span className="flex h-10 w-full items-end border-b border-line bg-paper">
            <span className="w-full bg-brown group-hover:bg-stamp group-aria-pressed:bg-stamp"
              style={{ height: ms ? Math.max(2, 40 * ms / peak) : 0 }}/>
          </span>
          <span className="w-full">{key === today ? "今天" : key.slice(5).replace("-", "/")}</span>
        </button>)}
      </div>
    </div>
    <div className="mb-2 flex items-center gap-4 font-tw text-xs">
      <button aria-pressed={!songs} onClick={() => setSongs(false)} className="border-b-2 border-transparent pb-1 aria-pressed:border-stamp aria-pressed:font-bold">播放记录</button>
      <button aria-pressed={songs} onClick={() => setSongs(true)} className="border-b-2 border-transparent pb-1 aria-pressed:border-stamp aria-pressed:font-bold">去重曲目</button>
      {songs ? <span className="ml-auto hidden [@media(max-height:720px)]:inline"><HistoryNote now={now}/></span> :
        <span className="ml-auto text-[11px] text-ink2">按起播时间倒序 · 实听时长</span>}
    </div>
    {songs ? <TrackRows tracks={tracks} stateKey={"tracks:recent:" + date} scopeName="听歌历史" empty="没有可播放的曲目"/> :
      <div ref={rows.scrollRef} onScroll={rows.onScroll} className="min-h-0 flex-1 overflow-y-auto border-t border-line">
        {!count && <p className="py-10 text-center text-sm text-ink2">
          {!ready ? "正在读取历史…" : date ? "这一天没有播放记录" : paused ? "恢复记录后，听过的曲目会显示在这里" : "播放过的曲目会显示在这里"}
        </p>}
        <div style={{ paddingTop: rows.paddingTop, paddingBottom: rows.paddingBottom }}>
          {visible.map(row => {
            const index = indices.get(row.trackId);
            const stamp = new Date(row.startedAt);
            return <button key={row.id} disabled={index === undefined} className="group flex h-[51px] w-full items-center gap-3 border-b border-dashed border-line px-3 text-left hover:bg-card disabled:opacity-60"
              onClick={() => index !== undefined && usePlayerStore.getState().loadTrack(index, {
                forcePlay: true, scope: { key: "history", label: "听歌历史", trackIds: tracks.map(t => t.id) },
              })}>
              <span className="w-20 shrink-0 font-tw text-[11px] text-ink2">{localDate(row.startedAt)}<br/>{stamp.toTimeString().slice(0, 8)}</span>
              <span className="min-w-0 flex-1"><strong className="block truncate font-serif text-sm">{row.title}</strong>
                <span className="block truncate font-tw text-[11px] text-ink2">{row.artist}</span></span>
              {index === undefined ? <span className="text-xs">已移出曲库</span> : <Play className="text-stamp opacity-0 group-hover:opacity-100" size={14}/>}
              <span className="font-tw text-xs font-bold">{formatSeconds(row.listenedMs / 1000)}</span>
            </button>;
          })}
        </div>
      </div>}
    {createPortal(<Dialog open={confirm} onClose={() => setConfirm(false)}>
      <h2 className="font-serif text-lg font-bold">清空全部听歌历史？</h2>
      <p className="my-4 text-sm text-ink2">所有日期的记录和统计将被删除，依赖最近播放时间的歌单会更新。此操作无法撤销。</p>
      <div className="flex justify-end gap-3">
        <button className={action} onClick={() => setConfirm(false)}>取消</button>
        <button className="bg-stamp px-3 text-xs font-bold text-white" onClick={() => { clearHistory(); setConfirm(false); }}>确认清空</button>
      </div>
    </Dialog>, document.body)}
  </>;
}
