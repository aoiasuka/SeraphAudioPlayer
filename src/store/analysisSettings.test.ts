// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_ANALYSIS_SETTINGS,
  migrateAnalysisSettings,
  useAnalysisSettingsStore,
} from "./analysisSettings";
import { presets } from "@/lib/analysis/layoutProfiles";

describe("analysis settings store (v0.4.8)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useAnalysisSettingsStore.getState().resetAnalysisSettings();
  });

  it("defaults to all panels visible with bar levels and polar field", () => {
    const state = useAnalysisSettingsStore.getState();
    expect(state.panels).toEqual(DEFAULT_ANALYSIS_SETTINGS.panels);
    expect(state.levelsMode).toBe("bar");
    expect(state.fieldMode).toBe("polar");
    expect(state.fieldQualityMode).toBe("auto");
    expect(state.scopeTrigger).toBe(true);
  });

  it("toggles panel visibility and content switches independently", () => {
    const state = useAnalysisSettingsStore.getState();
    state.setPanelVisible("scope", false);
    state.setLevelsMode("vu");
    state.setLevelsShowPeak(false);
    state.setSpectrumShowPeakHold(false);
    const next = useAnalysisSettingsStore.getState();
    expect(next.panels.scope).toBe(false);
    expect(next.panels.spectrum).toBe(true);
    expect(next.levelsMode).toBe("vu");
    expect(next.levelsShowPeak).toBe(false);
    expect(next.spectrumShowPeakHold).toBe(false);
  });

  it("persists changes into localStorage for cross-restart memory", async () => {
    useAnalysisSettingsStore.getState().setLevelsMode("vu");
    useAnalysisSettingsStore.getState().setPanelVisible("field", false);
    // zustand persist 同步写；读回校验
    const raw = window.localStorage.getItem("seraph-analysis-settings");
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(raw!) as {
      state: unknown;
    };
    expect(migrateAnalysisSettings(parsed.state).levelsMode).toBe("vu");
    expect(migrateAnalysisSettings(parsed.state).panels.field).toBe(false);
  });

  it("resetAnalysisSettings restores defaults", () => {
    const state = useAnalysisSettingsStore.getState();
    state.setPanelVisible("loudness", false);
    state.setScopeSplit(true);
    state.resetAnalysisSettings();
    const next = useAnalysisSettingsStore.getState();
    expect(next.panels.loudness).toBe(true);
    expect(next.scopeSplit).toBe(false);
  });

  it("migrate falls back to defaults for corrupt fields", () => {
    const migrated = migrateAnalysisSettings({
      panels: { loudness: "yes", scope: false },
      loudnessTarget: 999,
      levelsMode: "nonsense",
      fieldMode: "lissajous",
      fieldQualityMode: "invalid-tier",
      scopeTrigger: 0,
    });
    expect(migrated.panels.loudness).toBe(true); // 坏值回默认
    expect(migrated.panels.scope).toBe(true); // 旧网格回到综合监看
    expect(migrated.loudnessTarget).toBe(-14);
    expect(migrated.levelsMode).toBe("bar");
    expect(migrated.fieldMode).toBe("lissajous");
    expect(migrated.fieldQualityMode).toBe("auto");
    expect(migrated.scopeTrigger).toBe(true);
  });
});

describe("分屏布局", () => {
  const state = useAnalysisSettingsStore.getState;
  beforeEach(() => state().resetAnalysisSettings());

  it("旧网格首次迁移后提示一次，保留非布局偏好", async () => {
    localStorage.setItem("seraph-analysis-settings", JSON.stringify({
      version: 2, state: { layoutMode: "custom", loudnessTarget: -16, fieldMode: "lissajous" },
    }));
    await useAnalysisSettingsStore.persist.rehydrate();
    expect(state()).toMatchObject({ root: presets[0].root, schemaVersion: 2, loudnessTarget: -16, fieldMode: "lissajous" });
    expect(state().warning).toContain("全新分屏布局");
    state().dismissWarning();
    await useAnalysisSettingsStore.persist.rehydrate();
    expect(state().warning).toBe("");
  });

  it("当前状态自动保存，个人快照保留保存时的可见性和模式", async () => {
    state().selectLayout("frequency");
    state().setSpectrogramMode("heat");
    state().saveLayout("频谱快照");
    const id = state().activePresetId;
    state().setPanelVisible("field", true);
    state().toggleLock();
    await useAnalysisSettingsStore.persist.rehydrate();
    expect(state().locked).toBe(true);
    expect(state().panels.field).toBe(true);
    state().selectLayout("monitor");
    state().selectLayout(id);
    expect(state().panels.field).toBe(false);
    expect(state().spectrogramMode).toBe("heat");
  });

  it("只保留 30 步，撤销后编辑会清空重做", () => {
    for (let i = 0; i < 35; i++) state().setPanelVisible("levels", i % 2 === 1);
    expect(state().past).toHaveLength(30);
    state().undo();
    expect(state().panels.levels).toBe(true);
    state().setPanelVisible("field", false);
    expect(state().future).toHaveLength(0);
    expect(JSON.parse(localStorage.getItem("seraph-analysis-settings")!).state).not.toHaveProperty("past");
  });

  it("重复选择模式或当前方案保留撤销和重做历史，仍可重新载入有改动的方案", async () => {
    state().setLevelsMode("vu");
    state().setLevelsMode("vu");
    expect(state().past).toHaveLength(1);
    state().undo();
    await useAnalysisSettingsStore.persist.rehydrate();
    state().setLevelsMode("bar");
    state().setFieldMode("polar");
    state().setSpectrogramMode("ridge");
    state().setScopeSplit(false);
    state().selectLayout("monitor");
    expect(state().past).toHaveLength(0);
    expect(state().future).toHaveLength(1);
    state().redo();
    expect(state().levelsMode).toBe("vu");
    state().selectLayout("monitor");
    expect(state().levelsMode).toBe("bar");
    expect(state().past).toHaveLength(2);
  });

  it("重命名和复制不改变当前调整，覆盖只更新当前个人方案，支持撤销和重启", async () => {
    state().saveLayout("监看");
    const id = state().activePresetId;
    state().setPanelVisible("scope", false);
    state().setLevelsMode("vu");
    state().renameLayout(id, "  混音  ");
    state().copyLayout(id, "备份");
    const copy = state().layouts[1]!;
    expect(copy.id).not.toBe(id);
    expect(copy.levelsMode).toBe("bar");
    expect(state().activePresetId).toBe(id);
    expect(state().panels.scope).toBe(false);
    state().overwriteLayout();
    expect(state().layouts[0]).toMatchObject({ id, name: "混音", levelsMode: "vu" });
    state().undo();
    expect(state().layouts[0]!.levelsMode).toBe("bar");
    expect(state().levelsMode).toBe("vu");
    state().redo();
    await useAnalysisSettingsStore.persist.rehydrate();
    state().selectLayout(copy.id);
    expect(state().panels.scope).toBe(true);
    state().selectLayout(id);
    expect(state().panels.scope).toBe(false);
    expect(state().levelsMode).toBe("vu");
  });

  it("预设不能覆盖或改名，重复名称和空名称不会产生历史", () => {
    state().overwriteLayout();
    state().saveLayout("方案");
    const id = state().activePresetId;
    state().saveLayout(" 方案 ");
    state().renameLayout(id, "综合监看");
    state().renameLayout("monitor", "测试");
    state().copyLayout(id, " ");
    state().copyLayout(id, "方案");
    state().overwriteLayout();
    expect(state().past).toHaveLength(1);
    expect(state().layouts.map(p => p.name)).toEqual(["方案"]);
  });
});
