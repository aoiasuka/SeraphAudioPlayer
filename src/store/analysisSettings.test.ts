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
});
