import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { FieldQualityMode } from "@/lib/analysis/fieldDensity";
import type { SoundFieldMode, SpectrogramMode } from "@/lib/analysis/render";
import { meterIds, show, visibility, type MeterId, type LayoutNode } from "@/lib/analysis/splitTree";
import {
  ANALYSIS_SETTINGS_VERSION, presets, profileOf, readLayouts, type NamedLayout, type Profile,
} from "@/lib/analysis/layoutProfiles";

export type AnalysisPanelId = MeterId;
export type LevelsDisplayMode = "bar" | "vu";

export const ANALYSIS_PANEL_IDS = meterIds;

interface Snapshot extends Profile {
  activePresetId: string;
  layouts: NamedLayout[];
}
interface AnalysisSettingsData extends Snapshot {
  schemaVersion: 2;
  locked: boolean;
  panels: Record<MeterId, boolean>;
  warning: string;
  /** 响度目标制（-14 流媒体 / -16 播客 / -23 EBU / -9 母带） */
  loudnessTarget: number;
  /** 响度目标偏差标尺行 */
  loudnessShowDeviation: boolean;
  /** 条表模式下的 PEAK / RMS 行开关 */
  levelsShowPeak: boolean;
  levelsShowRms: boolean;
  /** 声场面板右侧的相关度表 */
  fieldShowCorrelation: boolean;
  /** 频谱峰值保持虚线 */
  spectrumShowPeakHold: boolean;
  /** 示波器零交叉触发对齐（稳定周期波形） */
  scopeTrigger: boolean;
  /** 声场渲染画质模式：自动自适应 / 高画质 / 均衡 / 节能 */
  fieldQualityMode: FieldQualityMode;
}

interface AnalysisSettingsState extends AnalysisSettingsData {
  setPanelVisible: (id: AnalysisPanelId, visible: boolean) => void;
  setLoudnessTarget: (target: number) => void;
  setLoudnessShowDeviation: (value: boolean) => void;
  setLevelsMode: (mode: LevelsDisplayMode) => void;
  setLevelsShowPeak: (value: boolean) => void;
  setLevelsShowRms: (value: boolean) => void;
  setFieldMode: (mode: SoundFieldMode) => void;
  setFieldShowCorrelation: (value: boolean) => void;
  setSpectrumShowPeakHold: (value: boolean) => void;
  setSpectrogramMode: (mode: SpectrogramMode) => void;
  setScopeSplit: (value: boolean) => void;
  setScopeTrigger: (value: boolean) => void;
  setFieldQualityMode: (mode: FieldQualityMode) => void;
  selectLayout: (id: string) => void;
  saveLayout: (name: string) => void;
  renameLayout: (id: string, name: string) => void;
  copyLayout: (id: string, name: string) => void;
  overwriteLayout: () => void;
  setRoot: (root: LayoutNode) => void;
  toggleLock: () => void;
  past: Snapshot[];
  future: Snapshot[];
  undo: () => void;
  redo: () => void;
  deleteLayout: (id: string) => void;
  dismissWarning: () => void;
  resetAnalysisSettings: (keepLayouts?: boolean) => void;
}

export const DEFAULT_ANALYSIS_SETTINGS: AnalysisSettingsData = {
  ...readLayouts({}),
  panels: visibility(presets[0].root),
  loudnessTarget: -14,
  loudnessShowDeviation: true,
  levelsShowPeak: true,
  levelsShowRms: true,
  fieldShowCorrelation: true,
  spectrumShowPeakHold: true,
  scopeTrigger: true,
  fieldQualityMode: "auto",
};

function asBool(value: unknown, fallback: boolean) {
  return typeof value === "boolean" ? value : fallback;
}

function asQualityMode(value: unknown): FieldQualityMode {
  return value === "high" || value === "balanced" || value === "eco" ? value : "auto";
}

/** 宽松迁移：逐字段类型校验，坏值回落默认（导入的配置也走这里兜底） */
export function migrateAnalysisSettings(persisted: unknown): AnalysisSettingsData {
  const state =
    persisted && typeof persisted === "object"
      ? (persisted as Record<string, unknown>)
      : {};
  const defaults = DEFAULT_ANALYSIS_SETTINGS;
  const target = state.loudnessTarget;
  const layouts = readLayouts(state);
  return {
    ...layouts,
    panels: visibility(layouts.root),
    loudnessTarget:
      typeof target === "number" && Number.isFinite(target) && target >= -36 && target <= 0
        ? target
        : defaults.loudnessTarget,
    loudnessShowDeviation: asBool(state.loudnessShowDeviation, true),
    levelsShowPeak: asBool(state.levelsShowPeak, true),
    levelsShowRms: asBool(state.levelsShowRms, true),
    fieldShowCorrelation: asBool(state.fieldShowCorrelation, true),
    spectrumShowPeakHold: asBool(state.spectrumShowPeakHold, true),
    scopeTrigger: asBool(state.scopeTrigger, true),
    fieldQualityMode: asQualityMode(state.fieldQualityMode),
  };
}

// 树和个人方案只做不可变更新，共享未修改的分支。每次拖动仅松手时入栈。
function snapshot(s: Snapshot): Snapshot {
  return { ...profileOf(s), activePresetId: s.activePresetId, layouts: s.layouts };
}
export function availableLayoutName(layouts: NamedLayout[], name: string) {
  const trimmed = name.trim();
  return trimmed.length > 0 && trimmed.length <= 40 &&
    ![...presets, ...layouts].some(p => p.name === trimmed);
}

