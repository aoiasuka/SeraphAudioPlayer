/**
 * 分析面板显示状态机：独立摄入后端帧，按固定 60 FPS 显示时钟步进。
 *
 * 弹道学约定（与设计演示 design/visualizer-demo 一致）：
 * - 播放时频谱快攻慢放，峰值保持线 3.5 dB/s 缓落
 * - 断流超过 0.25s 后频谱和峰值线按 60 dB/s 收尾，最多约 1.5s 回到底部
 * - 电平 RMS 攻击 9/s 释放 2.6/s；峰值保持 1.4s 后 14 dB/s 回落
 * - CLIP 任一声道峰值达到满幅（> -0.01 dBFS）置位，3s 自动解除
 * - 数据断流（暂停/停止）超过 0.25s 后所有量优雅衰减，瀑布继续走纸
 */

import { smoothingFactor } from "./smoothing";
import {
  ANALYSIS_BIN_COUNT,
  HISTORY_INTERVAL_SEC,
  HISTORY_ROWS,
  LEVEL_DB_FLOOR,
  SPECTRUM_DB_FLOOR,
  WAVE_I16_SCALE,
  clamp,
  linearToDb,
  type AnalysisFrame,
  type AnalysisView,
  type ChannelLevelView,
} from "./types";

const PEAK_HOLD_SECONDS = 1.4;
const PEAK_FALL_DB_PER_SEC = 14;
const SPECTRUM_PEAK_FALL_DB_PER_SEC = 3.5;
const SPECTRUM_STALE_FALL_DB_PER_SEC = 60;
const CLIP_HOLD_SECONDS = 3;
/**
 * 满幅判定：16 位正向满幅是 32767/32768 ≈ -0.0003 dBFS，留一点量化余量。
 * 此前是 -1.2 dBFS——现代母带的峰值普遍在 -1.0 ~ -0.1 dBFS，灯会一直亮着，
 * 而那个电平并没有削波；真峰值余量另有响度面板的 OVER 灯（-1 dBTP）。
 */
const CLIP_THRESHOLD_DB = -0.01;
/** 落后超过这么多行就不补了（首帧、窗口隐藏后恢复），直接从当前时刻重新计时 */
const HISTORY_MAX_CATCH_UP_ROWS = 4;
/** 断流判定：超过该间隔没有新帧就进入衰减模式 */
const STALE_AFTER_SEC = 0.25;
/** 与帧间隔无关的一阶时间常数（秒）：每次显示刷新按经过的时间平滑插值 */
const SPECTRUM_ATTACK_TAU_SEC = 0.022;
const SPECTRUM_RELEASE_TAU_SEC = 0.125;
const RMS_ATTACK_TAU_SEC = 0.095;
const RMS_RELEASE_TAU_SEC = 0.37;
/** VU 表针一阶弹道时间常数：300ms 到稳态 99%（IEC 60268-17 语义）→ τ≈65ms */
const VU_TAU_SEC = 0.065;
const CORR_TAU_SEC = 0.15;
const LOUD_GLIDE_TAU_SEC = 0.11;

function emptyChannel(): ChannelLevelView {
  return {
    rmsDb: LEVEL_DB_FLOOR,
    peakDb: LEVEL_DB_FLOOR,
    holdDb: LEVEL_DB_FLOOR,
    holdAt: 0,
    vuDb: LEVEL_DB_FLOOR,
  };
}

export function createAnalysisView(): AnalysisView {
  return {
    spectrumDb: new Float32Array(ANALYSIS_BIN_COUNT).fill(SPECTRUM_DB_FLOOR),
    peakHoldDb: new Float32Array(ANALYSIS_BIN_COUNT).fill(SPECTRUM_DB_FLOOR),
    levels: { l: emptyChannel(), r: emptyChannel(), clip: false, clipAt: -10 },
    loud: {
      m: null,
      s: null,
      i: null,
      lra: null,
      tp: null,
      tpMax: null,
      target: -14,
    },
    stereo: { pts: new Float32Array(0), count: 0, corr: 0 },
    wave: {
      l: new Float32Array(0),
      r: new Float32Array(0),
      points: 0,
      windowSec: 0,
    },
    history: Array.from(
      { length: HISTORY_ROWS },
      () => new Float32Array(ANALYSIS_BIN_COUNT).fill(SPECTRUM_DB_FLOOR)
    ),
    historyHead: HISTORY_ROWS - 1,
    historyVersion: 0,
    targetSpectrumDb: new Float32Array(ANALYSIS_BIN_COUNT).fill(SPECTRUM_DB_FLOOR),
    targetLevels: {
      l: { rmsDb: LEVEL_DB_FLOOR, peakDb: LEVEL_DB_FLOOR },
      r: { rmsDb: LEVEL_DB_FLOOR, peakDb: LEVEL_DB_FLOOR },
    },
    targetCorr: 0,
    targetLoud: { m: null, s: null },
    steppedSinceFrame: false,
    lastFrameAt: -10,
    lastStepAt: -10,
    lastHistoryAt: -10,
    hasData: false,
  };
}

