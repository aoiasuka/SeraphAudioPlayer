import { useMemo } from "react";
import { usePlayerStore } from "@/store/player";
import { TrackRows } from "./TrackRows";
import { sortLikedTracks } from "./trackFilters";

export { RecentPage } from "./HistoryPage";

export function LikedPage() {
  const playlist = usePlayerStore((s) => s.playlist);
  const liked = usePlayerStore((s) => s.liked);
  const likedAt = usePlayerStore((s) => s.likedAt);
  const tracks = useMemo(
    () => sortLikedTracks(playlist, liked, likedAt),
    [playlist, liked, likedAt]
  );

  return <TrackRows tracks={tracks} empty="还没有收藏曲目" scopeName="我喜欢" stateKey="tracks:liked" />;
}

