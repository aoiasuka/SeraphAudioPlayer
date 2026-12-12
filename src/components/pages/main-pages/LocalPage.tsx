import { usePlayerStore } from "@/store/player";
import { TrackRows } from "./TrackRows";
import { groupLibrary } from "./trackFilters";

export function LocalPage() {
  const playlist = usePlayerStore((s) => s.playlist);
  const localTracks = groupLibrary(playlist).local;
  return <TrackRows tracks={localTracks} empty="暂无本地曲目" scopeName="本地音乐" stateKey="tracks:local" />;
}

