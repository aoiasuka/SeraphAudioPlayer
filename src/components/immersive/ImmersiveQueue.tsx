import { useDeferredValue, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Music2, Search, X } from "lucide-react";
import { Dialog } from "@/components/ui/dialog";
import { formatSeconds } from "@/lib/format";
import { trackIndexById } from "@/lib/trackIndex";
import { usePlayerStore } from "@/store/player";
import { playbackQueueTracks } from "@/store/player/queueSync";
import "./immersive.css";
import { editTemporary } from "@/store/player/plan";
import { useVirtualRows } from "@/hooks/useVirtualRows";

const ROW_HEIGHT = 58;

export function ImmersiveQueue({ onClose }: { onClose: () => void }) {
  const temporary = usePlayerStore((s) => s.playbackQueuePreview?.temporary);
  const playlist = usePlayerStore((s) => s.playlist);
  // PLAY6-01：列出的是当前播放范围（歌单、专辑、筛选结果…），不是整个曲库
  const queue = usePlayerStore(playbackQueueTracks);
  const scopeLabel = usePlayerStore((s) => s.playScope?.label);
  const currentId = usePlayerStore((s) => s.currentTrack()?.id);
  const loadTrack = usePlayerStore((s) => s.loadTrack);
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const initialId = useRef(currentId);
  const initialPositioned = useRef(false);
  const positionedQuery = useRef<string | null>(null);
  const entries = useMemo(() => {
    const term = deferredQuery.trim().toLocaleLowerCase();
    const libraryIndex = trackIndexById(playlist);
    return queue.map((track, position) => ({ track, position, index: libraryIndex.get(track.id) ?? -1 })).filter(({ track }) => !term || `${track.title}\n${track.artist}\n${track.album}`.toLocaleLowerCase().includes(term));
  }, [playlist, queue, deferredQuery]);
  const { scrollRef: containerRef, onScroll, scrollTo, start, end, paddingTop, paddingBottom } =
    useVirtualRows(entries.length, ROW_HEIGHT, { overscan: 4, initialHeight: 348 });

  useLayoutEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    if (initialPositioned.current && positionedQuery.current === deferredQuery) return;
    positionedQuery.current = deferredQuery;
    const index = initialPositioned.current ? 0 : entries.findIndex(({ track }) => track.id === initialId.current);
    initialPositioned.current = true;
    const top = Math.max(0, index * ROW_HEIGHT - element.clientHeight / 2 + ROW_HEIGHT / 2);
    scrollTo(top);
  }, [deferredQuery, entries, containerRef, scrollTo]);

  return (
    <Dialog open onClose={onClose} className="immersive-queue-dialog max-w-[620px] max-h-[90dvh] overflow-auto">
      <div className="immersive-queue-heading"><h2>播放队列 <span>{queue !== playlist && scopeLabel ? `${scopeLabel} · ` : ""}{queue.length} RECORDS</span></h2><button className="immersive-icon" onClick={onClose} aria-label="关闭播放队列"><X size={18} /></button></div>
      <section className="mb-4 border-y border-line py-2 text-xs">
        <div className="flex items-center justify-between font-bold">
          <h3 className="text-stamp">临时播放 · {temporary?.length ?? 0}</h3>
          {temporary?.length ? <button className="p-1 hover:text-stamp" onClick={() => void editTemporary({ action: "clear" })}>清空临时队列</button>
            : <span className="font-normal text-ink2">从曲目菜单加入</span>}
        </div>
        <ol className="max-h-[20vh] overflow-y-auto">
          {temporary?.map(({ entryId, track }, index) => (
            <li className="flex items-center gap-3 py-1" key={entryId}>
              <span className="font-tw text-ink3">{String(index + 1).padStart(2, "0")}</span>
              <span className="min-w-0 flex-1 truncate">{track.title} · {track.artist}</span>
              <button className="p-1 hover:text-stamp" aria-label={`移除第${index + 1}项 ${track.title}`}
                onClick={() => void editTemporary({ action: "remove", id: entryId })}><X size={15} /></button>
            </li>
          ))}
        </ol>
      </section>
      <label className="immersive-queue-search"><Search size={15} /><input value={query} onChange={(event) => setQuery(event.currentTarget.value)} placeholder="检索曲目、艺术家或专辑" aria-label="检索播放队列" /></label>
      <div ref={containerRef} className="immersive-queue-list" onScroll={onScroll}>
        {entries.length ? (
          <div style={{ paddingTop, paddingBottom }}>
            {entries.slice(start, end).map(({ track, position, index }) => <button key={track.id} className="immersive-queue-row" aria-current={currentId === track.id ? "true" : undefined} onClick={() => { if (currentId !== track.id && index >= 0) loadTrack(index); }}>
              <span className="immersive-queue-index">{currentId === track.id ? <Music2 size={15} /> : String(position + 1).padStart(2, "0")}</span><span className="immersive-queue-title"><strong>{track.title}</strong><small>{track.artist} / {track.album}</small></span><time>{formatSeconds(track.duration)}</time>
            </button>)}
          </div>
        ) : <div className="immersive-empty">没有匹配的曲目</div>}
      </div>
    </Dialog>
  );
}
