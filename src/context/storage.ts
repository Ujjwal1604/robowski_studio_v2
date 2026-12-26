// Robowski Studio - Storage Persistence Helpers
import { LibraryReagent, RunState, SavedRun } from '../types';
import { normalize, exampleState } from './runPayload';
import type { SolventBottle, StockPrepSettings } from '../engine';

const RUNS_KEY = 'rs.runs';
const LIB_KEY = 'rs.lib';
const PLATES_OK_KEY = 'rs.platesOk';
const DRAFT_KEY = 'rs.draft2';
const DRAFT_TLC_KEY = 'rs.draftTlc1';
const THEME_KEY = 'rs.theme';
const DRAFT_STOCK_PREP_KEY = 'rs.draftStockPrep1';
const LIB_TOMBSTONES_KEY = 'rs.libDeleted1';

/**
 * How long a deletion is remembered. A deletion has to outlive being offline, but not forever:
 * once the lab PC has honoured it the record is dropped anyway, and this is only the backstop for
 * one that never got through.
 */
export const LIB_TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export function loadSavedRuns(): SavedRun[] {
  try {
    return JSON.parse(localStorage.getItem(RUNS_KEY) || '[]');
  } catch (e) {
    return [];
  }
}

export function saveSavedRuns(runs: SavedRun[]): void {
  try {
    localStorage.setItem(RUNS_KEY, JSON.stringify(runs));
  } catch (e) {}
}

export const DEFAULT_LIBRARY: LibraryReagent[] = [
  { id: 'l1', name: 'amine', molarMass: 211.26, density: 0 },
  { id: 'l2', name: 'ethyl acetoacetate', molarMass: 130.14, density: 1.03 },
  { id: 'l3', name: 'iodine', molarMass: 253.81, density: 0 },
  { id: 'l4', name: 'indene oxide', molarMass: 132.162, density: 0 },
  { id: 'l5', name: 'p-toluic acid', molarMass: 136.15, density: 0 },
];

/**
 * The demo reagents are for a browser that has never seen this app. An empty catalogue is not the
 * same thing: it is a catalogue someone emptied, and handing those five back silently undoes the
 * deletion - and worse, the next edit saves them into the real catalogue for good. So the fallback
 * hangs on whether the key exists, not on whether the list has anything in it.
 */
/**
 * Reagents deleted here, by id, with when. Without this a deletion made while the lab PC was
 * unreachable simply came back on the next sync: the lab PC still had the reagent, and a deletion
 * leaves nothing behind for the merge to compare against.
 */
export type LibTombstones = Record<string, number>;

