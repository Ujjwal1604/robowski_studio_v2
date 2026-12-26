import React, { createContext, useContext, useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  RunState,
  RunResult,
  LibraryReagent,
  SavedRun,
  VerifiedFix,
  TlcSet,
  TlcImageEntry,
} from '../types';
import * as Core from '../engine';
import { writeToSaveFolder } from '../utils/folderSave';
import { exportFilenameForKind } from '../utils/exportFilename';
import { putTlcImage, getAllSetImages, getImagesForSets } from './tlcStorage';
import {
  exampleState,
  normalize,
  validate,
  buildRows,
  buildDataPayload,
  dataFor,
} from './runPayload';
import {
  loadSavedRuns,
  saveSavedRuns,
  loadSavedLib,
  saveSavedLib,
  mergeLibraries,
  loadLibTombstones,
  saveLibTombstones,
  pruneLibTombstones,
  loadConfirmedPlates,
  saveConfirmedPlates,
  loadDraftState,
  saveDraftState,
  loadDraftTlcSets,
  saveDraftTlcSets,
  loadSavedTheme,
  saveTheme,
} from './storage';
import { parseLibrarySpreadsheet } from './importers';

export { exampleState, normalize, validate, buildRows, buildDataPayload, dataFor };

function defaultTlcSet(): TlcSet {
  return {
    uid: 'set_' + Math.random().toString(36).slice(2, 10),
    name: 'Set 1',
    cfg: null,
    cfgName: '',
    frameW: Core.LANE_FRAME_WIDTH,
    frontPx: null,
    frontAuto: {},
    originPx: null,
    originAuto: {},
    imgs: {},
  };
}

export interface AppContextType {
  state: RunState;
  setState: React.Dispatch<React.SetStateAction<RunState>>;
  run: RunResult | null;
  err: string | null;
  missing: string[];
  invalid: Set<string>;
  allEmpty: boolean;
  triPending: boolean;
  triMeta: any[];
  triBlank: Set<number>;
  rowsCache: number[][];
  setOf: number[];
  vialFocus: { label: string; rows: Set<number> } | null;
  setVialFocus: (focus: { label: string; rows: Set<number> } | null) => void;
  visited: Record<string, boolean>;
  setVisited: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  fixes: VerifiedFix[];
  fixesDone: boolean;
  fixesBusy: boolean;
  whyNot: string[];
  view: string;
  setView: (v: string) => void;
  page: number;
  setPage: (p: number | ((prev: number) => number)) => void;
  filterBad: boolean;
  setFilterBad: (b: boolean | ((prev: boolean) => boolean)) => void;
  status: 'draft' | 'exported';
  setStatus: (s: 'draft' | 'exported') => void;
  runsList: SavedRun[];
  lib: LibraryReagent[];
  runFilter: string;
  setRunFilter: (f: string) => void;
  runSearch: string;
  setRunSearch: (s: string) => void;
  compareIds: string[];
  setCompareIds: React.Dispatch<React.SetStateAction<string[]>>;
  compareMode: 'wells' | 'runs';
  setCompareMode: React.Dispatch<React.SetStateAction<'wells' | 'runs'>>;
  compareWells: Core.WellCompareSlotRef[];
  setCompareWells: React.Dispatch<React.SetStateAction<Core.WellCompareSlotRef[]>>;
  addWellToCompare: (
    slot: { runId?: string; plateIndex: number; wellIndex: number },
    navigate?: boolean
  ) => void;
  openWellCompare: (
    slots: Array<{ runId?: string; plateIndex: number; wellIndex: number }>
  ) => void;
  theme: 'light' | 'dark';
  toggleTheme: () => void;
  toast: (msg: string, undo?: () => void) => void;
  spotProminence: number;
  setSpotProminence: (v: number) => void;
  toastState: { msg: string; undo?: () => void; id: number } | null;
  clearToast: () => void;
  previewModal: { kind: string; data?: any } | null;
  openPreview: (kind: string, data?: any) => void;
  closePreview: () => void;
  setPath: (path: string, val: any) => void;
  renameReagent: (i: number, newCode: string) => boolean;
  moveReagent: (i: number, dir: -1 | 1) => void;
  removeReagent: (i: number) => void;
  addReagent: () => void;
  addSet: () => void;
  dupSet: (i: number) => void;
  removeSet: (i: number) => void;
  unimport: () => void;
  toggleExcludedRow: (comboIndex: number) => void;
  excludeRows: (comboIndices: number[]) => void;
  includeRows: (comboIndices: number[]) => void;
  keepOnlyRows: (comboIndices: number[]) => void;
  restoreAllRows: () => void;
  setCompactExcluded: (compact: boolean) => void;
  applyFix: (fixIndex: number) => void;
  findFixes: () => void;
  saveRun: (asNew?: boolean) => Promise<void>;
  delRun: (id: string) => Promise<void>;
  putRun: (r: SavedRun) => Promise<void>;
  putLib: (item: Partial<LibraryReagent> & { id: string; name: string }) => Promise<void>;
  delLib: (id: string) => Promise<void>;
  startNewRun: () => void;
  openRun: (id: string) => void;
  dupRun: (id: string) => void;
  importLibraryFile: (f: File) => Promise<void>;
  restoreBackupFile: (f: File) => Promise<void>;
  importRobotFile: (f: File) => Promise<void>;
  importGeneratorFile: (f: File) => Promise<void>;
  downloadExport: (kind: string) => Promise<void>;
  draftSavedAt: number;
  platesOk: () => boolean;
  confirmPlates: () => void;
  unconfirmPlates: () => void;
  inlineRanges: boolean;
  tlcSets: TlcSet[];
  setTlcSets: React.Dispatch<React.SetStateAction<TlcSet[]>>;
  activeTlcStatus: 'ready' | 'pending';
  exportRobowskiArchive: () => Promise<boolean>;
  importRobowskiArchiveFile: (f: File) => Promise<boolean>;
  targetWell: { wellIndex: number; plateIndex?: number; setUid?: string; source?: 'palette' | 'heatmap' | 'combinations' | 'advisor' } | null;
  setTargetWell: (w: { wellIndex: number; plateIndex?: number; setUid?: string; source?: 'palette' | 'heatmap' | 'combinations' | 'advisor' } | null) => void;
  // Whole-app Personal Lab PC Python Backend
  backendUrl: string;
  backendStatus: Core.PythonBackendStatus | null;
  backendPanelOpen: boolean;
  setBackendPanelOpen: React.Dispatch<React.SetStateAction<boolean>>;
  backendSyncing: boolean;
  backendRevision: number;
  connectBackend: (rawUrl: string) => Promise<Core.PythonBackendStatus>;
  disconnectBackend: () => void;
  syncWithBackend: (overrideUrl?: string, opts?: { silent?: boolean }) => Promise<void>;
}

