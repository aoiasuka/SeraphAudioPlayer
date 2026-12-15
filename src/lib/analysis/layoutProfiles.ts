import type { LevelsDisplayMode } from "@/store/analysisSettings";
import type { SoundFieldMode, SpectrogramMode } from "./render";
import { leaf, parseTree, split, type LayoutNode } from "./splitTree";

export const ANALYSIS_SETTINGS_VERSION = 4; // Zustand 外层版本，分屏树自身为 schemaVersion 2
export interface Modes {
  levelsMode: LevelsDisplayMode;
  fieldMode: SoundFieldMode;
  spectrogramMode: SpectrogramMode;
  scopeSplit: boolean;
}
export interface Profile extends Modes { root: LayoutNode }
export interface NamedLayout extends Profile { id: string; name: string }

export function modesOf(source: Partial<Record<keyof Modes, unknown>>): Modes {
  return {
    levelsMode: source.levelsMode === "vu" ? "vu" : "bar",
    fieldMode: source.fieldMode === "lissajous" ? "lissajous" : "polar",
    spectrogramMode: source.spectrogramMode === "heat" ? "heat" : "ridge",
    scopeSplit: source.scopeSplit === true,
  };
}

const row = (id: string, a: LayoutNode, b: LayoutNode, ratio?: number) => split(id, "horizontal", a, b, ratio);
const column = (id: string, a: LayoutNode, b: LayoutNode, ratio?: number) => split(id, "vertical", a, b, ratio);
const monitor = (all: boolean) => column("main",
  row("top", leaf("loudness", all), column("frequency", leaf("spectrum"), leaf("spectrogram")), 1 / 3),
  row("bottom", leaf("levels", all), row("stereo", leaf("scope", all), leaf("field", all)), 1 / 3), 0.6);
const preset = (id: string, name: string, root: LayoutNode): NamedLayout => ({ id, name, root, ...modesOf({}) });
export const presets = [
  preset("monitor", "综合监看", monitor(true)),
  preset("frequency", "频谱分析", monitor(false)),
  preset("stereo", "声场分析", row("main",
    column("left", leaf("field"), leaf("scope", false)),
    column("right", row("top", leaf("loudness"), leaf("spectrum", false)),
      row("bottom", leaf("levels"), leaf("spectrogram", false))), 0.65)),
  preset("quad", "四宫格", column("main",
    row("top", column("frequency", leaf("spectrum"), leaf("spectrogram", false)), leaf("scope")),
    row("bottom", column("meters", leaf("loudness"), leaf("levels", false)), leaf("field")))),
] as const;

export function profileOf(p: Profile): Profile {
  return { root: p.root, ...modesOf(p) };
}

export const upgradeNotice = "声学分析已升级为全新分屏布局，您的自定义布局已重置为默认方案";
const invalidNotice = "当前布局不可用，已恢复综合监看";
const skippedNotice = "已跳过无效的个人布局";

// 启动导入早于 Zustand 初始化，此模块不在运行时引用 store。
export function readLayouts(state: Record<string, unknown>) {
  const layouts: NamedLayout[] = [];
  const initial = {
    schemaVersion: 2 as const, activePresetId: presets[0].id, locked: false,
    root: presets[0].root, layouts, ...modesOf(state), warning: "",
  };
  if (state.schemaVersion !== 2) {
    return { ...initial, warning: Object.keys(state).length ? upgradeNotice : "" };
  }
  const ids = new Set(presets.map(p => p.id));
  let warning = [upgradeNotice, invalidNotice, skippedNotice].find(s => s === state.warning) ?? "";
  for (const item of Array.isArray(state.layouts) ? state.layouts : []) {
    const root = parseTree(item?.root);
    if (!root || typeof item.id !== "string" || !item.id.trim() || ids.has(item.id) ||
        typeof item.name !== "string" || !item.name.trim()) {
      warning = skippedNotice;
      continue;
    }
    ids.add(item.id);
    layouts.push({ ...modesOf(item), root, id: item.id, name: item.name.trim() });
  }
  const root = parseTree(state.root);
  const activePresetId = state.activePresetId;
  if (!root || typeof activePresetId !== "string" || !ids.has(activePresetId)) {
    return { ...initial, warning: invalidNotice };
  }
  return { ...initial, root, activePresetId, locked: state.locked === true, warning };
}
