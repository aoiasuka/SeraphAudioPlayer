/**
 * 应用配置一键导出 / 导入（v0.4.8 设置备份）。
 *
 * 导出：打包实时播放偏好（仅设置字段，不含
 * 收藏/歌单/播放痕迹等个人数据）、已保存的 EQ 与 DSP、声学分析设置。
 * 导入：结构校验后先暂存 sessionStorage 并重载界面；下次启动最早阶段
 * （main.tsx 首个 import 的 boot 模块调用 applyPendingConfigImport）才写回
 * localStorage——绕开 player persist 300ms 防抖在 pagehide flush 时用旧状态
 * 覆盖刚写入数据的竞态，也保证所有 store 水合时读到的已是导入值。
 */

import { ANALYSIS_SETTINGS_VERSION, readLayouts } from "./analysis/layoutProfiles";

export const CONFIG_EXPORT_KIND = "seraph-config";
export const CONFIG_EXPORT_VERSION = 1;
const PENDING_IMPORT_KEY = "seraph-config-import-pending";

/** W-07:配置导入文本长度上限,与后端 `MAX_CONFIG_FILE_BYTES` 同为 2 MB 口径。 */
const MAX_CONFIG_IMPORT_CHARS = 2 * 1024 * 1024;

const PLAYER_STATE_KEY = "seraph-player-state";
const EQ_STATE_KEY = "seraph-eq-state";
const ANALYSIS_STATE_KEY = "seraph-analysis-settings";

/** 纳入导出的 persist store（localStorage 键名） */
export const CONFIG_STORE_KEYS = [
  PLAYER_STATE_KEY,
  EQ_STATE_KEY,
  ANALYSIS_STATE_KEY,
] as const;

/**
 * player store 里属于"设置"的字段与类型（收藏 / 歌单 / 最近播放 / 播放位置
 * 等个人数据不导出，导入时也不会覆盖本机数据）。
 */
const PLAYER_SETTINGS_FIELDS: Record<string, "boolean" | "number" | "string"> = {
  volume: "number",
  isMuted: "boolean",
  previousVolume: "number",
  shuffleMode: "boolean",
  loopMode: "boolean",
  currentDeviceId: "string",
  driverKind: "string",
  replayGainMode: "string",
  followCover: "boolean",
  activeView: "string",
  smtcEnabled: "boolean",
  rememberPlayback: "boolean",
  autoUpdateCheck: "boolean",
  taskbarButtonsEnabled: "boolean",
  taskbarProgressEnabled: "boolean",
  taskbarLyricsEnabled: "boolean",
  taskbarLyricsClickThrough: "boolean",
  taskbarLyricsPosition: "number",
  // v0.6.0 歌词设置（排除规则是数组，单独在 pickPlayerSettings 里带上）
  lyricsSourcePriority: "string",
  preferTraditionalLyrics: "boolean",
  ttmlLyricsEnabled: "boolean",
  amllTtmlDbUrl: "string",
  amllTtmlDbCustom: "boolean",
  showLyricsTranslation: "boolean",
  showLyricsRoman: "boolean",
  lyricsFolder: "string",
  // B2 显示选项
  showLyricsCredits: "boolean",
  ignoreLyricsFileOffset: "boolean",
  // 流媒体页导入偏好
  bilibiliPreferDolbyAtmos: "boolean",
  bilibiliPreferFlac: "boolean",
  bilibiliRemuxWithFfmpeg: "boolean",
  // 取值由 store 水合时清洗（认不出的值回到 "first"）
  bilibiliMultiPageMode: "string",
};

