import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Home, Pause, Play, SkipBack, SkipForward, X } from "lucide-react";
import { KaraokeLine } from "@/components/lyrics/KaraokeLine";
import { TypewriterText } from "@/components/ui/TypewriterText";
import {
  activeVisibleRange,
  hasWordTiming,
  isInIntermission,
  lyricsPositionMs,
  resolveVisibleGroups,
} from "@/lib/lyrics/activeLine";
import { isUnsyncedLyrics, lyricLines } from "@/lib/lyrics/document";
import {
  coverSrc,
  emitToMain,
  FRONTEND_EVENT,
  invoke,
  listen,
} from "@/lib/tauri";
import { cn } from "@/lib/utils";
import type { LyricDocument } from "@/types/track";

/** 本窗口 label,窗口事件(tauri://move)据此收窄,免收主窗口的同名事件。 */
const WINDOW_LABEL = "taskbar-lyrics";
/** v0.5.4 遗留:曾把拖拽位置以物理像素存在这里,现已迁到主窗口 store。 */
const LEGACY_POSITION_KEY = "seraph-taskbar-bar-x";
/** ✕ 按钮 → 主窗口关闭开关(设置持久化在主窗口 store,单一事实来源)。 */
const CLOSE_EVENT = "seraph://taskbar-lyrics-close";
/** 拖拽结束 → 把反解出的位置比例回传主窗口落进设置(设置页滑块随之同步)。 */
const POSITION_EVENT = "seraph://taskbar-lyrics-position";
/** 后端写完歌词缓存的广播,payload 为 trackId。 */
const LYRICS_UPDATED_EVENT = "seraph://track-lyrics-updated";
/** 后端排除规则变更广播（无 payload），条重拉当前曲目取新的 hidden 标记。 */
const LYRICS_RULES_UPDATED_EVENT = "seraph://lyrics-rules-updated";

interface PlaybackSnapshot {
  trackId: string | null;
  playing: boolean;
  seconds: number;
  total: number;
  /** 任务栏是否深色主题（据此选墨签/纸签配色） */
  darkTaskbar: boolean;
}

/** 歌词条专用元数据，不包含任何本地路径。 */
interface BarTrack {
  id: string;
  title: string;
  artist: string;
  cover: string;
  duration: number;
  lyrics: LyricDocument;
}

interface PlayerEventPayload {
  type: string;
  track_id?: string;
  seconds?: number;
  total?: number;
  /** 引擎输出延迟（秒）：歌词定位用 seconds − output_latency */
  output_latency?: number;
}

/**
 * REL-07：歌词条 IPC 失败此前一律 `.catch(() => undefined)` 吞掉，表现为「点了没反应」
 * 且无从定位（v0.5.7 白名单事故即如此）。改为写警告——入口安装的诊断转发会把它送进
 * 后端 seraph.log。单行条没有提示区，界面上仍不弹窗。
 */
function logBarFailure(action: string) {
  return (error: unknown) => {
    console.warn(`歌词条操作失败：${action}`, error);
  };
}

/**
 * 一次性迁移 v0.5.4 的像素位置:把旧值喂给后端反解成比例回传主窗口,
 * 随即删掉 key。此后位置的单一事实来源只有主窗口 store。
 */
