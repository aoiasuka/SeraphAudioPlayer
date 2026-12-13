import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CloudDownload, Languages, Music2, Type } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { KaraokeLine } from "@/components/lyrics/KaraokeLine";
import { TypewriterText } from "@/components/ui/TypewriterText";
import { activeVisibleRange, hasWordTiming, isInIntermission, lyricsPositionMs, NO_ACTIVE_RANGE, resolveVisibleGroups } from "@/lib/lyrics/activeLine";
import { isUnsyncedLyrics, lyricLines } from "@/lib/lyrics/document";
import { formatSeconds } from "@/lib/format";
import { usePlayerStore } from "@/store/player";
import type { LyricWord, Track } from "@/types/track";

function useLyricGroups(track: Track) {
  // 排除规则由后端打 hidden 标记：全量分组定位、可见分组渲染，隐藏句区间不并入上一句
  const lines = lyricLines(track);
  const resolved = useMemo(() => resolveVisibleGroups(lines), [lines]);
  const groups = resolved.visible;
  // 纯文本歌词只有合成的假时间轴：静态展示，不高亮、不跟随、不 seek（BUG-03）
  const unsynced = isUnsyncedLyrics(track);
  const rangeAt = (s: { currentTime: number; outputLatency: number }) =>
    unsynced ? NO_ACTIVE_RANGE : activeVisibleRange(resolved, lyricsPositionMs(s.currentTime, s.outputLatency));
  // 只在活动句集合变化时重渲染，不把高频播放进度传播到整篇歌词。定位按可听位置（减输出延迟）。
  // 多活动区间：主句（滚动锚点）+ 仍在唱的更早句（对唱重叠 / 和声延续）；浅比较数组内容。
  const active = usePlayerStore(useShallow((s) => rangeAt(s).active));
  const activeIndex = usePlayerStore((s) => rangeAt(s).primary);
  // 逐字来源带行结束时间：一句唱完且距下一句尚远时，当前句淡出（布尔选择器，只在翻转时重渲染）
  const intermission = usePlayerStore((s) => !unsynced && isInIntermission(resolved, activeIndex, lyricsPositionMs(s.currentTime, s.outputLatency)));
  // 原始歌词非空但全部被排除规则隐藏
  const allHiddenByRules = lines.length > 0 && groups.length === 0;
  return { groups, activeIndex, active, intermission, allHiddenByRules, unsynced };
}

/**
 * 活动行的逐字高亮（L4-03）：播放位置的订阅下沉到这里。
 * 此前由 `ImmersiveLyrics` 订阅位置（约每 250 ms 变一次），逐字歌词下整篇几百个歌词按钮
 * 每秒重渲染约 4 次；现在进度事件只重渲染活动行自己。
 */
function ActiveKaraokeLine({ words, lineEndMs }: { words: LyricWord[]; lineEndMs?: number }) {
  const currentMs = usePlayerStore((s) => lyricsPositionMs(s.currentTime, s.outputLatency));
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  return (
    <KaraokeLine
      words={words}
      currentMs={currentMs}
      playing={isPlaying}
      lineEndMs={lineEndMs}
      sungColor="var(--stamp)"
      unsungColor="var(--lyric-unsung, rgba(181, 72, 42, 0.32))"
    />
  );
}

interface LyricsProps {
  track: Track;
  showTranslation: boolean;
  largeLyrics: boolean;
  compact?: boolean;
  onToggleTranslation: () => void;
  onToggleSize: () => void;
}

