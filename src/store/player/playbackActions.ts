import { resolveNextIndex, resetNextIndexCache, tickBrowserPlayback } from "./browserPlayback";
export { resetNextIndexCache } from "./browserPlayback";
import { sendCommand, sendCommandAsync } from "./commands";
import { ensurePlayableTrack, bilibiliImportErrorMessage } from "./bilibiliActions";
import { sendPlayCommand } from "./outputActions";
import { bumpPlayEpoch, currentPlayEpoch, finishPreparing } from "./playEpoch";
import { playbackQueueTracks, syncPlaybackModes, syncPlaybackQueue } from "./queueSync";
import type { PlayerStore, PlayerStoreGet, PlayerStoreSet } from "./types";
import { isTauriRuntime, normalizeIpcError } from "@/lib/tauri";
import { trackById, trackIndexById } from "@/lib/trackIndex";
import type { Track } from "@/types/track";
import { volumeToGain } from "@/lib/volume";

// 审2-R2：代际计数迁至 ./playEpoch（避免与 outputActions 循环导入），此处重新导出保持既有导入兼容
export { bumpPlayEpoch, currentPlayEpoch } from "./playEpoch";

interface VolumeDebounceState {
  timer: number | null;
  pending: number | null;
}

const volumeDebounce: VolumeDebounceState = { timer: null, pending: null };

// 发现7：seek 后 400ms 内忽略明显偏离目标位置的旧 Progress 事件，避免进度条回跳闪烁。
export const seekGuard = { until: 0, target: 0 };

export function withRecentTrack(ids: string[], trackId: string) {
  return [trackId, ...ids.filter((id) => id !== trackId)].slice(0, 12);
}

export function playbackErrorMessage(err: unknown) {
  // 先归一化：命令 reject 的可能是字符串、Error，也可能是结构化的 { code, message }
  const message = err == null ? "" : normalizeIpcError(err).message;
  return message && message !== "[object Object]" ? `播放失败：${message}` : "播放失败";
}

function clampVolume(volume: number) {
  if (!Number.isFinite(volume)) return 0;
  return Math.max(0, Math.min(1, volume));
}

// H-2：跟踪“最近一次非零音量”。拖动音量条到 0 时会连续触发 setVolume(0.05)…(0)，
// 若用上一次 set 的采样值（≈0）作为 previousVolume，取消静音只会恢复到 1-3%。
// 用户拖动前真正的响度是最后一个非零采样，用它作为恢复基准。
let lastNonZeroVolume = 0.7;

export function rememberNonZeroVolume(volume: number) {
  if (volume > 0) lastNonZeroVolume = volume;
}

function cancelQueuedVolumeCommand() {
  if (volumeDebounce.timer !== null) {
    window.clearTimeout(volumeDebounce.timer);
    volumeDebounce.timer = null;
  }
  volumeDebounce.pending = null;
}

function sendVolumeCommandNow(volume: number) {
  cancelQueuedVolumeCommand();
  sendCommand("set_volume", { volume: volumeToGain(volume) });
}

function queueVolumeCommand(volume: number) {
  volumeDebounce.pending = volume;
  if (volumeDebounce.timer !== null) return;

  // 滑块位置 → 引擎增益（感知曲线）
  sendCommand("set_volume", { volume: volumeToGain(volume) });
  volumeDebounce.pending = null;
  volumeDebounce.timer = window.setTimeout(() => {
    volumeDebounce.timer = null;
    if (volumeDebounce.pending !== null) {
      const nextVolume = volumeDebounce.pending;
      volumeDebounce.pending = null;
      queueVolumeCommand(nextVolume);
    }
  }, 80);
}

function reportPlaybackCommandError(
  get: PlayerStoreGet,
  context: string,
  err: unknown
) {

  console.warn(context, err);
  get().showNotification(playbackErrorMessage(err), "error");
}

