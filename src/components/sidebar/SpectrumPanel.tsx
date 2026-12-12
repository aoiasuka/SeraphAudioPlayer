import { useEffect, useMemo, useRef } from "react";
import { isTauriRuntime } from "@/lib/tauri";
import { createAnalysisSession, pollVisualizer } from "@/lib/analysis/polling";
import { smoothingFactor } from "@/lib/analysis/smoothing";
import { usePlayerStore } from "@/store/player";
import { useImmersiveStore } from "@/store/immersive";

const BIN_COUNT = 48;
/**
 * 柱体快攻慢放的时间常数（秒），消除逐帧 FFT 硬跳变。按时间而不是按帧平滑：
 * 此前是「每帧逼近 0.5 / 0.22」，144Hz 屏上升降速度是 60Hz 屏的 2.4 倍。
 * 这两个值在 60Hz 下与原先的每帧系数等效。
 */
const BAR_ATTACK_TAU_SEC = 0.024;
const BAR_RELEASE_TAU_SEC = 0.067;

/**
 * 实时频谱面板：播放中轮询后端 FFT 帧绘制柱状频谱，
 * 暂停/停止后本地衰减到零（不再打 IPC）。纯浏览器开发模式不渲染。
 */
export function SpectrumPanel() {
  const immersiveOpen = useImmersiveStore((s) => s.isOpen);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const currentTrackId = usePlayerStore((s) => s.currentTrack()?.id ?? null);
  // 曲目身份是会话生命周期键：切歌必须换新 ID，不能沿用旧请求的身份。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const sessionId = useMemo(() => createAnalysisSession(), [currentTrackId]);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const binsRef = useRef<number[]>(new Array(BIN_COUNT).fill(0));
  // 轮询目标：后端二进制帧里的 Float32Array 视图，或暂停后的全零数组
  const targetRef = useRef<ArrayLike<number>>(new Array(BIN_COUNT).fill(0));
  const rafRef = useRef<number>(0);

  useEffect(() => {
    if (!isTauriRuntime() || immersiveOpen) return;

    const canvas = canvasRef.current;
    if (!canvas) return;
    const context = canvas.getContext("2d");
    if (!context) return;

    const inkColor =
      getComputedStyle(document.documentElement)
        .getPropertyValue("--ink")
        .trim() || "#2b2722";
    const stampColor =
      getComputedStyle(document.documentElement)
        .getPropertyValue("--stamp")
        .trim() || "#b4553c";

    let lastDrawAt = 0;
    const draw = () => {
      const now = performance.now() / 1000;
      // 首帧、从隐藏恢复后的第一帧按一个 60Hz 帧计，避免长间隔让柱体一步到位
      const dt = lastDrawAt > 0 ? now - lastDrawAt : 1 / 60;
      lastDrawAt = now;
      const kAttack = smoothingFactor(dt, BAR_ATTACK_TAU_SEC);
      const kRelease = smoothingFactor(dt, BAR_RELEASE_TAU_SEC);
      const ratio = window.devicePixelRatio || 1;
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      if (width === 0 || height === 0) return;
      // canvas.width 是整数，非整数 DPR（125%/150% 缩放）下与 width*ratio
      // 浮点比较恒不等会导致每帧重建 backing store，必须先取整再比较。
      const deviceWidth = Math.round(width * ratio);
      const deviceHeight = Math.round(height * ratio);
      if (canvas.width !== deviceWidth || canvas.height !== deviceHeight) {
        canvas.width = deviceWidth;
        canvas.height = deviceHeight;
      }
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, width, height);

      // 显示值向轮询目标快攻慢放，柱体平滑升降而不是逐帧硬跳
      const bins = binsRef.current;
      const target = targetRef.current;
      for (let i = 0; i < bins.length; i += 1) {
        const goal = Math.min(1, Math.max(0, target[i] ?? 0));
        const previous = bins[i] ?? 0;
        const k = goal > previous ? kAttack : kRelease;
        bins[i] = previous + (goal - previous) * k;
      }
      const gap = 2;
      const barWidth = (width - gap * (bins.length - 1)) / bins.length;
      for (let i = 0; i < bins.length; i += 1) {
        const level = Math.min(1, Math.max(0, bins[i] ?? 0));
        const barHeight = Math.max(1, level * (height - 2));
        const x = i * (barWidth + gap);
        // 高电平柱透出印章红，其余墨色，贴合档案视觉
        context.fillStyle = level > 0.82 ? stampColor : inkColor;
        context.globalAlpha = 0.28 + level * 0.72;
        context.fillRect(x, height - barHeight, barWidth, barHeight);
      }
      context.globalAlpha = 1;
    };

    let stopPolling: (() => void) | undefined;
    let disposed = false;

    // 中-12：仅在“正在播放，或仍有非零柱需要衰减动画”时续帧。
    // 暂停且频谱归零后停掉 RAF，避免以刷新率持续重绘一张全零图空转 CPU/GPU。
    // 播放恢复时 effect 依赖 isPlaying 变化会重跑，重新启动渲染循环。
    const needsRender = () =>
      isPlaying || binsRef.current.some((value) => value > 0.001);

    const renderLoop = () => {
      if (disposed || document.visibilityState === "hidden") return;
      draw();
      if (needsRender()) {
        rafRef.current = window.requestAnimationFrame(renderLoop);
      } else {
        rafRef.current = 0;
      }
    };
    const onVisibilityChange = () => {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
      lastDrawAt = 0;
      if (document.visibilityState !== "hidden") rafRef.current = window.requestAnimationFrame(renderLoop);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    onVisibilityChange();

    if (isPlaying) {
      stopPolling = pollVisualizer("get_spectrum_frame", sessionId, (frame) => {
        targetRef.current = frame.bins;
      });
    } else {
      // 暂停后目标归零，渲染循环的 release 平滑把柱体自然收敛到零后自动停帧
      targetRef.current = new Array(BIN_COUNT).fill(0);
    }

    return () => {
      disposed = true;
      stopPolling?.();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.cancelAnimationFrame(rafRef.current);
    };
  }, [isPlaying, sessionId, immersiveOpen]);

  if (!isTauriRuntime()) return null;

  return (
    <div className="space-y-2">
      <h3 className="font-tw text-[10px] font-bold text-ink3 tracking-[3px] uppercase">
        SPECTRUM — 频谱
      </h3>
      <div className="border-[1.5px] border-ink bg-card p-2">
        <canvas ref={canvasRef} className="h-[56px] w-full" aria-hidden />
      </div>
    </div>
  );
}
