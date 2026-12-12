import { usePlayerStore } from "@/store/player";
import { useImmersiveStore } from "@/store/immersive";
import { PrecisionProgress } from "./PrecisionProgress";

export function WaveformProgress() {
  const immersiveOpen = useImmersiveStore((s) => s.isOpen);
  const track = usePlayerStore((s) => s.currentTrack());
  return track ? <PrecisionProgress key={track.id} track={track} enabled={!immersiveOpen} /> : null;
}
