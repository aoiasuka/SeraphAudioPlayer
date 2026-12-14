import { lazy, Suspense, useEffect, useState } from "react";
import { Sidebar } from "@/components/layout/Sidebar";
import { SplashScreen } from "@/components/layout/SplashScreen";
import { TitleBar } from "@/components/layout/TitleBar";
import { ContextMenuLayer } from "@/components/menu/ContextMenuLayer";
import { MainPages } from "@/components/pages/MainPages";
import { useFileDropImport } from "@/hooks/useFileDropImport";
import { useHydratePlayerStore } from "@/hooks/useHydratePlayerStore";
import { usePlayback } from "@/hooks/usePlayback";
import { useRevealWindow } from "@/hooks/useRevealWindow";
import { useSpacePlayback } from "@/hooks/useSpacePlayback";
import { useStreamingEvents } from "@/hooks/useStreamingEvents";
import { useUpdateCheck } from "@/hooks/useUpdateCheck";
import { usePlayerStore } from "@/store/player";
import { useImmersiveStore } from "@/store/immersive";

const LazyImmersivePlayer = lazy(() =>
  import("@/components/immersive/ImmersivePlayer").then((module) => ({
    default: module.ImmersivePlayer,
  }))
);

const LazyRightPanel = lazy(() =>
  import("@/components/layout/RightPanel").then((module) => ({
    default: module.RightPanel,
  }))
);
const LazySettingsModal = lazy(() =>
  import("@/components/modal/SettingsModal").then((module) => ({
    default: module.SettingsModal,
  }))
);
const LazyDragImportOverlay = lazy(() =>
  import("@/components/modal/DragImportOverlay").then((module) => ({
    default: module.DragImportOverlay,
  }))
);
const LazyNotification = lazy(() =>
  import("@/components/modal/Notification").then((module) => ({
    default: module.Notification,
  }))
);

const TOOL_LYRICS_KEY = "seraph-tool-lyrics-open";

function App() {
  useRevealWindow();
  useHydratePlayerStore();
  usePlayback();
  // 审2-R5：ffmpeg 下载进度监听挂在 App 级，切页不丢事件
  useStreamingEvents();
  // v0.5.1：空格键切换播放/暂停（文本输入与弹窗内交互不受影响）
  useSpacePlayback();
  // 启动静默检查更新（一次，失败忽略）
  useUpdateCheck();
  const isDraggingFiles = useFileDropImport();
  const hasTrack = usePlayerStore((s) => s.currentTrack() !== null);
  const immersiveOpen = useImmersiveStore((s) => s.isOpen);
  const toolView = usePlayerStore((s) => s.activeView === "analysis" || s.activeView === "eq");
  const [lyricsOpen, setLyricsOpen] = useState(() => {
    try { return localStorage.getItem(TOOL_LYRICS_KEY) === "true"; }
    catch { return false; }
  });
  const toggleLyrics = () => {
    setLyricsOpen(!lyricsOpen);
    try { localStorage.setItem(TOOL_LYRICS_KEY, String(!lyricsOpen)); }
    catch { /* 本机存储不可用时仍允许在本次会话内切换。 */ }
  };
  const closeImmersive = useImmersiveStore((s) => s.close);
  const settingsOpen = usePlayerStore((s) => s.settingsOpen);
  const hasNotification = usePlayerStore((s) => s.notification !== null);
  const [notificationMounted, setNotificationMounted] = useState(false);

  useEffect(() => {
    if (!hasTrack) closeImmersive();
  }, [hasTrack, closeImmersive]);

  useEffect(() => {
    // M-16：出现过通知后保持组件挂载，让退场滑出动画能完整播放，
    // 不再随 notification 置 null 而瞬间卸载导致动画从未出现。
    if (hasNotification) setNotificationMounted(true);
  }, [hasNotification]);

  return (
    <div className="h-full w-full overflow-hidden flex flex-col app-shell">
      <SplashScreen />
      <div className="relative w-full h-full min-h-0 min-w-0 overflow-hidden flex flex-col app-shell select-none">
        <TitleBar
          lyricsOpen={lyricsOpen}
          onToggleLyrics={toolView && hasTrack && !immersiveOpen ? toggleLyrics : undefined}
        />

        {/* 保留资料库的滚动与筛选状态；隐藏时，各可视化组件同步停止取帧。 */}
        <div
          className="flex-1 min-h-0 min-w-0 flex overflow-hidden z-10 relative"
          style={immersiveOpen && hasTrack ? { display: "none" } : undefined}
        >
          <Sidebar />
          <MainPages />
          {hasTrack && (!toolView || lyricsOpen) && (
            <Suspense fallback={null}>
              <LazyRightPanel lyricsOnly={toolView} />
            </Suspense>
          )}
        </div>
        {immersiveOpen && hasTrack && (
          <Suspense fallback={
            <div className="flex flex-1 items-center justify-center gap-4 font-tw text-sm text-ink2">
              <span role="status">正在打开沉浸播放…</span>
              <button className="stamp-btn px-3 py-1" onClick={closeImmersive}>收起</button>
            </div>
          }>
            <LazyImmersivePlayer />
          </Suspense>
        )}
      </div>

      {/* v0.4.3：全局右键菜单层（屏蔽默认菜单 + 自绘菜单 + 曲目信息/新建歌单/删除确认弹窗） */}
      <ContextMenuLayer />

      {settingsOpen && (
        <Suspense fallback={null}>
          <LazySettingsModal />
        </Suspense>
      )}
      {isDraggingFiles && (
        <Suspense fallback={null}>
          <LazyDragImportOverlay visible />
        </Suspense>
      )}
      {notificationMounted && (
        <Suspense fallback={null}>
          <LazyNotification />
        </Suspense>
      )}
    </div>
  );
}

export default App;
