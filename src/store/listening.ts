import { create } from "zustand";
import type { Track } from "@/types/track";

export interface Listen {
  id: string;
  trackId: string;
  title: string;
  artist: string;
  startedAt: number;
  listenedMs: number;
}

interface HistoryState {
  since: number;
  paused: boolean;
  ready: boolean;
  error: boolean;
  active: Listen | null;
  finished: Listen[];
  latest: ReadonlyMap<string, number>;
}

const settingsKey = "seraph-listening-settings";
const initial = { since: Date.now(), paused: false };

function preferences() {
  try {
    if (typeof window === "undefined") return initial;
    const saved = JSON.parse(localStorage.getItem(settingsKey) ?? "null");
    return {
      since: Number.isSafeInteger(saved?.since) && saved.since > 0 ? saved.since : initial.since,
      paused: saved?.paused === true,
    };
  } catch {
    return initial;
  }
}

export const useListening = create<HistoryState>(() => ({
  ...preferences(), ready: false, error: false, active: null, finished: [], latest: new Map(),
}));

const { getState, setState } = useListening;
function failed() {
  setState({ error: true, ready: true });
}

function saveSettings() {
  const { since, paused } = getState();
  try {
    localStorage.setItem(settingsKey, JSON.stringify({ since, paused }));
  } catch {
    failed();
  }
}

// 独立于播放器存档与随机避重。长曲只更新一条记录，避免每秒重写整份历史。
let database: Promise<IDBDatabase> | undefined;
let generation = 0;
export function openHistory() {
  if (database) return;
  saveSettings();
  const epoch = generation;
  database = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("seraph-listening", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("plays", { keyPath: "id" });
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  void database.then(db => {
    const request = db.transaction("plays").objectStore("plays").getAll();
    request.onerror = failed;
    request.onsuccess = () => {
      if (epoch !== generation) return;
      const rows: Listen[] = request.result.filter(row =>
        typeof row?.trackId === "string" && typeof row.title === "string" && typeof row.artist === "string" &&
        Number.isSafeInteger(row.startedAt) && Number.isFinite(row.listenedMs) && row.listenedMs >= 0
      );
      rows.sort((a, b) => b.startedAt - a.startedAt);
      const latest = new Map(getState().latest);
      for (const row of rows) if (!latest.has(row.trackId)) latest.set(row.trackId, row.startedAt);
      setState({ ready: true, finished: getState().finished.concat(rows), latest });
    };
  }).catch(failed);
}

function write(row: Listen | null) {
  void database?.then(db => {
    const transaction = db.transaction("plays", "readwrite");
    transaction.onabort = failed;
    const plays = transaction.objectStore("plays");
    if (row) plays.put(row);
    else plays.clear();
  }).catch(failed);
}

// 按确认播放的时间段计时，不累加进度条位移。缓冲与用户暂停分别控制。
let running = false;
let buffering = false;
let mark: number | null = null;
let selection = -1;

export function checkpoint() {
  const { active } = getState();
  if (!active || mark === null) return;
  const now = performance.now();
  const next = { ...active, listenedMs: active.listenedMs + Math.max(0, now - mark) };
  mark = now;
  setState({ active: next });
  write(next);
}

function updateClock() {
  checkpoint();
  mark = running && !buffering && getState().active ? performance.now() : null;
}

export function pauseListen() {
  running = false;
  updateClock();
}

export function setBuffering(value: boolean) {
  buffering = value;
  updateClock();
}

function closeRecord() {
  pauseListen();
  const { active, finished } = getState();
  if (active) setState({ active: null, finished: [active, ...finished] });
}

export function finishListen(trackId?: string) {
  if (trackId && getState().active?.trackId !== trackId) return;
  closeRecord();
  buffering = false;
}

export function startListen(track: Track, manualSelection: number, resume = false) {
  const { active, paused } = getState();
  if (paused) return;
  // 同曲重新点播也可能由引擎发出 Resumed，显式选曲要另起一条。
  if (!resume || active?.trackId !== track.id || manualSelection !== selection) {
    closeRecord();
    if (!resume) buffering = false;
    selection = manualSelection;
    const startedAt = Date.now();
    const row = {
      id: crypto.randomUUID(), trackId: track.id, title: track.title, artist: track.artist,
      startedAt, listenedMs: 0,
    };
    setState({ active: row, latest: new Map(getState().latest).set(track.id, startedAt) });
    write(row);
  }
  running = true;
  updateClock();
}

export function setRecordingPaused(paused: boolean, playing: Track | null, manualSelection: number) {
  if (paused === getState().paused) return;
  if (paused) closeRecord();
  setState({ paused });
  saveSettings();
  if (!paused && playing) startListen(playing, manualSelection, true);
}

export function clearHistory() {
  generation++;
  mark = null;
  running = false;
  setState({ since: Date.now(), ready: true, active: null, finished: [], latest: new Map() });
  saveSettings();
  write(null);
}
