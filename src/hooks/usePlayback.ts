import { checkpoint, finishListen, openHistory, pauseListen, setBuffering, startListen } from "@/store/listening";
import { useBrowserPlaybackClock } from "./useBrowserPlaybackClock";
import { useCallback, useEffect } from "react";
import { invoke, isTauriRuntime, listen } from "@/lib/tauri";
import { emptyLyricDocument } from "@/lib/lyrics/document";
import { trackIndexById } from "@/lib/trackIndex";
import { parseOutputFormatEvent, parseOutputStats } from "@/lib/outputChain";
import type { Track } from "@/types/track";
import { usePlayerStore } from "@/store/player";
import { usePlayerEvents } from "@/hooks/usePlayerEvents";
import { bumpPlayEpoch, preparingTrackId } from "@/store/player/playEpoch";
import { resetNextIndexCache, seekGuard, withRecentTrack } from "@/store/player/playbackActions";
import { acceptPreview, syncPlaybackQueue } from "@/store/player/queueSync";
import type { PlaybackQueuePreview } from "@/store/player/types";
import { cacheTrackLyrics } from "@/store/player/lyricsCache";

/** device_lost 之后多久内的 "device lost: …" 通用错误视为同一次故障。 */
const DEVICE_LOST_ERROR_WINDOW_MS = 2000;
let deviceLostAt = 0;
/** 独占 → 共享的自动退回是否已经提示过（见 output_format 事件处理）。 */
let exclusiveFallbackNotified = false;

/** 仅供测试：重置「已提示过退回」标记。 */
export function resetExclusiveFallbackNoticeForTest() {
  exclusiveFallbackNotified = false;
}

/**
 * 播放事件桥：把后端 `seraph://event`（进度、切歌、设备丢失、输出格式、错误…）落到 store，
 * 按需补当前曲目的歌词，并在队列相关状态变化时同步后端播放队列。
 * 浏览器 stub 模式（非 Tauri）下另有一个每秒推进进度的定时器，仅供脱离后端调试界面。
 */