function takeLegacyStoredX(): number | null {
  const raw = window.localStorage.getItem(LEGACY_POSITION_KEY);
  if (raw === null) return null;
  window.localStorage.removeItem(LEGACY_POSITION_KEY);
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

export function TaskbarLyricsBar() {
  const [trackId, setTrackId] = useState<string | null>(null);
  const [loadedTrack, setTrack] = useState<BarTrack | null>(null);
  // 新曲目元数据尚在读取时，立即停止展示上一首的封面和歌词。
  const track = loadedTrack?.id === trackId ? loadedTrack : null;
  const [playing, setPlaying] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [total, setTotal] = useState(0);
  // 引擎输出延迟（Progress 事件携带），歌词定位按可听位置回拨
  const [outputLatency, setOutputLatency] = useState(0);
  const [hovered, setHovered] = useState(false);
  // 墨签配色：深色任务栏 → 墨底纸字（快照初始化 + 主题切换事件热更新）
  const [dark, setDark] = useState(false);
  const trackIdRef = useRef<string | null>(null);
  trackIdRef.current = trackId;
  const receivedSnapshotFieldsRef = useRef({ track: false, progress: false, playing: false });
  /** 曲目元数据重拉的触发计数:歌词导入后 trackId 不变也要重拉 */
  const [trackRevision, setTrackRevision] = useState(0);
  const moveDebounceRef = useRef<number | null>(null);
  /** 最近一次上报的窗口左上角,用来吃掉后端吸附回写触发的 move 回声 */
  const lastReportedRef = useRef<string | null>(null);

  // 启动:迁移遗留位置 → 拉取播放快照(位置本身由主窗口在建窗前同步给后端)
  useEffect(() => {
    let cancelled = false;

    // 只传 x:旧值本就只有横向语义,竖排任务栏下后端取不到纵向坐标会退回
    // 默认落点,正是想要的结果。
    const legacyX = takeLegacyStoredX();
    if (legacyX !== null) {
      void invoke<number>("position_taskbar_bar", { x: legacyX })
        .then((ratio) => void emitToMain(POSITION_EVENT, ratio))
        .catch(logBarFailure("迁移旧位置"));
    }

    void invoke<PlaybackSnapshot>("get_playback_snapshot")
      .then((snapshot) => {
        if (cancelled || !snapshot) return;
        setDark(snapshot.darkTaskbar === true);
        // 只补齐实时事件尚未提供的字段。切歌后拒绝旧快照，但暂停事件
        // 本身没有曲目/进度，仍需快照补齐这两项，不能整份丢弃。
        const received = receivedSnapshotFieldsRef.current;
        if (!received.track) {
          trackIdRef.current = snapshot.trackId;
          setTrackId(snapshot.trackId);
        }
        if (trackIdRef.current !== snapshot.trackId) return;
        if (!received.playing) setPlaying(snapshot.playing);
        if (!received.progress) {
          setSeconds(snapshot.seconds);
          setTotal(snapshot.total);
        }
      })
      .catch(logBarFailure("读取播放快照"));

    return () => {
      cancelled = true;
    };
  }, []);

  // 播放事件流(后端 app.emit 广播到所有窗口)
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;

    void listen<PlayerEventPayload>(FRONTEND_EVENT, (event) => {
      if (disposed) return;
      switch (event.type) {
        case "playback_started":
          receivedSnapshotFieldsRef.current = { track: true, progress: true, playing: true };
          trackIdRef.current = event.track_id ?? null;
          setTrackId(event.track_id ?? null);
          setPlaying(true);
          setSeconds(0);
          setTotal(0);
          break;
        case "track_changed":
          receivedSnapshotFieldsRef.current.track = true;
          receivedSnapshotFieldsRef.current.progress = true;
          trackIdRef.current = event.track_id ?? null;
          setTrackId(event.track_id ?? null);
          setSeconds(0);
          setTotal(0);
          break;
        case "playback_resumed":
          receivedSnapshotFieldsRef.current.playing = true;
          setPlaying(true);
          break;
        case "playback_paused":
          receivedSnapshotFieldsRef.current.playing = true;
          setPlaying(false);
          break;
        case "playback_stopped":
          receivedSnapshotFieldsRef.current.playing = true;
          receivedSnapshotFieldsRef.current.progress = true;
          setPlaying(false);
          setSeconds(0);
          break;
        case "progress":
          if (event.track_id && trackIdRef.current && event.track_id !== trackIdRef.current) break;
          receivedSnapshotFieldsRef.current.progress = true;
          setSeconds(event.seconds ?? 0);
          setTotal(event.total ?? 0);
          if (typeof event.output_latency === "number" && Number.isFinite(event.output_latency)) {
            setOutputLatency(Math.max(0, event.output_latency));
          }
          // 窗口刚创建、尚无当前曲目时按 Progress 初始化；已切歌则拒绝旧进度。
          if (event.track_id && !trackIdRef.current) {
            receivedSnapshotFieldsRef.current.track = true;
            trackIdRef.current = event.track_id;
            setTrackId(event.track_id);
          }
          break;
        default:
          break;
      }
    })
      .then((fn) => {
        if (disposed) {
          fn();
          return;
        }
        unlisten = fn;
      })
      .catch(logBarFailure("监听播放事件"));

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // 任务栏主题切换事件（thumbbar 的 WM_SETTINGCHANGE 侦测后广播）
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;

    void listen<boolean>("seraph://taskbar-theme", (isDark) => {
      if (!disposed) setDark(isDark === true);
    })
      .then((fn) => {
        if (disposed) {
          fn();
          return;
        }
        unlisten = fn;
      })
      .catch(logBarFailure("监听任务栏主题"));

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // 曲目元数据(标题/封面/歌词)按 trackId 拉取;trackRevision 让「同一首歌
  // 刚导入歌词」也能重拉——否则原本没歌词的曲目要切歌回来才看得到新歌词。
  useEffect(() => {
    if (!trackId) {
      setTrack(null);
      return;
    }
    let cancelled = false;
    void invoke<BarTrack | null>("get_taskbar_track_info", { trackId })
      .then((info) => {
        if (!cancelled) setTrack(info ?? null);
      })
      .catch((error: unknown) => {
        // FE2-04：歌词条里最后一处不记录的失败——表现为一直空白而日志没有线索。
        logBarFailure("读取曲目信息")(error);
        if (!cancelled) setTrack(null);
      });
    return () => {
      cancelled = true;
    };
  }, [trackId, trackRevision]);

  // 歌词写盘广播(本地导入 / 在线歌词都会发):命中当前曲目就重拉元数据
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;

    void listen<string>(LYRICS_UPDATED_EVENT, (updatedTrackId) => {
      if (disposed) return;
      if (updatedTrackId && updatedTrackId !== trackIdRef.current) return;
      setTrackRevision((value) => value + 1);
    })
      .then((fn) => {
        if (disposed) {
          fn();
          return;
        }
        unlisten = fn;
      })
      .catch(logBarFailure("监听歌词更新"));

    const updates = listen<string[]>("seraph://library-updated", ids => {
      if (!disposed && trackIdRef.current && ids.includes(trackIdRef.current)) {
        setTrackRevision(value => value + 1);
      }
    }).catch(logBarFailure("监听曲库更新"));

    // 排除规则改了 → hidden 标记变化，重拉当前曲目（规则匹配在后端，条自己不算）
    let unlistenRules: (() => void) | undefined;
    void listen<unknown>(LYRICS_RULES_UPDATED_EVENT, () => {
      if (disposed) return;
      setTrackRevision((value) => value + 1);
    })
      .then((fn) => {
        if (disposed) {
          fn();
          return;
        }
        unlistenRules = fn;
      })
      .catch(logBarFailure("监听排除规则"));

    return () => {
      disposed = true;
      unlisten?.();
      unlistenRules?.();
      void updates.then(stop => stop?.());
    };
  }, []);

  // 拖拽结束(移动事件去抖)→ 后端钳制吸附并反解成比例 → 回传主窗口落设置。
  //
  // ⚠️ 必须把监听收窄到本窗口:Tauri v2 的全局 listen 目标是 Any,会连
  // **主窗口**的 tauri://move 一起收(主窗口显示/移动给出屏幕中部坐标、
  // 最小化给出 -32000),歌词条会把那当成自己的位置跳过去。
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;

    void listen<{ x: number; y: number }>(
      "tauri://move",
      (position) => {
        if (disposed) return;
        if (moveDebounceRef.current !== null) {
          window.clearTimeout(moveDebounceRef.current);
        }
        moveDebounceRef.current = window.setTimeout(() => {
          moveDebounceRef.current = null;
          const x = Math.round(position.x);
          const y = Math.round(position.y);
          // 后端吸附回写会再发一次 move,坐标没变就别绕第二圈
          const key = `${x},${y}`;
          if (key === lastReportedRef.current) return;
          lastReportedRef.current = key;
          void invoke<number>("position_taskbar_bar", { x, y })
            .then((ratio) => emitToMain(POSITION_EVENT, ratio))
            .catch(logBarFailure("上报拖拽位置"));
        }, 400);
      },
      WINDOW_LABEL
    )
      .then((fn) => {
        if (disposed) {
          fn();
          return;
        }
        unlisten = fn;
      })
      .catch(logBarFailure("监听窗口移动"));

    return () => {
      disposed = true;
      if (moveDebounceRef.current !== null) {
        window.clearTimeout(moveDebounceRef.current);
      }
      unlisten?.();
    };
  }, []);

  // 排除规则由后端打 hidden 标记：全量分组定位、可见分组渲染，隐藏句区间不并入上一句
  const resolvedGroups = useMemo(
    () => resolveVisibleGroups(lyricLines(track)),
    [track]
  );
  const lyricGroups = resolvedGroups.visible;
  // 歌词定位按可听位置（毫秒；进度条 / seek 仍用原始 seconds）。
  // 单行条只展示主句（仍在唱的句子里最早开始的那句），对唱重叠时不切到后开始的句子。
  const lyricsMs = lyricsPositionMs(seconds, outputLatency);
  // 纯文本歌词只有合成的假时间轴：单行条不按它推进，显示专用文案（BUG-03）
  const unsynced = isUnsyncedLyrics(track);
  const activeIdx = useMemo(
    () => (unsynced ? -1 : activeVisibleRange(resolvedGroups, lyricsMs).primary),
    [unsynced, resolvedGroups, lyricsMs]
  );
  // 原始歌词非空但全部被排除规则隐藏
  const allHiddenByRules = lyricLines(track).length > 0 && lyricGroups.length === 0;
  const activeLineEntry =
    activeIdx >= 0 ? lyricGroups[activeIdx]?.lines[0] : undefined;
  const activeLine = activeLineEntry?.text ?? "";
  const activeHasWords = hasWordTiming(activeLineEntry);
  // 逐字来源带行结束时间：一句唱完且距下一句尚远时，当前句淡出（间奏）
  const intermission = isInIntermission(resolvedGroups, activeIdx, lyricsMs);

  const effectiveTotal = total > 0 ? total : (track?.duration ?? 0);
  const progressRatio =
    effectiveTotal > 0 ? Math.min(1, seconds / effectiveTotal) : 0;
  const cover = coverSrc(track?.cover);

  const handleSeek = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      event.stopPropagation();
      if (effectiveTotal <= 0) return;
      const rect = event.currentTarget.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.min(
        1,
        Math.max(0, (event.clientX - rect.left) / rect.width)
      );
      void invoke("seek", { seconds: ratio * effectiveTotal }).catch(
        logBarFailure("拖动进度")
      );
    },
    [effectiveTotal]
  );

  const controlButton = cn(
    "flex h-[22px] w-[22px] shrink-0 items-center justify-center border-[1.5px] transition-colors",
    dark
      ? "border-paper2 bg-ink text-paper hover:bg-paper hover:text-ink"
      : "border-ink bg-card text-ink hover:bg-ink hover:text-paper"
  );

  return (
    <div
      data-tauri-drag-region
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      title={
        track
          ? `${track.title}${track.artist ? ` · ${track.artist}` : ""}`
          : undefined
      }
      className={cn(
        "relative flex h-full w-full items-stretch overflow-hidden border-[1.5px]",
        dark ? "border-paper2/70 bg-ink" : "border-ink bg-card"
      )}
    >
      {/* 左缘印章红竖条:纸签的"档案标签"识别符 */}
      <div className="w-[3px] shrink-0 bg-stamp" />

      {/* 封面:播放中缓速旋转 */}
      <div
        data-tauri-drag-region
        className="flex shrink-0 items-center px-1.5"
      >
        <div
          className={cn(
            "h-[24px] w-[24px] overflow-hidden rounded-full border-[1.5px] bg-paper2",
            dark ? "border-paper2/70" : "border-ink",
            playing && "animate-spin-slow"
          )}
        >
          {cover ? (
            <img
              src={cover}
              alt=""
              draggable={false}
              className="h-full w-full object-cover"
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center">
              <div className="h-[6px] w-[6px] rounded-full border-[1.5px] border-ink" />
            </div>
          )}
        </div>
      </div>

      {/* 歌词单行(实测反馈:不常驻曲名/歌手,信息密度让位可读性) */}
      <div
        data-tauri-drag-region
        className="flex min-w-0 flex-1 items-center pr-1.5"
      >
        <div
          data-tauri-drag-region
          data-intermission={intermission ? "true" : undefined}
          className={cn(
            "w-full truncate font-serif text-[15px] font-semibold leading-tight transition-opacity duration-500",
            dark ? "text-paper" : "text-ink",
            intermission && "opacity-50"
          )}
        >
          {activeLine ? (
            activeHasWords && activeLineEntry ? (
              <KaraokeLine
                words={activeLineEntry.words}
                currentMs={lyricsMs}
                playing={playing}
                lineEndMs={activeLineEntry.endMs}
                sungColor={dark ? "#f5f1e8" : "#2b2722"}
                unsungColor={dark ? "rgba(245, 241, 232, 0.4)" : "rgba(43, 39, 34, 0.35)"}
              />
            ) : (
              <TypewriterText key={trackId} text={activeLine} />
            )
          ) : (
            <span className="font-tw text-[10px] font-medium text-ink3">
              {track
                ? allHiddenByRules
                  ? "— 歌词已被排除规则隐藏 —"
                  : unsynced
                    ? "— 未同步歌词 —"
                    : "— 暂无歌词稿 —"
                : "— 未在播放 —"}
            </span>
          )}
        </div>
      </div>

      {/* 悬停控制排:覆盖右侧,不改变窗口尺寸 */}
      {hovered && (
        <div
          className={cn(
            "absolute inset-y-0 right-0 flex items-center gap-1 border-l-[1.5px] pl-1.5 pr-1",
            dark ? "border-paper2/40 bg-ink" : "border-line bg-card"
          )}
        >
          <button
            type="button"
            className={controlButton}
            title="上一首"
            aria-label="上一首"
            onClick={() => void invoke("prev_track").catch(logBarFailure("上一首"))}
          >
            <SkipBack className="h-3 w-3" />
          </button>
          <button
            type="button"
            className={controlButton}
            title={playing ? "暂停" : "播放"}
            aria-label={playing ? "暂停" : "播放"}
            onClick={() => void invoke("toggle_play").catch(logBarFailure("播放 / 暂停"))}
          >
            {playing ? (
              <Pause className="h-3 w-3" />
            ) : (
              <Play className="h-3 w-3" />
            )}
          </button>
          <button
            type="button"
            className={controlButton}
            title="下一首"
            aria-label="下一首"
            onClick={() => void invoke("next_track").catch(logBarFailure("下一首"))}
          >
            <SkipForward className="h-3 w-3" />
          </button>
          <button
            type="button"
            className={controlButton}
            title="打开主窗口"
            aria-label="打开主窗口"
            onClick={() =>
              void invoke("focus_main_window").catch(logBarFailure("唤起主窗口"))
            }
          >
            <Home className="h-3 w-3" />
          </button>
          <button
            type="button"
            className={cn(
              controlButton,
              "hover:border-stamp hover:bg-stamp hover:text-paper"
            )}
            title="关闭歌词条"
            aria-label="关闭歌词条"
            onClick={() => void emitToMain(CLOSE_EVENT).catch(logBarFailure("关闭歌词条"))}
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {/* 底边进度线:悬停可点击定位 */}
      <div
        className={cn(
          "absolute inset-x-0 bottom-0 h-[2px]",
          dark ? "bg-paper2/25" : "bg-line/70",
          effectiveTotal > 0 && "cursor-pointer"
        )}
        onClick={handleSeek}
      >
        <div
          className="h-full bg-stamp transition-[width] duration-500 ease-linear"
          style={{ width: `${progressRatio * 100}%` }}
        />
      </div>
    </div>
  );
}
