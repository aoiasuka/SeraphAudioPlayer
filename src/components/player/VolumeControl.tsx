import { Volume2, Volume1, VolumeX } from "lucide-react";
import { usePlayerStore } from "@/store/player";
import { Slider } from "@/components/ui/slider";
import { useVolumeSlider } from "@/hooks/useVolumeSlider";

export function VolumeControl() {
  const slider = useVolumeSlider();
  const volume = slider.value;
  const toggleMute = usePlayerStore((s) => s.toggleMute);

  let VolumeIcon = Volume2;
  let iconClass = "text-brown";
  if (volume === 0) {
    VolumeIcon = VolumeX;
    iconClass = "text-ink3";
  } else if (volume < 0.4) {
    VolumeIcon = Volume1;
    iconClass = "text-ink2";
  }

  return (
    <div className="flex items-center gap-1.5">
      <button
        onClick={toggleMute}
        className="text-ink2 hover:text-ink transition-colors"
        aria-label={volume === 0 ? "取消静音" : "静音"}
        title={volume === 0 ? "取消静音" : "静音"}
      >
        <VolumeIcon className={`w-3.5 h-3.5 ${iconClass}`} />
      </button>
      <Slider className="w-14" {...slider} />
    </div>
  );
}