function advanceBallistics(view: AnalysisView, dt: number) {
  const kSpecUp = smoothingFactor(dt, SPECTRUM_ATTACK_TAU_SEC);
  const kSpecDown = smoothingFactor(dt, SPECTRUM_RELEASE_TAU_SEC);
  for (let i = 0; i < view.spectrumDb.length; i += 1) {
    const target = view.targetSpectrumDb[i]!;
    const k = target > view.spectrumDb[i]! ? kSpecUp : kSpecDown;
    view.spectrumDb[i]! += (target - view.spectrumDb[i]!) * k;
  }

  const kVu = smoothingFactor(dt, VU_TAU_SEC);
  const kRmsUp = smoothingFactor(dt, RMS_ATTACK_TAU_SEC);
  const kRmsDown = smoothingFactor(dt, RMS_RELEASE_TAU_SEC);
  const stepChannel = (
    channel: ChannelLevelView,
    target: { rmsDb: number; peakDb: number }
  ) => {
    const kRms = target.rmsDb > channel.rmsDb ? kRmsUp : kRmsDown;
    channel.rmsDb += (target.rmsDb - channel.rmsDb) * kRms;
    channel.vuDb += (target.rmsDb - channel.vuDb) * kVu;
    channel.peakDb = Math.max(target.peakDb, channel.peakDb - dt * 60);
  };
  stepChannel(view.levels.l, view.targetLevels.l);
  stepChannel(view.levels.r, view.targetLevels.r);

  const kLoud = smoothingFactor(dt, LOUD_GLIDE_TAU_SEC);
  const glideLoud = (current: number | null, target: number | null) => {
    if (target === null) return current;
    if (current === null) return target;
    return current + (target - current) * kLoud;
  };
  view.loud.m = glideLoud(view.loud.m, view.targetLoud.m);
  view.loud.s = glideLoud(view.loud.s, view.targetLoud.s);

  const kCorr = smoothingFactor(dt, CORR_TAU_SEC);
  view.stereo.corr += (view.targetCorr - view.stereo.corr) * kCorr;
}

/** 保留循环持有的对象引用与用户的响度目标，其他数据全部属于旧曲目。 */
export function resetAnalysisSession(view: AnalysisView) {
  const fresh = createAnalysisView();
  fresh.loud.target = view.loud.target;
  fresh.historyVersion = view.historyVersion + 1;
  Object.assign(view, fresh);
}