export function ImmersiveLyrics({ track, showTranslation, largeLyrics, compact = false, onToggleTranslation, onToggleSize }: LyricsProps) {
  const { groups, activeIndex, active, intermission, allHiddenByRules, unsynced } = useLyricGroups(track);
  const seek = usePlayerStore((s) => s.seek);
  const showRoman = usePlayerStore((s) => s.showLyricsRoman);
  const scrollRef = useRef<HTMLDivElement>(null);
  const lineRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const resumeTimer = useRef<ReturnType<typeof setTimeout>>();
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const centerPadding = viewport.height / 2;
  const [following, setFollowing] = useState(true);
  const lastContext = useRef<{ id: string; groups: typeof groups; viewport: typeof viewport }>();
  // 译文两种形态：LRC 类的相邻同时间戳行，或 TTML 的 translation 字段（制作信息块不算）
  const hasTranslation = groups.some((group) => {
    const main = group.lines[0];
    if (!main || main.role === "credit") return false;
    return group.lines.length > 1 || (main.translations?.length ?? 0) > 0;
  });
  const activeSet = useMemo(() => new Set(active), [active]);
  const hasGroups = groups.length > 0;
  useLayoutEffect(() => {
    const container = scrollRef.current;
    if (!container) return;
    const resize = () => {
      const width = container.clientWidth;
      const height = container.clientHeight;
      setViewport((previous) => previous.width === width && previous.height === height ? previous : { width, height });
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(container);
    return () => observer.disconnect();
  }, [hasGroups]);

  useLayoutEffect(() => {
    const container = scrollRef.current;
    if (!container) return;
    const changed = lastContext.current?.id !== track.id || lastContext.current?.groups !== groups;
    const resized = lastContext.current?.viewport !== viewport;
    lastContext.current = { id: track.id, groups, viewport };
    if (unsynced) {
      if (changed) container.scrollTo({ top: 0, behavior: "instant" });
      return;
    }
    if (changed) {
      clearTimeout(resumeTimer.current);
      setFollowing(true);
    } else if (!following) return;
    const line = lineRefs.current[Math.max(0, activeIndex)];
    const top = line ? Math.max(0, line.offsetTop - container.clientHeight / 2 + line.clientHeight / 2) : 0;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    container.scrollTo({ top, behavior: changed || resized || reducedMotion ? "instant" : "smooth" });
  }, [activeIndex, viewport, track.id, groups, following, showTranslation, largeLyrics, unsynced]);

  useEffect(() => () => clearTimeout(resumeTimer.current), []);

  const pauseFollowing = () => {
    setFollowing(false);
    clearTimeout(resumeTimer.current);
    resumeTimer.current = setTimeout(() => setFollowing(true), 3000);
  };
  // 未同步歌词的行时间是合成的，点击 seek 没有意义
  const canSeek = Number.isFinite(track.duration) && track.duration > 0 && !unsynced;

  return (
    <section className={`immersive-lyrics${compact ? " immersive-lyrics-compact" : ""}${largeLyrics ? " immersive-lyrics-large" : ""}`} aria-label="同步歌词">
      <header className="immersive-lyrics-heading">
        <span className="immersive-eyebrow">{unsynced ? "LYRICS / 未同步歌词" : "LYRICS / 歌词"}</span>
        <div className="immersive-lyric-tools">
          <button aria-label="在线匹配歌词" title="在线匹配歌词" onClick={() => window.dispatchEvent(new CustomEvent("seraph:open-lyrics-search"))}><CloudDownload size={14} /><span>在线匹配</span></button>
          <button aria-label="显示译文" title={showTranslation ? "隐藏译文" : "显示译文"} aria-pressed={showTranslation} disabled={!hasTranslation} onClick={onToggleTranslation}><Languages size={13} /><span>译文</span></button>
          <button aria-label="放大歌词字号" title={largeLyrics ? "恢复歌词字号" : "放大歌词字号"} aria-pressed={largeLyrics} onClick={onToggleSize}><Type size={14} /><span>字号</span></button>
        </div>
      </header>
      {groups.length ? (
        <div className="immersive-lyrics-viewport">
          <div ref={scrollRef} className="immersive-lyrics-scroll" tabIndex={0} aria-label="滚动歌词" onWheel={pauseFollowing} onPointerDown={pauseFollowing} onKeyDown={(event) => { if (["PageUp", "PageDown", "ArrowUp", "ArrowDown", "Home", "End", "Tab"].includes(event.key)) pauseFollowing(); }}>
            <div style={{ paddingBlock: centerPadding }}>
              {groups.map((group, index) => {
                const main = group.lines[0];
                const isCurrent = activeSet.has(index);
                const isPrimary = index === activeIndex;
                const isCredit = (main?.role ?? "main") === "credit";
                return (
                  <button
                    key={`${track.id}-${group.startMs}-${index}`}
                    ref={(element) => { lineRefs.current[index] = element; }}
                    className={`immersive-lyric-line${isCurrent ? " is-current" : ""}${isPrimary && intermission ? " is-intermission" : ""}${isCredit ? " is-credit" : ""}${Math.abs(index - activeIndex) > 1 && !isCurrent && !unsynced ? " is-distant" : ""}`}
                    aria-current={isCurrent ? "true" : undefined}
                    aria-label={`${formatSeconds(group.startMs / 1000)} · ${main?.text}`}
                    disabled={!canSeek || group.startMs / 1000 > track.duration}
                    onClick={() => {
                      clearTimeout(resumeTimer.current);
                      setFollowing(true);
                      seek(Math.max(0, group.startMs / 1000));
                    }}
                  >
                    {isCredit ? (
                      // 制作信息块：整组小字，不打字、不逐字
                      group.lines.map((line, lineIndex) => <span key={lineIndex} className="immersive-lyric-credit">{line.text}</span>)
                    ) : (
                      <span className="immersive-lyric-text">
                        {isCurrent ? (
                          hasWordTiming(main) ? (
                            <ActiveKaraokeLine words={main.words} lineEndMs={main.endMs} />
                          ) : (
                            <>
                              <span className="immersive-lyric-placeholder type-caret" aria-hidden="true">{main?.text}</span>
                              <span className="immersive-lyric-typing"><TypewriterText key={main?.text} text={main?.text ?? ""} /></span>
                            </>
                          )
                        ) : main?.text}
                      </span>
                    )}
                    {!isCredit && showRoman && main?.roman ? <small className="immersive-lyric-roman">{main.roman.text}</small> : null}
                    {!isCredit && showTranslation && (main?.translations ?? []).map((translation, translationIndex) => <small key={`t-${translationIndex}`}>{translation.text}</small>)}
                    {!isCredit && showTranslation && group.lines.slice(1).map((line, translationIndex) => <small key={translationIndex}>{line.text}</small>)}
                    {group.background.map((line, bgIndex) => (
                      <small key={`bg-${bgIndex}`} className="immersive-lyric-bg">
                        {isCurrent && hasWordTiming(line) ? (
                          <ActiveKaraokeLine words={line.words} lineEndMs={line.endMs} />
                        ) : line.text}
                      </small>
                    ))}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : (
        <div className="immersive-empty" role="status"><Music2 size={26} strokeWidth={1} /><p>{track.lyricsLoaded === false ? "正在读取歌词…" : allHiddenByRules ? "歌词已被排除规则全部隐藏" : "暂无歌词"}</p><small>{track.lyricsLoaded === false ? "即将与播放同步" : allHiddenByRules ? "可在设置 → 歌词设置里调整排除规则" : "此刻，听音乐。"}</small></div>
      )}
    </section>
  );
}
