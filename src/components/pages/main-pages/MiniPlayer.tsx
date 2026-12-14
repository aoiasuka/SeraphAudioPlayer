import { useEffect, useRef, useState } from "react";
import { ListMusic } from "lucide-react";
import { createPortal } from "react-dom";
import { SleepTimer } from "@/components/player/SleepTimer";
import { ImmersiveQueue } from "@/components/immersive/ImmersiveQueue";
import { DeviceMenu } from "@/components/player/DeviceMenu";
import { PlaybackControls } from "@/components/player/PlaybackControls";
import { VolumeControl } from "@/components/player/VolumeControl";
import { WaveformProgress } from "@/components/player/WaveformProgress";
import { coverSrc } from "@/lib/tauri";
import { buildCurrentTrackMenuEntries } from "@/lib/trackMenu";
import { cn } from "@/lib/utils";
import { showContextMenu } from "@/store/contextMenu";
import { usePlayerStore } from "@/store/player";
import { useImmersiveStore } from "@/store/immersive";

export function MiniPlayer() {
  const [queueOpen, setQueueOpen] = useState(false);
  const track = usePlayerStore((s) => s.currentTrack());
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const immersiveOpen = useImmersiveStore((s) => s.isOpen);
  const openImmersive = useImmersiveStore((s) => s.open);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const wasImmersiveOpen = useRef(false);

  useEffect(() => {
    if (wasImmersiveOpen.current && !immersiveOpen && track) {
      triggerRef.current?.focus({ preventScroll: true });
    }
    wasImmersiveOpen.current = immersiveOpen;
  }, [immersiveOpen, track]);
  // 封面加载失败时回退到默认转盘刻度样式
  const [coverFailed, setCoverFailed] = useState(false);
  const cover = coverSrc(track?.cover);

  useEffect(() => {
    setCoverFailed(false);
  }, [cover]);

  const showCover = cover !== "" && !coverFailed;

  return (
    <footer className="shrink-0 border-t-4 border-double border-ink bg-[#eeeae1] px-3 py-2 xl:px-5 xl:py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          className="flex min-w-24 flex-1 items-center gap-3"
          onContextMenu={(event) => {
            if (track) showContextMenu(event, buildCurrentTrackMenuEntries(track));
          }}
        >
          <button
            ref={triggerRef}
            type="button"
            className={cn("reel shrink-0 cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-stamp disabled:cursor-default", showCover && "has-cover", isPlaying && "spinning")}
            onClick={openImmersive}
            onKeyDown={(event) => { if (event.code === "Space") event.stopPropagation(); }}
            disabled={!track}
            aria-label="打开沉浸播放"
            title="沉浸播放 · 封面、歌词与声学分析"
          >
            {showCover ? (
              <img
                src={cover}
                alt=""
                draggable={false}
                onError={() => setCoverFailed(true)}
                className="h-full w-full rounded-full object-cover"
              />
            ) : null}
          </button>
          <div className="min-w-0">
            <p className="truncate font-serif text-sm font-semibold text-ink">
              {track ? track.title : "未选择曲目"}
            </p>
            <p className="truncate font-tw text-[10px] text-ink2">
              {track
                ? `${track.artist} · ${isPlaying ? "NOW PLAYING" : "PAUSED"}`
                : "添加本地音乐后可播放"}
            </p>
          </div>
        </div>

        <div className="order-last flex w-full justify-center xl:order-none xl:w-auto">
          <PlaybackControls />
        </div>
        <div className="flex items-center gap-3">
          <SleepTimer />
          <button className="hover:text-stamp" title="播放队列" aria-label="打开播放队列" aria-haspopup="dialog"
            onClick={() => setQueueOpen(true)}><ListMusic size={17} /></button>
          {queueOpen && createPortal(<ImmersiveQueue onClose={() => setQueueOpen(false)} />, document.body)}
          <VolumeControl />
          <DeviceMenu />
        </div>
      </div>
      <div className="mt-1 xl:mt-3">
        <WaveformProgress />
      </div>
    </footer>
  );
}

