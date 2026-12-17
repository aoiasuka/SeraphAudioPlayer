import { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, Copy, Pencil, Plus, Trash2, X } from "lucide-react";
import { Dialog } from "@/components/ui/dialog";
import { describeRule, fields, matchingTracks, presets, ruleUnit, validList, validRule,
  type Field, type Rule, type SmartPlaylist } from "@/lib/smartPlaylists";
import { useRememberedState } from "@/lib/viewMemory";
import { useListening } from "@/store/listening";
import { usePlayerStore } from "@/store/player";
import { HistoryNote, useNow } from "./HistoryPage";
import { TrackRows } from "./TrackRows";

const storageKey = "seraph-smart-playlists-v1";
const button = "stamp-btn inline-flex h-8 shrink-0 items-center justify-center gap-1.5 px-2.5 font-tw text-xs font-bold";
const input = "h-9 min-w-0 border border-line bg-paper px-2 font-tw text-xs text-ink focus:border-ink";
const primary = "inline-flex h-9 items-center justify-center gap-1.5 bg-ink px-3 font-tw text-xs font-bold text-paper hover:bg-stamp disabled:opacity-40";

function readLists(): SmartPlaylist[] | null {
  try {
    const items = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    return Array.isArray(items) && items.every(validList) ? items : null;
  } catch {
    return null;
  }
}

function newRule(field: Field): Rule {
  const op = Object.keys(fields[field].ops)[0]!;
  const value = field === "added" || field === "played" ? "30"
    : field === "bits" ? "24" : field === "rate" ? "96" : "";
  return { field, op, value };
}

function RuleRow({ rule, change, remove }: { rule: Rule; change: (rule: Rule) => void; remove?: () => void }) {
  const unit = ruleUnit(rule);
  return <div className="flex items-center gap-2">
    <select className={input + " w-28"} aria-label="规则字段" value={rule.field}
      onChange={event => change(newRule(event.target.value as Field))}>
      {Object.entries(fields).map(([key, field]) => <option key={key} value={key}>{field.label}</option>)}
    </select>
    <select className={input + " w-36"} aria-label="匹配方式" value={rule.op}
      onChange={event => change({ ...rule, op: event.target.value })}>
      {Object.entries(fields[rule.field].ops).map(([op, label]) => <option key={op} value={op}>{label}</option>)}
    </select>
    <div className="flex min-w-0 flex-1 items-center gap-2 font-tw text-xs">
      {unit !== null && <>
        <input type={unit ? "number" : "text"} step={unit === "kHz" ? "any" : 1} min={unit === "kHz" ? 0.001 : 1}
          aria-label={fields[rule.field].label + "条件值"} className={input + " flex-1"}
          placeholder={rule.field === "format" ? "FLAC" : rule.field === "folder" ? "例如 D:/Music" : "输入条件"}
          value={rule.value} onChange={event => change({ ...rule, value: event.target.value })}/>
        {unit && <span>{unit}{rule.op === "older" ? "前" : ""}</span>}
      </>}
    </div>
    <button type="button" aria-label="移除条件" className="p-2 hover:text-stamp disabled:opacity-25" disabled={!remove} onClick={remove}><X size={15}/></button>
  </div>;
}

function description(list: SmartPlaylist) {
  return list.rules.map(describeRule).join(list.mode === "all" ? " 且 " : " 或 ");
}