interface PersistedEnvelope {
  state: Record<string, unknown>;
  version?: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 解析 zustand persist 落盘格式 { state, version }；坏结构返回 null */
function parseEnvelope(raw: string | null): PersistedEnvelope | null {
  if (!raw) return null;
  try {
    const parsed = asRecord(JSON.parse(raw));
    const state = parsed ? asRecord(parsed.state) : null;
    if (!parsed || !state) return null;
    return {
      state,
      version: typeof parsed.version === "number" ? parsed.version : undefined,
    };
  } catch {
    return null;
  }
}

/** 逐字段类型校验地挑出 player 设置字段 */
function pickPlayerSettings(state: Record<string, unknown>) {
  const picked: Record<string, unknown> = {};
  for (const [field, kind] of Object.entries(PLAYER_SETTINGS_FIELDS)) {
    if (typeof state[field] === kind) picked[field] = state[field];
  }
  if (Array.isArray(state.lyricsExcludeRules)) {
    picked.lyricsExcludeRules = state.lyricsExcludeRules;
  }
  return picked;
}

export interface ConfigExportFile {
  kind: string;
  app: string;
  version: number;
  exportedAt: string;
  stores: Record<string, PersistedEnvelope>;
}

/** 打包当前设置为导出 JSON 文本；一个 store 都没有（异常环境）返回 null */
export function buildConfigExport(now = new Date(), player?: Record<string, unknown>): string | null {
  if (typeof window === "undefined") return null;
  const stores: Record<string, PersistedEnvelope> = {};
  for (const key of CONFIG_STORE_KEYS) {
    const envelope = parseEnvelope(window.localStorage.getItem(key));
    if (key === PLAYER_STATE_KEY && player) {
      stores[key] = { state: pickPlayerSettings(player), version: envelope?.version };
      continue;
    }
    if (!envelope) continue;
    stores[key] =
      key === PLAYER_STATE_KEY
        ? { state: pickPlayerSettings(envelope.state), version: envelope.version }
        : envelope;
  }
  if (Object.keys(stores).length === 0) return null;
  const file: ConfigExportFile = {
    kind: CONFIG_EXPORT_KIND,
    app: "Seraph Audio Player",
    version: CONFIG_EXPORT_VERSION,
    exportedAt: now.toISOString(),
    stores,
  };
  return JSON.stringify(file, null, 2);
}

/**
 * 校验导入文本并抽出可用的 store 数据。
 * 抛出的 Error message 面向用户（中文），调用方直接展示。
 */
export function parseConfigImport(text: string): Record<string, PersistedEnvelope> {
  // W-07:后端 import_app_config 有 2 MB 上限,但 parseConfigImport 也被
  // 剪贴板/拖拽等路径调用。JSON.parse + 后续复制会产生数倍于原文的驻留,
  // 这里独立设一道上限,不依赖调用方是否走过后端。
  if (text.length > MAX_CONFIG_IMPORT_CHARS) {
    throw new Error("配置文件过大（超过 2 MB）");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("不是有效的 JSON 文件");
  }
  const root = asRecord(parsed);
  if (!root || root.kind !== CONFIG_EXPORT_KIND) {
    throw new Error("不是 Seraph 配置文件（kind 不匹配）");
  }
  if (typeof root.version === "number" && root.version > CONFIG_EXPORT_VERSION) {
    throw new Error(`配置文件版本较新（v${root.version}），请先升级应用`);
  }
  const rawStores = asRecord(root.stores);
  if (!rawStores) throw new Error("配置文件缺少 stores 数据");
  const stores: Record<string, PersistedEnvelope> = {};
  for (const key of CONFIG_STORE_KEYS) {
    const entry = asRecord(rawStores[key]);
    const state = entry ? asRecord(entry.state) : null;
    if (!entry || !state) continue;
    stores[key] = {
      state,
      version: typeof entry.version === "number" ? entry.version : undefined,
    };
  }
  if (Object.keys(stores).length === 0) {
    throw new Error("配置文件中没有可导入的设置");
  }
  return stores;
}

/** 把校验后的导入数据暂存到 sessionStorage，等下次启动应用 */
export function stashPendingImport(stores: Record<string, PersistedEnvelope>) {
  window.sessionStorage.setItem(PENDING_IMPORT_KEY, JSON.stringify(stores));
}

/**
 * 启动最早阶段调用：若上次会话留有待应用的导入配置，写入 localStorage。
 * player store 只覆盖设置字段（本机收藏 / 歌单 / 播放痕迹保留）。
 * 返回是否应用了导入。
 */
export function applyPendingConfigImport(): boolean {
  if (typeof window === "undefined") return false;
  let raw: string | null = null;
  try {
    raw = window.sessionStorage.getItem(PENDING_IMPORT_KEY);
    if (raw !== null) window.sessionStorage.removeItem(PENDING_IMPORT_KEY);
  } catch {
    return false;
  }
  if (!raw) return false;
  const pending = parseEnvelopeMap(raw);
  if (!pending) return false;

  for (const key of CONFIG_STORE_KEYS) {
    const imported = pending[key];
    if (!imported) continue;
    // W-02:这段跑在 boot 首个 import 的模块顶层——localStorage.setItem 在配额
    // 超限时会抛 QuotaExceededError,异常冒出模块求值即整个应用白屏启动。
    // 单个 store 写失败不该拖垮启动,吞掉继续处理下一个。
    try {
      if (key === PLAYER_STATE_KEY) {
        const existing = parseEnvelope(window.localStorage.getItem(key));
        const mergedState = {
          ...(existing?.state ?? {}),
          ...pickPlayerSettings(imported.state),
        };
        const version = existing?.version ?? imported.version;
        window.localStorage.setItem(
          key,
          JSON.stringify({ state: mergedState, version })
        );
      } else if (key === ANALYSIS_STATE_KEY) {
        const rest = { ...imported.state };
        for (const key of ["customLayout", "layoutMode", "activeId", "panels", "grid", "autoFill", "adaptive", "autoProfile", "presetModes"]) {
          delete rest[key];
        }
        const state = { ...rest, ...readLayouts(imported.state) };
        window.localStorage.setItem(key, JSON.stringify({ state, version: ANALYSIS_SETTINGS_VERSION }));
      } else {
        window.localStorage.setItem(
          key,
          JSON.stringify({ state: imported.state, version: imported.version })
        );
      }
    } catch {
      // 配额超限 / 隐私模式禁写：跳过该 store，保证应用仍能启动
    }
  }
  return true;
}

function parseEnvelopeMap(raw: string): Record<string, PersistedEnvelope> | null {
  try {
    const parsed = asRecord(JSON.parse(raw));
    if (!parsed) return null;
    const out: Record<string, PersistedEnvelope> = {};
    for (const key of CONFIG_STORE_KEYS) {
      const entry = asRecord(parsed[key]);
      const state = entry ? asRecord(entry.state) : null;
      if (!entry || !state) continue;
      out[key] = {
        state,
        version: typeof entry.version === "number" ? entry.version : undefined,
      };
    }
    return out;
  } catch {
    return null;
  }
}