export function usePlayback() {
  useEffect(() => {
    openHistory();
    const timer = window.setInterval(checkpoint, 1000);
    window.addEventListener("pagehide", checkpoint);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("pagehide", checkpoint);
    };
  }, []);
  const tick = usePlayerStore((s) => s.tick);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const playlist = usePlayerStore((s) => s.playlist);
  const currentTrackIndex = usePlayerStore((s) => s.currentTrackIndex);
  const recentTrackIds = usePlayerStore((s) => s.recentTrackIds);
  const shuffleMode = usePlayerStore((s) => s.shuffleMode);
  const loopMode = usePlayerStore((s) => s.loopMode);
  const systemResume = usePlayerStore((s) => s.systemResume);
  const playScope = usePlayerStore((s) => s.playScope);
  const currentTrack = usePlayerStore((s) => s.currentTrack());

  useEffect(() => {
    if (!isTauriRuntime() || !currentTrack || currentTrack.lyricsLoaded !== false) return;
    let disposed = false;
    void invoke<Track | null>("get_track_info", { trackId: currentTrack.id }).then((details) => {
      if (disposed || !details || details.id !== currentTrack.id ||
          usePlayerStore.getState().currentTrack() !== currentTrack) return;
      usePlayerStore.setState((state) => {
        // 同一曲目也可能已替换歌词；只合并本次请求看到的不可变记录。
        const summary = state.playlist[state.currentTrackIndex]!;
        return { lyricsCache: cacheTrackLyrics(state.lyricsCache, summary, details.lyrics ?? emptyLyricDocument()) };
      });
      // 曲库里没歌词 → 到用户的本地歌词目录按「艺术家 - 曲名」找一次（v0.6.0）
      if ((details.lyrics?.lines.length ?? 0) === 0) {
        const state = usePlayerStore.getState();
        const loaded = state.currentTrack();
        if (state.lyricsFolder && loaded?.id === currentTrack.id) {
          void state.findLocalLyricsForTrack(loaded);
        }
      }
    }).catch((error) => { if (!disposed) console.warn("读取当前曲目歌词失败", error); });
    return () => { disposed = true; };
  }, [currentTrack]);

  // 排除规则改了（Rust 侧重算 hidden 标记）→ 把当前曲目歌词标为未加载，走上面的重拉
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<unknown>("seraph://lyrics-rules-updated", () => {
      if (disposed) return;
      usePlayerStore.setState((state) => {
        const track = state.playlist[state.currentTrackIndex];
        const lyricsCache = new Map<Track, Track>();
        if (track) lyricsCache.set(track, { ...track, lyricsLoaded: false });
        return { lyricsCache };
      });
    }).then((fn) => { if (disposed) fn(); else unlisten = fn; }).catch(() => undefined);
    return () => { disposed = true; unlisten?.(); };
  }, []);
  const handleBackendEvent = useCallback((event: { type: string; [key: string]: unknown }) => {
    if (event.type === "playback_plan_changed") {
      if (typeof event.message === "string") usePlayerStore.getState().showNotification(event.message);
      void invoke<PlaybackQueuePreview>("get_playback_plan")
        .then((plan) => acceptPreview(usePlayerStore.getState, usePlayerStore.setState, plan))
        .catch((err) => console.warn("读取播放队列失败", err));
      return;
    }
    if (event.type === "progress") {
      // 审2-R12：NaN/Infinity 的进度事件直接丢弃，避免污染 currentTime 后 UI 显示 "NaN:NaN"
      if (typeof event.seconds === "number" && !Number.isFinite(event.seconds)) {
        return;
      }
      const seconds = typeof event.seconds === "number" ? event.seconds : 0;
      // 发现7：seek 后的抑制窗口内，忽略仍携带旧位置的在途 Progress 事件，避免进度条回跳
      if (Date.now() < seekGuard.until && Math.abs(seconds - seekGuard.target) > 1.5) {
        return;
      }
      usePlayerStore.setState((state) => {
        const track = state.playlist[state.currentTrackIndex];
        const eventTrackId =
          typeof event.track_id === "string"
            ? event.track_id
            : typeof event.trackId === "string"
              ? event.trackId
              : undefined;
        // 切歌后的旧 Progress 必须丢弃，不能把新曲目的进度和歌词重置到开头。
        if (eventTrackId && track?.id && eventTrackId !== track.id) {
          return {};
        }
        // M-7：仅在已知时长(>0)时才钳制，否则透传后端进度，
        // 避免 duration 探测失败(=0)的曲目进度永远停在 0:00。
        const duration = track?.duration;
        const clamped =
          duration && duration > 0 ? Math.min(seconds, duration) : seconds;
        // 输出延迟随每次进度事件刷新（旧载荷没有该字段时保持上一次的值）
        const rawLatency = event.output_latency ?? event.outputLatency;
        const outputLatency =
          typeof rawLatency === "number" && Number.isFinite(rawLatency)
            ? Math.max(0, rawLatency)
            : state.outputLatency;
        const stats = eventTrackId && state.outputFormat?.trackId === eventTrackId
          ? parseOutputStats(event.output_stats) : null;
        const prev = state.outputStats;
        const changed = stats && (stats.underruns !== prev?.underruns ||
          stats.missingFrames !== prev.missingFrames || stats.overPeakFrames !== prev.overPeakFrames ||
          stats.gain !== prev.gain);
        return { currentTime: Math.max(0, clamped), outputLatency, outputStats: changed ? stats : prev };
      });
      return;
    }

    if (event.type === "output_format") {
      // 建流成功后引擎报告一次实际输出格式；右侧卡片按曲目身份核对后显示
      const outputFormat = parseOutputFormatEvent(event);
      if (outputFormat) {
        usePlayerStore.setState({ outputFormat, outputStats: null, outputLatency: 0 });
        // AUD-04：选的是独占、实际走了共享 = 引擎因设备不支持这首歌的格式（或设备被占用）
        // 自动退回。连续多首都退回时只在第一次提示，回到独占后重新计。
        const fellBack =
          outputFormat.mode === "shared" && usePlayerStore.getState().driverKind === "wasapi";
        if (fellBack && !exclusiveFallbackNotified) {
          usePlayerStore
            .getState()
            .showNotification("独占模式不支持当前曲目的格式或设备被占用，已改用共享模式播放");
        }
        exclusiveFallbackNotified = fellBack;
      }
      return;
    }

    if (event.type === "buffering_start" || event.type === "buffering_end") {
      setBuffering(event.type === "buffering_start");
      return;
    }

    if (event.type === "playback_resumed") {
      const state = usePlayerStore.getState();
      const track = state.currentTrack();
      if (track) startListen(track, state.manualSelection, true);
      usePlayerStore.setState({ isPlaying: true, systemResume: null });
      return;
    }

    if (event.type === "track_changed" || event.type === "playback_started") {
      // 审2-R6：后端切歌后，上一次 seek 的抑制窗口随之失效，
      // 否则会误吞新曲目开头（与旧 seek 目标差距大）的 Progress 事件。
      seekGuard.until = 0;
      const trackId =
        typeof event.track_id === "string"
          ? event.track_id
          : typeof event.trackId === "string"
            ? event.trackId
            : undefined;
      const before = usePlayerStore.getState();
      const index = trackId ? trackIndexById(before.playlist).get(trackId) ?? -1 : before.currentTrackIndex;
      const track = before.playlist[index];
      if (track) {
        if (event.type === "playback_started") startListen(track, before.manualSelection);
        else finishListen();
      }
      usePlayerStore.setState((state) => {
        if (trackId && index < 0) return {}; // 已移除曲目的迟到起播事件
        // 暂停时切歌只收到 TrackChanged。真正起播（含媒体键、无缝衔接）才更新随机避重。
        const playing = event.type === "playback_started" ? {
          isPlaying: true, systemResume: null, restorePending: false,
          ...(state.restorePending ? { persistedSession: null } : {}),
          recentTrackIds: trackId ? withRecentTrack(state.recentTrackIds, trackId) : state.recentTrackIds,
        } : {};
        if (!trackId) return playing;
        // PlaybackStarted 也带曲目身份：即使遗漏 TrackChanged，歌词仍能跟随起播。
        if (event.type === "playback_started" && index === state.currentTrackIndex) {
          return playing;
        }
        resetNextIndexCache();
        return {
          ...playing,
          systemResume: null,
          currentTrackIndex: index,
          ...(state.restorePending ? { persistedSession: null } : {}),
          outputFormat: null,
          outputStats: null,
          outputLatency: 0,
          currentTime: 0,
          persistedCurrentTime: 0,
          restorePending: false,
        };
      });
      return;
    }

    if (event.type === "playback_ended") {
      const endedId = event.track_id ?? event.trackId;
      if (typeof endedId === "string") finishListen(endedId);
      // 自然结束才归零。播放状态由后续的停止或自动切歌事件决定。
      if ((event.track_id ?? event.trackId) === usePlayerStore.getState().currentTrack()?.id) {
        seekGuard.until = 0;
        usePlayerStore.setState({ currentTime: 0, outputLatency: 0, systemResume: null, persistedCurrentTime: 0 });
      }
      return;
    }

    if (event.type === "playback_paused" || event.type === "playback_stopped") {
      if (event.type === "playback_paused") pauseListen();
      else finishListen();
      if (preparingTrackId()) bumpPlayEpoch();
      usePlayerStore.setState(event.type === "playback_stopped"
        ? { isPlaying: false, outputFormat: null, outputStats: null, outputLatency: 0 }
        : { isPlaying: false });
      return;
    }

    if (event.type === "seek_failed") {
      const state = usePlayerStore.getState();
      const trackId = event.track_id ?? event.trackId;
      if (trackId !== state.currentTrack()?.id) return;
      seekGuard.until = 0;
      if (typeof event.seconds === "number" && Number.isFinite(event.seconds)) {
        usePlayerStore.setState({ currentTime: Math.max(0, event.seconds) });
      }
      state.showNotification(typeof event.message === "string" ? event.message : "无法跳转到指定位置");
      return;
    }

    if (event.type === "device_lost") {
      // REL-04（F-18）：后端在 Error 之前单独发 DeviceLost，区分「设备拔了」与「文件坏了」
      finishListen();
      deviceLostAt = Date.now();
      bumpPlayEpoch();
      const state = usePlayerStore.getState();
      usePlayerStore.setState({ isPlaying: false, outputFormat: null, outputStats: null, outputLatency: 0 });
      state.showNotification("输出设备已断开，请在设备菜单重新选择输出设备后继续播放", "error");
      // 只刷新候选：自动选择默认设备可能直接从扬声器外放，必须等待用户明确选择。
      void state.loadDevices();
      return;
    }

    if (event.type === "error") {
      const message =
        typeof event.message === "string" ? event.message : "音频播放失败";
      // 设备校验失败或成功回滚时旧会话仍在播放。致命错误另有停止事件。
      // 紧随 device_lost 的那条通用错误（"device lost: …"）不再覆盖专用提示
      if (Date.now() - deviceLostAt < DEVICE_LOST_ERROR_WINDOW_MS && message.startsWith("device lost")) {
        return;
      }
      // BE-03：播放命令失败时，命令的 reject（「播放失败：…」）和引擎的 Error 事件说的是同一件事。
      // 正在显示的错误已经包含这条消息就不再弹一次。
      const shown = usePlayerStore.getState().notification;
      if (shown?.level === "error" && shown.text.includes(message)) return;
      usePlayerStore.getState().showNotification(message, "error");
    }
  }, []);

  usePlayerEvents(handleBackendEvent);

  useBrowserPlaybackClock(isPlaying, tick);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    void syncPlaybackQueue(usePlayerStore.getState, usePlayerStore.setState).catch((err) => {

      console.warn("Failed to sync playback queue", err);
    });
  }, [playlist, playScope, currentTrackIndex, recentTrackIds, shuffleMode, loopMode, systemResume]);
}