export default function SmartPage() {
  const tracks = usePlayerStore(s => s.playlist);
  const liked = usePlayerStore(s => s.liked);
  const latest = useListening(s => s.latest);
  const ready = useListening(s => s.ready);
  const now = useNow();
  const context = useMemo(() => ({ liked, latest, now }), [liked, latest, now]);
  const [saved, setSaved] = useState(readLists);
  const [selected, select] = useRememberedState<string | null>("smart:selected", null);
  const [draft, edit] = useState<SmartPlaylist | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");
  const lists = useMemo(() => [...presets, ...(saved ?? [])], [saved]);
  const list = lists.find(item => item.id === selected);
  const builtin = list && presets.includes(list);
  const valid = !!draft && draft.rules.every(validRule);
  const preview = useMemo(() => valid && draft ? matchingTracks(tracks, draft, context).length : 0,
    [valid, draft, tracks, context]);
  const results = useMemo(() => list ? matchingTracks(tracks, list, context) : [],
    [list, tracks, context]);
  const counts = useMemo(() => list ? [] : lists.map(item => matchingTracks(tracks, item, context).length),
    [list, lists, tracks, context]);
  const close = () => { edit(null); setDeleting(false); setError(""); };
  const commit = (items: SmartPlaylist[], next: string | null) => {
    if (!saved) return;
    try {
      localStorage.setItem(storageKey, JSON.stringify(items));
    } catch {
      setError("无法保存，请检查本机存储空间后重试。");
      return;
    }
    setSaved(items);
    select(next);
    close();
  };
  const save = () => {
    if (!saved || !draft || !validList(draft)) return;
    const item = { ...draft, name: draft.name.trim() };
    if (lists.some(other => other.id !== item.id && other.name === item.name)) {
      setError("已有同名歌单，请换个名称。");
      return;
    }
    commit(saved.some(other => other.id === item.id)
      ? saved.map(other => other.id === item.id ? item : other) : [...saved, item], item.id);
  };
  const copy = (item: SmartPlaylist) => {
    const base = item.name + " 副本";
    let name = base;
    let index = 2;
    while (lists.some(other => other.name === name)) name = base + " " + index++;
    edit({ ...item, id: crypto.randomUUID(), name });
  };

  return <>
    {!saved && <p role="alert" className="mb-2 text-xs text-stamp">无法读取自定义歌单，已停止写入以保留原数据。</p>}
    {list ? <>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <button className={button} onClick={() => select(null)}><ArrowLeft size={14}/>返回</button>
        <h2 className="min-w-0 flex-1 truncate font-serif text-lg font-bold">{list.name}</h2>
        {saved && <button className={button} onClick={() => copy(list)}><Copy size={13}/>复制调整</button>}
        {!builtin && <>
          <button className={button} onClick={() => edit(list)}><Pencil size={13}/>编辑</button>
          <button className="p-2 text-stamp" aria-label="删除智能歌单" onClick={() => setDeleting(true)}><Trash2 size={15}/></button>
        </>}
      </div>
      <div className="mb-3 flex flex-wrap gap-x-2 text-xs text-ink2">
        <span className="truncate" title={description(list)}>{description(list)}</span>{list.rules.some(r => r.field === "played") && <HistoryNote now={now}/>}
      </div>
      {!ready ? <p>正在读取播放记录…</p> :
        <TrackRows key={list.id} tracks={results} stateKey={"smart:" + list.id} scopeName={list.name} empty="当前没有符合条件的曲目"/>}
    </> : <>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <HistoryNote now={now}/>
        <button disabled={!saved} className={primary} onClick={() => edit({
          id: crypto.randomUUID(), name: "", mode: "all", rules: [newRule("liked")],
        })}><Plus size={15}/>新建智能歌单</button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto pr-1">
        {lists.map((item, index) => <div key={item.id}>
          {(index === 0 || index === presets.length) && <h2 className="mb-2 mt-1 font-tw text-[11px] font-bold tracking-widest text-ink2">
            {index ? "我的规则" : "内置规则"}</h2>}
          <div className="archive-card mb-2 flex items-center gap-2 pr-3">
            <button className="flex min-w-0 flex-1 items-center gap-3 px-4 py-3 text-left" onClick={() => select(item.id)}>
              <span className="min-w-0 flex-1">
                <strong className="block truncate font-serif text-[15px]">{item.name}</strong>
                <span className="mt-1 block truncate font-tw text-xs text-ink2" title={description(item)}>{description(item)}</span>
              </span>
              <span className="shrink-0 font-tw text-sm font-bold text-stamp">{ready ? counts[index] : "…"} 首</span>
            </button>
            {saved && <button className="flex items-center gap-1 border-l border-line py-2 pl-3 text-xs text-ink2 hover:text-stamp"
              aria-label={"复制调整 " + item.name} onClick={() => copy(item)}><Copy size={14}/>复制调整</button>}
          </div>
        </div>)}
      </div>
    </>}

    {createPortal(<><Dialog open={!!draft} onClose={close} className="max-w-2xl">
      {draft && <form className="flex max-h-[78vh] flex-col gap-4" onSubmit={e => { e.preventDefault(); save(); }}>
        <h2 className="font-serif text-lg font-bold">{saved?.some(item => item.id === draft.id) ? "编辑智能歌单" : "新建智能歌单"}</h2>
        <input aria-label="歌单名称" placeholder="歌单名称" className={input} value={draft.name}
          onChange={e => { setError(""); edit({ ...draft, name: e.target.value }); }}/>
        <div className="flex items-center justify-between border-t border-dashed border-line pt-3">
          <select className={input} aria-label="组合方式" value={draft.mode}
            onChange={e => edit({ ...draft, mode: e.target.value === "any" ? "any" : "all" })}>
            <option value="all">满足全部条件</option><option value="any">满足任一条件</option>
          </select>
          <button type="button" className={button} onClick={() => edit({ ...draft, rules: [...draft.rules, newRule("artist")] })}><Plus size={13}/>添加条件</button>
        </div>
        <div className="min-h-12 space-y-2 overflow-y-auto">
          {draft.rules.map((rule, i) => <RuleRow key={i} rule={rule}
            change={next => edit({ ...draft, rules: draft.rules.map((r, j) => j === i ? next : r) })}
            remove={draft.rules.length === 1 ? undefined : () => edit({ ...draft, rules: draft.rules.filter((_, j) => j !== i) })}/>)}
        </div>
        {draft.rules.some(r => r.field === "played") && <HistoryNote now={now}/>}
        {error && <p role="alert" className="text-xs text-stamp">{error}</p>}
        <div className="flex items-center gap-3 border-t border-ink pt-4">
          <strong role="status" className="mr-auto font-tw text-sm text-stamp">
            {!valid ? "请补全有效条件" : !ready ? "正在读取记录…" : "命中 " + preview + " 首"}
          </strong>
          <button className={button} type="button" onClick={close}>取消</button>
          <button className={primary} disabled={!ready || !validList(draft)}>保存歌单</button>
        </div>
      </form>}
    </Dialog>
    <Dialog open={deleting} onClose={close}>
      <h2 className="break-all font-serif text-lg font-bold">删除智能歌单「{list?.name}」？</h2>
      <p className="my-4 text-sm text-ink2">仅删除规则，保留曲库和当前播放队列。</p>
      {error && <p role="alert" className="text-xs text-stamp">{error}</p>}
      <div className="flex justify-end gap-2">
        <button className={button} onClick={close}>取消</button>
        <button className={primary} onClick={() => saved && commit(saved.filter(item => item.id !== selected), null)}>确认删除</button>
      </div>
    </Dialog></>, document.body)}
  </>;
}
