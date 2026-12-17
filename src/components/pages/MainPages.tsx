import { lazy, Suspense } from "react";
import { usePlayerStore } from "@/store/player";
import type { LibraryView } from "@/types/track";
import { LibraryRepair } from "@/components/modal/LibraryRepair";
import { LibraryManager } from "@/components/modal/LibraryManager";
import { AlbumsPage } from "./main-pages/AlbumsPage";
import { ArtistsPage } from "./main-pages/ArtistsPage";
import { LocalPage } from "./main-pages/LocalPage";
import { MiniPlayer } from "./main-pages/MiniPlayer";
import { PlaylistsPage } from "./main-pages/PlaylistsPage";
import { RecentPage, LikedPage } from "./main-pages/RecentLikedPages";
const SmartPage = lazy(() => import("./main-pages/SmartPage"));
const AnalysisPage = lazy(() => import("./main-pages/AnalysisPage").then((module) => ({ default: module.AnalysisPage })));
const EqPage = lazy(() => import("./main-pages/EqPage").then((module) => ({ default: module.EqPage })));
const StreamingPage = lazy(() => import("./main-pages/StreamingPage").then((module) => ({ default: module.StreamingPage })));

interface PageCopy {
  title: string;
  kicker: string;
  description: string;
}

const copy: Record<Exclude<LibraryView, "analysis">, PageCopy> = {
  local: {
    title: "本地音乐",
    kicker: "Local Library",
    description: "管理本机已索引的音乐，点击任意曲目即可载入播放。",
  },
  streaming: {
    title: "流媒体",
    kicker: "Streaming",
    description: "粘贴 B 站视频链接或 BV 号，将音频缓存到本地后加入播放队列。",
  },
  recent: {
    title: "听歌历史",
    kicker: "Listening History",
    description: "按起播日期查看本机记录，暂停和缓冲时间不计入收听时长。",
  },
  smart: {
    title: "智能歌单",
    kicker: "Smart Playlists",
    description: "曲库与记录变化时自动更新，已开始播放的队列保持原样。",
  },
  liked: {
    title: "我喜欢",
    kicker: "Favorites",
    description: "这里保存你收藏的曲目，刷新或重启后会保留。",
  },
  playlists: {
    title: "歌单",
    kicker: "Playlists",
    description: "创建歌单、加入曲目并排序，支持 M3U8 清单导入导出。",
  },
  artists: {
    title: "艺术家",
    kicker: "Artists",
    description: "按艺术家聚合本地曲库。",
  },
  albums: {
    title: "专辑",
    kicker: "Albums",
    description: "按专辑浏览本地收藏。",
  },
  eq: {
    title: "EQ 均衡器",
    kicker: "Equalizer",
    description: "参数均衡 + crossfeed；支持 AutoEq / EqualizerAPO 预设导入。",
  },
};

function PageHeader({ view }: { view: Exclude<LibraryView, "analysis"> }) {
  const meta = copy[view];

  return (
    <header>
      <span className="file-tab">FILE — {meta.kicker.toUpperCase()}</span>
      {/* 方案二：页头单行化 —— 标题 / 描述 / 当前播放压进一行，纵向空间让给正文 */}
      <div className="folder-card px-6 py-3">
        <div className="flex items-center justify-between gap-5">
          <div className="flex min-w-0 items-baseline gap-3">
            <h1 className="shrink-0 font-serif text-[22px] font-black text-ink leading-none">
              {meta.title}
            </h1>
            <span className="shrink-0 font-tw italic text-[12px] text-ink3">
              {meta.kicker.toLowerCase().replace(/\s+/g, "_")}.
            </span>
            <p
              className="hidden min-w-0 truncate font-tw text-[11px] text-ink2 lg:block"
              title={meta.description}
            >
              &gt; {meta.description}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-4">
            <span className="pointer-events-none hidden whitespace-nowrap font-tw text-[8px] font-bold tracking-wider text-stamp opacity-65 -rotate-3 2xl:block">
              SERAPH ★ VERIFIED
            </span>
            {view === "local" && <><LibraryManager /><LibraryRepair /></>}
            <NowPlayingBadge />
          </div>
        </div>
      </div>
    </header>
  );
}

function NowPlayingBadge() {
  const track = usePlayerStore((s) => s.currentTrack());
  const isPlaying = usePlayerStore((s) => s.isPlaying);

  if (!track) return null;

  return (
    <div className="hidden min-w-0 items-center gap-2 border-[1.5px] border-ink bg-paper2 px-3 py-1.5 xl:flex">
      <span className="shrink-0 font-tw text-[9px] tracking-wider text-ink3">
        {isPlaying ? "● NOW PLAYING" : "○ CURRENT"}
      </span>
      <span className="max-w-[200px] truncate font-serif text-xs font-semibold text-ink">
        {track.title}
      </span>
    </div>
  );
}

function PageBody({ view }: { view: LibraryView }) {
  if (view === "streaming") return <StreamingPage />;
  if (view === "smart") return <SmartPage />;
  if (view === "recent") return <RecentPage />;
  if (view === "liked") return <LikedPage />;
  if (view === "playlists") return <PlaylistsPage />;
  if (view === "artists") return <ArtistsPage />;
  if (view === "albums") return <AlbumsPage />;
  if (view === "eq") return <EqPage />;
  if (view === "analysis") return <AnalysisPage />;
  return <LocalPage />;
}

export function MainPages() {
  const activeView = usePlayerStore((s) => s.activeView);

  return (
    <main className={`flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden z-10 ${
      activeView === "analysis" ? "gap-3 px-[clamp(14px,1.5vw,28px)] py-3" : "gap-4 p-[clamp(18px,2.5vw,34px)]"
    }`}>
      {activeView !== "analysis" && <PageHeader view={activeView} />}
      <section className="min-h-0 flex-1 overflow-hidden">
        <div key={activeView} className="h-full w-full animate-page-transition flex flex-col min-h-0">
          <Suspense fallback={<div role="status" className="p-6 font-tw text-sm text-ink3">正在加载页面…</div>}>
            <PageBody view={activeView} />
          </Suspense>
        </div>
      </section>
      <MiniPlayer />
    </main>
  );
}