export function layoutModified(current: Profile, saved: NamedLayout) {
  return JSON.stringify(profileOf(current)) !== JSON.stringify(profileOf(saved));
}
function change(state: AnalysisSettingsState, patch: Partial<Snapshot>) {
  // 重复选择同一模式不应占用撤销步数，也不能清空待重做的操作。
  if ((Object.keys(patch) as (keyof Snapshot)[]).every(key => state[key] === patch[key])) return state;
  return {
    ...patch, panels: visibility(patch.root ?? state.root),
    past: [...state.past.slice(-29), snapshot(state)], future: [],
  };
}
function travel(state: AnalysisSettingsState, back: boolean) {
  const from = back ? state.past : state.future;
  const next = from.at(-1);
  if (!next) return state;
  const to = [...(back ? state.future : state.past), snapshot(state)];
  return {
    ...next, panels: visibility(next.root),
    past: back ? from.slice(0, -1) : to, future: back ? to : from.slice(0, -1),
  };
}

export const useAnalysisSettingsStore = create<AnalysisSettingsState>()(
  persist(
    (set) => ({
      ...DEFAULT_ANALYSIS_SETTINGS,

      past: [], future: [],
      undo: () => set(state => travel(state, true)),
      redo: () => set(state => travel(state, false)),
      toggleLock: () => set(state => ({ locked: !state.locked })),
      setRoot: root => set(state => state.locked ? state : change(state, { root })),
      setPanelVisible: (id, visible) => set(state =>
        state.panels[id] === visible ? state : change(state, { root: show(state.root, id, visible) })),
      setLoudnessTarget: (loudnessTarget) => set({ loudnessTarget }),
      setLoudnessShowDeviation: (loudnessShowDeviation) =>
        set({ loudnessShowDeviation }),
      setLevelsMode: (levelsMode) => set(state => change(state, { levelsMode })),
      setLevelsShowPeak: (levelsShowPeak) => set({ levelsShowPeak }),
      setLevelsShowRms: (levelsShowRms) => set({ levelsShowRms }),
      setFieldMode: (fieldMode) => set(state => change(state, { fieldMode })),
      setFieldShowCorrelation: (fieldShowCorrelation) =>
        set({ fieldShowCorrelation }),
      setSpectrumShowPeakHold: (spectrumShowPeakHold) =>
        set({ spectrumShowPeakHold }),
      setSpectrogramMode: (spectrogramMode) => set(state => change(state, { spectrogramMode })),
      setScopeSplit: (scopeSplit) => set(state => change(state, { scopeSplit })),
      setScopeTrigger: (scopeTrigger) => set({ scopeTrigger }),
      setFieldQualityMode: (fieldQualityMode) => set({ fieldQualityMode }),
      selectLayout: activePresetId => set(state => {
        const profile = [...presets, ...state.layouts].find(l => l.id === activePresetId);
        if (!profile || (activePresetId === state.activePresetId && !layoutModified(state, profile))) return state;
        return change(state, { ...profileOf(profile), activePresetId });
      }),
      saveLayout: name => set(state => {
        if (!availableLayoutName(state.layouts, name)) return state;
        const saved = { ...profileOf(state), id: crypto.randomUUID(), name: name.trim() };
        return change(state, { activePresetId: saved.id, layouts: [...state.layouts, saved] });
      }),
      renameLayout: (id, name) => set(state => {
        if (!state.layouts.some(p => p.id === id) || !availableLayoutName(state.layouts, name)) return state;
        return change(state, { layouts: state.layouts.map(p => p.id === id ? { ...p, name: name.trim() } : p) });
      }),
      copyLayout: (id, name) => set(state => {
        const source = state.layouts.find(p => p.id === id);
        if (!source || !availableLayoutName(state.layouts, name)) return state;
        const copy = { ...source, id: crypto.randomUUID(), name: name.trim() };
        return change(state, { layouts: [...state.layouts, copy] });
      }),
      overwriteLayout: () => set(state => {
        const active = state.layouts.find(p => p.id === state.activePresetId);
        if (!active || !layoutModified(state, active)) return state;
        return change(state, { layouts: state.layouts.map(p => p === active ? { ...p, ...profileOf(state) } : p) });
      }),
      deleteLayout: id => set(state => change(state, {
        layouts: state.layouts.filter(l => l.id !== id),
        ...(state.activePresetId === id && { ...profileOf(presets[0]), activePresetId: presets[0].id }),
      })),
      dismissWarning: () => set({ warning: "" }),
      resetAnalysisSettings: keepLayouts => set(state => ({
        ...DEFAULT_ANALYSIS_SETTINGS, past: [], future: [], layouts: keepLayouts ? state.layouts : [],
      })),
    }),
    {
      name: "seraph-analysis-settings",
      version: ANALYSIS_SETTINGS_VERSION,
      migrate: migrateAnalysisSettings,
      merge: (persisted, current) => ({ ...current, ...migrateAnalysisSettings(persisted) }),
      partialize: state => ({
        ...profileOf(state),
        schemaVersion: state.schemaVersion,
        locked: state.locked,
        activePresetId: state.activePresetId,
        layouts: state.layouts,
        loudnessTarget: state.loudnessTarget,
        loudnessShowDeviation: state.loudnessShowDeviation,
        levelsShowPeak: state.levelsShowPeak,
        levelsShowRms: state.levelsShowRms,
        fieldShowCorrelation: state.fieldShowCorrelation,
        spectrumShowPeakHold: state.spectrumShowPeakHold,
        scopeTrigger: state.scopeTrigger,
        fieldQualityMode: state.fieldQualityMode,
        warning: state.warning,
      }),
    }
  )
);