/** 摄入一帧后端数据（IPC 轮询节奏调用） */
export function applyAnalysisFrame(
  view: AnalysisView,
  frame: AnalysisFrame,
  now: number
) {
  const prevFrameAt = view.lastFrameAt;
  const dt = clamp(now - (prevFrameAt > 0 ? prevFrameAt : now - 0.033), 0.001, 0.2);
  view.lastFrameAt = now;
  view.hasData = true;

  // 频谱目标：norm(0..1, -72 地板) → dB
  const bins = frame.spectrum;
  for (let i = 0; i < view.targetSpectrumDb.length; i += 1) {
    const norm = clamp(bins[i] ?? 0, 0, 1);
    view.targetSpectrumDb[i] = SPECTRUM_DB_FLOOR + norm * -SPECTRUM_DB_FLOOR;
  }

  // 电平目标：峰值保持与削波立即捕获（避免高频瞬态在帧间平滑里丢失）
  const ingestChannelTarget = (
    channel: ChannelLevelView,
    target: { rmsDb: number; peakDb: number },
    peakLinear: number,
    rmsLinear: number
  ) => {
    target.rmsDb = clamp(linearToDb(rmsLinear), LEVEL_DB_FLOOR, 0);
    target.peakDb = clamp(linearToDb(peakLinear), LEVEL_DB_FLOOR, 0);
    if (target.peakDb > channel.holdDb) {
      channel.holdDb = target.peakDb;
      channel.holdAt = now;
    }
  };
  ingestChannelTarget(view.levels.l, view.targetLevels.l, frame.peakLeft, frame.rmsLeft);
  ingestChannelTarget(view.levels.r, view.targetLevels.r, frame.peakRight, frame.rmsRight);
  const framePeakDb = Math.max(
    linearToDb(frame.peakLeft),
    linearToDb(frame.peakRight)
  );
  if (framePeakDb > CLIP_THRESHOLD_DB) {
    view.levels.clip = true;
    view.levels.clipAt = now;
  }

  // 响度：M/S 进平滑目标，其余直读
  view.targetLoud.m = frame.momentaryLufs;
  view.targetLoud.s = frame.shortTermLufs;
  // 连续窗口重建期间不能继续显示中断前的读数。
  if (frame.momentaryLufs === null) view.loud.m = null;
  if (frame.shortTermLufs === null) view.loud.s = null;
  view.loud.i = frame.integratedLufs ?? view.loud.i;
  view.loud.lra = frame.loudnessRangeLu ?? view.loud.lra;
  view.loud.tp = frame.truePeakDb ?? view.loud.tp;
  view.loud.tpMax = frame.truePeakMaxDb ?? view.loud.tpMax;

  // 声场。余晖 trail 靠「每帧一个新数组」的引用变化推进：二进制帧解码出的
  // Float32Array 每帧都是新视图，直接引用即可；普通数组（模拟器、测试）才拷贝。
  // 之后只会整体替换 pts（见断流衰减），不会原地改写这块 IPC 响应缓冲。
  if (frame.scatter.length >= 2) {
    view.stereo.pts =
      frame.scatter instanceof Float32Array
        ? frame.scatter
        : Float32Array.from(frame.scatter);
    view.stereo.count = frame.scatter.length / 2;
  }
  view.targetCorr = frame.correlation;

  // 若调用方未在帧间运行 stepAnalysisView（如纯弹道单测），直接按帧间 dt 步进；
  // 运行了显示时钟时，由 stepAnalysisView 在每次绘制中顺滑插值。
  if (!view.steppedSinceFrame) {
    advanceBallistics(view, dt);
  }
  view.steppedSinceFrame = false;

  // 示波器：交错 i16 拆 L/R（-1..1）
  const waveform = frame.waveform;
  if (waveform && waveform.length >= 2) {
    const points = waveform.length >> 1;
    if (view.wave.l.length !== points) {
      view.wave.l = new Float32Array(points);
      view.wave.r = new Float32Array(points);
    }
    for (let i = 0; i < points; i += 1) {
      view.wave.l[i] = waveform[i * 2]! / WAVE_I16_SCALE;
      view.wave.r[i] = waveform[i * 2 + 1]! / WAVE_I16_SCALE;
    }
    view.wave.points = points;
    view.wave.windowSec =
      frame.sampleRate > 0 ? points / frame.sampleRate : 0;
  }
}