const AppContext: React.Context<AppContextType | null> =
  (globalThis as any).__ROBOWSKI_APP_CONTEXT__ ||
  ((globalThis as any).__ROBOWSKI_APP_CONTEXT__ = createContext<AppContextType | null>(null));

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [theme, setTheme] = useState<'light' | 'dark'>(loadSavedTheme);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    saveTheme(theme);
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setTheme((t) => (t === 'dark' ? 'light' : 'dark'));
  }, []);

  const [toastState, setToastState] = useState<{ msg: string; undo?: () => void; id: number } | null>(
    null
  );
  const toastTimeoutRef = useRef<any>(null);

  const toast = useCallback((msg: string, undo?: () => void) => {
    if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
    const id = Date.now();
    setToastState({ msg, undo, id });
    const dur = undo ? 9000 : Math.max(3200, msg.length * 55);
    toastTimeoutRef.current = setTimeout(() => {
      setToastState(null);
    }, dur);
  }, []);

  const clearToast = useCallback(() => {
    if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
    setToastState(null);
  }, []);

  const [state, setState] = useState<RunState>(loadDraftState);
  const [status, setStatus] = useState<'draft' | 'exported'>('draft');
  const [view, setView] = useState<string>('setup');
  const [visited, setVisited] = useState<Record<string, boolean>>({ setup: true });
  const [page, setPage] = useState<number>(0);
  const [filterBad, setFilterBad] = useState<boolean>(false);
  // Spot-detection sensitivity shared by the TLC view, CSV export and the plate heatmap.
  const [spotProminence, setSpotProminence] = useState<number>(() => {
    const p = loadDraftTlcSets()?.[0]?.spotProminence;
    return typeof p === 'number' && Number.isFinite(p) ? p : 0.28;
  });
  const [vialFocus, setVialFocus] = useState<{ label: string; rows: Set<number> } | null>(null);
  const [targetWell, setTargetWell] = useState<{ wellIndex: number; plateIndex?: number; setUid?: string; source?: 'palette' | 'heatmap' | 'combinations' | 'advisor' } | null>(null);
  const [runFilter, setRunFilter] = useState<string>('all');
  const [runSearch, setRunSearch] = useState<string>('');
  const [compareIds, setCompareIds] = useState<string[]>([]);
  const [compareMode, setCompareMode] = useState<'wells' | 'runs'>('wells');
  const [compareWells, setCompareWells] = useState<Core.WellCompareSlotRef[]>([]);
  const [previewModal, setPreviewModal] = useState<{ kind: string; data?: any } | null>(null);
  const [draftSavedAt, setDraftSavedAt] = useState<number>(Date.now());

  // Storage
  const [runsList, setRunsList] = useState<SavedRun[]>(loadSavedRuns);
  const [lib, setLib] = useState<LibraryReagent[]>(loadSavedLib);
  // TLC sets are auto-saved (like the run draft) so lanes and hand-placed spots survive a page reload
  const [tlcSets, setTlcSets] = useState<TlcSet[]>(() => {
    const draft = loadDraftTlcSets();
    if (draft) {
      try {
        return draft.map((s: any) => Core.deserializeTlcSetMeta(s));
      } catch {
        // fall through to an empty set
      }
    }
    return [defaultTlcSet()];
  });

  // Global Personal Lab PC Python Backend state
  const [backendUrl, setBackendUrl] = useState<string>(() => Core.getPythonBackendUrl());
  const [backendStatus, setBackendStatus] = useState<Core.PythonBackendStatus | null>(null);
  const [backendPanelOpen, setBackendPanelOpen] = useState<boolean>(false);
  const [backendSyncing, setBackendSyncing] = useState<boolean>(false);
  const [backendRevision, setBackendRevision] = useState<number>(0);

  const runsListRef = useRef<SavedRun[]>(runsList);
  const libRef = useRef<LibraryReagent[]>(lib);
  useEffect(() => {
    runsListRef.current = runsList;
  }, [runsList]);
  useEffect(() => {
    libRef.current = lib;
  }, [lib]);

  // Auto-save TLC sets (debounced, and flushed when the page is closed or reloaded)
  const tlcDraftRef = useRef<{ sets: TlcSet[]; prom: number }>({ sets: tlcSets, prom: 0.28 });
  const tlcDraftTimerRef = useRef<any>(null);
  const flushTlcDraft = useCallback(() => {
    if (tlcDraftTimerRef.current) {
      clearTimeout(tlcDraftTimerRef.current);
      tlcDraftTimerRef.current = null;
    }
    const { sets, prom } = tlcDraftRef.current;
    try {
      saveDraftTlcSets(sets.map((s) => Core.serializeTlcSet(s, prom)));
    } catch {
      // never block the UI on a storage error
    }
  }, []);
  useEffect(() => {
    tlcDraftRef.current = { sets: tlcSets, prom: spotProminence };
    if (tlcDraftTimerRef.current) clearTimeout(tlcDraftTimerRef.current);
    tlcDraftTimerRef.current = setTimeout(flushTlcDraft, 500);
  }, [tlcSets, spotProminence, flushTlcDraft]);
  useEffect(() => {
    window.addEventListener('pagehide', flushTlcDraft);
    window.addEventListener('beforeunload', flushTlcDraft);
    return () => {
      window.removeEventListener('pagehide', flushTlcDraft);
      window.removeEventListener('beforeunload', flushTlcDraft);
      flushTlcDraft();
    };
  }, [flushTlcDraft]);

  const activeTlcStatus: 'ready' | 'pending' = useMemo(() => {
    const hasImgs = tlcSets.some((s) => Core.tlcSetHasAnyImages(s));
    return hasImgs ? 'ready' : 'pending';
  }, [tlcSets]);

  // Computation results
  const [run, setRun] = useState<RunResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [missing, setMissing] = useState<string[]>([]);
  const [invalid, setInvalid] = useState<Set<string>>(new Set());
  const [allEmpty, setAllEmpty] = useState<boolean>(false);
  const [triPending, setTriPending] = useState<boolean>(false);
  const [triMeta, setTriMeta] = useState<any[]>([]);
  const [triBlank, setTriBlank] = useState<Set<number>>(new Set());
  const [rowsCache, setRowsCache] = useState<number[][]>([]);
  const [setOf, setSetOf] = useState<number[]>([]);
  const [fixes, setFixes] = useState<VerifiedFix[]>([]);
  const [fixesDone, setFixesDone] = useState<boolean>(false);
  const [fixesBusy, setFixesBusy] = useState<boolean>(false);
  const [whyNot, setWhyNot] = useState<string[]>([]);

  const fixTimerRef = useRef<any>(null);

  // Compute on state change
  useEffect(() => {
    const v = validate(state);
    const m = v.m;
    const inv = v.inv;
    const emptyCheck =
      state.mode === 'triplet'
        ? state.reagents.every((r) => r.stock === '' || r.stock == null) && !state.tri?.groups.length
        : !state.imported &&
          state.reagents.every((r) => r.stock === '' || r.stock == null) &&
          (state.sets || []).every((s) => s.items.every((it) => it.min === '' || it.min == null));

    setMissing(m);
    setInvalid(emptyCheck ? new Set() : inv);
    setAllEmpty(emptyCheck);

    const blankCheck = m.length > 0;

    // Save draft
    saveDraftState(state);
    setDraftSavedAt(Date.now());

    if (blankCheck) {
      setRun(null);
      setRowsCache([]);
      setSetOf([]);
      if (fixTimerRef.current) clearTimeout(fixTimerRef.current);
      setFixes([]);
      setWhyNot([]);
      setFixesDone(false);
      setFixesBusy(false);
      setTriPending(false);
      setErr(
        emptyCheck
          ? state.mode === 'triplet'
            ? 'Fill in the stock concentrations of the reagents you use and add some groups to see the plate.'
            : 'Fill in the reagents and the vial-set ranges to see the checks, combinations and deck.'
          : 'Still to fill in: ' + m.slice(0, 5).join(', ') + (m.length > 5 ? ' …' : '') + '.'
      );
      return;
    }

    let tb: any = null;
    let localRowsCache: number[][] = [];
    let localSetOf: number[] = [];
    let localTriBlank = new Set<number>();
    let localTriMeta: any[] = [];

    if (state.mode === 'triplet') {
      try {
        tb = Core.triBuildRows(state);
      } catch (e: any) {
        setRun(null);
        setRowsCache([]);
        setSetOf([]);
        setTriMeta([]);
        setTriBlank(new Set());
        setFixes([]);
        setErr(e.message);
        return;
      }
      if (!tb) {
        setTriPending(true);
        setRun(null);
        setRowsCache([]);
        setSetOf([]);
        setTriMeta([]);
        setTriBlank(new Set());
        setFixes([]);
        setErr('Assign a group to at least one section to see the volumes.');
        return;
      }
      localRowsCache = tb.rows;
      localTriBlank = tb.blank;
      localTriMeta = tb.meta;
      localSetOf = tb.rows.map(() => 0);
      setTriPending(false);
    } else {
      try {
        const b = buildRows(state);
        localRowsCache = b.rows;
        localSetOf = b.setOf;
      } catch (e: any) {
        setRun(null);
        setRowsCache([]);
        setSetOf([]);
        setFixes([]);
        setErr(e.message);
        return;
      }
    }

    setRowsCache(localRowsCache);
    setSetOf(localSetOf);
    setTriBlank(localTriBlank);
    setTriMeta(localTriMeta);

    try {
      const payload = buildDataPayload(state, localRowsCache, localTriBlank, localTriMeta);
      const computedRun = Core.buildRun(payload);
      setRun(computedRun);
      setErr(null);

      // Verified fix search trigger
      setFixes([]);
      setWhyNot([]);
      setFixesDone(false);
      setFixesBusy(false);
      if (fixTimerRef.current) clearTimeout(fixTimerRef.current);

      if (computedRun && computedRun.blockingIssues > 0 && computedRun.reactions <= 300) {
        fixTimerRef.current = setTimeout(() => {
          try {
            setFixes(Core.suggestFixes(payload));
          } catch (e) {
            setFixes([]);
          }
          try {
            setWhyNot(Core.explainNoFix(payload));
          } catch (e) {
            setWhyNot([]);
          }
          setFixesDone(true);
          setFixesBusy(false);
        }, 250);
      }
    } catch (e: any) {
      setRun(null);
      setErr(e.message);
    }
  }, [state]);

  const snap = useCallback(() => {
    const s = JSON.stringify(state);
    return () => {
      setState(JSON.parse(s));
    };
  }, [state]);

  const setPath = useCallback((path: string, val: any) => {
    setState((prev) => {
      const next = JSON.parse(JSON.stringify(prev));
      const p = path.split('.');
      let o: any = next;
      for (let i = 0; i < p.length - 1; i++) {
        if (o[p[i]] === undefined) o[p[i]] = {};
        o = o[p[i]];
      }
      o[p[p.length - 1]] = val;
      if (path === 'tri.reps') Core.triSync(next);
      return next;
    });
  }, []);

  const renameReagent = useCallback(
    (i: number, raw: string): boolean => {
      const nc = String(raw).trim();
      const r = state.reagents[i];
      const old = r.code;
      if (nc === old) return true;
      let msg = '';
      if (!/^[A-Za-z0-9_-]{1,24}$/.test(nc)) msg = 'A code can only use letters, numbers, _ and -.';
      else if (/_N2?$/i.test(nc)) msg = 'Codes ending in _N or _N2 are reserved for diluted stocks.';
      else if (nc.toLowerCase() === 'solvent') msg = "'solvent' is reserved for the reaction solvent.";
      else if (state.reagents.some((x, j) => j !== i && x.code.toLowerCase() === nc.toLowerCase())) {
        msg = 'Another reagent already uses that code.';
      }
      if (msg) {
        toast(msg);
        return false;
      }
      const u = snap();
      setState((prev) => {
        const next = JSON.parse(JSON.stringify(prev));
        const auto = (g: any) =>
          g.members.filter(Boolean).join('+') + (g.scale > 1 ? ' (' + g.scale + ' eq)' : '');
        next.tri?.groups.forEach((g: any) => {
          const wasAuto =
            g.derived && (g.name === auto(g) || g.name.startsWith(auto(g) + ' #'));
          const suffix = g.name.slice(auto(g).length);
          g.members = g.members.map((m: string) => (m === old ? nc : m));
          if (wasAuto) g.name = auto(g) + suffix;
        });
        next.tri?.adds.forEach((a: any) => {
          if (a.code === old) a.code = nc;
        });
        next.reagents[i].code = nc;
        return next;
      });
      toast(`Renamed ${old} to ${nc}.`, u);
      return true;
    },
    [state.reagents, toast, snap]
  );

  const moveReagent = useCallback((i: number, dir: -1 | 1) => {
    setState((prev) => {
      const j = i + dir;
      if (j < 0 || j >= prev.reagents.length) return prev;
      const next = JSON.parse(JSON.stringify(prev));
      const tmp = next.reagents[i];
      next.reagents[i] = next.reagents[j];
      next.reagents[j] = tmp;
      next.sets?.forEach((set: any) => {
        const itTmp = set.items[i];
        set.items[i] = set.items[j];
        set.items[j] = itTmp;
      });
      return next;
    });
  }, []);

  const removeReagent = useCallback(
    (i: number) => {
      const u = snap();
      const nm = state.reagents[i]?.code || '';
      setState((prev) => {
        const next = JSON.parse(JSON.stringify(prev));
        next.reagents.splice(i, 1);
        next.sets?.forEach((set: any) => set.items.splice(i, 1));
        Core.triSync(next);
        return next;
      });
      toast(`Removed reagent ${nm}.`, u);
    },
    [state.reagents, toast, snap]
  );

  const addReagent = useCallback(() => {
    setState((prev) => {
      const next = JSON.parse(JSON.stringify(prev));
      const n = next.reagents.length;
      const have = new Set(next.reagents.map((r: any) => r.code));
      const single = Array.from({ length: 26 }, (_, k) => String.fromCharCode(65 + k)).find(
        (c) => !have.has(c)
      );
      const code =
        next.mode === 'triplet'
          ? single || 'R' + (n + 1)
          : n < 26
          ? String.fromCharCode(65 + n) + String.fromCharCode(65 + n)
          : 'R' + (n + 1);

      next.reagents.push({
        code,
        name: '',
        molarMass: 100,
        density: 0,
        stock: 100,
        solvent: next.reactionSolvent || 'ethanol',
        pipettingMode: 'empty',
      });
      next.sets?.forEach((set: any, si: number) =>
        set.items.push({
          on: si === 0,
          min: next.mode === 'equivalence' ? 0.1 : 1,
          step: next.mode === 'equivalence' ? 0.1 : 1,
          max: next.mode === 'equivalence' ? 0.2 : 2,
        })
      );
      return next;
    });
  }, []);

  const addSet = useCallback(() => {
    setState((prev) => {
      const next = JSON.parse(JSON.stringify(prev));
      const sets = next.sets || [];
      const last = sets[sets.length - 1] || {
        name: 'Set 1',
        items: next.reagents.map(() => ({ on: true, min: 1, step: 1, max: 2 })),
      };
      sets.push({
        name: 'Set ' + (sets.length + 1),
        items: JSON.parse(JSON.stringify(last.items)),
      });
      next.sets = sets;
      return next;
    });
  }, []);

  const dupSet = useCallback((i: number) => {
    setState((prev) => {
      const next = JSON.parse(JSON.stringify(prev));
      const src = next.sets[i];
      next.sets.splice(i + 1, 0, {
        name: src.name + ' copy',
        items: JSON.parse(JSON.stringify(src.items)),
      });
      return next;
    });
  }, []);

  const removeSet = useCallback(
    (i: number) => {
      const u = snap();
      setState((prev) => {
        const next = JSON.parse(JSON.stringify(prev));
        next.sets.splice(i, 1);
        return next;
      });
      toast('Set removed.', u);
    },
    [toast, snap]
  );

  const unimport = useCallback(() => {
    const u = snap();
    setState((prev) => {
      const next = JSON.parse(JSON.stringify(prev));
      delete next.imported;
      next.randomize = true;
      return next;
    });
    toast('Imported vials discarded.', u);
  }, [toast, snap]);

  const toggleExcludedRow = useCallback(
    (comboIndex: number) => {
      const u = snap();
      let nowExcluded = false;
      setState((prev) => {
        const cur = new Set<number>(Array.isArray(prev.excludedRows) ? prev.excludedRows : []);
        if (cur.has(comboIndex)) {
          cur.delete(comboIndex);
          nowExcluded = false;
        } else {
          cur.add(comboIndex);
          nowExcluded = true;
        }
        const sorted = [...cur].sort((a, b) => a - b);
        const next: RunState = { ...prev, excludedRows: sorted.length ? sorted : undefined };
        if (sorted.length === 0) delete next.compactExcluded;
        return next;
      });
      toast(
        nowExcluded ? `Skipped condition #${comboIndex + 1} (recalculated stocks & tips).` : `Restored condition #${comboIndex + 1}.`,
        u
      );
    },
    [toast, snap]
  );

  const excludeRows = useCallback(
    (comboIndices: number[]) => {
      const unique = [...new Set(comboIndices.filter((n) => Number.isInteger(n) && n >= 0))];
      if (unique.length === 0) return;
      const u = snap();
      setState((prev) => {
        const cur = new Set<number>(Array.isArray(prev.excludedRows) ? prev.excludedRows : []);
        unique.forEach((n) => cur.add(n));
        const sorted = [...cur].sort((a, b) => a - b);
        return { ...prev, excludedRows: sorted };
      });
      toast(`Skipped ${unique.length} well${unique.length === 1 ? '' : 's'} (stocks & tips updated).`, u);
    },
    [toast, snap]
  );

  const includeRows = useCallback(
    (comboIndices: number[]) => {
      const unique = new Set(comboIndices.filter((n) => Number.isInteger(n) && n >= 0));
      if (unique.size === 0) return;
      const u = snap();
      setState((prev) => {
        const cur = new Set<number>(Array.isArray(prev.excludedRows) ? prev.excludedRows : []);
        unique.forEach((n) => cur.delete(n));
        const sorted = [...cur].sort((a, b) => a - b);
        const next: RunState = { ...prev, excludedRows: sorted.length ? sorted : undefined };
        if (sorted.length === 0) delete next.compactExcluded;
        return next;
      });
      toast(`Restored ${unique.size} well${unique.size === 1 ? '' : 's'}.`, u);
    },
    [toast, snap]
  );

  const keepOnlyRows = useCallback(
    (comboIndices: number[]) => {
      const keepSet = new Set(comboIndices.filter((n) => Number.isInteger(n) && n >= 0));
      if (keepSet.size === 0) return;
      const total = rowsCache.length || run?.totalConditions || run?.rows.length || 0;
      if (total === 0) return;
      const u = snap();
      const toExclude: number[] = [];
      for (let i = 0; i < total; i++) {
        if (!keepSet.has(i)) toExclude.push(i);
      }
      setState((prev) => {
        const next: RunState = {
          ...prev,
          excludedRows: toExclude.length ? toExclude : undefined,
        };
        if (toExclude.length === 0) delete next.compactExcluded;
        return next;
      });
      toast(
        `Keeping only ${keepSet.size} well${keepSet.size === 1 ? '' : 's'} (${toExclude.length} skipped; stocks & tips recalculated).`,
        u
      );
    },
    [rowsCache.length, run, toast, snap]
  );

  const restoreAllRows = useCallback(() => {
    const u = snap();
    setState((prev) => {
      const next: RunState = { ...prev };
      delete next.excludedRows;
      delete next.compactExcluded;
      return next;
    });
    toast('Restored all wells to active.', u);
  }, [toast, snap]);

  const setCompactExcluded = useCallback((compact: boolean) => {
    setState((prev) => ({ ...prev, compactExcluded: compact || undefined }));
  }, []);

  const applyFix = useCallback(
    (fixIndex: number) => {
      const f = fixes[fixIndex];
      if (!f) return;
      const u = snap();
      const { stocks, ...rest } = f.patch;
      setState((prev) => {
        const next = JSON.parse(JSON.stringify(prev));
        Object.assign(next, rest);
        if (stocks) {
          Object.entries(stocks).forEach(([k, v]) => {
            if (next.reagents[+k]) next.reagents[+k].stock = v;
          });
        }
        return next;
      });
      toast('Applied: ' + f.label, u);
    },
    [fixes, toast, snap]
  );

  const findFixes = useCallback(() => {
    if (!run) return;
    setFixesBusy(true);
    setTimeout(() => {
      try {
        const payload = buildDataPayload(state, rowsCache, triBlank, triMeta);
        setFixes(Core.suggestFixes(payload));
        setWhyNot(Core.explainNoFix(payload));
      } catch (e) {
        setFixes([]);
        setWhyNot([]);
      }
      setFixesDone(true);
      setFixesBusy(false);
    }, 40);
  }, [run, state, rowsCache, triBlank, triMeta]);

  // Whole-app bidirectional sync with Personal Lab PC Python Backend
  const syncWithBackend = useCallback(
    async (overrideUrl?: string, opts?: { silent?: boolean }) => {
      const targetUrl = (overrideUrl ?? Core.getPythonBackendUrl()).trim().replace(/\/+$/, '');
      if (!targetUrl) return;
      setBackendSyncing(true);
      try {
        const [remoteRuns, remoteLib] = await Promise.all([
          Core.fetchBackendRuns<SavedRun>(targetUrl),
          Core.fetchBackendLibrary<LibraryReagent>(targetUrl),
        ]);

        let mergedRunsCount = 0;
        let mergedLibCount = 0;
        let libChanged = 0;

        if (remoteRuns) {
          const byId = new Map<string, SavedRun>();
          for (const r of remoteRuns) {
            if (r?.id) byId.set(r.id, r);
          }
          const toPush: SavedRun[] = [];
          for (const local of runsListRef.current) {
            if (!local?.id) continue;
            const existing = byId.get(local.id);
            if (!existing || (local.updated || 0) > (existing.updated || 0)) {
              byId.set(local.id, local);
              toPush.push(local);
            }
          }
          const mergedRuns = Array.from(byId.values()).sort((a, b) => (b.updated || 0) - (a.updated || 0));
          mergedRunsCount = mergedRuns.length;
          setRunsList(mergedRuns);
          saveSavedRuns(mergedRuns);
          if (toPush.length > 0) {
            await Core.bulkSaveBackendRuns(toPush, targetUrl);
          }
        }

        if (remoteLib) {
          // Newest wins, the same way runs are merged. Without this the lab PC's copy always won,
          // so every edit made here - a density, a SMILES, a corrected name - was quietly
          // replaced by an older one on the next sync.
          const tombstones = pruneLibTombstones(loadLibTombstones());
          const {
            merged: mergedLib,
            toPush: toPushLib,
            toDelete: toDeleteLib,
            fromRemote: fromRemoteLib,
          } = mergeLibraries(remoteLib, libRef.current, tombstones);
          libChanged = fromRemoteLib.length;
          mergedLibCount = mergedLib.length;
          setLib(mergedLib);
          saveSavedLib(mergedLib);
          if (toPushLib.length > 0) {
            await Core.bulkSaveBackendLibrary(toPushLib, targetUrl);
          }
          // Carry the deletions made offline over to the lab PC, and only forget one once the lab
          // PC has actually taken it. A tombstone that never gets through expires on its own.
          const left = { ...tombstones };
          for (const id of toDeleteLib) {
            if (await Core.deleteBackendLibraryItem(id, targetUrl)) delete left[id];
          }
          saveLibTombstones(left);
        }

        const freshStatus = await Core.testPythonBackend(targetUrl);
        setBackendStatus(freshStatus);
        // This runs by itself on every page load. Staying quiet about a sync that changed nothing
        // is fine; staying quiet about one that rewrote the catalogue is how a list quietly turns
        // back into an older one with no idea why.
        if (libChanged > 0) {
          toast(
            `Lab PC sync brought in ${libChanged} reagent${
              libChanged === 1 ? '' : 's'
            }; your catalogue has changed.`
          );
        } else if (!opts?.silent) {
          toast(`Synced with Lab PC (${mergedRunsCount} runs, ${mergedLibCount} library reagents).`);
        }
      } finally {
        setBackendSyncing(false);
      }
    },
    [toast]
  );

  const connectBackend = useCallback(
    async (rawUrl: string): Promise<Core.PythonBackendStatus> => {
      const status = await Core.testPythonBackend(rawUrl);
      setBackendStatus(status);
      if (status.connected) {
        const saved = Core.setPythonBackendUrl(status.url);
        setBackendUrl(saved);
        setBackendRevision((v) => v + 1);
        await syncWithBackend(saved, { silent: true });
        toast(`Connected to Lab PC (RDKit ${status.rdkitVersion || ''}) — runs & library synced.`);
      } else {
        toast(status.error || 'Could not reach Lab PC server.');
      }
      return status;
    },
    [syncWithBackend, toast]
  );

  const disconnectBackend = useCallback(() => {
    Core.setPythonBackendUrl('');
    setBackendUrl('');
    setBackendStatus(null);
    setBackendRevision((v) => v + 1);
    toast('Disconnected Lab PC — using local browser storage and built-in predictor.');
  }, [toast]);

  // Auto-connect from ?lab=... bookmark link, or silently check saved Lab PC backend on startup
  useEffect(() => {
    let fromQuery = '';
    try {
      if (typeof window !== 'undefined') {
        const params = new URLSearchParams(window.location.search);
        fromQuery = (params.get('lab') || params.get('backend') || '').trim();
        if (fromQuery) {
          params.delete('lab');
          params.delete('backend');
          const qs = params.toString();
          const cleanPath = `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`;
          window.history.replaceState({}, '', cleanPath);
        }
      }
    } catch {}

    const target = fromQuery ? Core.normalizePythonBackendUrl(fromQuery) : Core.getPythonBackendUrl();
    if (!target) return;
    let active = true;
    Core.testPythonBackend(target).then((st) => {
      if (!active) return;
      setBackendStatus(st);
      if (st.connected) {
        if (fromQuery) {
          const saved = Core.setPythonBackendUrl(st.url);
          setBackendUrl(saved);
          setBackendRevision((v) => v + 1);
          toast(`Connected to Lab PC via link — runs & library synced.`);
        }
        void syncWithBackend(st.url, { silent: true });
      } else if (fromQuery) {
        setBackendPanelOpen(true);
        toast(st.error || 'Could not reach Lab PC link.');
      }
    });
    return () => {
      active = false;
    };
  }, [syncWithBackend, toast]);

  // Run library & Reagent Library Storage Helpers
  const putRun = useCallback(
    async (r: SavedRun) => {
      setRunsList((prev) => {
        const next = [...prev];
        const idx = next.findIndex((x) => x.id === r.id);
        if (idx < 0) next.unshift(r);
        else next[idx] = r;
        next.sort((a, b) => (b.updated || 0) - (a.updated || 0));
        saveSavedRuns(next);
        return next;
      });
      if (Core.getPythonBackendUrl()) {
        void Core.saveBackendRun(r);
      }
    },
    []
  );

  const delRun = useCallback(
    async (id: string) => {
      setRunsList((prev) => {
        const next = prev.filter((x) => x.id !== id);
        saveSavedRuns(next);
        return next;
      });
      if (Core.getPythonBackendUrl()) {
        void Core.deleteBackendRun(id);
      }
    },
    []
  );

  const putLib = useCallback(
    async (item: Partial<LibraryReagent> & { id: string; name: string }) => {
      let savedItem: LibraryReagent | null = null;
      setLib((prev) => {
        const next = [...prev];
        const idx = next.findIndex((x) => x.id === item.id);
        if (idx < 0) {
          savedItem = { ...item, updated: Date.now() } as LibraryReagent;
          next.push(savedItem);
        } else {
          savedItem = { ...next[idx], ...item, updated: Date.now() } as LibraryReagent;
          next[idx] = savedItem;
        }
        saveSavedLib(next);
        return next;
      });
      // Putting a reagent back makes any record of its deletion wrong.
      const tombstones = loadLibTombstones();
      if (tombstones[item.id] != null) {
        delete tombstones[item.id];
        saveLibTombstones(tombstones);
      }
      if (Core.getPythonBackendUrl() && savedItem) {
        void Core.saveBackendLibraryItem(savedItem);
      }
    },
    []
  );

  const delLib = useCallback(async (id: string) => {
    setLib((prev) => {
      const next = prev.filter((x) => x.id !== id);
      saveSavedLib(next);
      return next;
    });
    // Remember the deletion even when the lab PC takes it now: the call can fail, and this is
    // what stops the reagent walking back in on the next sync.
    const tombstones = pruneLibTombstones(loadLibTombstones());
    tombstones[id] = Date.now();
    saveLibTombstones(tombstones);
    if (Core.getPythonBackendUrl()) {
      void Core.deleteBackendLibraryItem(id).then((ok) => {
        if (!ok) return;
        const current = loadLibTombstones();
        delete current[id];
        saveLibTombstones(current);
      });
    }
  }, []);

  const saveRun = useCallback(
    async (asNew = false) => {
      if (!run && !triPending) {
        toast('Fix the input error first.');
        return;
      }
      const newId = asNew || !state.id ? Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4) : state.id;
      if (asNew || !state.id) {
        setState((prev) => ({ ...prev, id: newId }));
      }
      const ts = run ? null : Core.triStats(state);
      const stockCount = run ? Object.keys(run.stocks).length : Core.triUsedCodes(state).size;
      const tipsText = run
        ? `${run.tipCounts[50]} / ${run.tipCounts[300]} / ${run.tipCounts[1000]}`
        : '-';

      const sm: SavedRun = {
        id: newId,
        name: state.name,
        mode: state.mode,
        hood: state.hood,
        reactions: run
          ? state.mode === 'triplet'
            ? triMeta.filter((m) => !m.blank).length
            : run.reactions
          : ts?.wells || 0,
        plates: run ? run.plates : ts?.plates || 0,
        tips: tipsText,
        stocks: stockCount,
        codes: state.reagents.map((r) => r.code),
        colors: state.reagents.map((_, i) => Core.PAL[i % Core.PAL.length]),
        status,
        updated: Date.now(),
        state: JSON.parse(JSON.stringify(state)),
        tlc_status: activeTlcStatus,
        tlc_sets: tlcSets.map((s) => Core.serializeTlcSet(s, spotProminence)),
      };

      try {
        if (run) {
          sm.summary = Core.notebookSummary(run).reagents.map((x) => ({
            code: x.code,
            text: (x.name && x.name !== x.code ? x.name + ': ' : '') + x.use,
          }));
        }
      } catch (e) {}

      try {
        await putRun(sm);
        let note = '';
        const safeName = String(state.name || 'run').replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 40);
        const fr = await writeToSaveFolder(`${safeName}_${newId}.json`, JSON.stringify(sm, null, 2));
        if (fr === 'saved') note = ' Copy written to your save folder.';
        else if (fr === 'needs-permission') note = ' Save folder needs permission again (re-pick it in Export).';
        toast(`Saved "${state.name}".${note}`);
      } catch (e: any) {
        toast('Could not save: ' + (e?.message || e));
      }
    },
    [run, triPending, state, triMeta, status, activeTlcStatus, tlcSets, putRun, toast, spotProminence]
  );

  const startNewRun = useCallback(() => {
    const u = snap();
    setStatus('draft');
    const newState = normalize(exampleState());
    newState.name = 'new-run';
    setState(newState);
    setTlcSets([defaultTlcSet()]);
    setVisited({ setup: true });
    setView('setup');
    toast('Started a new run.', u);
  }, [snap, toast]);

  const openRun = useCallback(
    (id: string) => {
      const r = runsList.find((x) => x.id === id);
      if (r) {
        setStatus(r.status || 'draft');
        const st = normalize(JSON.parse(JSON.stringify(r.state)));
        st.id = r.id;
        setState(st);
        if (r.tlc_sets && r.tlc_sets.length > 0) {
          setTlcSets(r.tlc_sets.map((s: any) => Core.deserializeTlcSetMeta(s)));
          if (r.tlc_sets[0]?.spotProminence != null) {
            setSpotProminence(r.tlc_sets[0].spotProminence);
          }
        } else {
          setTlcSets([defaultTlcSet()]);
        }
        setVisited({ setup: true });
        setView('setup');
      }
    },
    [runsList, setSpotProminence]
  );

  const dupRun = useCallback(
    async (id: string) => {
      const r = runsList.find((x) => x.id === id);
      if (r) {
        setStatus('draft');
        const st = normalize(JSON.parse(JSON.stringify(r.state)));
        st.id = null;
        st.name = r.name + '-copy';
        setState(st);
        if (r.tlc_sets && r.tlc_sets.length > 0) {
          const duplicatedSets: TlcSet[] = [];
          for (const s of r.tlc_sets) {
            const newUid = 'set_' + Math.random().toString(36).slice(2, 10);
            const clonedMeta = Core.deserializeTlcSetMeta(JSON.parse(JSON.stringify(s)));
            clonedMeta.uid = newUid;
            duplicatedSets.push(clonedMeta);
            // Copy all image blobs across all plates in IndexedDB to the new set namespace
            const knownImgKeys: string[] = [];
            if (Array.isArray(s.imgMeta)) {
              for (const m of s.imgMeta) knownImgKeys.push(m.key);
            }
            if (Array.isArray((s as any).preRunImgMeta)) {
              for (const m of (s as any).preRunImgMeta) {
                knownImgKeys.push(Core.tlcPreRunStorageKey(m.key, 0));
              }
            }
            if (s.plateData && typeof s.plateData === 'object') {
              for (const [pStr, pd] of Object.entries(s.plateData as Record<string, any>)) {
                if (Array.isArray(pd?.imgMeta)) {
                  for (const m of pd.imgMeta) knownImgKeys.push(Core.tlcStorageKey(m.key, Number(pStr)));
                }
                if (Array.isArray(pd?.preRunImgMeta)) {
                  for (const m of pd.preRunImgMeta) {
                    knownImgKeys.push(Core.tlcPreRunStorageKey(m.key, Number(pStr)));
                  }
                }
              }
            }
            const oldImages = await getAllSetImages(s.uid, knownImgKeys);
            for (const oldImg of oldImages) {
              await putTlcImage(newUid, oldImg.key, oldImg.name, oldImg.blob);
            }
          }
          setTlcSets(duplicatedSets);
        } else {
          setTlcSets([defaultTlcSet()]);
        }
        setVisited({ setup: true });
        setView('setup');
        toast('Duplicated. Save it to keep the copy.');
      }
    },
    [runsList, toast]
  );

  // Deck plate confirmation check
  const plateSig = useCallback(() => {
    if (!run) return '';
    const d = run.deck;
    return JSON.stringify([state.hood, d.solvent_kind, d.solvent_plate, d.solvent_container, d.plates]);
  }, [run, state.hood]);

  const platesOk = useCallback(() => {
    if (!run) return false;
    const okList = loadConfirmedPlates();
    return okList.includes(plateSig());
  }, [run, plateSig]);

  const confirmPlates = useCallback(() => {
    const sig = plateSig();
    const okList = loadConfirmedPlates();
    if (!okList.includes(sig)) {
      okList.push(sig);
      saveConfirmedPlates(okList.slice(-50));
    }
    toast('Plate numbers confirmed for the ' + state.hood + ' hood.');
  }, [plateSig, state.hood, toast]);

  const unconfirmPlates = useCallback(() => {
    const sig = plateSig();
    const okList = loadConfirmedPlates();
    saveConfirmedPlates(okList.filter((x) => x !== sig));
  }, [plateSig]);

  // Preview & Download
  const openPreview = useCallback((kind: string, data?: any) => {
    setPreviewModal({ kind, data });
  }, []);

  const closePreview = useCallback(() => {
    setPreviewModal(null);
  }, []);

  const saveFileToDisk = async (name: string, data: any) => {
    try {
      const blob = data instanceof Blob ? data : new Blob([data]);
      const url = URL.createObjectURL(blob);
      const el = document.createElement('a');
      el.href = url;
      el.download = name;
      document.body.appendChild(el);
      el.click();
      el.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      toast('Downloaded ' + name);
      return true;
    } catch (e: any) {
      toast('Could not download ' + name + ': ' + (e?.message || e));
      return false;
    }
  };

  const downloadExport = useCallback(
    async (kind: string) => {
      if (!run || run.blockingIssues > 0) return;
      try {
        let ok = false;
        const runTitle = state.name || run.runName;
        const exportDate = Core.localDate();
        const outName = exportFilenameForKind(kind, runTitle, exportDate);
        if (kind === 'xlsx') {
          ok = await saveFileToDisk(
            outName,
            Core.workbookBytes({ ...buildDataPayload(state, rowsCache, triBlank, triMeta), state, exportDate }, run)
          );
        } else if (kind === 'bench') {
          ok = await saveFileToDisk(
            outName,
            Core.benchSheetHtml(run, exportDate)
          );
        } else if (kind === 'nb') {
          const pngBytes = await Core.notebookCardPngBytes(run, exportDate);
          ok = await saveFileToDisk(outName, pngBytes);
        } else if (kind === 'stock') {
          ok = await saveFileToDisk(outName, Core.stockCsv(run, Core.stockSteps(run)));
        } else if (kind === 'load') {
          ok = await saveFileToDisk(outName, Core.loadCsv(Core.deckSteps(run)));
        } else if (kind === 'tlc') {
          ok = await saveFileToDisk(outName, Core.tlcLaneCsv(run));
        } else if (kind === 'png') {
          const png = await Core.runCardPngBytes(run);
          ok = await saveFileToDisk(outName, png);
        } else if (kind === 'zip') {
          let png: Uint8Array | null = null;
          try {
            png = await Core.runCardPngBytes(run);
          } catch (e) {}
          ok = await saveFileToDisk(outName, Core.packageBytes(run, png));
        } else if (kind === 'robowski') {
          const imageBlobs = await getImagesForSets(tlcSets);
          const archiveBytes = await Core.buildRobowskiArchive(state, run, tlcSets, imageBlobs);
          ok = await saveFileToDisk(outName, archiveBytes);
        }
        if (ok) {
          setStatus('exported');
          if (state.id) {
            const r = runsList.find((x) => x.id === state.id);
            if (r) {
              r.exports = r.exports || [];
              r.exports.push({ t: Date.now(), kind });
              if (r.exports.length > 50) r.exports = r.exports.slice(-50);
              r.status = 'exported';
              r.updated = Date.now();
              await putRun(r);
            }
          }
        }
      } catch (e: any) {
        toast('Export failed: ' + e.message);
      }
    },
    [run, state, tlcSets, rowsCache, triBlank, triMeta, runsList, putRun, toast]
  );

  const exportRobowskiArchive = useCallback(async (): Promise<boolean> => {
    if (!run || run.blockingIssues > 0) {
      toast('Fix blocking issues before exporting archive.');
      return false;
    }
    try {
      toast('Packaging .robowski experiment archive…');
      const imageBlobs = await getImagesForSets(tlcSets);
      const archiveBytes = await Core.buildRobowskiArchive(state, run, tlcSets, imageBlobs);
      const filename = exportFilenameForKind('robowski', state.name || run.runName);
      const ok = await saveFileToDisk(filename, archiveBytes);
      if (ok) {
        setStatus('exported');
        if (state.id) {
          const r = runsList.find((x) => x.id === state.id);
          if (r) {
            r.exports = r.exports || [];
            r.exports.push({ t: Date.now(), kind: 'robowski' });
            r.status = 'exported';
            r.updated = Date.now();
            await putRun(r);
          }
        }
      }
      return ok;
    } catch (e: any) {
      toast('Could not export archive: ' + (e?.message || e));
      return false;
    }
  }, [run, state, tlcSets, runsList, putRun, toast]);

  const importRobowskiArchiveFile = useCallback(
    async (file: File): Promise<boolean> => {
      try {
        toast('Opening .robowski archive…');
        const ab = await file.arrayBuffer();
        const parsed = await Core.parseRobowskiArchive(ab);

        // Put images into IndexedDB
        for (const img of parsed.tlcImages) {
          await putTlcImage(img.uid, img.key, img.name, img.blob);
        }

        // Reconstruct TLC sets (including per-plate images & metadata)
        const reconstructedSets: TlcSet[] = [];
        for (const s of parsed.tlcSets) {
          let reconstructed = Core.deserializeTlcSetMeta(s);
          const matchingImages = parsed.tlcImages.filter((im) => im.uid === s.uid);
          for (const matched of matchingImages) {
            const { plateIndex: pIdx, channel, isPreRun } = Core.parseTlcStorageKey(matched.key);
            try {
              const bmp = await createImageBitmap(matched.blob);
              const metaList = isPreRun
                ? (pIdx === 0 ? (s as any).preRunImgMeta : s.plateData?.[pIdx]?.preRunImgMeta)
                : (pIdx === 0 ? s.imgMeta : s.plateData?.[pIdx]?.imgMeta);
              const matchedMeta = Array.isArray(metaList)
                ? metaList.find((m: any) => m.key === channel)
                : null;
              const entryName = matchedMeta?.name || matched.name;
              reconstructed = Core.updateTlcPlateSlice(reconstructed, pIdx, (slice) =>
                isPreRun
                  ? { preRunImgs: { ...(slice.preRunImgs || {}), [channel]: { name: entryName, bmp } } }
                  : { imgs: { ...slice.imgs, [channel]: { name: entryName, bmp } } }
              );
            } catch {}
          }
          reconstructedSets.push(reconstructed);
        }

        if (reconstructedSets.length > 0) {
          setTlcSets(reconstructedSets);
        } else {
          setTlcSets([defaultTlcSet()]);
        }

        // Set state
        const st = normalize(parsed.state);
        if (!st.id) {
          st.id = Math.random().toString(36).slice(2, 10);
        }
        setState(st);
        setVisited({ setup: true, tlc: true });
        setView('tlc');

        // Add or update in saved runs
        const newRun: SavedRun = {
          id: st.id,
          name: st.name,
          mode: st.mode,
          hood: st.hood,
          reactions: parsed.manifest.summary?.reactions || 0,
          plates: parsed.manifest.summary?.plates || 1,
          tips: '-',
          stocks: 0,
          codes: st.reagents.map((r) => r.code),
          colors: st.reagents.map((_, i) => Core.PAL[i % Core.PAL.length]),
          status: 'exported',
          updated: Date.now(),
          state: st,
          tlc_status: parsed.tlcStatus,
          tlc_sets: parsed.tlcSets,
        };
        await putRun(newRun);

        if (parsed.tlcStatus === 'pending') {
          toast(
            `Restored "${st.name}". Note: ⚠️ TLC data is pending (drop plate photos here when ready).`
          );
        } else {
          toast(`Restored "${st.name}" with TLC plate images and analysis.`);
        }
        return true;
      } catch (e: any) {
        toast('Could not open .robowski file: ' + (e?.message || e));
        return false;
      }
    },
    [putRun, toast]
  );

  // File import routines
  const importLibraryFile = useCallback(
    async (f: File) => {
      try {
        const res = await parseLibrarySpreadsheet(f, lib);
        if (!res) {
          toast(
            "Couldn't find the columns. The file needs a name column and a molar mass column (g/mol). Use the Template button for an example."
          );
          return;
        }
        setLib(res.nextLib);
        saveSavedLib(res.nextLib);
        if (Core.getPythonBackendUrl()) {
          void Core.bulkSaveBackendLibrary(res.nextLib);
        }
        toast(`Library: ${res.added} added, ${res.updated} updated.`);
      } catch (e: any) {
        toast('Could not read that file: ' + e.message);
      }
    },
    [lib, toast]
  );

  const restoreBackupFile = useCallback(
    async (f: File) => {
      try {
        if (f.size > 50e6) throw new Error('that file is too large to be a backup');
        const pack = JSON.parse(await f.text());
        if (
          !pack ||
          pack.format !== 'robowski-studio-backup' ||
          !Array.isArray(pack.runs) ||
          !Array.isArray(pack.library)
        ) {
          throw new Error('this is not a Robowski Studio backup file');
        }
        let added = 0,
          updated = 0,
          kept = 0,
          libAdded = 0,
          skipped = 0;
        for (const r of pack.runs) {
          if (
            !r ||
            typeof r.id !== 'string' ||
            typeof r.name !== 'string' ||
            !r.state ||
            !Array.isArray(r.state.reagents)
          ) {
            skipped++;
            continue;
          }
          const ex = runsList.find((x) => x.id === r.id);
          if (!ex) {
            await putRun(r);
            added++;
          } else if ((+r.updated || 0) > (+ex.updated || 0)) {
            await putRun(r);
            updated++;
          } else {
            kept++;
          }
        }
        const names = new Set(lib.map((x) => String(x.name).trim().toLowerCase()));
        for (const x of pack.library) {
          if (!x || !String(x.name || '').trim()) {
            skipped++;
            continue;
          }
          const k = String(x.name).trim().toLowerCase();
          if (names.has(k)) continue;
          names.add(k);
          await putLib({
            ...x,
            id: lib.some((y) => y.id === x.id) ? Math.random().toString(36).slice(2, 10) : x.id,
          });
          libAdded++;
        }
        toast(
          `Restored: ${added} run${added === 1 ? '' : 's'} added, ${updated} updated, ${kept} already up to date; ${libAdded} reagent${
            libAdded === 1 ? '' : 's'
          } added${skipped ? '; ' + skipped + ' unreadable entries skipped' : ''}.`
        );
      } catch (e: any) {
        toast('Could not restore: ' + (e?.message || e));
      }
    },
    [runsList, lib, putRun, putLib, toast]
  );

  const importRobotFile = useCallback(
    async (f: File) => {
      try {
        let d: any;
        let isGen = false;
        try {
          d = await Core.importRobotWorkbook(f);
        } catch (robotErr: any) {
          try {
            d = await Core.importGenerator(f);
            isGen = true;
          } catch {
            throw robotErr;
          }
        }

        if (isGen) {
          const st = exampleState();
          Object.assign(
            st,
            { name: f.name.replace(/\.xlsx$/i, '') },
            {
              mode: d.mode,
              vialVolume: d.vialVolume,
              threshold: d.threshold,
              dilutionFactor: d.dilutionFactor,
              reactionSolvent: d.reactionSolvent,
              reagents: d.reagents.map((r: any) => ({
                code: r.code,
                name: r.name,
                molarMass: r.molarMass,
                density: r.density,
                stock: r.stock,
                solvent: r.solvent,
                min: r.min,
                step: r.step,
                max: r.max,
                pipettingMode: 'empty',
              })),
            }
          );
          delete st.sets;
          const normalized = normalize(st);
          normalized.id = null;
          setState(normalized);
          setView('setup');
          toast('Imported generator ' + f.name);
          return;
        }

        // If savedState is present in robowski_meta, restore the exact full RunState verbatim!
        if (d.savedState && typeof d.savedState === 'object') {
          const normalizedState = normalize(d.savedState);
          normalizedState.id = null;
          setState(normalizedState);
          setView('setup');
          toast('Restored full run state from ' + f.name);
          return;
        }

        const st = exampleState();
        const mode = d.mode || 'concentration';
        Object.assign(st, {
          name: d.name,
          mode,
          vialVolume: d.vialVolume,
          threshold: d.threshold,
          dilutionFactor: d.dilutionFactor,
          reactionSolvent: d.reactionSolvent,
          randomize: false,
          solventAfter: d.solventAfter,
          reagents: d.reagents,
          imported: { name: d.name, rows: d.rows, skipped: d.skipped },
        });
        delete st.sets;
        if (d.deckPlates) st.deckPlates = d.deckPlates;
        if (d.temperatureC != null && Number.isFinite(Number(d.temperatureC))) {
          st.temperatureC = Number(d.temperatureC);
          if (st.eln) st.eln.temperatureC = Number(d.temperatureC);
        }
        if (mode === 'triplet' && d.tri) {
          st.tri = d.tri;
        }
        const normalizedState = normalize(st);
        normalizedState.id = null;
        setState(normalizedState);
        setView('setup');
        toast(
          `Opened ${f.name} (${mode} mode, ${d.rows.length} wells)` +
            (d.modeSource === 'layout' || d.modeSource === 'numbers'
              ? ' - mode guessed from the layout, please check it.'
              : '')
        );
      } catch (e: any) {
        toast('Could not read that workbook: ' + (e?.message || e));
      }
    },
    [toast, setState, setView]
  );

  const importGeneratorFile = useCallback(
    async (f: File) => {
      return importRobotFile(f);
    },
    [importRobotFile]
  );

  const addWellToCompare = useCallback(
    (
      slot: { runId?: string; plateIndex: number; wellIndex: number },
      navigate: boolean = false
    ) => {
      const runId = slot.runId || Core.CURRENT_RUN_ID;
      setCompareWells((prev) => {
        const exists = prev.some(
          (x) =>
            x.runId === runId &&
            x.plateIndex === slot.plateIndex &&
            x.wellIndex === slot.wellIndex
        );
        if (exists) return prev;
        return [
          ...prev,
          {
            uid: `slot_${Math.random().toString(36).slice(2, 9)}`,
            runId,
            plateIndex: slot.plateIndex,
            wellIndex: slot.wellIndex,
          },
        ];
      });
      setCompareMode('wells');
      if (navigate) {
        setView('compare');
        window.scrollTo(0, 0);
      } else {
        toast(`Added P${slot.plateIndex + 1} · ${Core.wellLabel(slot.wellIndex)} to Compare.`);
      }
    },
    [toast]
  );

  const openWellCompare = useCallback(
    (slots: Array<{ runId?: string; plateIndex: number; wellIndex: number }>) => {
      setCompareWells(
        slots.map((s, idx) => ({
          uid: `slot_${idx}_${Math.random().toString(36).slice(2, 7)}`,
          runId: s.runId || Core.CURRENT_RUN_ID,
          plateIndex: s.plateIndex,
          wellIndex: s.wellIndex,
        }))
      );
      setCompareMode('wells');
      setView('compare');
      window.scrollTo(0, 0);
    },
    []
  );

  const inlineRanges = !state.imported && state.mode !== 'triplet' && (state.sets?.length || 0) === 1;

  return (
    <AppContext.Provider
      value={{
        state,
        setState,
        run,
        err,
        missing,
        invalid,
        allEmpty,
        triPending,
        triMeta,
        triBlank,
        rowsCache,
        setOf,
        vialFocus,
        setVialFocus,
        visited,
        setVisited,
        fixes,
        fixesDone,
        fixesBusy,
        whyNot,
        view,
        setView,
        page,
        setPage,
        filterBad,
        setFilterBad,
        status,
        setStatus,
        runsList,
        lib,
        runFilter,
        setRunFilter,
        runSearch,
        setRunSearch,
        compareIds,
        setCompareIds,
        compareMode,
        setCompareMode,
        compareWells,
        setCompareWells,
        addWellToCompare,
        openWellCompare,
        theme,
        toggleTheme,
        toast,
        spotProminence,
        setSpotProminence,
        toastState,
        clearToast,
        previewModal,
        openPreview,
        closePreview,
        setPath,
        renameReagent,
        moveReagent,
        removeReagent,
        addReagent,
        addSet,
        dupSet,
        removeSet,
        unimport,
        toggleExcludedRow,
        excludeRows,
        includeRows,
        keepOnlyRows,
        restoreAllRows,
        setCompactExcluded,
        applyFix,
        findFixes,
        saveRun,
        delRun,
        putRun,
        putLib,
        delLib,
        startNewRun,
        openRun,
        dupRun,
        importLibraryFile,
        restoreBackupFile,
        importRobotFile,
        importGeneratorFile,
        downloadExport,
        draftSavedAt,
        platesOk,
        confirmPlates,
        unconfirmPlates,
        inlineRanges,
        tlcSets,
        setTlcSets,
        activeTlcStatus,
        exportRobowskiArchive,
        importRobowskiArchiveFile,
        targetWell,
        setTargetWell,
        backendUrl,
        backendStatus,
        backendPanelOpen,
        setBackendPanelOpen,
        backendSyncing,
        backendRevision,
        connectBackend,
        disconnectBackend,
        syncWithBackend,
      }}
    >
      {children}
    </AppContext.Provider>
  );
};

export const useApp = () => {
  const context = useContext(AppContext);
  if (!context) throw new Error('useApp must be used within AppProvider');
  return context;
};