export function createPlaybackActions(
  set: PlayerStoreSet,
  get: PlayerStoreGet
): Pick<PlayerStore, "nextTrackPreview" | "playNextPreview" | "togglePlayback" | "nextTrack" | "prevTrack" | "loadTrack" | "seek" | "tick" | "setVolume" | "toggleMute" | "toggleShuffle" | "toggleLoop" | "toggleLike"> {
  // 按意图代次而非布尔值识别请求，避免 A→B→A 的旧回调回滚新选择。
  let shuffleRevision = 0;
  let loopRevision = 0;
  // 下载可继续写回缓存，但只有最后一次播放请求可以选曲或启动引擎。
  async function preparePlayback(track: Track, epoch: number, start: (ready: Track) => Promise<void>) {
    const current = () => epoch === currentPlayEpoch();
    let prepared = false;
    try {
      const ready = await ensurePlayableTrack(
        track,
        (updated) => set((state) => ({
          playlist: state.playlist.map((item) => item.id === track.id ? updated : item),
        })),
        (message) => { if (current()) get().showNotification(message); }
      );
      if (!current() || !trackById(get().playlist, ready.id)) return;
      prepared = true;
      await start(ready);
    } catch (err) {
      if (!current()) return;
      if (prepared) reportPlaybackCommandError(get, "Failed to start playback", err);
      else get().showNotification(bilibiliImportErrorMessage(err), "error");
    } finally {
      finishPreparing(epoch);
    }
  }

  function playSelected(track: Track, epoch: number, select?: (index: number) => void, announce = false) {
    const previousId = get().currentTrack()?.id;
    void preparePlayback(track, epoch, async (ready) => {
      if (get().currentTrack()?.id !== previousId) return;
      if (select) select(trackIndexById(get().playlist).get(ready.id)!);
      const current = () => epoch === currentPlayEpoch() && get().currentTrack()?.id === ready.id;
      try {
        await sendPlayCommand(ready, get, set, () => get().currentTime, current);
      } catch (err) {
        if (current()) set({ isPlaying: false });
        throw err;
      }
      if (!current()) return;
      if (!isTauriRuntime()) set({ isPlaying: true });
      if (announce) get().showNotification(`正在播放: ${ready.title}`);
    });
  }

  return {
  nextTrackPreview: () => {
    const { playlist, currentTrackIndex, recentTrackIds, shuffleMode, playbackQueuePreview } = get();
    if (isTauriRuntime()) {
      if (
        playbackQueuePreview?.currentTrackId !== playlist[currentTrackIndex]?.id ||
        playbackQueuePreview?.shuffleMode !== shuffleMode
      ) return null;
      // PERF-05：UpNext 卡片每次 store 更新都会调用，按共享索引 O(1) 查找
      return trackById(playlist, playbackQueuePreview.nextTrackId) ?? null;
    }
    // 浏览器预览模式：与桌面端一致，只在播放范围内选下一首
    const queue = playbackQueueTracks(get());
    const currentId = playlist[currentTrackIndex]?.id;
    const next = resolveNextIndex(
      queue,
      queue === playlist ? currentTrackIndex : trackIndexById(queue).get(currentId ?? "") ?? -1,
      shuffleMode,
      recentTrackIds
    );
    return next >= 0 ? queue[next] ?? null : null;
  },

  // 卡片与下一首按钮、媒体键和自动续播使用同一份后端预选结果。
  playNextPreview: () => {
    const next = get().nextTrackPreview();
    if (!next) return;
    const plan = get().playbackQueuePreview;
    if (isTauriRuntime() && plan?.version !== undefined) {
      const epoch = bumpPlayEpoch(next.id);
      const entries = plan.temporary?.map((entry) => entry.entryId) ?? [];
      const expected = { currentId: plan.currentTrackId, nextId: next.id, entries };
      const matches = () => {
        const live = get().playbackQueuePreview;
        return epoch === currentPlayEpoch() && live?.currentTrackId === expected.currentId &&
          get().nextTrackPreview()?.id === next.id && (live?.temporary?.length ?? 0) === entries.length &&
          entries.every((id, i) => live?.temporary?.[i]?.entryId === id);
      };
      void preparePlayback(next, epoch, async () => {
        if (!matches()) return;
        await syncPlaybackQueue(get, set);
        if (!matches()) return;
        seekGuard.until = 0;
        await sendCommandAsync("next_track", { force: true, expected });
      });
      return;
    }
    if (isTauriRuntime() && !next.cacheMissing && get().isPlaying) {
      get().nextTrack();
      return;
    }
    const index = trackIndexById(get().playlist).get(next.id);
    if (index !== undefined) get().loadTrack(index, { forcePlay: true });
  },

  togglePlayback: () => {
    const { isPlaying, currentTrack } = get();
    const track = currentTrack();
    if (!track) {
      get().showNotification("请先添加本地音乐");
      return;
    }

    if (isPlaying) {
      bumpPlayEpoch();
      sendCommand("pause");
      set({ isPlaying: false });
      return;
    }

    playSelected(track, bumpPlayEpoch(track.cacheMissing ? track.id : undefined), undefined, true);
  },

  nextTrack: () => {
    if (get().playlist.length === 0) return;
    if (!isTauriRuntime()) {
      const next = get().nextTrackPreview();
      const index = next && trackIndexById(get().playlist).get(next.id);
      if (index != null) get().loadTrack(index);
      return;
    }
    // 审2-R6：切歌使上一次 seek 的抑制窗口失效，避免误吞新曲目开头的 Progress 事件
    seekGuard.until = 0;
    const epoch = bumpPlayEpoch();
    void syncPlaybackQueue(get, set)
      .then(() => {
        if (epoch === currentPlayEpoch()) return sendCommandAsync("next_track");
      })
      .catch((err) =>
        reportPlaybackCommandError(get, "Failed to advance to next track", err)
      );
  },

  prevTrack: () => {
    if (get().playlist.length === 0) return;
    // 审2-R6：切歌使上一次 seek 的抑制窗口失效
    seekGuard.until = 0;
    resetNextIndexCache();
    const epoch = bumpPlayEpoch();
    void syncPlaybackQueue(get, set)
      .then(() => {
        if (epoch === currentPlayEpoch()) return sendCommandAsync("prev_track");
      })
      .catch((err) =>
        reportPlaybackCommandError(get, "Failed to return to previous track", err)
      );
  },

  loadTrack: (index, options) => {
    const track = get().playlist[index];
    if (!track) return;
    // v0.4.4：双击曲目行强制起播（forcePlay）。此前单击在停止态只选中不播放，
    // 双击需要能从停止态直接播放，故用 shouldPlay 合并两种意图。
    const forcePlay = options?.forcePlay ?? false;
    // 发现2：任何新的选曲都会使先前挂起的播放续体过期
    const shouldPlay = get().isPlaying || forcePlay;
    const waiting = shouldPlay && track.cacheMissing;
    const epoch = bumpPlayEpoch(waiting ? track.id : undefined);
    // PLAY6-01：从哪个列表点的歌，就以那个列表为队列；没给范围时，曲目仍在
    // 现有范围内则保留，否则回到整个曲库。
    const candidate = options?.scope ?? get().playScope;
    const playScope = candidate && candidate.trackIds.includes(track.id) ? candidate : null;
    const select = (currentTrackIndex: number) => {
      seekGuard.until = 0;
      resetNextIndexCache();
      set({
        manualSelection: get().manualSelection + 1,
        playScope, currentTrackIndex, currentTime: 0,
        persistedCurrentTime: 0, systemResume: null,
        recentTrackIds: withRecentTrack(get().recentTrackIds, track.id),
      });
    };
    // 下载期间保留旧曲的选择、队列、进度与暂停能力。
    if (!waiting) select(index);
    if (shouldPlay) {
      playSelected(track, epoch, waiting ? select : undefined);
    } else {
      void syncPlaybackQueue(get, set).catch((err) => {

        console.warn("Failed to sync selected track", err);
      });
    }
  },

  seek: (sec) => {
    const track = get().currentTrack();
    if (!track) return;
    // L-14：duration=0（时长探测失败）的曲目不做上限钳制——后端专门为此
    // 保留了透传兼容路径，前端一行钳死会让任何 seek 都归 0。
    const upperBound = track.duration > 0 ? track.duration : Number.POSITIVE_INFINITY;
    const seconds = Math.max(0, Math.min(sec, upperBound));
    if (!Number.isFinite(seconds)) return;
    if (get().currentTime === seconds) return;
    // 发现7：记录抑制窗口，忽略随后在途的旧位置 Progress 事件
    seekGuard.until = Date.now() + 400;
    seekGuard.target = seconds;
    sendCommand("seek", { seconds });
    set({ currentTime: seconds, persistedCurrentTime: 0, systemResume: null });
  },

  tick: () => tickBrowserPlayback(set, get),

  setVolume: (v) => {
    const volume = clampVolume(v);
    if (get().volume === volume) return;

    // H-2：先记录本次非零音量，再处理归零。这样滑到 0 时 previousVolume 取到的是
    // 拖动前真正的响度，而非倒数第二个≈0 的采样。
    rememberNonZeroVolume(volume);
    queueVolumeCommand(volume);
    set((state) => {
      const next: Partial<PlayerStore> = { volume, isMuted: volume === 0 };
      if (volume === 0 && state.volume > 0) next.previousVolume = lastNonZeroVolume;
      return next;
    });
  },

  toggleMute: () => {
    const { isMuted, volume, previousVolume } = get();
    if (!isMuted) {
      // 静音前记录当前响度，作为取消静音的恢复基准
      rememberNonZeroVolume(volume);
      sendVolumeCommandNow(0);
      set({ previousVolume: volume > 0 ? volume : lastNonZeroVolume, volume: 0, isMuted: true });
      get().showNotification("已静音");
      return;
    }

    const restoredVolume = clampVolume(previousVolume || lastNonZeroVolume || 0.7);
    rememberNonZeroVolume(restoredVolume);
    sendVolumeCommandNow(restoredVolume);
    set({ volume: restoredVolume, isMuted: false });
    get().showNotification(`音量恢复到 ${Math.round(restoredVolume * 100)}%`);
  },

  toggleShuffle: () => {
    const revision = ++shuffleRevision;
    const next = !get().shuffleMode;
    set({ shuffleMode: next });
    resetNextIndexCache();
    // BUG-06：后端确认后才提示；失败时回滚（下一首由后端按模式预选，两侧不能分叉）
    void syncPlaybackModes(get, set).then(
      () => {
        if (revision === shuffleRevision && get().shuffleMode === next) get().showNotification(next ? "随机播放已启用" : "顺序播放已启用");
      },
      (err: unknown) => {

        console.warn("Failed to sync shuffle mode", err);
        if (revision !== shuffleRevision || get().shuffleMode !== next) return;
        set({ shuffleMode: !next });
        resetNextIndexCache();
        get().showNotification(`切换播放顺序失败：${normalizeIpcError(err).message}`, "error");
      }
    );
  },

  toggleLoop: () => {
    const revision = ++loopRevision;
    const next = !get().loopMode;
    set({ loopMode: next });
    void syncPlaybackModes(get, set).then(
      () => {
        if (revision === loopRevision && get().loopMode === next) get().showNotification(next ? "单曲循环已开启" : "单曲循环已关闭");
      },
      (err: unknown) => {

        console.warn("Failed to sync loop mode", err);
        if (revision !== loopRevision || get().loopMode !== next) return;
        set({ loopMode: !next });
        get().showNotification(`切换单曲循环失败：${normalizeIpcError(err).message}`, "error");
      }
    );
  },

  toggleLike: (trackId) => {
    const { liked, likedAt } = get();
    const current = liked[trackId] ?? false;
    const nextLikedAt = { ...likedAt };
    if (current) delete nextLikedAt[trackId];
    else nextLikedAt[trackId] = Date.now();
    set({ liked: { ...liked, [trackId]: !current }, likedAt: nextLikedAt });
    get().showNotification(current ? "已取消收藏" : "已加入我喜欢");
  },
  };
}