/** 每帧步进：实时插值、峰值保持、CLIP 超时、瀑布走纸、断流衰减 */
export function stepAnalysisView(view: AnalysisView, now: number) {
  const dt = clamp(now - (view.lastStepAt > 0 ? view.lastStepAt : now - 0.016), 0.001, 0.2);
  view.lastStepAt = now;
  view.steppedSinceFrame = true;
  if (!view.hasData) return;

  const stale = now - view.lastFrameAt > STALE_AFTER_SEC;
  if (!stale) {
    advanceBallistics(view, dt);
  }

  // 电平峰值保持回落
  for (const channel of [view.levels.l, view.levels.r]) {
    if (now - channel.holdAt > PEAK_HOLD_SECONDS) {
      channel.holdDb = Math.max(
        channel.peakDb,
        channel.holdDb - dt * PEAK_FALL_DB_PER_SEC
      );
    }
  }
  if (view.levels.clip && now - view.levels.clipAt > CLIP_HOLD_SECONDS) {
    view.levels.clip = false;
  }

  // 断流（暂停/停止）：优雅衰减，瀑布继续走纸展示静音尾迹
  if (stale) {
    const kDecay = Math.min(1, dt * 3);
    for (let i = 0; i < view.spectrumDb.length; i += 1) {
      // 暂停后瞬时柱与峰值线一起有限时长收尾，避免峰值线被缓慢衰减的柱子托住。
      view.spectrumDb[i] = Math.max(
        SPECTRUM_DB_FLOOR,
        view.spectrumDb[i]! - dt * SPECTRUM_STALE_FALL_DB_PER_SEC
      );
      view.targetSpectrumDb[i] = SPECTRUM_DB_FLOOR;
    }
    for (const channel of [view.levels.l, view.levels.r]) {
      channel.rmsDb += (LEVEL_DB_FLOOR - channel.rmsDb) * kDecay;
      channel.peakDb += (LEVEL_DB_FLOOR - channel.peakDb) * kDecay;
      channel.vuDb += (LEVEL_DB_FLOOR - channel.vuDb) * kDecay;
    }
    view.targetLevels.l.rmsDb = LEVEL_DB_FLOOR;
    view.targetLevels.l.peakDb = LEVEL_DB_FLOOR;
    view.targetLevels.r.rmsDb = LEVEL_DB_FLOOR;
    view.targetLevels.r.peakDb = LEVEL_DB_FLOOR;
    view.stereo.corr *= 1 - Math.min(1, dt * 1.5);
    view.targetCorr = 0;
    // 声场散点云一并塌缩淡出（此前遗漏，暂停后散点定格高亮与“断流后所有量
    // 优雅衰减”矛盾）。余晖 trail 按引用变化推进，这里替换新数组让定格的旧
    // 余晖帧随之滚动挤出；收缩到不可见后置空停止分配。
    if (view.stereo.pts.length > 0) {
      const kPts = 1 - Math.min(1, dt * 2);
      const shrunk = new Float32Array(view.stereo.pts.length);
      let maxAbs = 0;
      for (let i = 0; i < shrunk.length; i += 1) {
        shrunk[i] = view.stereo.pts[i]! * kPts;
        const abs = Math.abs(shrunk[i]!);
        if (abs > maxAbs) maxAbs = abs;
      }
      if (maxAbs < 0.004) {
        view.stereo.pts = new Float32Array(0);
        view.stereo.count = 0;
      } else {
        view.stereo.pts = shrunk;
      }
    }
    // 示波器迹线淡出归零
    const kWave = 1 - Math.min(1, dt * 2);
    let wavePeak = 0;
    for (let i = 0; i < view.wave.points; i += 1) {
      view.wave.l[i]! *= kWave;
      view.wave.r[i]! *= kWave;
      wavePeak = Math.max(wavePeak, Math.abs(view.wave.l[i]!), Math.abs(view.wave.r[i]!));
    }
    if (view.wave.points && wavePeak < 0.001) {
      view.wave.points = 0;
      view.wave.windowSec = 0;
    }
  }

  // 播放中的峰值保持仍慢速回落；暂停/停止断流后与瞬时频谱同步快速收尾。
  // 放在瞬时频谱更新之后，保证峰值线始终不低于当前柱子。
  const spectrumPeakFall = stale ? SPECTRUM_STALE_FALL_DB_PER_SEC : SPECTRUM_PEAK_FALL_DB_PER_SEC;
  for (let i = 0; i < view.peakHoldDb.length; i += 1) {
    view.peakHoldDb[i] = Math.max(
      SPECTRUM_DB_FLOOR,
      view.spectrumDb[i]!,
      view.peakHoldDb[i]! - dt * spectrumPeakFall
    );
  }

  // 瀑布历史：平均 90ms 一行。写入时间按间隔累加而不是取当前时间——步进只在绘制
  // 节拍上执行（播放约 33ms、待机约 83ms），取当前时间会把每行拉长到节拍的整数倍
  // （100ms / 167ms），时间窗就和标注对不上，暂停后走纸还会变慢。
  const due = Math.floor((now - view.lastHistoryAt) / HISTORY_INTERVAL_SEC);
  if (due >= 1) {
    // 落后太多（首帧、窗口隐藏后恢复）：只写一行，从当前时刻重新计时
    const catchingUp = due <= HISTORY_MAX_CATCH_UP_ROWS;
    const rows = catchingUp ? due : 1;
    view.lastHistoryAt = catchingUp
      ? view.lastHistoryAt + rows * HISTORY_INTERVAL_SEC
      : now;
    for (let row = 0; row < rows; row += 1) {
      view.historyHead = (view.historyHead + 1) % HISTORY_ROWS;
      view.history[view.historyHead]!.set(view.spectrumDb);
    }
    view.historyVersion += 1;
  }
}