export function loadLibTombstones(): LibTombstones {
  try {
    const parsed = JSON.parse(localStorage.getItem(LIB_TOMBSTONES_KEY) || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: LibTombstones = {};
    for (const [id, at] of Object.entries(parsed)) {
      if (typeof id === 'string' && Number.isFinite(at as number)) out[id] = at as number;
    }
    return out;
  } catch (e) {
    return {};
  }
}

export function saveLibTombstones(t: LibTombstones): void {
  try {
    localStorage.setItem(LIB_TOMBSTONES_KEY, JSON.stringify(t));
  } catch (e) {}
}

/** Drops records of deletions old enough that nothing can still be carrying the reagent. */
export function pruneLibTombstones(t: LibTombstones, now = Date.now()): LibTombstones {
  const out: LibTombstones = {};
  for (const [id, at] of Object.entries(t)) {
    if (now - at < LIB_TOMBSTONE_TTL_MS) out[id] = at;
  }
  return out;
}

/**
 * Folds the lab PC's library into this browser's, newest copy of each reagent winning, and says
 * which local ones the lab PC has not got or has an older copy of.
 *
 * A reagent with no `updated` was saved before that field existed and counts as the oldest
 * possible, so any edit made since beats it.
 *
 * A reagent deleted here stays deleted, unless the lab PC's copy was changed after the deletion -
 * then somebody worked on it later and it comes back. `toDelete` is what the lab PC must be told
 * to drop.
 *
 * Two rules matter more than they look:
 *
 * A tie goes to this browser. Everything saved before reagents carried an `updated` field counts
 * as time zero, on both sides, so "newest wins" alone left every one of those ties to the lab PC -
 * which is the old bug exactly, just quieter. The catalogue is edited here, so what is on the
 * screen wins unless the lab PC's copy is strictly newer, and it is pushed over.
 *
 * The order follows this browser's list, with anything only the lab PC has added after it. The
 * merged list used to come out in the lab PC's order, so a sync silently reshuffled the catalogue
 * even when every reagent in it survived.
 */
export function mergeLibraries(
  remote: LibraryReagent[],
  local: LibraryReagent[],
  tombstones: LibTombstones = {}
): {
  merged: LibraryReagent[];
  toPush: LibraryReagent[];
  toDelete: string[];
  /** Ids this browser took from the lab PC: either new here, or the lab PC's copy won. */
  fromRemote: string[];
} {
  const remoteById = new Map<string, LibraryReagent>();
  for (const item of remote || []) {
    if (item?.id) remoteById.set(item.id, item);
  }

  const byId = new Map<string, LibraryReagent>();
  const toPush: LibraryReagent[] = [];
  const fromRemote: string[] = [];
  const localIds = new Set<string>();
  // This browser's order first, so the catalogue stays as you left it.
  for (const item of local || []) {
    if (!item?.id) continue;
    localIds.add(item.id);
    const theirs = remoteById.get(item.id);
    if (theirs && (theirs.updated || 0) > (item.updated || 0)) {
      byId.set(item.id, theirs);
      fromRemote.push(item.id);
    } else {
      // This browser's copy won, so the lab PC gets it.
      byId.set(item.id, item);
      toPush.push(item);
    }
  }
  // Then whatever only the lab PC has.
  for (const [id, item] of remoteById) {
    if (!byId.has(id)) {
      byId.set(id, item);
      fromRemote.push(id);
    }
  }

  const toDelete: string[] = [];
  for (const [id, deletedAt] of Object.entries(tombstones)) {
    // Here again means it was put back, so the record of the deletion is stale.
    if (localIds.has(id)) continue;
    const remoteItem = byId.get(id);
    if (!remoteItem) continue;
    if ((remoteItem.updated || 0) > deletedAt) continue;
    byId.delete(id);
    toDelete.push(id);
  }

  return {
    merged: Array.from(byId.values()),
    toPush,
    toDelete,
    fromRemote: fromRemote.filter((id) => !toDelete.includes(id)),
  };
}

export function loadSavedLib(): LibraryReagent[] {
  try {
    const raw = localStorage.getItem(LIB_KEY);
    if (raw == null) return DEFAULT_LIBRARY;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
  } catch (e) {}
  return DEFAULT_LIBRARY;
}

export function saveSavedLib(lib: LibraryReagent[]): void {
  try {
    localStorage.setItem(LIB_KEY, JSON.stringify(lib));
  } catch (e) {}
}

export function loadConfirmedPlates(): string[] {
  try {
    return JSON.parse(localStorage.getItem(PLATES_OK_KEY) || '[]');
  } catch (e) {
    return [];
  }
}

export function saveConfirmedPlates(signatures: string[]): void {
  try {
    localStorage.setItem(PLATES_OK_KEY, JSON.stringify(signatures));
  } catch (e) {}
}

export function loadDraftState(): RunState {
  try {
    const saved = localStorage.getItem(DRAFT_KEY);
    if (saved) {
      const d = JSON.parse(saved);
      if (d && d.reagents && d.reagents.length >= 2) return normalize(d);
    }
  } catch (e) {}
  return normalize(exampleState());
}

export function saveDraftState(st: RunState): void {
  try {
    localStorage.setItem(DRAFT_KEY, JSON.stringify(st));
  } catch (e) {}
}

/**
 * Auto-saved TLC sets of the current (unsaved) workspace: lane grids, hand-placed / checked spots,
 * origin/front settings and image names. The photos themselves live in IndexedDB keyed by set uid,
 * so restoring these records lets the TLC tab reload its images after a page refresh.
 */
export function loadDraftTlcSets(): any[] | null {
  try {
    const saved = localStorage.getItem(DRAFT_TLC_KEY);
    if (!saved) return null;
    const arr = JSON.parse(saved);
    return Array.isArray(arr) && arr.length > 0 ? arr : null;
  } catch (e) {
    return null;
  }
}

export function saveDraftTlcSets(serializedSets: any[]): boolean {
  try {
    localStorage.setItem(DRAFT_TLC_KEY, JSON.stringify(serializedSets));
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * The stock preparation worksheet of the catalogue tab: what is ticked, the target concentration
 * and vial volume, the solvent bottles, and the balance readings typed so far. Every other tab
 * keeps a draft across a refresh, and losing a page of weighings to an accidental reload is worse
 * than losing a half-filled form, so this one does too.
 *
 * Kept loose on purpose: an older draft missing a field is merged over the defaults by the view
 * rather than thrown away.
 */
export interface StockPrepDraft {
  settings?: Partial<StockPrepSettings>;
  bottles?: SolventBottle[];
  vialPlate?: number;
  /** Library ids that were ticked. Ids of substrates since deleted are ignored on load. */
  selectedIds?: string[];
  /** Balance readings as typed, keyed by library id, so a half-typed number survives too. */
  masses?: Record<string, string>;
  /** Of those, the ones filled from the suggestion rather than weighed. */
  assumedIds?: string[];
}

export function loadStockPrepDraft(): StockPrepDraft | null {
  try {
    const saved = localStorage.getItem(DRAFT_STOCK_PREP_KEY);
    if (!saved) return null;
    const d = JSON.parse(saved);
    if (!d || typeof d !== 'object') return null;
    return {
      settings: d.settings && typeof d.settings === 'object' ? d.settings : undefined,
      bottles: Array.isArray(d.bottles) ? d.bottles : undefined,
      vialPlate: Number.isFinite(d.vialPlate) ? d.vialPlate : undefined,
      selectedIds: Array.isArray(d.selectedIds) ? d.selectedIds.filter((x: any) => typeof x === 'string') : undefined,
      masses: d.masses && typeof d.masses === 'object' ? d.masses : undefined,
      assumedIds: Array.isArray(d.assumedIds) ? d.assumedIds.filter((x: any) => typeof x === 'string') : undefined,
    };
  } catch (e) {
    return null;
  }
}

export function saveStockPrepDraft(draft: StockPrepDraft): void {
  try {
    localStorage.setItem(DRAFT_STOCK_PREP_KEY, JSON.stringify(draft));
  } catch (e) {}
}

export function loadSavedTheme(): 'light' | 'dark' {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
    if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
      return 'dark';
    }
  } catch (e) {}
  return 'light';
}

export function saveTheme(theme: 'light' | 'dark'): void {
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch (e) {}
}
