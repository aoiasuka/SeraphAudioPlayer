import { CheckCircle2, Sliders } from "lucide-react";
import { useEffect, useState } from "react";
import { createSerialPoller } from "@/lib/serialPoller";
import { invoke, isTauriRuntime } from "@/lib/tauri";
import type { ReplayGainMode } from "@/store/player/types";
import { usePlayerStore } from "@/store/player";
import type { DriverKind } from "@/types/track";

const drivers: {
  value: DriverKind;
  label: string;
  hint: string;
  disabled?: boolean;
}[] = [
  {
    value: "wasapi",
    label: "WASAPI 独占",
    hint: "已接入 Windows 独占输出；当前仍经过 PCM 混音链路，bit-perfect 旁路尚未开放。",
  },
  {
    value: "asio",
    label: "ASIO 专业驱动（未开放）",
    hint: "ASIO 后端尚未实现，发布前不会作为可选输出路径开放。",
    disabled: true,
  },
  {
    value: "direct",
    label: "系统共享输出",
    hint: "使用系统共享音频栈，兼容性最高，适合普通扬声器和蓝牙设备。",
  },
];

interface AppliedGain {
  mode: ReplayGainMode;
  source: "track" | "album" | null;
  db: number;
  limited: boolean;
  missingPeak: boolean;
}

function describeGain(gain: AppliedGain) {
  if (gain.mode === "off") return "0.00 dB · 已关闭";
  if (!gain.source) return "0.00 dB · 无有效增益标签";
  const source = gain.source === "album" ? "专辑" : gain.mode === "album" ? "回退到曲目" : "曲目";
  const reason = !gain.limited ? "" : gain.missingPeak ? " · 缺少峰值，未提升" : " · 已按峰值限制";
  return `${gain.db > 0 ? "+" : ""}${gain.db.toFixed(2)} dB · ${source}${reason}`;
}

function ReplayGainSettings() {
  const mode = usePlayerStore((s) => s.replayGainMode);
  const id = usePlayerStore((s) => s.currentTrack()?.id);
  const [pending, setPending] = useState(false);
  const [reading, setReading] = useState<{ id: string; gain: AppliedGain | null }>();
  const gain = reading && reading.id === id ? reading.gain : undefined;

  useEffect(() => {
    if (!id || !isTauriRuntime()) return;
    return createSerialPoller().start({
      intervalMs: 600,
      read: () => invoke<AppliedGain | null>("get_applied_gain", { trackId: id }),
      onData: (gain) => setReading({ id, gain }),
      onError: () => setReading(undefined),
    });
  }, [id, mode]);

  const change = async (next: ReplayGainMode) => {
    setPending(true);
    try {
      if (isTauriRuntime()) await invoke("set_replay_gain", { mode: next });
      usePlayerStore.setState({ replayGainMode: next });
    } catch {
      usePlayerStore.getState().showNotification("响度均衡设置未能应用，请重试", "error");
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-3">
        <label htmlFor="settings-replay-gain" className="font-serif text-xs font-bold text-ink">ReplayGain 响度均衡</label>
        <select id="settings-replay-gain" value={mode} disabled={pending}
          onChange={(e) => void change(e.target.value as ReplayGainMode)}
          className="w-28 bg-paper2 border-[1.5px] border-ink p-1.5 font-tw text-xs text-ink focus:outline-none focus:border-stamp">
          <option value="off">关闭</option>
          <option value="track">曲目</option>
          <option value="album">专辑</option>
        </select>
      </div>
      <p role="status" className="font-tw text-[11px] text-ink">
        {gain ? `当前解码增益 ${describeGain(gain)}${gain.mode !== mode ? " · 等待新设置生效" : ""}`
          : mode === "off" ? "0.00 dB · 已关闭" : "播放时显示实际增益和来源"}
      </p>
      <p className="text-[10px] leading-relaxed text-ink2">
        专辑增益缺失时使用曲目增益。没有峰值时仅衰减。已缓冲的音频保留原音量。
      </p>
    </div>
  );
}

/** 设置弹窗里的「音频输出」标签页。驱动与设备的选择即时生效。 */
export function AudioSettingsTab() {
  const driverKind = usePlayerStore((s) => s.driverKind);
  const setDriver = usePlayerStore((s) => s.setDriver);
  const currentDeviceId = usePlayerStore((s) => s.currentDeviceId);
  const devices = usePlayerStore((s) => s.devices);
  const loadDevices = usePlayerStore((s) => s.loadDevices);
  const selectDevice = usePlayerStore((s) => s.selectDevice);

  const currentDevice = devices.find((device) => device.id === currentDeviceId);
  const currentDriver = drivers.find((driver) => driver.value === driverKind);

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <h3 className="font-serif text-base font-bold text-ink flex items-center gap-2">
          <Sliders className="w-4 h-4 text-brown" />
          音频输出设置
        </h3>
        <p className="font-tw text-[11px] text-ink2 leading-relaxed">
          管理当前播放设备和输出偏好。
        </p>
      </div>
      <div className="space-y-1.5">
        <label
          htmlFor="settings-driver-interface"
          className="font-tw text-[9px] font-bold text-ink3 uppercase"
        >
          Driver Interface
        </label>
        <select
          id="settings-driver-interface"
          value={driverKind}
          onChange={(e) => setDriver(e.target.value as DriverKind)}
          className="w-full bg-paper2 border-[1.5px] border-ink p-2 font-tw text-xs text-ink focus:outline-none focus:border-stamp"
        >
          {drivers.map((driver) => (
            <option key={driver.value} value={driver.value} disabled={driver.disabled}>
              {driver.label}
            </option>
          ))}
        </select>
        <p className="font-tw text-[10px] text-ink3">{currentDriver?.hint}</p>
      </div>

      <div className="p-3 bg-paper2 border-[1.5px] border-ink space-y-2">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h4 className="font-serif text-xs font-semibold text-ink">当前输出设备</h4>
            <p className="font-tw text-[10px] text-ink2">
              {currentDevice?.name ?? (currentDeviceId || (devices.length ? "尚未确认输出设备，请重新选择" : "正在读取设备…"))}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadDevices()}
            className="stamp-btn px-2 py-1 font-tw text-[10px] font-bold"
          >
            刷新
          </button>
        </div>
        <select
          value={currentDeviceId}
          onChange={(event) => selectDevice(event.target.value)}
          aria-label="输出设备"
          className="w-full bg-card border-[1.5px] border-ink p-2 font-tw text-xs text-ink focus:outline-none focus:border-stamp"
        >
          {!currentDeviceId && <option value="" disabled>请选择输出设备</option>}
          {devices.map((device) => (
            <option key={device.id} value={device.id}>
              {device.name}
              {device.isDefault ? " · Default" : ""}
            </option>
          ))}
        </select>
      </div>

      <ReplayGainSettings />
      <div className="p-3 bg-stamp-soft border-[1.5px] border-stamp space-y-1.5">
        <h4 className="font-serif text-xs font-semibold text-stamp flex items-center gap-1.5">
          <CheckCircle2 className="w-3.5 h-3.5" />
          当前输出能力
        </h4>
        <p className="font-tw text-[10px] text-ink2 leading-relaxed">
          本地解码、播放进度事件、系统共享输出和 WASAPI 独占输出已经由 Rust 音频线程驱动；DSD 当前使用 PCM Conversion，DoP、Native DSD、ASIO 与 bit-perfect 旁路尚未开放。
        </p>
      </div>
    </div>
  );
}
