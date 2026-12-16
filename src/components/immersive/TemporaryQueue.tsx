import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowUpToLine, GripVertical, X } from "lucide-react";
import { useVirtualRows } from "@/hooks/useVirtualRows";
import { usePlayerStore } from "@/store/player";
import { editTemporary } from "@/store/player/plan";

const ROW = 36;
const EMPTY: never[] = [];
const hint = "拖动调整顺序，或按 ↑ ↓ 移动、Home 置顶、Delete 移除";

export function TemporaryQueue() {
  const entries = usePlayerStore((s) => s.playbackQueuePreview?.temporary) ?? EMPTY;
  const count = entries.length;
  const { scrollRef, onScroll, start, end, paddingTop, paddingBottom, scrollTo } =
    useVirtualRows(count, ROW, { overscan: 3, initialHeight: ROW * 5 });
  const heading = useRef<HTMLHeadingElement>(null);
  const [focus, setFocus] = useState<{ id: number; index: number } | null>(null);
  const [drag, setDrag] = useState<{ id: number; pointer: number; origin: number; y: number; moving: boolean } | null>(null);
  const [slot, setSlot] = useState(0);

  // 移到屏幕外时先更新虚拟窗口，等目标行挂载再聚焦。移除后优先同位置，其次前一行。
  useLayoutEffect(() => {
    const view = scrollRef.current;
    if (!focus || !view) return;
    const found = entries.findIndex((entry) => entry.entryId === focus.id);
    const index = found < 0 ? Math.min(count - 1, focus.index) : found;
    if (index < 0) {
      heading.current?.focus();
    } else {
      const top = index * ROW;
      const height = view.clientHeight || ROW;
      if (top < view.scrollTop) scrollTo(top);
      else if (top + ROW > view.scrollTop + height) scrollTo(top + ROW - height);
      const handle = view.querySelector<HTMLButtonElement>(`[data-handle="${index}"]`);
      if (!handle) return;
      handle.focus({ preventScroll: true });
    }
    setFocus(null);
  }, [focus, count, entries, scrollRef, scrollTo, start, end]);

  async function edit(action: Parameters<typeof editTemporary>[0], index: number) {
    await editTemporary(action);
    setFocus({ id: "id" in action ? action.id : -1, index });
  }

  function move(id: number, destination: number) {
    const from = entries.findIndex((entry) => entry.entryId === id);
    if (from < 0 || from === destination || from + 1 === destination) return;
    void edit({ action: "move", id, before: entries[destination]?.entryId ?? null }, from);
  }

  // 捕获在滚动容器上，越过虚拟窗口后即使源行卸载仍可继续拖动。
  useEffect(() => {
    const view = scrollRef.current;
    if (!drag?.moving || !view) return;
    let frame = 0;
    const update = () => {
      const { top, bottom } = view.getBoundingClientRect();
      const step = drag.y < top + 16 ? -7 : drag.y > bottom - 16 ? 7 : 0;
      if (step) view.scrollTop += step;
      setSlot(Math.max(0, Math.min(count, Math.round((view.scrollTop + drag.y - top) / ROW))));
      if (step) frame = requestAnimationFrame(update);
    };
    update();
    return () => cancelAnimationFrame(frame);
  }, [drag, count, scrollRef]);

  return (
    <section className="mb-4 shrink-0 border-y border-line py-2 text-xs">
      <div className="flex items-center justify-between gap-2 font-bold">
        <h3 ref={heading} tabIndex={-1} className="text-stamp" aria-live="polite">临时播放 · {count}</h3>
        {count ? <>
          <span className="text-[11px] font-normal text-ink2">拖动或按 ↑ ↓ 排序 · Home 置顶</span>
          <button className="p-1 hover:text-stamp" onClick={() => void edit({ action: "clear" }, 0)}>清空临时队列</button>
        </> : <span className="font-normal text-ink2">从曲目菜单加入</span>}
      </div>
      <div ref={scrollRef} onScroll={onScroll} className="temporary-list overflow-y-auto overscroll-contain"
        onPointerMove={(e) => {
          if (drag?.pointer !== e.pointerId) return;
          if (drag.moving || Math.abs(drag.origin - e.clientY) >= 4) {
            setDrag({ ...drag, y: e.clientY, moving: true });
          }
        }}
        onPointerUp={(e) => {
          if (drag?.pointer !== e.pointerId) return;
          const view = e.currentTarget;
          const y = view.scrollTop + e.clientY - view.getBoundingClientRect().top;
          if (drag.moving) move(drag.id, Math.max(0, Math.min(count, Math.round(y / ROW))));
          setDrag(null);
        }}
        onLostPointerCapture={() => setDrag(null)}
        onPointerCancel={() => setDrag(null)}>
        <ol style={{ paddingTop, paddingBottom }} aria-label="临时队列">
          {entries.slice(start, end).map(({ entryId, track }, offset) => {
            const index = start + offset;
            const label = `第${index + 1}项 ${track.title}`;
            const remove = () => void edit({ action: "remove", id: entryId }, index);
            return (
              <li key={entryId} aria-posinset={index + 1} aria-setsize={count}
                className="temporary-row flex items-center gap-2 hover:bg-stamp-soft focus-within:bg-stamp-soft"
                style={{ height: ROW }} data-dragging={drag?.id === entryId || undefined}
                data-drop={drag?.moving && slot === index ? "before" : drag?.moving && slot === count && index === count - 1 ? "after" : undefined}>
                <button data-handle={index} title={hint} aria-label={`调整${label}，${hint}`}
                  className="flex touch-none cursor-grab items-center gap-1 p-1 text-ink2 active:cursor-grabbing"
                  onPointerDown={(e) => {
                    if (e.button !== 0 || !e.isPrimary) return;
                    scrollRef.current?.setPointerCapture(e.pointerId);
                    setDrag({ id: entryId, pointer: e.pointerId, origin: e.clientY, y: e.clientY, moving: false });
                  }}
                  onKeyDown={(e) => {
                    if (!["ArrowUp", "ArrowDown", "Home", "Delete"].includes(e.key)) return;
                    e.preventDefault();
                    e.stopPropagation();
                    if (e.key === "Delete") remove();
                    else if (e.key === "Home") move(entryId, 0);
                    else if (e.key === "ArrowUp" && index > 0) move(entryId, index - 1);
                    else if (e.key === "ArrowDown" && index + 1 < count) move(entryId, index + 2);
                  }}>
                  <GripVertical size={15} /><span className="font-tw">{String(index + 1).padStart(2, "0")}</span>
                </button>
                <span className="min-w-0 flex-1 truncate">{track.title} <span className="text-ink2">· {track.artist}</span></span>
                <button disabled={!index} className="p-1 disabled:opacity-25" aria-label={`将${label}移到队首`}
                  title="移到队首" onClick={() => move(entryId, 0)}><ArrowUpToLine size={15} /></button>
                <button className="p-1" aria-label={`移除${label}`} title="移除" onClick={remove}><X size={15} /></button>
              </li>
            );
          })}
        </ol>
      </div>
    </section>
  );
}
