import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FlaskConical,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Upload,
} from 'lucide-react';
import { useApp } from '../../context/AppContext';
import { ChartExportBar } from '../ui/ChartExportBar';
import type { InteractiveChartSpec } from '../../utils/chartExport';
import { getCanonicalRunConditions } from '../../engine/conditions';
import { getRDKitInstance } from '../../utils/rdkit';
import {
  mergeNanoDropDatasets,
  parseNanoDropFile,
  type ParsedNanoDropDataset,
} from '../../utils/nanodropParser';
import {
  calibrateEpsilonScaleFromMeasured,
  compareMeasuredToPredictedWell,
  extractWellForPrediction,
  getSuggestedWellDisplay,
  isLikelyBlankSpectrumName,
  listMeasuredEpsilon,
  loadMeasuredEpsilonFromStorage,
  matchMeasuredDatasetToPlate,
  planDilutionSeries,
  formatPlanFactor,
  DEFAULT_TARGET_MIN_AU,
  DEFAULT_TARGET_MAX_AU,
  predictPlateUv,
  predictWellReactions,
  preprocessMeasuredForMatch,
  UV_PRED_WAVELENGTHS,
  type DilutionSizingBasis,
  type MeasuredReferenceSpec,
  type PlateSpectralMatchSummary,
  type PlateUvSummary,
  type SpectralMatchMappingMode,
  type WellPredictionResult,
  type WellSpectralMatchResult,
  type WellUvPrediction,
} from '../../engine/predictor';
import { PathlengthPicker } from './PathlengthPicker';
import {
  DEFAULT_UV_CONDITIONS,
  type UvMeasurementConditions,
} from '../../engine/predictor/uvConditions';
import { MeasuredEpsilonModal, type EpsilonCandidate } from './MeasuredEpsilonModal';
import { UvTermHelp, UvGlossaryCard } from './UvGlossary';
import type { RunResult, RunState } from '../../types';

interface PlateUvPredictorPanelProps {
  measuredDataset: ParsedNanoDropDataset | null;
  onMeasuredDatasetChange?: (dataset: ParsedNanoDropDataset | null) => void;
  /**
   * How the measured dataset was read: the cell, the blank, the baseline. Shared with the
   * spectrum viewer so the two tabs cannot be looking at the same file under different
   * assumptions. Left out, this panel keeps its own copy.
   */
  conditions?: UvMeasurementConditions;
  onConditionsChange?: (next: UvMeasurementConditions) => void;
  /**
   * A stand-in plate to predict instead of the run the user is building, used by the sample-list
   * tab. Everything downstream - the heatmap, the well cards, the spectra, the dilution column,
   * the CSV and the measured-spectrum calibration - is the same code either way.
   */
  stateOverride?: RunState | null;
  runOverride?: RunResult | null;
  /** Drawn above the controls, so a caller can put its own input box there. */
  header?: React.ReactNode;
  /** What to show when there is nothing to predict yet. */
  emptyState?: React.ReactNode;
  /**
   * Skips the reaction forecast. A sample list is one compound per well with nothing to react, so
   * running the predictor over it would only burn time.
   */
  skipReactionPrediction?: boolean;
  /**
   * Says the caller supplies the plate and nothing else may stand in for it. Without this the
   * panel falls back to the run the user is building, so the sample-list tab showed that run's
   * 54 wells - and its "add SMILES in Setup" prompt - to someone who had not pasted anything yet.
   * That answered a different question from the one the tab asks.
   */
  callerOwnsPlate?: boolean;
}

type HeatmapMetric = 'diagnostic' | 'lambda' | 'dilution' | 'peakAbs' | 'match';

const ROW_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];
const COLS = [1, 2, 3, 4, 5, 6, 7, 8, 9];

/** Stands in for "the caller owns the plate and has not given me one yet". */
const EMPTY_RUN = { rows: [], plates: 0 } as unknown as RunResult;

function downloadCsvFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function csvCell(v: string | number | null | undefined): string {
  const s = String(v ?? '');
  return /[,"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Map a wavelength (200–700 nm) to a clean perceptually distinct swatch color. */
function wavelengthToSwatch(wlNm: number | null): string {
  if (wlNm == null) return 'var(--soft)';
  if (wlNm < 260) return '#64748b';
  if (wlNm < 300) return '#4f46e5';
  if (wlNm < 340) return '#7c3aed';
  if (wlNm < 385) return '#9333ea';
  if (wlNm < 440) return '#2563eb';
  if (wlNm < 490) return '#0891b2';
  if (wlNm < 540) return '#059669';
  if (wlNm < 585) return '#ca8a04';
  if (wlNm < 630) return '#ea580c';
  return '#dc2626';
}

function interpolateMeasuredOnGrid(
  wavelengths: number[],
  values: number[],
  targetGrid: number[]
): Array<number | null> {
  const n = wavelengths.length;
  if (n === 0) return targetGrid.map(() => null);
  const wMin = wavelengths[0];
  const wMax = wavelengths[n - 1];
  return targetGrid.map((wl) => {
    if (wl < wMin || wl > wMax) return null;
    let lo = 0;
    let hi = n - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (wavelengths[mid] <= wl) lo = mid;
      else hi = mid;
    }
    const x0 = wavelengths[lo];
    const x1 = wavelengths[hi];
    const t = x1 > x0 ? (wl - x0) / (x1 - x0) : 0;
    const v = (values[lo] ?? 0) * (1 - t) + (values[hi] ?? 0) * t;
    return Number.isFinite(v) ? v : null;
  });
}

function formatDilutionFactor(f: number): string {
  if (f <= 1.01) return '1×';
  if (f >= 100) return `${Math.round(f)}×`;
  return Number.isInteger(f) ? `${f}×` : `${f.toFixed(1)}×`;
}

function formatAu(v: number): string {
  if (!Number.isFinite(v)) return '0.00';
  if (Math.abs(v) >= 100) return v.toFixed(0);
  if (Math.abs(v) >= 10) return v.toFixed(1);
  return v.toFixed(2);
}

export const PlateUvPredictorPanel: React.FC<PlateUvPredictorPanelProps> = ({
  measuredDataset,
  onMeasuredDatasetChange,
  conditions: conditionsProp,
  onConditionsChange,
  stateOverride,
  runOverride,
  header,
  emptyState,
  skipReactionPrediction,
  callerOwnsPlate,
}) => {
  const {
    state: appState,
    run: appRun,
    triMeta: appTriMeta,
    toast,
    setView,
  } = useApp();
  // A caller supplying its own plate replaces both, so nothing below has to know the difference.
  const usingOverride = Boolean(stateOverride && runOverride);
  const state = usingOverride ? (stateOverride as RunState) : appState;
  // A caller that owns the plate and has not supplied one yet has nothing to show, which is not
  // the same as the app's run being available to show instead. An empty run takes the panel down
  // to its empty state rather than quietly answering about a different plate.
  const run = usingOverride
    ? (runOverride as RunResult)
    : callerOwnsPlate
      ? (EMPTY_RUN as RunResult)
      : appRun;
  const triMeta = usingOverride ? [] : appTriMeta;
  const expFileInputRef = useRef<HTMLInputElement | null>(null);

  const [rdkit, setRdkit] = useState<any>(null);
  const [plateIndex, setPlateIndex] = useState<number>(0);
  const [selectedWellPos, setSelectedWellPos] = useState<number>(0);

  // Instrument & Beer-Lambert parameters
  // Cell, blank and baseline come from the measurement, not from this tab.
  const [localConditions, setLocalConditions] = useState<UvMeasurementConditions>(DEFAULT_UV_CONDITIONS);
  const conditions = conditionsProp ?? localConditions;
  const patchConditions = (patch: Partial<UvMeasurementConditions>) => {
    const next = { ...conditions, ...patch };
    if (onConditionsChange) onConditionsChange(next);
    else setLocalConditions(next);
  };
  const pathlengthCm = conditions.pathlengthCm;
  const setPathlengthCm = (cm: number) => patchConditions({ pathlengthCm: cm });
  const matchBlankId = conditions.blankSpectrumId;
  const setMatchBlankId = (id: string) => patchConditions({ blankSpectrumId: id });
  const zeroExpBaseline = conditions.zeroBaseline;
  const setZeroExpBaseline = (on: boolean) => patchConditions({ zeroBaseline: on });
  // 0.3-0.7 AU brackets 0.434, the absorbance at which a transmittance-noise-limited reading is
  // most accurate, while leaving about 3x of room under the 1.5 AU point where readings stop being
  // trustworthy. That margin matters because molar absorptivities here are class averages, not
  // measured values: see the epsilon scale below, which is how one measured well fixes them.
  // Shared with the spectrum viewer, which used to disagree with this panel. See uvTargets.ts.
  const [targetMinAu, setTargetMinAu] = useState<number>(DEFAULT_TARGET_MIN_AU);
  const [targetMaxAu, setTargetMaxAu] = useState<number>(DEFAULT_TARGET_MAX_AU);
  const [conversionPct, setConversionPct] = useState<number>(50);
  /**
   * Worst case, not the monitoring wavelength. You run the plate because you do not know the
   * conversion, so sizing on an assumed one is only right if you already had the answer - and the
   * two mistakes do not cost the same. Too dilute loses precision and you can re-read a stronger
   * aliquot; too concentrated saturates the detector and the number still looks reasonable.
   * The engine default stays 'diagnostic'; this is the bench preference, not a physics change.
   */
  const [dilutionBasis, setDilutionBasis] = useState<DilutionSizingBasis>('worst-case');
  const [epsilonScale, setEpsilonScale] = useState<number>(1.0);
  const [calibrationNote, setCalibrationNote] = useState<string | null>(null);
  const [epsModalOpen, setEpsModalOpen] = useState(false);
  /**
   * Bumped whenever the measured-ε library changes, purely so the plate forecast recomputes. The
   * library lives outside React, so nothing else would tell the memo below that it moved.
   */
  const [measuredEpsRev, setMeasuredEpsRev] = useState(0);

  const [heatmapMetric, setHeatmapMetric] = useState<HeatmapMetric>('diagnostic');

  // Spectrum display options
  const [viewDiluted, setViewDiluted] = useState<boolean>(true);
  const [wlWindow, setWlWindow] = useState<'full' | 'uv' | 'usable'>('full');
  const [showProductOnly, setShowProductOnly] = useState<boolean>(false);
  const [overlayEnabled, setOverlayEnabled] = useState<boolean>(true);
  const [matchMappingMode, setMatchMappingMode] = useState<SpectralMatchMappingMode>('auto');
  /**
   * Dilution typed in by hand for a well, overriding whatever its sample name says.
   *
   * This used to be a single number for the whole plate, starting at 10. A forecast that
   * recommends a different dilution per well cannot be checked against one number, and a default
   * of 10 meant that calibrating epsilon off a neat sample silently scaled the whole library
   * tenfold, with nothing on screen saying where the 10 came from.
   */
  const [manualDilutionByWell, setManualDilutionByWell] = useState<Record<number, number>>({});
  const [manualWellSpecs, setManualWellSpecs] = useState<Record<number, string>>({});
  const [normalizeOverlay, setNormalizeOverlay] = useState<boolean>(true);
  const [showResidualPlot, setShowResidualPlot] = useState<boolean>(true);
  const [hoverWlIdx, setHoverWlIdx] = useState<number | null>(null);
  const lastAutoJumpDatasetRef = useRef<ParsedNanoDropDataset | null>(null);
  const lastAutoJumpModeRef = useRef<SpectralMatchMappingMode>('auto');

  // Per-reagent measured reference bindings (reagentCode -> { spectrumId, refConcMm })
  const [reagentRefBindings, setReagentRefBindings] = useState<
    Record<string, { spectrumId: string; refConcMm: number }>
  >({});

  // Reaction prediction cache (rowIndex -> WellPredictionResult)
  const [reactionPreds, setReactionPreds] = useState<Record<number, WellPredictionResult>>({});
  const [predProgress, setPredProgress] = useState<{
    running: boolean;
    done: number;
    total: number;
    source: 'backend' | 'local' | null;
  }>({ running: false, done: 0, total: 0, source: null });
  const predCacheBySigRef = useRef<Map<string, WellPredictionResult>>(new Map());
  const runTokenRef = useRef<number>(0);
  const lastAutoSigRef = useRef<string>('');
  const uvSpecSvgRef = useRef<SVGSVGElement | null>(null);
  const uvResSvgRef = useRef<SVGSVGElement | null>(null);

  // Load RDKit WASM once
  useEffect(() => {
    let alive = true;
    getRDKitInstance()
      .then((inst) => {
        if (alive && inst) setRdkit(inst);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // Measured molar absorptivities are stored in this browser, not in the run, so they are read
  // once RDKit can canonicalise the structures they are keyed by.
  useEffect(() => {
    if (!rdkit) return;
    const loaded = loadMeasuredEpsilonFromStorage(rdkit);
    if (loaded.length) setMeasuredEpsRev((r) => r + 1);
  }, [rdkit]);

  // Clamp plateIndex if run shrinks
  const totalPlates = Math.max(1, run?.plates || 1);
  const safePlateIndex = Math.min(plateIndex, totalPlates - 1);
  useEffect(() => {
    if (plateIndex !== safePlateIndex) setPlateIndex(safePlateIndex);
  }, [plateIndex, safePlateIndex]);

  // Count reagents with SMILES
  const reagentsWithSmilesCount = useMemo(
    () => state.reagents.filter((r) => (r.smiles || '').trim().length > 0).length,
    [state.reagents]
  );

  // Build stable signature for the current plate's chemistry so we auto-predict cleanly when recipes change
  const plateChemSignature = useMemo(() => {
    if (!run || !run.rows.length) return '';
    const start = safePlateIndex * 54;
    const end = Math.min(run.rows.length, start + 54);
    const cond = getCanonicalRunConditions(state);
    const parts: string[] = [
      String(cond.solvent || state.reactionSolvent || ''),
      String(cond.temperatureC),
    ];
    for (let ri = start; ri < end; ri++) {
      const row = run.rows[ri];
      if (!row || row.excluded) {
        parts.push('X');
        continue;
      }
      const ext = extractWellForPrediction(state, row);
      const subSig = ext.substrates
        .map((s) => `${s.code}:${s.smiles}:${Math.round(s.concentrationMm * 10)}`)
        .join('|');
      parts.push(`${subSig}@${ext.condition.medium}`);
    }
    return parts.join(';');
  }, [run, safePlateIndex, state]);

  // Run 54-well reaction prediction (deduplicated by chemical composition) via /api/predictor/plate with local RDKit fallback
  const runPlateReactionPrediction = useCallback(
    async (forceRefresh = false) => {
      if (!run || !run.rows.length) return;
      const myToken = ++runTokenRef.current;
      const start = safePlateIndex * 54;
      const end = Math.min(run.rows.length, start + 54);

      interface WellJob {
        ri: number;
        sig: string;
        substrates: ReturnType<typeof extractWellForPrediction>['substrates'];
        condition: ReturnType<typeof extractWellForPrediction>['condition'];
      }

      const uniqueBySig = new Map<string, WellJob & { rowIndices: number[] }>();
      const nextMap: Record<number, WellPredictionResult> = {};
      let activeTotal = 0;

      for (let ri = start; ri < end; ri++) {
        const row = run.rows[ri];
        if (!row || row.excluded) continue;
        const ext = extractWellForPrediction(state, row);
        const validSubs = ext.substrates.filter((s) => s.smiles.trim().length > 0);
        if (validSubs.length < 2) continue;
        activeTotal++;
        const sig = JSON.stringify({
          s: validSubs.map((s) => [s.smiles, s.equivalents]),
          c: [ext.condition.medium, ext.condition.additivePka, ext.condition.temperatureC, ext.condition.solvent],
        });

        if (!forceRefresh && predCacheBySigRef.current.has(sig)) {
          nextMap[ri] = predCacheBySigRef.current.get(sig)!;
          continue;
        }

        const existing = uniqueBySig.get(sig);
        if (existing) {
          existing.rowIndices.push(ri);
        } else {
          uniqueBySig.set(sig, {
            ri,
            sig,
            substrates: validSubs,
            condition: ext.condition,
            rowIndices: [ri],
          });
        }
      }

      const jobs = Array.from(uniqueBySig.values());
      if (jobs.length === 0) {
        if (runTokenRef.current === myToken) {
          setReactionPreds((prev) => ({ ...prev, ...nextMap }));
          setPredProgress({ running: false, done: activeTotal, total: activeTotal, source: 'backend' });
        }
        return;
      }

      setPredProgress({ running: true, done: Object.keys(nextMap).length, total: activeTotal, source: null });
      let doneCount = Object.keys(nextMap).length;
      let useBackend = true;
      let usedSource: 'backend' | 'local' = 'backend';

      const CHUNK = 9;
      for (let offset = 0; offset < jobs.length; offset += CHUNK) {
        if (runTokenRef.current !== myToken) return;
        const chunk = jobs.slice(offset, offset + CHUNK);

        if (useBackend) {
          try {
            const resp = await fetch('/api/predictor/plate', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                wells: chunk.map((c) => ({
                  key: String(c.ri),
                  substrates: c.substrates,
                  condition: c.condition,
                })),
                options: { includeSpeculative: false },
              }),
            });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const data = await resp.json();
            if (!data?.success || !data?.results) throw new Error('Bad predictor response');

            for (const item of chunk) {
              const res = data.results[String(item.ri)] as WellPredictionResult | undefined;
              if (res) {
                predCacheBySigRef.current.set(item.sig, res);
                for (const ri of item.rowIndices) nextMap[ri] = res;
              }
              doneCount += item.rowIndices.length;
            }
            if (runTokenRef.current === myToken) {
              setReactionPreds((prev) => ({ ...prev, ...nextMap }));
              setPredProgress({ running: true, done: doneCount, total: activeTotal, source: 'backend' });
            }
            continue;
          } catch {
            useBackend = false;
            usedSource = 'local';
          }
        }

        // Local RDKit WASM fallback
        const localRdkit = rdkit || (await getRDKitInstance().catch(() => null));
        if (localRdkit) {
          for (const item of chunk) {
            if (runTokenRef.current !== myToken) return;
            try {
              const res = predictWellReactions(localRdkit, item.substrates, item.condition, {
                includeSpeculative: false,
              });
              predCacheBySigRef.current.set(item.sig, res);
              for (const ri of item.rowIndices) nextMap[ri] = res;
            } catch {}
            doneCount += item.rowIndices.length;
            if (runTokenRef.current === myToken) {
              setPredProgress({ running: true, done: doneCount, total: activeTotal, source: 'local' });
            }
            await new Promise((r) => setTimeout(r, 0));
          }
          if (runTokenRef.current === myToken) {
            setReactionPreds((prev) => ({ ...prev, ...nextMap }));
          }
        }
      }

      if (runTokenRef.current === myToken) {
        setPredProgress({ running: false, done: activeTotal, total: activeTotal, source: usedSource });
      }
    },
    [run, safePlateIndex, state, rdkit]
  );

  // Auto-run reaction prediction once when plate chemistry changes and reagents have SMILES
  useEffect(() => {
    if (skipReactionPrediction) return;
    if (!plateChemSignature || reagentsWithSmilesCount === 0) return;
    if (lastAutoSigRef.current === plateChemSignature) return;
    lastAutoSigRef.current = plateChemSignature;
    runPlateReactionPrediction(false);
  }, [skipReactionPrediction, plateChemSignature, reagentsWithSmilesCount, runPlateReactionPrediction]);

  /** The blank chosen for this dataset, as values, or null when reading raw. */
  const refBlankValues = useMemo<number[] | null>(() => {
    if (!measuredDataset || !conditions.blankSpectrumId) return null;
    return measuredDataset.spectra.find((s) => s.id === conditions.blankSpectrumId)?.values || null;
  }, [measuredDataset, conditions.blankSpectrumId]);

  // Build measuredRefs map from user bindings + loaded measuredDataset
  const measuredRefs = useMemo<Record<string, MeasuredReferenceSpec>>(() => {
    if (!measuredDataset) return {};
    const out: Record<string, MeasuredReferenceSpec> = {};
    for (const [code, binding] of Object.entries(reagentRefBindings)) {
      if (!binding?.spectrumId || !(binding.refConcMm > 0)) continue;
      const spec = measuredDataset.spectra.find((s) => s.id === binding.spectrumId);
      if (!spec) continue;
      // The same blank and baseline the overlay uses. Turning a raw trace into an epsilon counts
      // the solvent's own absorbance as the compound's, worst at short wavelengths where most
      // organics have their strongest band - and the conversion clamps negatives to zero, so the
      // error cannot even show itself as a dip below the axis.
      out[code] = {
        spectrumId: spec.id,
        sampleName: spec.name,
        wavelengths: measuredDataset.wavelengths,
        values: preprocessMeasuredForMatch(measuredDataset.wavelengths, spec.values, {
          blankValues: refBlankValues,
          zeroBaseline: conditions.zeroBaseline,
        }),
        refConcMm: binding.refConcMm,
        pathlengthCm,
      };
    }
    return out;
  }, [measuredDataset, reagentRefBindings, pathlengthCm, refBlankValues, conditions.zeroBaseline]);

  // Compute complete 54-well UV-Vis forecast
  const plateUv = useMemo<PlateUvSummary | null>(() => {
    if (!run || !run.rows.length) return null;
    const minAu = Math.max(0.05, Math.min(targetMinAu, targetMaxAu - 0.05));
    const maxAu = Math.max(minAu + 0.05, targetMaxAu);
    return predictPlateUv(rdkit, state, run, safePlateIndex, reactionPreds, {
      pathlengthCm,
      targetMinAu: minAu,
      targetMaxAu: maxAu,
      conversionFraction: conversionPct / 100,
      dilutionBasis,
      epsilonScale,
      measuredRefs,
    });
  }, [
    rdkit,
    state,
    run,
    safePlateIndex,
    reactionPreds,
    pathlengthCm,
    targetMinAu,
    targetMaxAu,
    conversionPct,
    dilutionBasis,
    epsilonScale,
    measuredRefs,
    measuredEpsRev,
  ]);

  /**
   * Distinct reagents across the plate, offered in the measured-ε editor so a structure rarely has
   * to be typed. Products are left out: an ε you measured belongs to a compound you have in hand.
   */
  const epsilonCandidates = useMemo<EpsilonCandidate[]>(() => {
    const seen = new Map<string, EpsilonCandidate>();
    for (const w of plateUv?.wells ?? []) {
      for (const sp of w.species) {
        if (sp.role !== 'reagent' || !sp.smiles || seen.has(sp.smiles)) continue;
        seen.set(sp.smiles, {
          name: sp.name || sp.code,
          smiles: sp.smiles,
          predictedLambdaNm: sp.profile?.primaryLambdaNm ?? null,
          predictedEpsilon: sp.profile?.primaryEpsilon ?? 0,
        });
      }
    }
    return [...seen.values()];
  }, [plateUv]);

  /**
   * The fewest dilutions that put every well inside the target window, and what each well should
   * then read. One factor per well is ideal and unworkable; one factor for the plate is workable
   * and wrong. This is the smallest set that is actually correct.
   */
  const dilutionPlan = useMemo(() => {
    // A well with no predicted absorbance is not a dilution problem - there is nothing to dilute,
    // and the UV-silent count already reports it. Feeding it in here would list every empty well
    // on the plate as unplanned.
    const active = (plateUv?.wells ?? []).filter((w) => !w.excluded && w.sizingRefAu > 0);
    return planDilutionSeries(
      active.map((w) => ({
        wellLabel: w.wellLabel,
        containerId: w.containerId,
        neatAu: w.sizingRefAu,
        neatAuMin: w.sizingMinAu,
      })),
      { targetMinAu, targetMaxAu }
    );
  }, [plateUv, targetMinAu, targetMaxAu]);

  /** Shown on the button so the library is visible without opening it. */
  const measuredEpsCount = useMemo(
    // eslint-disable-next-line react-hooks/exhaustive-deps
    () => listMeasuredEpsilon().length,
    [measuredEpsRev]
  );

  // Selected well object (clamp to available wells on plate)
  const selectedWell = useMemo<WellUvPrediction | null>(() => {
    if (!plateUv || !plateUv.wells.length) return null;
    const found = plateUv.wells.find((w) => w.containerId === selectedWellPos);
    return found || plateUv.wells[0];
  }, [plateUv, selectedWellPos]);

  const selectedRow = useMemo(() => {
    if (!run || !selectedWell) return null;
    return run.rows[selectedWell.wellIndex] || null;
  }, [run, selectedWell]);

  const selectedGroupLabel = useMemo(() => {
    if (!selectedRow) return '';
    return getSuggestedWellDisplay(selectedRow, run, triMeta || []);
  }, [selectedRow, run, triMeta]);

  // Auto-detect blank spectrum & reset manual well assignments whenever a new experimental dataset loads
  useEffect(() => {
    setManualWellSpecs({});
    setOverlayEnabled(true);
    if (!measuredDataset) {
      setMatchBlankId('');
      return;
    }
    const autoBlank = measuredDataset.spectra.find(
      (s) => !s.isMarkedRemove && isLikelyBlankSpectrumName(s.originalName || s.name)
    );
    setMatchBlankId(autoBlank ? autoBlank.id : '');
  }, [measuredDataset]);

  const activeBlankSpec = useMemo(() => {
    if (!measuredDataset || !matchBlankId) return null;
    return measuredDataset.spectra.find((s) => s.id === matchBlankId) || null;
  }, [measuredDataset, matchBlankId]);

  // Quantitative plate-wide experimental vs. predicted spectral matching (single source of truth for heatmap + chart)
  const plateMatch = useMemo<PlateSpectralMatchSummary>(() => {
    if (!plateUv || !measuredDataset || !measuredDataset.spectra.length) {
      return {
        byContainerId: {},
        assignedSpectrumIdByContainerId: {},
        dilutionByContainerId: {},
        magnitudeOffCount: 0,
        matchedCount: 0,
        productMatchCount: 0,
        partialCount: 0,
        reactantMatchCount: 0,
        divergentCount: 0,
        meanBestCosinePct: null,
      };
    }
    const validSpecs = measuredDataset.spectra.filter((s) => !s.isMarkedRemove);
    return matchMeasuredDatasetToPlate(plateUv, measuredDataset.wavelengths, validSpecs, {
      conversionFraction: conversionPct / 100,
      mappingMode: matchMappingMode,
      blankId: matchBlankId || null,
      zeroBaseline: zeroExpBaseline,
      manualByContainerId: manualWellSpecs,
      dilutionByContainerId: manualDilutionByWell,
    });
  }, [
    plateUv,
    measuredDataset,
    conversionPct,
    matchMappingMode,
    matchBlankId,
    zeroExpBaseline,
    manualWellSpecs,
    manualDilutionByWell,
  ]);

  /**
   * The dilution this well was read at: what was typed for it, else what its sample name says,
   * else neat. The same number the comparison used, so the box and the verdict cannot disagree.
   */
  const selectedWellDilution =
    (selectedWell ? plateMatch.dilutionByContainerId[selectedWell.containerId] : undefined) ?? 1;

  // Auto-jump off SKIP or unmatched well when a new experimental dataset loads or mapping mode switches
  useEffect(() => {
    if (!plateUv || !measuredDataset) return;
    const datasetChanged = lastAutoJumpDatasetRef.current !== measuredDataset;
    const modeChanged = lastAutoJumpModeRef.current !== matchMappingMode;
    if (!datasetChanged && !modeChanged) return;
    lastAutoJumpDatasetRef.current = measuredDataset;
    lastAutoJumpModeRef.current = matchMappingMode;

    const currentWell = plateUv.wells.find((w) => w.containerId === selectedWellPos);
    const currentMatched =
      currentWell && !currentWell.excluded && Boolean(plateMatch.assignedSpectrumIdByContainerId[currentWell.containerId]);
    if (currentMatched) return;

    const firstMatchedActive = plateUv.wells.find(
      (w) => !w.excluded && Boolean(plateMatch.assignedSpectrumIdByContainerId[w.containerId])
    );
    if (firstMatchedActive) {
      setSelectedWellPos(firstMatchedActive.containerId);
      return;
    }
    if (!currentWell || currentWell.excluded) {
      const firstActive = plateUv.wells.find((w) => !w.excluded);
      if (firstActive) setSelectedWellPos(firstActive.containerId);
    }
  }, [plateUv, measuredDataset, matchMappingMode, plateMatch.assignedSpectrumIdByContainerId, selectedWellPos]);

  // Compute mixed spectrum at current conversion slider + optional dilution scaling
  const chartSeries = useMemo(() => {
    if (!selectedWell) return null;
    const conv = Math.max(0, Math.min(1, conversionPct / 100));
    const scale = viewDiluted ? 1 / Math.max(1, selectedWell.recommendedDilution) : 1;

    const n = UV_PRED_WAVELENGTHS.length;
    const reactant = new Array<number>(n);
    const mixture = new Array<number>(n);
    const productOnly = new Array<number>(n);

    for (let i = 0; i < n; i++) {
      const rA = selectedWell.reactantAbs[i] * scale;
      const pMixA = selectedWell.productMixAbs[i] * scale;
      const pOnlyA = selectedWell.productOnlyAbs[i] * conv * scale;
      reactant[i] = rA;
      mixture[i] = rA * (1 - conv) + pMixA * conv;
      productOnly[i] = pOnlyA;
    }

    // Optional measured overlay from loaded NanoDrop dataset (uses exact same assignment & preprocessing as plateMatch)
    let measuredSpecId: string | null = null;
    let measuredSpecName: string | null = null;
    let measuredValues: Array<number | null> | null = null;
    let measuredPreprocessedValues: number[] | null = null;
    /** 1 means the measured curve is drawn at its real absorbance; anything else means it is not. */
    let measuredScaleFactor = 1;
    if (measuredDataset && overlayEnabled) {
      const resolvedId =
        manualWellSpecs[selectedWell.containerId] ||
        plateMatch.assignedSpectrumIdByContainerId[selectedWell.containerId] ||
        '';
      const spec = measuredDataset.spectra.find((s) => s.id === resolvedId);
      if (spec) {
        measuredSpecId = spec.id;
        measuredSpecName = spec.name;
        const procVals = preprocessMeasuredForMatch(measuredDataset.wavelengths, spec.values, {
          blankValues: activeBlankSpec?.values || null,
          zeroBaseline: zeroExpBaseline,
        });
        measuredPreprocessedValues = procVals;
        const rawInterp = interpolateMeasuredOnGrid(
          measuredDataset.wavelengths,
          procVals,
          UV_PRED_WAVELENGTHS
        );
        if (normalizeOverlay) {
          const safeStart = selectedWell.solvent.cutoffNm + 5;
          let maxMeas = 0;
          let maxPred = 0;
          for (let i = 0; i < n; i++) {
            if (UV_PRED_WAVELENGTHS[i] < safeStart) continue;
            if ((rawInterp[i] ?? 0) > maxMeas) maxMeas = rawInterp[i] ?? 0;
            if (mixture[i] > maxPred) maxPred = mixture[i];
          }
          const factor = maxMeas > 0.01 && maxPred > 0.01 ? maxPred / maxMeas : 1;
          // Kept so the legend can own up to it. The curve drawn here is no longer the absorbance
          // that was measured, but the axis still reads AU, so without the number on screen you
          // cannot tell what the experiment actually gave you.
          measuredScaleFactor = factor;
          measuredValues = rawInterp.map((v) => (v == null ? null : v * factor));
        } else {
          measuredValues = rawInterp;
        }
      }
    }

    // Determine displayed wavelength window [dispMinWl, dispMaxWl]
    const fullMin = UV_PRED_WAVELENGTHS[0];
    const fullMax = UV_PRED_WAVELENGTHS[n - 1];
    let dispMinWl = fullMin;
    let dispMaxWl = fullMax;
    if (wlWindow === 'uv') {
      dispMinWl = fullMin;
      dispMaxWl = 450;
    } else if (wlWindow === 'usable') {
      dispMinWl = Math.max(fullMin, Math.floor(selectedWell.solvent.cutoffNm / 10) * 10);
      // Extend to 700 nm if any visible absorption exists above 460 nm, otherwise focus on 500 nm
      let hasVisAbs = false;
      for (let i = 0; i < n; i++) {
        if (UV_PRED_WAVELENGTHS[i] > 460 && (mixture[i] > 0.02 || reactant[i] > 0.02)) {
          hasVisAbs = true;
          break;
        }
      }
      dispMaxWl = hasVisAbs ? fullMax : Math.max(dispMinWl + 180, 500);
    }

    // Compute Y-axis ceiling across the ENTIRE displayed window so peaks are NEVER clipped off the top
    let maxY = 0;
    for (let i = 0; i < n; i++) {
      const wl = UV_PRED_WAVELENGTHS[i];
      if (wl < dispMinWl || wl > dispMaxWl) continue;
      if (reactant[i] > maxY) maxY = reactant[i];
      if (mixture[i] > maxY) maxY = mixture[i];
      if (showProductOnly && productOnly[i] > maxY) maxY = productOnly[i];
      if (measuredValues && measuredValues[i] != null && (measuredValues[i] as number) > maxY) {
        maxY = measuredValues[i] as number;
      }
    }
    if (viewDiluted) {
      maxY = Math.max(maxY * 1.12, targetMaxAu * 1.25, 1.2);
    } else {
      maxY = Math.max(maxY * 1.12, 0.5);
    }

    return {
      reactant,
      mixture,
      productOnly,
      measuredValues,
      measuredPreprocessedValues,
      measuredScaleFactor,
      measuredSpecId,
      measuredSpecName,
      maxY,
      scale,
      dispMinWl,
      dispMaxWl,
    };
  }, [
    selectedWell,
    conversionPct,
    viewDiluted,
    wlWindow,
    measuredDataset,
    overlayEnabled,
    manualWellSpecs,
    plateMatch.assignedSpectrumIdByContainerId,
    activeBlankSpec,
    zeroExpBaseline,
    normalizeOverlay,
    showProductOnly,
    targetMaxAu,
  ]);

  const activeMatch = useMemo<WellSpectralMatchResult | null>(() => {
    if (
      !selectedWell ||
      selectedWell.excluded ||
      !measuredDataset ||
      !chartSeries?.measuredSpecId ||
      !chartSeries.measuredPreprocessedValues
    ) {
      return null;
    }
    return compareMeasuredToPredictedWell(
      selectedWell,
      measuredDataset.wavelengths,
      chartSeries.measuredPreprocessedValues,
      {
        conversionFraction: conversionPct / 100,
        spectrumId: chartSeries.measuredSpecId,
        spectrumName: chartSeries.measuredSpecName || '',
      }
    );
  }, [selectedWell, measuredDataset, chartSeries, conversionPct]);

  // Direct experimental UV-Vis file upload from Plate UV Prediction
  const handleExpFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    try {
      let combined: ParsedNanoDropDataset | null = null;
      for (let i = 0; i < files.length; i++) {
        const text = await files[i].text();
        const parsed = parseNanoDropFile(files[i].name, text);
        combined = combined ? mergeNanoDropDatasets(combined, parsed) : parsed;
      }
      if (combined && combined.spectra.length > 0) {
        onMeasuredDatasetChange?.(combined);
        setOverlayEnabled(true);
        setNormalizeOverlay(true);
        setHeatmapMetric('match');
        toast(`Loaded ${combined.spectra.length} experimental spectra for visual & quantitative matching.`);
      } else {
        toast('No valid UV-Vis spectra found in the selected file(s).');
      }
    } catch (err: any) {
      toast(`Could not parse UV-Vis file: ${err?.message || 'unsupported format'}`);
    } finally {
      e.target.value = '';
    }
  };

  // Heatmap color helpers
  const heatmapMaxDelta = useMemo(() => {
    if (!plateUv) return 1;
    let m = 0.25;
    for (const w of plateUv.wells) {
      if (!w.excluded && Math.abs(w.diagnosticDeltaAu) > m) m = Math.abs(w.diagnosticDeltaAu);
    }
    return m;
  }, [plateUv]);

  const heatmapMaxPeak = useMemo(() => {
    if (!plateUv) return 1;
    let m = 1;
    for (const w of plateUv.wells) {
      const pk = Math.max(w.peakAbs50Au, w.peakAbsReactantAu, w.peakAbsProductAu);
      if (!w.excluded && pk > m) m = pk;
    }
    return m;
  }, [plateUv]);

  const getWellCellStyle = (w: WellUvPrediction): { bg: string; fg: string; primaryText: string; subText: string } => {
    if (w.excluded) {
      return {
        bg: 'var(--off)',
        fg: 'var(--mut)',
        primaryText: 'SKIP',
        subText: '',
      };
    }

    if (heatmapMetric === 'diagnostic') {
      if (w.diagnosticCue === 'uv-silent') {
        return { bg: 'var(--soft)', fg: 'var(--mut)', primaryText: 'Silent', subText: '' };
      }
      if (w.diagnosticCue === 'red-shift' || w.diagnosticCue === 'new-peak') {
        const t = Math.min(1, Math.log1p(Math.abs(w.diagnosticDeltaAu)) / Math.log1p(heatmapMaxDelta));
        const alpha = (0.14 + t * 0.34).toFixed(2);
        return {
          bg: `rgba(16, 185, 129, ${alpha})`,
          fg: 'var(--fg)',
          primaryText: w.diagnosticWlNm ? `${w.diagnosticWlNm}` : 'Shift',
          subText: `+${formatAu(w.diagnosticDeltaAu)}`,
        };
      }
      if (w.diagnosticCue === 'loss') {
        const t = Math.min(1, Math.log1p(Math.abs(w.diagnosticDeltaAu)) / Math.log1p(heatmapMaxDelta));
        const alpha = (0.14 + t * 0.30).toFixed(2);
        return {
          bg: `rgba(217, 119, 6, ${alpha})`,
          fg: 'var(--fg)',
          primaryText: w.diagnosticWlNm ? `${w.diagnosticWlNm}` : 'Loss',
          subText: `${formatAu(w.diagnosticDeltaAu)}`,
        };
      }
      return {
        bg: 'rgba(100, 116, 139, 0.14)',
        fg: 'var(--fg2)',
        primaryText: w.peakWlNm ? `${w.peakWlNm}` : 'Ovrlp',
        subText: 'ovlp',
      };
    }

    if (heatmapMetric === 'lambda') {
      const wl = w.diagnosticWlNm ?? w.peakWlNm;
      if (wl == null) {
        return { bg: 'var(--soft)', fg: 'var(--mut)', primaryText: '—', subText: '' };
      }
      const hex = wavelengthToSwatch(wl);
      return {
        bg: `${hex}24`,
        fg: 'var(--fg)',
        primaryText: `${wl}`,
        subText: 'nm',
      };
    }

    if (heatmapMetric === 'dilution') {
      const d = w.recommendedDilution;
      if (d <= 1) {
        return { bg: 'var(--okbg)', fg: 'var(--ok)', primaryText: '1×', subText: 'neat' };
      }
      const t = Math.min(1, Math.log10(d) / 3);
      const bg =
        d > 100
          ? `rgba(220, 38, 38, ${(0.14 + t * 0.24).toFixed(2)})`
          : `rgba(71, 100, 142, ${(0.12 + t * 0.30).toFixed(2)})`;
      return {
        bg,
        fg: 'var(--fg)',
        primaryText: formatDilutionFactor(d),
        subText: `${w.projectedAbsAfterDilution.toFixed(2)}`,
      };
    }

    if (heatmapMetric === 'match') {
      const m = plateMatch.byContainerId[w.containerId];
      if (!m) {
        return { bg: 'var(--soft)', fg: 'var(--mut)', primaryText: '—', subText: 'no exp' };
      }
      if (m.verdict === 'product-match') {
        return {
          bg: 'rgba(16, 185, 129, 0.34)',
          fg: 'var(--fg)',
          primaryText: `${Math.round(m.bestFitCosinePct)}%`,
          subText: `~${m.bestFitConversionPct}%`,
        };
      }
      if (m.verdict === 'partial-conversion') {
        return {
          bg: 'rgba(14, 165, 233, 0.26)',
          fg: 'var(--fg)',
          primaryText: `${Math.round(m.bestFitCosinePct)}%`,
          subText: `~${m.bestFitConversionPct}%`,
        };
      }
      if (m.verdict === 'reactant-match') {
        return {
          bg: 'rgba(217, 119, 6, 0.26)',
          fg: 'var(--fg)',
          primaryText: `${Math.round(m.bestFitCosinePct)}%`,
          subText: 'SM',
        };
      }
      if (m.verdict === 'weak-signal') {
        return {
          bg: 'rgba(100, 116, 139, 0.16)',
          fg: 'var(--mut)',
          primaryText: 'Weak',
          subText: `${m.measuredPeakAu.toFixed(2)}`,
        };
      }
      return {
        bg: 'rgba(220, 38, 38, 0.22)',
        fg: 'var(--fg)',
        primaryText: `${Math.round(m.bestFitCosinePct)}%`,
        subText: m.deltaLambdaNm != null ? `${m.deltaLambdaNm >= 0 ? '+' : ''}${m.deltaLambdaNm}nm` : 'diff',
      };
    }

    // peakAbs
    const pk = Math.max(w.peakAbs50Au, w.peakAbsReactantAu, w.peakAbsProductAu);
    if (pk < 0.05) return { bg: 'var(--soft)', fg: 'var(--mut)', primaryText: '0.0', subText: 'AU' };
    const t = Math.min(1, Math.log1p(pk) / Math.log1p(heatmapMaxPeak));
    return {
      bg: `rgba(37, 99, 235, ${(0.12 + t * 0.34).toFixed(2)})`,
      fg: 'var(--fg)',
      primaryText: formatAu(pk),
      subText: 'AU',
    };
  };

  // Export CSV for full plate forecast
  const handleExportCsv = () => {
    if (!plateUv || !run) return;
    const headers = [
      'Well',
      'Group / Reaction',
      'Status',
      'Solvent',
      'Solvent Cutoff (nm)',
      'Medium',
      'Diagnostic Cue',
      'Diagnostic Wavelength (nm)',
      'Reactant Abs at Diag (AU)',
      'Product Mix Abs at Diag (AU)',
      'Delta Abs (AU)',
      'Peak Wavelength (nm)',
      'Peak Abs Raw 50% (AU)',
      `Recommended Dilution (${targetMinAu.toFixed(2)}-${targetMaxAu.toFixed(2)} AU)`,
      'Projected Abs After Dilution (AU)',
      'Pathlength (cm)',
      'Summary',
      ...(plateMatch.matchedCount > 0
        ? [
            'Matched Exp Spectrum',
            'Exp Match Verdict',
            'Measured Dilution (x)',
            'Measured / Predicted',
            'Size Verdict',
            'Shape Match Cosine (%)',
            'Fit R²',
            'nRMSE (%)',
            'Exp Peak λ (nm)',
            'Δλ_max (nm)',
            'Best-Fit Conv (%)',
            // Without this the exported conversion outlives the warning the screen gave it.
            'Conv Resolvable',
            'Conv Sweep Spread (pts)',
          ]
        : []),
    ];
    const lines = [headers.map(csvCell).join(',')];
    for (const w of plateUv.wells) {
      const row = run.rows[w.wellIndex];
      const grp = row ? getSuggestedWellDisplay(row, run, triMeta || []) : '';
      const m = plateMatch.byContainerId[w.containerId];
      lines.push(
        [
          w.wellLabel,
          grp,
          w.excluded ? 'SKIPPED' : 'ACTIVE',
          w.solvent.solvent,
          w.solvent.cutoffNm,
          w.medium,
          w.diagnosticCue,
          w.diagnosticWlNm ?? '',
          w.diagnosticReactantAu.toFixed(3),
          w.diagnosticProductAu.toFixed(3),
          w.diagnosticDeltaAu.toFixed(3),
          w.peakWlNm ?? '',
          w.peakAbs50Au.toFixed(3),
          w.recommendedDilution,
          w.projectedAbsAfterDilution.toFixed(3),
          pathlengthCm,
          w.diagnosticSummary,
          ...(plateMatch.matchedCount > 0
            ? [
                m?.spectrumName ?? '',
                m?.verdictLabel ?? '',
                m ? m.measuredDilution : '',
                m ? m.magnitudeRatio.toFixed(3) : '',
                m?.magnitudeVerdict ?? '',
                m ? m.bestFitCosinePct.toFixed(1) : '',
                m ? m.bestFitRSquared.toFixed(3) : '',
                m ? m.nRmsePct.toFixed(1) : '',
                m?.measuredPeakWlNm ?? '',
                m?.deltaLambdaNm ?? '',
                m ? m.bestFitConversionPct : '',
                m ? (m.conversionResolvable ? 'yes' : 'no') : '',
                m ? m.conversionSpreadPct.toFixed(1) : '',
              ]
            : []),
        ]
          .map(csvCell)
          .join(',')
      );
    }
    const safeName = (state.name || 'robowski').replace(/[^a-zA-Z0-9_-]+/g, '_');
    downloadCsvFile(`${safeName}_P${safePlateIndex + 1}_UV_Forecast.csv`, lines.join('\n'));
    toast('Exported Plate UV-Vis Forecast CSV');
  };

  // One-click plate ε calibration against the currently overlaid measured NanoDrop well spectrum
  const handleCalibrateFromMeasured = () => {
    if (
      !selectedWell ||
      !measuredDataset ||
      !chartSeries?.measuredSpecId ||
      !chartSeries.measuredPreprocessedValues
    ) {
      return;
    }
    const spec = measuredDataset.spectra.find((s) => s.id === chartSeries.measuredSpecId);
    if (!spec) return;
    const cal = calibrateEpsilonScaleFromMeasured(
      selectedWell,
      measuredDataset.wavelengths,
      chartSeries.measuredPreprocessedValues,
      {
        measuredDilution: selectedWellDilution,
        conversionFraction: conversionPct / 100,
        currentEpsilonScale: epsilonScale,
      }
    );
    if (!cal) {
      toast('Could not calibrate — ensure measured spectrum overlaps above solvent cutoff.');
      return;
    }
    setEpsilonScale(cal.scale);
    setCalibrationNote(
      `Well ${selectedWell.wellLabel} (${spec.name} @ ${selectedWellDilution}×, ${cal.anchorWlNm} nm)`
    );
    toast(
      `Calibrated plate ε scale to ${cal.scale.toFixed(2)}× from ${selectedWell.wellLabel} at ${cal.anchorWlNm} nm`
    );
  };

  // Empty state if no run exists
  if (!run || !run.rows.length || !plateUv) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {header}
        {emptyState ?? (
          <div className="card" style={{ padding: '32px 24px', textAlign: 'center' }}>
            <FlaskConical size={28} style={{ color: 'var(--mut)', margin: '0 auto 10px' }} />
            <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--fg)', marginBottom: 6 }}>
              No plate recipe loaded yet
            </div>
            <div style={{ fontSize: 13, color: 'var(--mut)', maxWidth: 480, margin: '0 auto 16px' }}>
              Configure your reagents with SMILES strings and concentrations in Setup to forecast
              UV-Vis spectra, product wavelength shifts, and dilution factors across all 54 wells.
            </div>
            <button type="button" className="btn pri" onClick={() => setView('setup')}>
              Go to Setup
            </button>
          </div>
        )}
      </div>
    );
  }

  // SVG chart geometry
  const svgW = 680;
  const svgH = 295;
  const padL = 48;
  const padR = 16;
  const padT = 18;
  const padB = 42;
  const plotW = svgW - padL - padR;
  const plotH = svgH - padT - padB;
  const wlMin = chartSeries?.dispMinWl ?? UV_PRED_WAVELENGTHS[0];
  const wlMax = chartSeries?.dispMaxWl ?? UV_PRED_WAVELENGTHS[UV_PRED_WAVELENGTHS.length - 1];
  const maxY = chartSeries?.maxY || 1.2;

  const xOf = (wl: number) => padL + ((wl - wlMin) / Math.max(1, wlMax - wlMin)) * plotW;
  const yOf = (au: number) => padT + plotH - (Math.max(0, Math.min(maxY, au)) / maxY) * plotH;

  const buildPolyline = (arr: number[]): string => {
    const pts: string[] = [];
    for (let i = 0; i < arr.length; i++) {
      const wl = UV_PRED_WAVELENGTHS[i];
      if (wl < wlMin || wl > wlMax) continue;
      pts.push(`${xOf(wl).toFixed(1)},${yOf(arr[i]).toFixed(1)}`);
    }
    return pts.join(' ');
  };

  const buildNullablePath = (arr: Array<number | null>): string => {
    let d = '';
    let penDown = false;
    for (let i = 0; i < arr.length; i++) {
      const wl = UV_PRED_WAVELENGTHS[i];
      const v = arr[i];
      if (v == null || wl < wlMin || wl > wlMax) {
        penDown = false;
        continue;
      }
      const x = xOf(wl).toFixed(1);
      const y = yOf(v).toFixed(1);
      d += penDown ? ` L ${x} ${y}` : ` M ${x} ${y}`;
      penDown = true;
    }
    return d;
  };

  const handleSvgPointerMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = ((e.clientX - rect.left) / Math.max(1, rect.width)) * svgW;
    if (relX < padL || relX > svgW - padR) {
      setHoverWlIdx(null);
      return;
    }
    const wl = wlMin + ((relX - padL) / plotW) * (wlMax - wlMin);
    const baseMin = UV_PRED_WAVELENGTHS[0];
    const idx = Math.max(
      0,
      Math.min(UV_PRED_WAVELENGTHS.length - 1, Math.round((wl - baseMin) / 2))
    );
    setHoverWlIdx(idx);
  };

  const wellByPos = new Map<number, WellUvPrediction>();
  for (const w of plateUv.wells) {
    wellByPos.set(w.containerId, w);
  }

  const wlSpan = wlMax - wlMin;
  const xTickStep = wlSpan <= 260 ? 25 : 50;
  const xTicks: number[] = [];
  const firstTick = Math.ceil(wlMin / xTickStep) * xTickStep;
  for (let t = firstTick; t <= wlMax; t += xTickStep) xTicks.push(t);
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => maxY * f);

  const targetBandHeightPx = yOf(targetMinAu) - yOf(targetMaxAu);
  const showTargetBand = targetMaxAu <= maxY && targetBandHeightPx >= 10;
  const visBarStartWl = Math.max(wlMin, 380);
  const visBarEndWl = Math.min(wlMax, 700);

  const hoverWl = hoverWlIdx != null ? UV_PRED_WAVELENGTHS[hoverWlIdx] : null;
  const hoverReactantAu = hoverWlIdx != null && chartSeries ? chartSeries.reactant[hoverWlIdx] : null;
  const hoverMixAu = hoverWlIdx != null && chartSeries ? chartSeries.mixture[hoverWlIdx] : null;
  const hoverMeasuredAu =
    hoverWlIdx != null && chartSeries?.measuredValues ? chartSeries.measuredValues[hoverWlIdx] : null;

  const measuredChoices = (measuredDataset?.spectra || []).filter((s) => !s.isMarkedRemove);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {header}
      {/* Closed by default: one line for someone who knows the terms, the whole vocabulary for
          someone who does not. No control is removed or simplified to make room for it. */}
      <UvGlossaryCard
        terms={[
          'absorbance',
          'targetWindow',
          'pathlength',
          'sizingBasis',
          'conversion',
          'lambdaMax',
          'epsilon',
          'epsilonScale',
          'solventCutoff',
        ]}
      />
      {/* Top Instrument Control Bar */}
      <div
        className="card"
        style={{
          padding: '12px 16px',
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 14 }}>
          {totalPlates > 1 && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--fg2)' }}>
              <span style={{ fontWeight: 600 }}>Plate</span>
              <select
                value={safePlateIndex}
                onChange={(e) => setPlateIndex(Number(e.target.value))}
                style={{
                  height: 30,
                  padding: '0 8px',
                  borderRadius: 6,
                  border: '1px solid var(--line)',
                  background: 'var(--panel)',
                  color: 'var(--fg)',
                  fontSize: 12,
                }}
              >
                {Array.from({ length: totalPlates }, (_, i) => (
                  <option key={i} value={i}>
                    Plate {i + 1}
                  </option>
                ))}
              </select>
            </label>
          )}

          {/* Pathlength (NanoDrop 2000c auto-ranging pedestal gaps, plus anything else) */}
          <PathlengthPicker value={pathlengthCm} onChange={setPathlengthCm} />

          {/* Dilution Sizing Basis */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg2)' }}>Size Dilution By</span>
            <UvTermHelp term="sizingBasis" />
            <div className="seg sm">
              <button
                type="button"
                className={dilutionBasis === 'diagnostic' ? 'on' : ''}
                onClick={() => setDilutionBasis('diagnostic')}
                title="Size dilution at each well's diagnostic monitoring wavelength at the current conversion %"
              >
                Monitoring λ
              </button>
              <button
                type="button"
                className={dilutionBasis === 'peak-at-conv' ? 'on' : ''}
                onClick={() => setDilutionBasis('peak-at-conv')}
                title="Size dilution from the highest peak above solvent cutoff at the current conversion %"
              >
                Full Peak
              </button>
              <button
                type="button"
                className={dilutionBasis === 'worst-case' ? 'on' : ''}
                onClick={() => setDilutionBasis('worst-case')}
                title="Conservative worst-case peak across 0%, 50%, and 100% conversion"
              >
                Worst Case
              </button>
            </div>
          </div>

          {/* Target AU Range */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--fg2)' }}>
            <span
              style={{ fontWeight: 600 }}
              title="Where each diluted well should land. 0.3-0.7 brackets 0.434 AU, the most accurate point on the scale, and keeps roughly 3x of room under 1.5 AU, where readings stop being trustworthy."
            >
              Target AU
            </span>
            <UvTermHelp term="targetWindow" />
            <input
              type="number"
              step="0.05"
              min="0.1"
              max="2.0"
              value={targetMinAu}
              onChange={(e) => setTargetMinAu(Math.max(0.05, Number(e.target.value) || DEFAULT_TARGET_MIN_AU))}
              className="font-mono tabular-nums numField"
              aria-label="Lowest absorbance to aim for"
            />
            <span>–</span>
            <input
              type="number"
              step="0.05"
              min="0.2"
              max="3.0"
              value={targetMaxAu}
              onChange={(e) => setTargetMaxAu(Math.max(0.2, Number(e.target.value) || DEFAULT_TARGET_MAX_AU))}
              className="font-mono tabular-nums numField"
              aria-label="Highest absorbance to aim for"
            />
            {(targetMinAu !== DEFAULT_TARGET_MIN_AU || targetMaxAu !== DEFAULT_TARGET_MAX_AU) && (
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  setTargetMinAu(DEFAULT_TARGET_MIN_AU);
                  setTargetMaxAu(DEFAULT_TARGET_MAX_AU);
                }}
                style={{ height: 26, padding: '0 7px', fontSize: 11 }}
                title="Back to 0.3-0.7 AU"
              >
                Reset
              </button>
            )}
          </div>

          {/* Global empirical ε scale factor */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--fg2)' }}>
            <span
              style={{ fontWeight: 600 }}
              title="Scales empirical molar absorptivities across uncalibrated species (auto-set when calibrating from a measured well)"
            >
              ε Scale
            </span>
            <UvTermHelp term="epsilonScale" />
            <input
              type="number"
              step="0.05"
              min="0.02"
              max="10"
              value={epsilonScale}
              onChange={(e) => {
                const v = Math.max(0.02, Math.min(10, Number(e.target.value) || 1));
                setEpsilonScale(v);
                setCalibrationNote(null);
              }}
              className="font-mono tabular-nums numField"
              aria-label="Molar absorptivity scale factor"
              style={epsilonScale !== 1 ? { borderColor: 'var(--acc)' } : undefined}
            />
            {epsilonScale !== 1 && (
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  setEpsilonScale(1.0);
                  setCalibrationNote(null);
                }}
                style={{ height: 26, padding: '0 7px', fontSize: 11 }}
              >
                Reset
              </button>
            )}
            <button
              type="button"
              className="btn sm"
              onClick={() => setEpsModalOpen(true)}
              title="Enter a measured ε for one compound. Used instead of its class average, and not touched by the scale above."
              style={{ height: 26, padding: '0 8px', fontSize: 11 }}
            >
              Measured ε{measuredEpsCount > 0 ? ` (${measuredEpsCount})` : ''}
            </button>
          </div>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
          {predProgress.running && (
            <span
              className="font-mono tabular-nums"
              style={{ fontSize: 12, color: 'var(--accfg)', marginRight: 4 }}
            >
              Modeling products {predProgress.done}/{predProgress.total}…
            </span>
          )}
          <input
            ref={expFileInputRef}
            type="file"
            accept=".csv,.tsv,.txt,.xml"
            multiple
            style={{ display: 'none' }}
            onChange={handleExpFileUpload}
          />
          {onMeasuredDatasetChange && (
            <button
              type="button"
              className="btn sm"
              onClick={() => expFileInputRef.current?.click()}
              title="Upload NanoDrop / UV-Vis .csv, .tsv, or .xml files to match experimental spectra against predictions"
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
            >
              <Upload size={13} />
              {measuredDataset && measuredDataset.spectra.length > 0
                ? `Exp. UV (${measuredDataset.spectra.filter((s) => !s.isMarkedRemove).length})`
                : 'Load Exp. UV'}
            </button>
          )}
          <button
            type="button"
            className="btn sm"
            disabled={predProgress.running || reagentsWithSmilesCount === 0}
            onClick={() => runPlateReactionPrediction(true)}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
          >
            <RefreshCw size={13} className={predProgress.running ? 'spin' : ''} />
            Re-run Prediction
          </button>
          <button
            type="button"
            className="btn sm"
            onClick={handleExportCsv}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
          >
            <Download size={13} />
            Export Forecast CSV
          </button>
        </div>
      </div>

      {/* Warning if no SMILES entered */}
      {reagentsWithSmilesCount === 0 && (
        <div
          style={{
            padding: '12px 16px',
            borderRadius: 8,
            border: '1px solid var(--warn)',
            background: 'var(--warnbg)',
            color: 'var(--warn)',
            fontSize: 13,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <AlertTriangle size={16} />
            <span>
              None of the reagents in this recipe have SMILES strings yet. Add SMILES in Setup to
              predict chromophores, λ_max shifts, and dilution factors.
            </span>
          </div>
          <button type="button" className="btn sm" onClick={() => setView('setup')}>
            Open Setup
          </button>
        </div>
      )}

      {/* Unboxed Precision KPI Strip */}
      {(dilutionPlan.steps.length > 0 || dilutionPlan.unplanned.length > 0) && (
        <div className="card" style={{ padding: '11px 14px' }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', marginBottom: 9 }}>
            <span style={{ fontSize: 13, fontWeight: 700 }}>Dilution plan</span>
            <span style={{ fontSize: 11.5, color: 'var(--mut)' }}>
              {dilutionPlan.steps.length} dilution{dilutionPlan.steps.length === 1 ? '' : 's'} cover
              {dilutionPlan.steps.length === 1 ? 's' : ''} all {dilutionPlan.wellsPlanned} well
              {dilutionPlan.wellsPlanned === 1 ? '' : 's'}, every one landing in{' '}
              {targetMinAu.toFixed(2)}–{targetMaxAu.toFixed(2)} AU
            </span>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
            {dilutionPlan.steps.map((step) => (
              <div
                key={step.factor}
                style={{
                  border: '1px solid var(--line)',
                  borderRadius: 9,
                  padding: '8px 10px',
                  background: 'var(--bg2)',
                  minWidth: 150,
                  flex: '1 1 150px',
                }}
              >
                <div
                  className="font-mono tabular-nums"
                  style={{ fontSize: 15, fontWeight: 700, color: 'var(--accfg)', marginBottom: 5 }}
                >
                  {formatPlanFactor(step.factor)}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  {step.wells.map((w) => (
                    <div
                      key={w.containerId}
                      className="font-mono tabular-nums"
                      style={{ fontSize: 11.5, display: 'flex', justifyContent: 'space-between', gap: 10 }}
                      title={
                        `${w.wellLabel}: ${w.neatAu.toFixed(2)} AU undiluted` +
                        (w.projectedMinAu < w.projectedAu - 0.005
                          ? `, falling to ${w.projectedMinAu.toFixed(2)} AU diluted once the reaction has run`
                          : '')
                      }
                    >
                      <span style={{ color: 'var(--fg2)' }}>
                        {w.wellLabel}
                        {/* Marks a well that goes quiet before the reaction is done. */}
                        {!w.readableAtBothEnds && <span style={{ color: 'var(--warn, #d08b2c)' }}> ▾</span>}
                      </span>
                      {/* A well that changes as it reacts is shown as a span, not a single number:
                          the low end is the one that decides whether it is still readable. */}
                      <span style={{ color: 'var(--fg)' }}>
                        {w.projectedMinAu < w.projectedAu - 0.005
                          ? `${w.projectedMinAu.toFixed(2)}–${w.projectedAu.toFixed(2)} AU`
                          : `${w.projectedAu.toFixed(2)} AU`}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>

          {/* The marker means nothing on its own, so it is spelled out once, in words, and only
              when at least one well carries it. */}
          {dilutionPlan.steps.some((s) => s.wells.some((w) => !w.readableAtBothEnds)) && (
            <div style={{ marginTop: 9, fontSize: 11.5, color: 'var(--mut)' }}>
              <span style={{ color: 'var(--warn, #d08b2c)' }}>▾</span>{' '}
              {(() => {
                const faders = dilutionPlan.steps
                  .flatMap((s) => s.wells)
                  .filter((w) => !w.readableAtBothEnds);
                const names = faders.slice(0, 8).map((w) => w.wellLabel).join(', ');
                return (
                  <>
                    <strong className="font-mono">{names}</strong>
                    {faders.length > 8 ? ` and ${faders.length - 8} more` : ''} change by more than
                    the {(targetMaxAu / targetMinAu).toFixed(1)}× your window allows as the reaction
                    runs. This dilution reads them at full signal and keeps them off the detector
                    ceiling, but they drop below {targetMinAu.toFixed(2)} AU at low signal. Read
                    those at a second, weaker dilution if you need the low end.
                  </>
                );
              })()}
            </div>
          )}

          {dilutionPlan.unplanned.length > 0 && (
            <div style={{ marginTop: 9, fontSize: 11.5, color: 'var(--mut)' }}>
              {(['too-strong', 'too-faint'] as const).map((reason) => {
                const group = dilutionPlan.unplanned.filter((u) => u.reason === reason);
                if (!group.length) return null;
                const shown = group.slice(0, 8).map((u) => u.wellLabel).join(', ');
                return (
                  <div key={reason} style={{ marginTop: 2 }}>
                    <strong className="font-mono">{shown}</strong>
                    {group.length > 8 ? ` and ${group.length - 8} more` : ''} — {group[0].note}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))',
          gap: 12,
          padding: '10px 4px',
          borderTop: '1px solid var(--line2)',
          borderBottom: '1px solid var(--line2)',
        }}
      >
        <div>
          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--mut)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
            Solvent UV Cutoff
          </div>
          <div className="font-mono tabular-nums" style={{ fontSize: 18, fontWeight: 700, color: 'var(--fg)', marginTop: 2 }}>
            {plateUv.solvent.solvent} · ≥{plateUv.solvent.cutoffNm} nm
          </div>
          <div style={{ fontSize: 11, color: 'var(--mut)', marginTop: 1 }}>{plateUv.solvent.note}</div>
        </div>

        <div>
          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--mut)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
            Plate Monitoring λ
          </div>
          <div className="font-mono tabular-nums" style={{ fontSize: 18, fontWeight: 700, color: 'var(--fg)', marginTop: 2 }}>
            {plateUv.plateBestWlNm != null ? `${plateUv.plateBestWlNm} nm` : '—'}
          </div>
          <div style={{ fontSize: 11, color: 'var(--mut)', marginTop: 1 }}>
            Consensus peak above solvent cutoff
          </div>
        </div>

        <div>
          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--mut)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
            Dilutions Needed
          </div>
          <div className="font-mono tabular-nums" style={{ fontSize: 18, fontWeight: 700, color: 'var(--accfg)', marginTop: 2 }}>
            {dilutionPlan.steps.length === 0
              ? '—'
              : dilutionPlan.steps.map((s) => formatPlanFactor(s.factor).replace(' (neat)', '')).join(' · ')}
          </div>
          <div style={{ fontSize: 11, color: 'var(--mut)', marginTop: 1 }}>
            {/* This used to read "N wells > max AU", which was never what the number meant: it is
                how many wells need diluting at all, measured on their undiluted absorbance. */}
            {dilutionPlan.steps.length} for {dilutionPlan.wellsPlanned} well
            {dilutionPlan.wellsPlanned === 1 ? '' : 's'}
            {dilutionPlan.unplanned.length > 0 ? ` · ${dilutionPlan.unplanned.length} off scale` : ''} ·{' '}
            {dilutionBasis === 'diagnostic'
              ? `monitoring λ @ ${conversionPct}%`
              : dilutionBasis === 'peak-at-conv'
              ? `full peak @ ${conversionPct}%`
              : 'worst-case 0–100%'}
            {epsilonScale !== 1 ? ` · ε×${epsilonScale.toFixed(2)}` : ''}
          </div>
        </div>

        <div>
          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--mut)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
            {plateMatch.matchedCount > 0 ? 'Exp. Spectral Match' : 'Predicted UV Contrast'}
          </div>
          {plateMatch.matchedCount > 0 ? (
            <>
              <div className="font-mono tabular-nums" style={{ fontSize: 18, fontWeight: 700, color: 'var(--ok)', marginTop: 2 }}>
                {plateMatch.meanBestCosinePct != null ? `${plateMatch.meanBestCosinePct.toFixed(0)}%` : '—'} avg · {plateMatch.matchedCount} matched
              </div>
              <div style={{ fontSize: 11, color: 'var(--mut)', marginTop: 1 }}>
                {plateMatch.productMatchCount} prod · {plateMatch.partialCount} partial · {plateMatch.reactantMatchCount} SM · {plateMatch.divergentCount} diff
              </div>
            </>
          ) : (
            <>
              <div className="font-mono tabular-nums" style={{ fontSize: 18, fontWeight: 700, color: 'var(--fg)', marginTop: 2 }}>
                {plateUv.wellsWithShift} shift · {plateUv.wellsOverlapped} ovlp
              </div>
              <div style={{ fontSize: 11, color: 'var(--mut)', marginTop: 1 }}>
                {plateUv.wellsUvSilent} UV-silent · {Object.keys(measuredRefs).length} measured ref
                {Object.keys(measuredRefs).length === 1 ? '' : 's'} active
              </div>
            </>
          )}
        </div>
      </div>

      {/* Asymmetric Split Workspace: Left 54-Well Plate Heatmap | Right Interactive Spectrum */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))',
          gap: 14,
          alignItems: 'start',
        }}
      >
        {/* LEFT: 54-Well Plate UV Heatmap */}
        <div className="card" style={{ padding: 14 }}>
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              marginBottom: 10,
            }}
          >
            <div>
              <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--fg)' }}>
                54-Well UV-Vis Forecast Map
              </div>
              <div style={{ fontSize: 11, color: 'var(--mut)' }}>
                Click any well to inspect simulated spectra &amp; chromophores
              </div>
            </div>

            <div className="seg sm">
              {(
                [
                  ['diagnostic', 'Contrast'],
                  ['lambda', 'λ_max'],
                  ['dilution', 'Dilution'],
                  ['peakAbs', 'Max AU'],
                  ['match', plateMatch.matchedCount > 0 ? `Match (${plateMatch.matchedCount})` : 'Match'],
                ] as Array<[HeatmapMetric, string]>
              ).map(([m, label]) => (
                <button
                  key={m}
                  type="button"
                  className={heatmapMetric === m ? 'on' : ''}
                  onClick={() => setHeatmapMetric(m)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* Column headers */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: '20px repeat(9, minmax(0, 1fr))',
              gap: 4,
              marginBottom: 4,
            }}
          >
            <div />
            {COLS.map((col) => (
              <div
                key={col}
                className="font-mono tabular-nums"
                style={{ textAlign: 'center', fontSize: 10, fontWeight: 600, color: 'var(--mut)' }}
              >
                {col}
              </div>
            ))}
          </div>

          {/* 6x9 Plate Grid */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {ROW_LETTERS.map((letter, rIdx) => (
              <div
                key={letter}
                style={{
                  display: 'grid',
                  gridTemplateColumns: '20px repeat(9, minmax(0, 1fr))',
                  gap: 4,
                  alignItems: 'center',
                }}
              >
                <div
                  className="font-mono"
                  style={{ fontSize: 10, fontWeight: 700, color: 'var(--mut)', textAlign: 'center' }}
                >
                  {letter}
                </div>
                {COLS.map((col, cIdx) => {
                  const pos = rIdx * 9 + cIdx;
                  const w = wellByPos.get(pos);
                  if (!w) {
                    return (
                      <div
                        key={col}
                        style={{
                          height: 44,
                          borderRadius: 5,
                          border: '1px dashed var(--line2)',
                          background: 'transparent',
                        }}
                      />
                    );
                  }
                  const isSel = selectedWell?.containerId === pos;
                  const cell = getWellCellStyle(w);
                  return (
                    <button
                      key={col}
                      type="button"
                      onClick={() => setSelectedWellPos(pos)}
                      title={`${w.wellLabel}: ${w.diagnosticSummary} | Rec. dilution: ${formatDilutionFactor(w.recommendedDilution)}`}
                      style={{
                        height: 44,
                        padding: '2px 2px',
                        borderRadius: 5,
                        border: isSel ? '2px solid var(--acc)' : '1px solid var(--line)',
                        background: cell.bg,
                        color: cell.fg,
                        cursor: 'pointer',
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        justifyContent: 'center',
                        lineHeight: 1.12,
                        boxShadow: isSel ? 'var(--ring)' : 'none',
                        transition: 'border-color 120ms ease',
                      }}
                    >
                      <span className="font-mono tabular-nums" style={{ fontSize: 11, fontWeight: 700 }}>
                        {cell.primaryText}
                      </span>
                      {cell.subText && (
                        <span
                          className="font-mono tabular-nums"
                          style={{ fontSize: 9.5, opacity: 0.82 }}
                        >
                          {cell.subText}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>

          {/* Concise Legend */}
          <div
            style={{
              marginTop: 10,
              paddingTop: 8,
              borderTop: '1px solid var(--line2)',
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              fontSize: 11,
              color: 'var(--mut)',
            }}
          >
            {heatmapMetric === 'diagnostic' ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <i style={{ width: 9, height: 9, borderRadius: 2, background: 'rgba(16,185,129,0.42)', display: 'inline-block' }} />
                  Product shift / new peak
                </span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <i style={{ width: 9, height: 9, borderRadius: 2, background: 'rgba(217,119,6,0.38)', display: 'inline-block' }} />
                  Reactant bleaching
                </span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <i style={{ width: 9, height: 9, borderRadius: 2, background: 'rgba(100,116,139,0.22)', display: 'inline-block' }} />
                  Overlap
                </span>
              </div>
            ) : heatmapMetric === 'dilution' ? (
              <span>
                Target window: <strong className="font-mono">{targetMinAu.toFixed(2)}–{targetMaxAu.toFixed(2)} AU</strong> ({pathlengthCm} cm)
              </span>
            ) : heatmapMetric === 'lambda' ? (
              <span>Primary diagnostic or peak wavelength (nm) above solvent cutoff</span>
            ) : heatmapMetric === 'match' ? (
              plateMatch.matchedCount > 0 ? (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <i style={{ width: 9, height: 9, borderRadius: 2, background: 'rgba(16,185,129,0.42)', display: 'inline-block' }} />
                    Product match
                  </span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <i style={{ width: 9, height: 9, borderRadius: 2, background: 'rgba(14,165,233,0.34)', display: 'inline-block' }} />
                    Partial conv.
                  </span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <i style={{ width: 9, height: 9, borderRadius: 2, background: 'rgba(217,119,6,0.34)', display: 'inline-block' }} />
                    Reactants (SM)
                  </span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <i style={{ width: 9, height: 9, borderRadius: 2, background: 'rgba(220,38,38,0.28)', display: 'inline-block' }} />
                    Divergent
                  </span>
                </div>
              ) : measuredChoices.length > 0 ? (
                <span>
                  {measuredChoices.length} spectra loaded — switch to <strong>By Order</strong> on the right or pick spectra manually per well.
                </span>
              ) : (
                <span>
                  Click <strong>Load Exp. UV</strong> above (or load files in Measured Spectra &amp; Analysis) to score all matched wells automatically.
                </span>
              )
            ) : (
              <span>Undiluted peak absorbance (AU) across 0–100% conversion</span>
            )}
          </div>
        </div>

        {/* RIGHT: Interactive Simulated UV-Vis Spectrum */}
        <div className="card" style={{ padding: 14 }}>
          {selectedWell && chartSeries ? (
            <>
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'flex-start',
                  justifyContent: 'space-between',
                  gap: 8,
                  marginBottom: 8,
                }}
              >
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span className="font-mono" style={{ fontSize: 14, fontWeight: 700, color: 'var(--fg)' }}>
                      Well {selectedWell.wellLabel}
                    </span>
                    <span style={{ fontSize: 12, color: 'var(--mut)' }}>
                      {selectedGroupLabel}
                    </span>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--fg2)', marginTop: 2 }}>
                    {selectedWell.diagnosticSummary}
                  </div>
                </div>

                {/* Display toggles */}
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                  <div className="seg sm">
                    <button
                      type="button"
                      className={wlWindow === 'full' ? 'on' : ''}
                      onClick={() => setWlWindow('full')}
                      title="Full 200–700 nm range with unclipped Y axis"
                    >
                      Full
                    </button>
                    <button
                      type="button"
                      className={wlWindow === 'uv' ? 'on' : ''}
                      onClick={() => setWlWindow('uv')}
                      title="Zoom into 200–450 nm UV/near-Vis window"
                    >
                      200–450 nm
                    </button>
                    <button
                      type="button"
                      className={wlWindow === 'usable' ? 'on' : ''}
                      onClick={() => setWlWindow('usable')}
                      title={`Zoom strictly above ${selectedWell.solvent.solvent} UV cutoff (≥${selectedWell.solvent.cutoffNm} nm)`}
                    >
                      ≥{selectedWell.solvent.cutoffNm} nm
                    </button>
                  </div>

                  <div className="seg sm">
                    <button
                      type="button"
                      className={viewDiluted ? 'on' : ''}
                      onClick={() => setViewDiluted(true)}
                    >
                      Diluted ({formatDilutionFactor(selectedWell.recommendedDilution)})
                    </button>
                    <button
                      type="button"
                      className={!viewDiluted ? 'on' : ''}
                      onClick={() => setViewDiluted(false)}
                    >
                      Raw Vial
                    </button>
                  </div>

                  <ChartExportBar
                    svgRef={uvSpecSvgRef}
                    compact
                    filename={`UV_Forecast_${selectedWell.wellLabel}_${conversionPct}pct`}
                    title={`UV-Vis Spectrum · Well ${selectedWell.wellLabel}`}
                    subtitle={`${selectedWell.solvent.solvent} (cutoff ${selectedWell.solvent.cutoffNm} nm) · ${conversionPct}% conv${chartSeries?.measuredSpecName ? ` · Exp: ${chartSeries.measuredSpecName}` : ''}`}
                    interactiveSpec={(): InteractiveChartSpec | null => {
                      if (!chartSeries) return null;
                      const filterPts = (arr: number[]) => {
                        const out: Array<{ x: number; y: number }> = [];
                        for (let i = 0; i < UV_PRED_WAVELENGTHS.length; i++) {
                          const wl = UV_PRED_WAVELENGTHS[i];
                          if (wl < wlMin || wl > wlMax) continue;
                          out.push({ x: wl, y: arr[i] });
                        }
                        return out;
                      };
                      const series: Array<{
                        name: string;
                        color: string;
                        dashed?: boolean;
                        fillOpacity?: number;
                        points: Array<{ x: number; y: number }>;
                      }> = [
                        {
                          name: `Mixture (${conversionPct}%)`,
                          color: '#2563eb',
                          fillOpacity: 0.08,
                          points: filterPts(chartSeries.mixture),
                        },
                        {
                          name: 'Reactants (0%)',
                          color: '#64748b',
                          dashed: true,
                          points: filterPts(chartSeries.reactant),
                        },
                      ];
                      if (showProductOnly) {
                        series.push({
                          name: 'Product Only (100%)',
                          color: '#0d9488',
                          points: filterPts(chartSeries.productOnly),
                        });
                      }
                      if (chartSeries.measuredValues) {
                        const expPts: Array<{ x: number; y: number }> = [];
                        for (let i = 0; i < UV_PRED_WAVELENGTHS.length; i++) {
                          const wl = UV_PRED_WAVELENGTHS[i];
                          const v = chartSeries.measuredValues[i];
                          if (wl < wlMin || wl > wlMax || v == null) continue;
                          expPts.push({ x: wl, y: v });
                        }
                        if (expPts.length > 0) {
                          series.push({
                            name: `Experimental (${chartSeries.measuredSpecName || 'Measured'})`,
                            color: '#dc2626',
                            points: expPts,
                          });
                        }
                      }
                      const vLines = [
                        {
                          value: selectedWell.solvent.cutoffNm,
                          label: `${selectedWell.solvent.solvent} cutoff (${selectedWell.solvent.cutoffNm} nm)`,
                          color: '#d97706',
                          dashed: true,
                        },
                      ];
                      if (selectedWell.diagnosticWlNm != null) {
                        vLines.push({
                          value: selectedWell.diagnosticWlNm,
                          label: `λ ${selectedWell.diagnosticWlNm} nm`,
                          color: '#059669',
                          dashed: true,
                        });
                      }
                      return {
                        kind: 'line',
                        title: `UV-Vis Spectrum · Well ${selectedWell.wellLabel}`,
                        subtitle: `${viewDiluted ? `Diluted (${formatDilutionFactor(selectedWell.recommendedDilution)})` : 'Raw Vial'} · ${conversionPct}% conversion`,
                        xLabel: 'Wavelength (nm)',
                        yLabel: 'Absorbance (AU)',
                        xUnit: 'nm',
                        yUnit: 'AU',
                        xMin: wlMin,
                        xMax: wlMax,
                        yMin: 0,
                        yMax: maxY,
                        xDecimals: 0,
                        yDecimals: 3,
                        vLines,
                        series,
                      };
                    }}
                  />
                </div>
              </div>

              {/* Conversion slider + product/measured controls */}
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  padding: '8px 10px',
                  borderRadius: 6,
                  background: 'var(--soft)',
                  marginBottom: 8,
                }}
              >
                <label
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    fontSize: 12,
                    color: 'var(--fg)',
                    flex: '1 1 220px',
                  }}
                >
                  <SlidersHorizontal size={13} style={{ color: 'var(--mut)', flexShrink: 0 }} />
                  <span style={{ fontWeight: 600, whiteSpace: 'nowrap' }}>Conversion</span>
                  <UvTermHelp term="conversion" />
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={5}
                    value={conversionPct}
                    onChange={(e) => setConversionPct(Number(e.target.value))}
                    style={{ flex: 1, accentColor: 'var(--acc)' }}
                  />
                  <span
                    className="font-mono tabular-nums"
                    style={{ width: 38, textAlign: 'right', fontWeight: 700 }}
                  >
                    {conversionPct}%
                  </span>
                </label>

                {/* Under worst-case sizing this slider moves the curve but not a single dilution
                    factor, because worst case already spans 0-100%. The slider sits beside the
                    dilution numbers looking like it drives them, so it says plainly that it does
                    not rather than leaving that to be discovered. */}
                {dilutionBasis === 'worst-case' && (
                  <span
                    style={{ fontSize: 11, color: 'var(--mut)', flex: '1 1 100%' }}
                    title="Worst case takes the strongest the well can ever be, across every conversion. Switch to Full Peak or Monitoring λ to have this slider change the dilution."
                  >
                    Changes the curve only — with Worst Case sizing the dilutions stay the same at
                    every conversion.
                  </span>
                )}

                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, fontSize: 11.5 }}>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer', color: 'var(--fg2)' }}>
                    <input
                      type="checkbox"
                      checked={showProductOnly}
                      onChange={(e) => setShowProductOnly(e.target.checked)}
                    />
                    Product-only
                  </label>
                </div>
              </div>

              {/* Experimental UV Overlay & Mapping Bar (shown whenever experimental spectra are loaded) */}
              {measuredChoices.length > 0 && (() => {
                const manualId = manualWellSpecs[selectedWell.containerId] || '';
                const autoAssignedId = plateMatch.assignedSpectrumIdByContainerId[selectedWell.containerId] || '';
                const autoAssignedName = autoAssignedId
                  ? measuredChoices.find((sp) => sp.id === autoAssignedId)?.name || ''
                  : '';
                const selectVal = !overlayEnabled ? '__off__' : manualId || '__auto__';
                const activePlateWells = plateUv.wells.filter((w) => !w.excluded);
                const nonBlankChoices = measuredChoices.filter(
                  (sp) => sp.id !== matchBlankId && !isLikelyBlankSpectrumName(sp.originalName || sp.name)
                );

                return (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 8 }}>
                    <div
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        padding: '6px 10px',
                        borderRadius: 6,
                        border: '1px solid var(--line)',
                        background: 'var(--panel)',
                        fontSize: 11.5,
                      }}
                    >
                      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                        <div className="seg sm" title="How loaded experimental spectra are paired to plate wells">
                          <button
                            type="button"
                            className={matchMappingMode === 'auto' ? 'on' : ''}
                            onClick={() => setMatchMappingMode('auto')}
                          >
                            Auto (Name/Vial)
                          </button>
                          <button
                            type="button"
                            className={matchMappingMode === 'order' ? 'on' : ''}
                            onClick={() => {
                              setMatchMappingMode('order');
                              setOverlayEnabled(true);
                            }}
                          >
                            By Order
                          </button>
                        </div>

                        <select
                          value={selectVal}
                          onChange={(e) => {
                            const val = e.target.value;
                            if (val === '__off__') {
                              setOverlayEnabled(false);
                              return;
                            }
                            setOverlayEnabled(true);
                            if (val === '__auto__') {
                              setManualWellSpecs((prev) => {
                                if (!(selectedWell.containerId in prev)) return prev;
                                const next = { ...prev };
                                delete next[selectedWell.containerId];
                                return next;
                              });
                            } else {
                              setManualWellSpecs((prev) => ({
                                ...prev,
                                [selectedWell.containerId]: val,
                              }));
                            }
                          }}
                          title="Choose which experimental spectrum to overlay and score on this well"
                          style={{
                            height: 26,
                            padding: '0 6px',
                            borderRadius: 5,
                            border: '1px solid var(--line)',
                            background: 'var(--soft)',
                            color: 'var(--fg)',
                            fontSize: 11.5,
                            maxWidth: 210,
                          }}
                        >
                          <option value="__auto__">
                            {autoAssignedName && !manualId
                              ? `Auto: ${autoAssignedName}`
                              : `Auto (${selectedWell.wellLabel}): ${autoAssignedName || 'no match'}`}
                          </option>
                          <option value="__off__">Overlay: Off</option>
                          {measuredChoices.map((sp) => (
                            <option key={sp.id} value={sp.id}>
                              {sp.name}
                            </option>
                          ))}
                        </select>

                        <select
                          value={matchBlankId}
                          onChange={(e) => setMatchBlankId(e.target.value)}
                          title="Optional solvent blank spectrum to subtract before matching"
                          style={{
                            height: 26,
                            padding: '0 6px',
                            borderRadius: 5,
                            border: '1px solid var(--line)',
                            background: 'var(--soft)',
                            color: 'var(--fg)',
                            fontSize: 11,
                            maxWidth: 150,
                          }}
                        >
                          <option value="">Blank: None</option>
                          {measuredChoices.map((sp) => (
                            <option key={sp.id} value={sp.id}>
                              Blank: {sp.name}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                        <label
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                            cursor: 'pointer',
                            color: 'var(--fg2)',
                          }}
                          title="Subtract mean 650–720 nm absorbance to remove pedestal baseline offset"
                        >
                          <input
                            type="checkbox"
                            checked={zeroExpBaseline}
                            onChange={(e) => setZeroExpBaseline(e.target.checked)}
                          />
                          Zero 700 nm
                        </label>

                        {chartSeries.measuredSpecName && (
                          <>
                            <label
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                                cursor: 'pointer',
                                color: 'var(--fg2)',
                              }}
                            >
                              <input
                                type="checkbox"
                                checked={normalizeOverlay}
                                onChange={(e) => setNormalizeOverlay(e.target.checked)}
                              />
                              Match height
                            </label>
                            <UvTermHelp term="matchHeight" />
                            <span
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                                paddingLeft: 6,
                                borderLeft: '1px solid var(--line)',
                              }}
                            >
                              <span style={{ color: 'var(--mut)', fontSize: 11 }}>Meas. dil</span>
                              <input
                                type="number"
                                min="1"
                                step="1"
                                value={selectedWellDilution}
                                onChange={(e) => {
                                  const v = Math.max(1, Number(e.target.value) || 1);
                                  setManualDilutionByWell((prev) => ({ ...prev, [selectedWellPos]: v }));
                                }}
                                title="How far this well was diluted before it was read. Filled in from the sample name when it says so (A1x10, A1dil10, 1:50); type over it to correct it. The measured curve is scaled back up by this before it is compared with the forecast, so the two are talking about the same vial."
                                className="font-mono tabular-nums"
                                style={{
                                  width: 44,
                                  height: 24,
                                  padding: '0 4px',
                                  borderRadius: 4,
                                  border: '1px solid var(--line)',
                                  background: 'var(--panel)',
                                  color: 'var(--fg)',
                                  fontSize: 11,
                                  textAlign: 'right',
                                }}
                              />
                              <span style={{ color: 'var(--mut)', fontSize: 11 }}>×</span>
                              <button
                                type="button"
                                className="btn sm"
                                onClick={handleCalibrateFromMeasured}
                                title="Scale the plate's empirical molar absorptivities so this well's predicted absorbance matches the measured NanoDrop spectrum"
                                style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                              >
                                Calibrate Plate
                              </button>
                            </span>
                          </>
                        )}
                      </div>
                    </div>

                    {/* Guidance when 0 wells matched automatically by name */}
                    {plateMatch.matchedCount === 0 && !chartSeries.measuredSpecId && nonBlankChoices.length > 0 && activePlateWells.length > 0 && (
                      <div
                        style={{
                          padding: '8px 10px',
                          borderRadius: 6,
                          border: '1px solid var(--warn)',
                          background: 'var(--warnbg)',
                          color: 'var(--fg)',
                          fontSize: 11.5,
                          display: 'flex',
                          flexWrap: 'wrap',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                        }}
                      >
                        <span>
                          Loaded <strong>{nonBlankChoices.length}</strong> spectra (e.g.{' '}
                          <span className="font-mono">
                            {nonBlankChoices
                              .slice(0, 3)
                              .map((s) => s.name)
                              .join(', ')}
                          </span>
                          ) — names don&apos;t contain plate well IDs (like{' '}
                          <span className="font-mono">
                            {activePlateWells
                              .slice(0, 3)
                              .map((w) => w.wellLabel)
                              .join(', ')}
                          </span>
                          ). Pick a spectrum above or pair them sequentially onto active wells.
                        </span>
                        <button
                          type="button"
                          className="btn pri sm"
                          onClick={() => {
                            setMatchMappingMode('order');
                            setOverlayEnabled(true);
                            setHeatmapMetric('match');
                          }}
                          style={{ height: 26, fontSize: 11.5, whiteSpace: 'nowrap' }}
                        >
                          Match by Order ({Math.min(nonBlankChoices.length, activePlateWells.length)} wells)
                        </button>
                      </div>
                    )}

                    {/* Notice when the currently selected well is SKIP */}
                    {selectedWell.excluded && activePlateWells.length > 0 && (
                      <div
                        style={{
                          padding: '6px 10px',
                          borderRadius: 6,
                          border: '1px solid var(--line)',
                          background: 'var(--soft)',
                          color: 'var(--fg2)',
                          fontSize: 11.5,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                        }}
                      >
                        <span>
                          Well <strong>{selectedWell.wellLabel}</strong> is marked SKIP (0 µL dispensed) — select an active well to view experimental matching.
                        </span>
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => {
                            const target =
                              activePlateWells.find(
                                (w) => Boolean(plateMatch.assignedSpectrumIdByContainerId[w.containerId])
                              ) || activePlateWells[0];
                            if (target) setSelectedWellPos(target.containerId);
                          }}
                          style={{ height: 24, fontSize: 11 }}
                        >
                          Jump to Active Well
                        </button>
                      </div>
                    )}
                  </div>
                );
              })()}

              {calibrationNote && (
                <div
                  style={{
                    fontSize: 11.5,
                    color: 'var(--ok)',
                    marginBottom: 6,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                  }}
                >
                  <span>
                    Plate empirical ε calibrated to <strong className="font-mono">{epsilonScale.toFixed(2)}×</strong> from{' '}
                    {calibrationNote}.
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setEpsilonScale(1.0);
                      setCalibrationNote(null);
                    }}
                    style={{
                      background: 'none',
                      border: 'none',
                      color: 'var(--mut)',
                      fontSize: 11,
                      cursor: 'pointer',
                      textDecoration: 'underline',
                    }}
                  >
                    Clear calibration
                  </button>
                </div>
              )}

              {/* Interactive SVG UV-Vis Spectrum */}
              <div style={{ position: 'relative', width: '100%' }}>
                <svg
                  ref={uvSpecSvgRef}
                  viewBox={`0 0 ${svgW} ${svgH}`}
                  style={{ width: '100%', height: 'auto', display: 'block', cursor: 'crosshair' }}
                  onMouseMove={handleSvgPointerMove}
                  onMouseLeave={() => setHoverWlIdx(null)}
                >
                  <defs>
                    <pattern
                      id="uvSolventCutoffHatch"
                      width="6"
                      height="6"
                      patternUnits="userSpaceOnUse"
                      patternTransform="rotate(45)"
                    >
                      <line x1="0" y1="0" x2="0" y2="6" stroke="var(--line)" strokeWidth="1.5" />
                    </pattern>
                    <linearGradient id="uvVisSpectrumBar" x1="0%" y1="0%" x2="100%" y2="0%">
                      <stop offset="0%" stopColor="#7c3aed" />
                      <stop offset="18%" stopColor="#2563eb" />
                      <stop offset="36%" stopColor="#06b6d4" />
                      <stop offset="54%" stopColor="#16a34a" />
                      <stop offset="72%" stopColor="#eab308" />
                      <stop offset="86%" stopColor="#f97316" />
                      <stop offset="100%" stopColor="#dc2626" />
                    </linearGradient>
                  </defs>

                  {/* Plot background */}
                  <rect
                    x={padL}
                    y={padT}
                    width={plotW}
                    height={plotH}
                    fill="var(--panel)"
                    stroke="var(--line)"
                    strokeWidth="1"
                  />

                  {/* Horizontal gridlines */}
                  {yTicks.map((val, idx) => {
                    const y = yOf(val);
                    return (
                      <g key={idx}>
                        <line
                          x1={padL}
                          y1={y}
                          x2={svgW - padR}
                          y2={y}
                          stroke="var(--line2)"
                          strokeWidth="1"
                        />
                        <text
                          x={padL - 6}
                          y={y + 3.5}
                          textAnchor="end"
                          fontSize="10"
                          fill="var(--mut)"
                          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                        >
                          {formatAu(val)}
                        </text>
                      </g>
                    );
                  })}

                  {/* Vertical gridlines */}
                  {xTicks.map((wl) => {
                    const x = xOf(wl);
                    return (
                      <g key={wl}>
                        <line
                          x1={x}
                          y1={padT}
                          x2={x}
                          y2={padT + plotH}
                          stroke="var(--line2)"
                          strokeWidth="1"
                        />
                        <text
                          x={x}
                          y={padT + plotH + 22}
                          textAnchor="middle"
                          fontSize="10"
                          fill="var(--mut)"
                          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                        >
                          {wl}
                        </text>
                      </g>
                    );
                  })}

                  {/* Optimal 0.50–1.00 AU Beer-Lambert Window (only when visually legible on current Y scale) */}
                  {showTargetBand && (
                    <g>
                      <rect
                        x={padL}
                        y={yOf(targetMaxAu)}
                        width={plotW}
                        height={Math.max(0, targetBandHeightPx)}
                        fill="rgba(16, 185, 129, 0.08)"
                      />
                      <line
                        x1={padL}
                        y1={yOf(targetMaxAu)}
                        x2={svgW - padR}
                        y2={yOf(targetMaxAu)}
                        stroke="rgba(16, 185, 129, 0.45)"
                        strokeDasharray="3 3"
                        strokeWidth="1"
                      />
                      <line
                        x1={padL}
                        y1={yOf(targetMinAu)}
                        x2={svgW - padR}
                        y2={yOf(targetMinAu)}
                        stroke="rgba(16, 185, 129, 0.45)"
                        strokeDasharray="3 3"
                        strokeWidth="1"
                      />
                      <text
                        x={svgW - padR - 4}
                        y={Math.max(padT + 11, yOf(targetMaxAu) - 4)}
                        textAnchor="end"
                        fontSize="9.5"
                        fill="var(--ok)"
                        fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                      >
                        Target {targetMinAu.toFixed(2)}–{targetMaxAu.toFixed(2)} AU
                      </text>
                    </g>
                  )}

                  {/* Shaded Solvent UV Cutoff Zone */}
                  {selectedWell.solvent.cutoffNm > wlMin && selectedWell.solvent.cutoffNm < wlMax && (
                    <g>
                      <rect
                        x={padL}
                        y={padT}
                        width={Math.max(0, xOf(selectedWell.solvent.cutoffNm) - padL)}
                        height={plotH}
                        fill="url(#uvSolventCutoffHatch)"
                        opacity="0.65"
                      />
                      <line
                        x1={xOf(selectedWell.solvent.cutoffNm)}
                        y1={padT}
                        x2={xOf(selectedWell.solvent.cutoffNm)}
                        y2={padT + plotH}
                        stroke="var(--warn)"
                        strokeWidth="1.2"
                        strokeDasharray="4 3"
                      />
                      <text
                        x={xOf(selectedWell.solvent.cutoffNm) + 4}
                        y={padT + 12}
                        fontSize="9.5"
                        fill="var(--warn)"
                        fontWeight="600"
                      >
                        {selectedWell.solvent.solvent} cutoff ({selectedWell.solvent.cutoffNm} nm)
                      </text>
                    </g>
                  )}

                  {/* Visible Spectrum Bar (380–700 nm, clipped to displayed X window) */}
                  {visBarEndWl > visBarStartWl && (
                    <rect
                      x={xOf(visBarStartWl)}
                      y={padT + plotH + 2}
                      width={xOf(visBarEndWl) - xOf(visBarStartWl)}
                      height={5}
                      rx={2}
                      fill="url(#uvVisSpectrumBar)"
                      opacity="0.78"
                    />
                  )}

                  {/* Diagnostic Wavelength Marker */}
                  {selectedWell.diagnosticWlNm != null &&
                    selectedWell.diagnosticWlNm >= wlMin &&
                    selectedWell.diagnosticWlNm <= wlMax && (
                      <g>
                        <line
                          x1={xOf(selectedWell.diagnosticWlNm)}
                          y1={padT}
                          x2={xOf(selectedWell.diagnosticWlNm)}
                          y2={padT + plotH}
                          stroke="#059669"
                          strokeWidth="1.2"
                          strokeDasharray="3 3"
                        />
                        <text
                          x={Math.min(svgW - padR - 54, xOf(selectedWell.diagnosticWlNm) + 4)}
                          y={padT + plotH - 6}
                          fontSize="10"
                          fontWeight="700"
                          fill="#059669"
                          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                        >
                          Pred {selectedWell.diagnosticWlNm} nm
                        </text>
                      </g>
                    )}

                  {/* Experimental Peak λ_max Marker when matched */}
                  {activeMatch?.measuredPeakWlNm != null &&
                    activeMatch.measuredPeakWlNm >= wlMin &&
                    activeMatch.measuredPeakWlNm <= wlMax && (
                      <g>
                        <line
                          x1={xOf(activeMatch.measuredPeakWlNm)}
                          y1={padT}
                          x2={xOf(activeMatch.measuredPeakWlNm)}
                          y2={padT + plotH}
                          stroke="#dc2626"
                          strokeWidth="1.15"
                          strokeDasharray="2 3"
                          opacity="0.85"
                        />
                        <text
                          x={Math.min(svgW - padR - 64, xOf(activeMatch.measuredPeakWlNm) + 4)}
                          y={padT + 26}
                          fontSize="9.5"
                          fontWeight="700"
                          fill="#dc2626"
                          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                        >
                          Exp {activeMatch.measuredPeakWlNm} nm
                        </text>
                      </g>
                    )}

                  {/* Curves clipped to plot area */}
                  <clipPath id="uvPredPlotClip">
                    <rect x={padL} y={padT} width={plotW} height={plotH} />
                  </clipPath>
                  <g clipPath="url(#uvPredPlotClip)">
                    {/* Reactants (0% conversion) - dashed muted */}
                    <polyline
                      fill="none"
                      stroke="#64748b"
                      strokeWidth="1.6"
                      strokeDasharray="5 3"
                      points={buildPolyline(chartSeries.reactant)}
                    />

                    {/* Optional product-only contribution */}
                    {showProductOnly && (
                      <polyline
                        fill="none"
                        stroke="#059669"
                        strokeWidth="1.6"
                        strokeDasharray="2 2"
                        points={buildPolyline(chartSeries.productOnly)}
                      />
                    )}

                    {/* Reaction Mixture at current conversion% - solid accent */}
                    <polyline
                      fill="none"
                      stroke="#2563eb"
                      strokeWidth="2.2"
                      points={buildPolyline(chartSeries.mixture)}
                    />

                    {/* Optional Measured NanoDrop Overlay */}
                    {chartSeries.measuredValues && (
                      <path
                        fill="none"
                        stroke="#dc2626"
                        strokeWidth="1.9"
                        d={buildNullablePath(chartSeries.measuredValues)}
                      />
                    )}
                  </g>

                  {/* Interactive Hover Crosshair */}
                  {hoverWl != null && hoverMixAu != null && (
                    <g>
                      <line
                        x1={xOf(hoverWl)}
                        y1={padT}
                        x2={xOf(hoverWl)}
                        y2={padT + plotH}
                        stroke="var(--fg)"
                        strokeWidth="1"
                        opacity="0.35"
                      />
                      <circle
                        cx={xOf(hoverWl)}
                        cy={yOf(hoverMixAu)}
                        r="3.5"
                        fill="#2563eb"
                        stroke="var(--panel)"
                        strokeWidth="1.5"
                      />
                      {hoverReactantAu != null && (
                        <circle
                          cx={xOf(hoverWl)}
                          cy={yOf(hoverReactantAu)}
                          r="2.8"
                          fill="#64748b"
                          stroke="var(--panel)"
                          strokeWidth="1.2"
                        />
                      )}
                    </g>
                  )}

                  {/* Axis labels */}
                  <text
                    x={padL + plotW / 2}
                    y={svgH - 4}
                    textAnchor="middle"
                    fontSize="10.5"
                    fill="var(--mut)"
                  >
                    Wavelength (nm)
                  </text>
                  <text
                    x={13}
                    y={padT + plotH / 2}
                    textAnchor="middle"
                    fontSize="10.5"
                    fill="var(--mut)"
                    transform={`rotate(-90 13 ${padT + plotH / 2})`}
                  >
                    Absorbance (AU)
                  </text>
                </svg>
              </div>

              {/* Curve Legend + Live Crosshair Readout */}
              <div
                style={{
                  marginTop: 6,
                  paddingTop: 8,
                  borderTop: '1px solid var(--line2)',
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  fontSize: 11.5,
                }}
              >
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, color: 'var(--fg2)' }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <i style={{ width: 14, height: 2, background: '#2563eb', display: 'inline-block' }} />
                    Mix ({conversionPct}%)
                  </span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <i
                      style={{
                        width: 14,
                        height: 0,
                        borderTop: '2px dashed #64748b',
                        display: 'inline-block',
                      }}
                    />
                    Reactants (0%)
                  </span>
                  {showProductOnly && (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <i
                        style={{
                          width: 14,
                          height: 0,
                          borderTop: '2px dotted #059669',
                          display: 'inline-block',
                        }}
                      />
                      Product only
                    </span>
                  )}
                  {chartSeries.measuredSpecName && (
                    <span
                      style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
                      title={
                        Math.abs(chartSeries.measuredScaleFactor - 1) > 0.01
                          ? `Drawn at ${chartSeries.measuredScaleFactor.toFixed(2)}x its measured height so its shape can be compared with the prediction. Heights on the axis are not this curve's real absorbance — turn off "Match height" to see that.`
                          : 'Drawn at its real measured absorbance.'
                      }
                    >
                      <i style={{ width: 14, height: 2, background: '#dc2626', display: 'inline-block' }} />
                      Measured: {chartSeries.measuredSpecName}
                      {/* "Match height" is on by default and silently multiplies this curve, while
                          the axis still reads AU. Naming the factor is what makes the chart
                          honest about which curve you can read a number off. */}
                      {Math.abs(chartSeries.measuredScaleFactor - 1) > 0.01 && (
                        <em style={{ color: 'var(--warn, #d08b2c)', fontStyle: 'normal', fontWeight: 600 }}>
                          (×{chartSeries.measuredScaleFactor.toFixed(2)} to match height — not real AU)
                        </em>
                      )}
                    </span>
                  )}
                </div>

                <div className="font-mono tabular-nums" style={{ color: 'var(--fg)', fontSize: 11.5 }}>
                  {hoverWl != null && hoverMixAu != null && hoverReactantAu != null ? (
                    <>
                      <strong>{hoverWl} nm</strong> · 0%: {formatAu(hoverReactantAu)} · {conversionPct}%:{' '}
                      {formatAu(hoverMixAu)} · ΔA:{' '}
                      {hoverMixAu - hoverReactantAu >= 0 ? '+' : ''}
                      {formatAu(hoverMixAu - hoverReactantAu)}
                      {/* Undo the display scaling before quoting a number: the chart may stretch
                          the measured curve to compare shapes, but a readout saying "Meas" has to
                          be what the instrument actually gave. */}
                      {hoverMeasuredAu != null
                        ? ` · Meas: ${formatAu(hoverMeasuredAu / (chartSeries?.measuredScaleFactor || 1))}`
                        : ''}
                    </>
                  ) : (
                    <span style={{ color: 'var(--mut)' }}>
                      Rec. dilution: <strong>{formatDilutionFactor(selectedWell.recommendedDilution)}</strong> →{' '}
                      {selectedWell.projectedAbsAfterDilution.toFixed(2)} AU
                    </span>
                  )}
                </div>
              </div>

              {/* Quantitative & Residual Experimental vs. Predicted Match Panel */}
              {activeMatch && (() => {
                const verdictColors: Record<
                  WellSpectralMatchResult['verdict'],
                  { bg: string; border: string; fg: string }
                > = {
                  'product-match': { bg: 'rgba(16, 185, 129, 0.14)', border: 'rgba(16, 185, 129, 0.45)', fg: '#047857' },
                  'partial-conversion': { bg: 'rgba(14, 165, 233, 0.12)', border: 'rgba(14, 165, 233, 0.40)', fg: '#0369a1' },
                  'reactant-match': { bg: 'rgba(217, 119, 6, 0.13)', border: 'rgba(217, 119, 6, 0.42)', fg: '#b45309' },
                  divergent: { bg: 'rgba(220, 38, 38, 0.11)', border: 'rgba(220, 38, 38, 0.38)', fg: '#b91c1c' },
                  'weak-signal': { bg: 'var(--soft)', border: 'var(--line)', fg: 'var(--mut)' },
                };
                const vc = verdictColors[activeMatch.verdict];

                // Residual mini-SVG geometry aligned with main chart X-axis
                const resH = 74;
                const resPadT = 10;
                const resPadB = 14;
                const resPlotH = resH - resPadT - resPadB;
                const resMidY = resPadT + resPlotH / 2;
                let maxAbsRes = 0.05;
                for (let i = 0; i < UV_PRED_WAVELENGTHS.length; i++) {
                  const wl = UV_PRED_WAVELENGTHS[i];
                  if (wl < wlMin || wl > wlMax) continue;
                  const rv = activeMatch.residuals[i];
                  if (rv != null && Math.abs(rv) > maxAbsRes) maxAbsRes = Math.abs(rv);
                }
                maxAbsRes *= 1.15;
                const yRes = (v: number) => resMidY - (v / maxAbsRes) * (resPlotH / 2);
                const resPathParts: string[] = [];
                let penDown = false;
                for (let i = 0; i < UV_PRED_WAVELENGTHS.length; i++) {
                  const wl = UV_PRED_WAVELENGTHS[i];
                  const rv = activeMatch.residuals[i];
                  if (wl < wlMin || wl > wlMax || rv == null) {
                    penDown = false;
                    continue;
                  }
                  resPathParts.push(`${penDown ? 'L' : 'M'}${xOf(wl).toFixed(1)},${yRes(rv).toFixed(1)}`);
                  penDown = true;
                }

                return (
                  <div
                    style={{
                      marginTop: 10,
                      padding: 10,
                      borderRadius: 7,
                      border: `1px solid ${vc.border}`,
                      background: 'var(--soft)',
                    }}
                  >
                    {/* Header: Verdict badge + plain-language explanation + Snap to Best-Fit */}
                    <div
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        marginBottom: 8,
                      }}
                    >
                      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 5,
                            padding: '2px 8px',
                            borderRadius: 5,
                            background: vc.bg,
                            color: vc.fg,
                            fontWeight: 700,
                            fontSize: 11.5,
                          }}
                        >
                          <CheckCircle2 size={12} />
                          {activeMatch.verdictLabel}
                        </span>
                        {/* Shape and size, side by side. Every other number on this card is
                            scale-free, so on its own a strong match says the curve is the right
                            shape and nothing at all about the concentration. */}
                        <span
                          title={`Measured absorbance over predicted, at ${activeMatch.measuredDilution}x dilution and ${pathlengthCm} cm. 1.00 means the forecast got the size right, not just the shape.`}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                            padding: '2px 8px',
                            borderRadius: 5,
                            background:
                              activeMatch.magnitudeVerdict === 'on-scale'
                                ? 'color-mix(in srgb, var(--ok) 16%, transparent)'
                                : 'color-mix(in srgb, var(--warn) 20%, transparent)',
                            color:
                              activeMatch.magnitudeVerdict === 'on-scale' ? 'var(--ok)' : 'var(--warn)',
                            fontWeight: 700,
                            fontSize: 11.5,
                          }}
                        >
                          {activeMatch.magnitudeVerdict === 'on-scale'
                            ? `Size on scale (${activeMatch.magnitudeRatio.toFixed(2)}x)`
                            : `${
                                activeMatch.magnitudeRatio >= 1
                                  ? activeMatch.magnitudeRatio.toFixed(1)
                                  : (1 / activeMatch.magnitudeRatio).toFixed(1)
                              }x ${activeMatch.magnitudeVerdict} than predicted`}
                        </span>
                        <span style={{ fontSize: 11.5, color: 'var(--fg2)' }}>
                          {activeMatch.verdictExplanation}
                        </span>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <label
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                            fontSize: 11,
                            color: 'var(--fg2)',
                            cursor: 'pointer',
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={showResidualPlot}
                            onChange={(e) => setShowResidualPlot(e.target.checked)}
                          />
                          Residual plot
                        </label>
                        {/* Offering to snap the slider to a conversion the data cannot resolve is
                            an invitation to record a number the measurement never supported. */}
                        {selectedWell.hasReactionPrediction &&
                          activeMatch.conversionResolvable &&
                          Math.abs(activeMatch.bestFitConversionPct - conversionPct) >= 4 && (
                            <button
                              type="button"
                              className="btn sm"
                              onClick={() => {
                                const snapped = Math.round(activeMatch.bestFitConversionPct / 5) * 5;
                                setConversionPct(Math.max(0, Math.min(100, snapped)));
                                toast(`Snapped conversion slider to best-fit ${snapped}% for ${selectedWell.wellLabel}.`);
                              }}
                              style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                              title="Set the Conversion slider to the value that best matches the experimental spectrum"
                            >
                              Snap to Best-Fit ({activeMatch.bestFitConversionPct}%)
                            </button>
                          )}
                      </div>
                    </div>

                    {/* Quantitative Metrics Strip */}
                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))',
                        gap: 8,
                      }}
                    >
                      {/* These four tiles were the densest jargon in the app and carried no
                          explanation at all. The numbers and their proper names are untouched;
                          the tooltip says what each one tells you. */}
                      <div
                        style={{ padding: '6px 8px', borderRadius: 5, background: 'var(--panel)', border: '1px solid var(--line2)' }}
                        title="How closely the measured curve's shape follows the predicted one, ignoring how tall either is. 100% is the same shape. Above about 95% the two agree; below about 80% something different is in the well. The small line underneath is the same comparison against pure starting material and pure product, so you can see which one it resembles more."
                      >
                        <div style={{ fontSize: 10, fontWeight: 600, color: 'var(--mut)', textTransform: 'uppercase' }}>
                          Shape Match (Cosine)
                        </div>
                        <div className="font-mono tabular-nums" style={{ fontSize: 15, fontWeight: 700, color: 'var(--fg)', marginTop: 1 }}>
                          {activeMatch.cosinePct.toFixed(1)}%
                        </div>
                        <div style={{ fontSize: 10, color: 'var(--mut)' }}>
                          0% SM: {activeMatch.reactantCosinePct.toFixed(0)}% · 100%: {activeMatch.productCosinePct.toFixed(0)}%
                        </div>
                      </div>

                      <div
                        style={{ padding: '6px 8px', borderRadius: 5, background: 'var(--panel)', border: '1px solid var(--line2)' }}
                        title="How much of the measured curve the prediction accounts for (R², where 1.00 is all of it), and the typical gap between the two as a percentage of the peak (nRMSE, where smaller is better). Shape Match ignores height; these two do not, so a good shape with a poor R² usually means the app guessed the strength wrong, not the chemistry."
                      >
                        <div style={{ fontSize: 10, fontWeight: 600, color: 'var(--mut)', textTransform: 'uppercase' }}>
                          Fit R² · nRMSE
                        </div>
                        <div className="font-mono tabular-nums" style={{ fontSize: 15, fontWeight: 700, color: 'var(--fg)', marginTop: 1 }}>
                          {activeMatch.rSquared.toFixed(2)} · {activeMatch.nRmsePct.toFixed(1)}%
                        </div>
                        <div style={{ fontSize: 10, color: 'var(--mut)' }}>
                          Pearson r = {activeMatch.pearsonR.toFixed(2)} ({activeMatch.windowMinNm}–{activeMatch.windowMaxNm} nm)
                        </div>
                      </div>

                      <div
                        style={{ padding: '6px 8px', borderRadius: 5, background: 'var(--panel)', border: '1px solid var(--line2)' }}
                        title="How far the tallest peak you measured sits from where the app expected it, in nanometres. Within about 10 nm is normal, since the app works from class averages rather than measured values. A much larger offset means the colour is coming from something other than the product you drew."
                      >
                        <div style={{ fontSize: 10, fontWeight: 600, color: 'var(--mut)', textTransform: 'uppercase' }}>
                          Peak Offset (Δλ_max)
                        </div>
                        <div className="font-mono tabular-nums" style={{ fontSize: 15, fontWeight: 700, color: 'var(--fg)', marginTop: 1 }}>
                          {activeMatch.deltaLambdaNm != null
                            ? `${activeMatch.deltaLambdaNm >= 0 ? '+' : ''}${activeMatch.deltaLambdaNm} nm`
                            : '—'}
                        </div>
                        <div style={{ fontSize: 10, color: 'var(--mut)' }}>
                          Exp {activeMatch.measuredPeakWlNm ?? '—'} vs Pred {activeMatch.predictedPeakWlNm ?? '—'} nm
                        </div>
                      </div>

                      <div
                        style={{ padding: '6px 8px', borderRadius: 5, background: 'var(--panel)', border: '1px solid var(--line2)' }}
                        title={
                          activeMatch.conversionResolvable
                            ? "The conversion whose predicted curve looks most like what you measured - the app's read on how far this well has gone. Trust it only as far as Shape Match allows: if that is low, the curve it matched was not a good likeness of anything."
                            : selectedWell.hasReactionPrediction
                              ? `Starting material and product are predicted to absorb almost identically here: across the whole 0-100% sweep the shape match moves by only ${activeMatch.conversionSpreadPct.toFixed(1)} points. Every conversion fits about as well, so this number is the search grid talking, not your chemistry. Use HPLC, NMR or a different wavelength to tell how far this well went.`
                              : 'No product is predicted to form in this well, so there is no conversion to measure. Draw the reaction in Setup if you expect one.'
                        }
                      >
                        <div style={{ fontSize: 10, fontWeight: 600, color: 'var(--mut)', textTransform: 'uppercase' }}>
                          Best-Fit Conversion
                        </div>
                        {/* A flat sweep used to print a confident accent-coloured "~100%" beside a
                            verdict saying the opposite. When conversion cannot be resolved, the
                            number is not an answer, so it does not get to look like one. */}
                        {activeMatch.conversionResolvable ? (
                          <>
                            <div className="font-mono tabular-nums" style={{ fontSize: 15, fontWeight: 700, color: 'var(--accfg)', marginTop: 1 }}>
                              ~{activeMatch.bestFitConversionPct}%
                            </div>
                            <div style={{ fontSize: 10, color: 'var(--mut)' }}>
                              Best cosine: {activeMatch.bestFitCosinePct.toFixed(1)}% (R² {activeMatch.bestFitRSquared.toFixed(2)})
                            </div>
                          </>
                        ) : (
                          <>
                            <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--mut)', marginTop: 1 }}>
                              {selectedWell.hasReactionPrediction ? "Can't tell" : 'No reaction'}
                            </div>
                            <div style={{ fontSize: 10, color: 'var(--mut)' }}>
                              {selectedWell.hasReactionPrediction
                                ? `Reactants and product absorb alike here (${activeMatch.conversionSpreadPct.toFixed(1)} pt spread)`
                                : 'Nothing predicted to form in this well'}
                            </div>
                          </>
                        )}
                      </div>
                    </div>

                    {/* Aligned Residual Difference Strip (Exp − Scaled Pred) */}
                    {showResidualPlot && resPathParts.length > 1 && (
                      <div style={{ marginTop: 8 }}>
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            fontSize: 10.5,
                            color: 'var(--mut)',
                            marginBottom: 2,
                          }}
                        >
                          <span>
                            <strong>Residual (Exp − Scaled Pred)</strong> · flat line at 0 = exact visual match
                          </span>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <span className="font-mono tabular-nums">
                              ±{formatAu(maxAbsRes)} AU
                            </span>
                            <ChartExportBar
                              svgRef={uvResSvgRef}
                              compact
                              filename={`UV_Residual_${selectedWell.wellLabel}`}
                              title={`UV-Vis Residual (Exp − Scaled Pred) · Well ${selectedWell.wellLabel}`}
                              subtitle={`${activeMatch.spectrumName} · R² = ${activeMatch.rSquared.toFixed(3)} · nRMSE ${activeMatch.nRmsePct.toFixed(1)}%`}
                              interactiveSpec={(): InteractiveChartSpec => {
                                const pts: Array<{ x: number; y: number }> = [];
                                for (let i = 0; i < UV_PRED_WAVELENGTHS.length; i++) {
                                  const wl = UV_PRED_WAVELENGTHS[i];
                                  const rv = activeMatch.residuals[i];
                                  if (wl < wlMin || wl > wlMax || rv == null) continue;
                                  pts.push({ x: wl, y: rv });
                                }
                                return {
                                  kind: 'line',
                                  title: `UV-Vis Spectral Residual · Well ${selectedWell.wellLabel}`,
                                  subtitle: `Exp (${activeMatch.spectrumName}) − Scaled Pred`,
                                  xLabel: 'Wavelength (nm)',
                                  yLabel: 'Residual ΔAU',
                                  xUnit: 'nm',
                                  yUnit: 'AU',
                                  xMin: wlMin,
                                  xMax: wlMax,
                                  yMin: -maxAbsRes,
                                  yMax: maxAbsRes,
                                  xDecimals: 0,
                                  yDecimals: 4,
                                  hLines: [{ value: 0, label: '0.000 AU', color: '#64748b', dashed: true }],
                                  series: [{ name: 'Residual (Exp − Pred)', color: '#dc2626', points: pts }],
                                };
                              }}
                            />
                          </div>
                        </div>
                        <svg ref={uvResSvgRef} viewBox={`0 0 ${svgW} ${resH}`} style={{ width: '100%', height: 'auto', display: 'block' }}>
                          <rect
                            x={padL}
                            y={resPadT}
                            width={plotW}
                            height={resPlotH}
                            fill="var(--panel)"
                            stroke="var(--line)"
                            strokeWidth="1"
                          />
                          <line
                            x1={padL}
                            y1={resMidY}
                            x2={padL + plotW}
                            y2={resMidY}
                            stroke="var(--mut)"
                            strokeWidth="1"
                            strokeDasharray="3 3"
                          />
                          <text
                            x={padL - 5}
                            y={resMidY + 3}
                            textAnchor="end"
                            fontSize="9"
                            fill="var(--mut)"
                            fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                          >
                            0
                          </text>
                          <path
                            fill="none"
                            stroke="#7c3aed"
                            strokeWidth="1.5"
                            d={resPathParts.join(' ')}
                          />
                          {hoverWl != null && (
                            <line
                              x1={xOf(hoverWl)}
                              y1={resPadT}
                              x2={xOf(hoverWl)}
                              y2={resPadT + resPlotH}
                              stroke="var(--fg)"
                              strokeWidth="1"
                              opacity="0.35"
                            />
                          )}
                        </svg>
                      </div>
                    )}
                  </div>
                );
              })()}
            </>
          ) : null}
        </div>
      </div>

      {/* Bottom Species & Chromophore Breakdown Table (+ Optional Measured Reference Calibration) */}
      {selectedWell && (
        <div className="card" style={{ padding: 14 }}>
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              marginBottom: 10,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Sparkles size={14} style={{ color: 'var(--acc)' }} />
              <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--fg)' }}>
                Well {selectedWell.wellLabel} — Species &amp; Chromophore Breakdown
              </span>
              <span className="font-mono" style={{ fontSize: 11.5, color: 'var(--mut)' }}>
                ({selectedWell.medium} medium · {selectedWell.solvent.solvent})
              </span>
            </div>
            {measuredChoices.length > 0 && (
              <span style={{ fontSize: 11.5, color: 'var(--ok)' }}>
                Loaded NanoDrop file detected — optionally bind pure starting-material spectra below to calibrate ε(λ)
              </span>
            )}
          </div>

          {selectedWell.excluded ? (
            <div style={{ fontSize: 12.5, color: 'var(--mut)', padding: '8px 0' }}>
              This well is excluded from dispensing (0 µL).
            </div>
          ) : selectedWell.species.length === 0 ? (
            <div style={{ fontSize: 12.5, color: 'var(--mut)', padding: '8px 0' }}>
              No active organic reagents with concentration &gt; 0 mM in this well.
            </div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="tbl" style={{ width: '100%', fontSize: 12 }}>
                <thead>
                  <tr>
                    <th>Role</th>
                    <th>Species</th>
                    <th>Chromophore Class</th>
                    <th style={{ textAlign: 'right' }}>λ_max (nm)</th>
                    <th style={{ textAlign: 'right' }}>ε (M⁻¹cm⁻¹)</th>
                    <th style={{ textAlign: 'right' }}>Well (mM)</th>
                    <th>Color / Notes</th>
                    {measuredChoices.length > 0 && <th>Measured Ref Calibration</th>}
                  </tr>
                </thead>
                <tbody>
                  {selectedWell.species.map((sp) => {
                    const binding = reagentRefBindings[sp.code];
                    return (
                      <tr key={sp.id}>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          <span
                            className="font-mono"
                            style={{
                              fontSize: 11,
                              fontWeight: 700,
                              color: sp.role === 'product' ? 'var(--ok)' : 'var(--accfg)',
                            }}
                          >
                            {sp.role === 'product' ? 'Product' : 'Reagent'}
                          </span>
                        </td>
                        <td>
                          <div style={{ fontWeight: 600, color: 'var(--fg)' }}>
                            {sp.code !== sp.name ? `${sp.code} — ${sp.name}` : sp.name}
                          </div>
                          {sp.smiles && (
                            <div
                              className="font-mono"
                              title={sp.smiles}
                              style={{
                                fontSize: 10.5,
                                color: 'var(--mut)',
                                maxWidth: 230,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {sp.smiles}
                            </div>
                          )}
                        </td>
                        <td>
                          <div style={{ color: 'var(--fg)' }}>{sp.profile.chromophoreClass}</div>
                          {!sp.profile.isEmpirical && (
                            <div style={{ fontSize: 10.5, color: 'var(--ok)' }}>
                              Calibrated from measured spectrum
                            </div>
                          )}
                        </td>
                        <td className="font-mono tabular-nums" style={{ textAlign: 'right', fontWeight: 600 }}>
                          {sp.profile.primaryLambdaNm != null ? `${sp.profile.primaryLambdaNm}` : '—'}
                        </td>
                        <td className="font-mono tabular-nums" style={{ textAlign: 'right' }}>
                          {sp.profile.primaryEpsilon > 0
                            ? sp.profile.primaryEpsilon.toLocaleString()
                            : '—'}
                        </td>
                        <td className="font-mono tabular-nums" style={{ textAlign: 'right' }}>
                          {sp.concMm.toFixed(1)}
                        </td>
                        {/* The global table rule is `td { white-space: nowrap }`, so a note this
                            long could never wrap: maxWidth alone did not clip it and the sentence
                            ran straight under the next column, printing one species' note on top
                            of another's. Wrapping inside a sized div is what actually holds it. */}
                        <td style={{ fontSize: 11.5, color: 'var(--fg2)', whiteSpace: 'normal' }}>
                          <div style={{ maxWidth: 240, whiteSpace: 'normal', overflowWrap: 'anywhere', lineHeight: 1.35 }}>
                            {sp.profile.visibleColorHint ? (
                              <span style={{ fontWeight: 600, color: 'var(--fg)' }}>
                                {sp.profile.visibleColorHint}
                              </span>
                            ) : sp.profile.notes[0] ? (
                              <span>{sp.profile.notes[0]}</span>
                            ) : (
                              <span style={{ color: 'var(--mut)' }}>Colorless (UV only)</span>
                            )}
                          </div>
                        </td>
                        {measuredChoices.length > 0 && (
                          <td>
                            {sp.role === 'reagent' ? (
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                <select
                                  value={binding?.spectrumId || ''}
                                  onChange={(e) => {
                                    const id = e.target.value;
                                    setReagentRefBindings((prev) => {
                                      const next = { ...prev };
                                      if (!id) {
                                        delete next[sp.code];
                                      } else {
                                        next[sp.code] = {
                                          spectrumId: id,
                                          refConcMm: prev[sp.code]?.refConcMm || 1.0,
                                        };
                                      }
                                      return next;
                                    });
                                  }}
                                  style={{
                                    height: 26,
                                    padding: '0 6px',
                                    borderRadius: 5,
                                    border: '1px solid var(--line)',
                                    background: 'var(--panel)',
                                    color: 'var(--fg)',
                                    fontSize: 11,
                                    maxWidth: 140,
                                  }}
                                >
                                  <option value="">Empirical model</option>
                                  {measuredChoices.map((m) => (
                                    <option key={m.id} value={m.id}>
                                      {m.name}
                                    </option>
                                  ))}
                                </select>
                                {binding?.spectrumId && (
                                  <input
                                    type="number"
                                    step="0.1"
                                    min="0.01"
                                    value={binding.refConcMm}
                                    onChange={(e) => {
                                      const v = Math.max(0.001, Number(e.target.value) || 0.1);
                                      setReagentRefBindings((prev) => ({
                                        ...prev,
                                        [sp.code]: { spectrumId: binding.spectrumId, refConcMm: v },
                                      }));
                                    }}
                                    title="Concentration of the measured reference spectrum (mM)"
                                    className="font-mono tabular-nums"
                                    style={{
                                      width: 56,
                                      height: 26,
                                      padding: '0 5px',
                                      borderRadius: 5,
                                      border: '1px solid var(--line)',
                                      background: 'var(--panel)',
                                      color: 'var(--fg)',
                                      fontSize: 11,
                                      textAlign: 'right',
                                    }}
                                  />
                                )}
                                {binding?.spectrumId && (
                                  <span style={{ fontSize: 10.5, color: 'var(--mut)' }}>mM</span>
                                )}
                              </div>
                            ) : (
                              <span style={{ fontSize: 11, color: 'var(--mut)' }}>Predicted product</span>
                            )}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <div
            style={{
              marginTop: 10,
              paddingTop: 8,
              borderTop: '1px solid var(--line2)',
              fontSize: 11.5,
              color: 'var(--mut)',
            }}
          >
            Empirical RDKit chromophore rules estimate λ_max within ~10–20 nm and ε within ~30–50%
            for pre-run assay planning and dilution sizing. For quantitative fits, calibrate reagents
            with measured spectra, enter a measured ε per compound, or use NNLS Deconvolution in
            Measured Spectra &amp; Analysis.
          </div>
        </div>
      )}

      {/*
        Mounted only while open, so its form starts from the plate as it stands now. Kept mounted,
        the draft's solvent and the saved list would be whatever they were on the panel's first
        render - for the sample-list tab, before any plate existed at all.
      */}
      {epsModalOpen && (
        <MeasuredEpsilonModal
          isOpen
          onClose={() => setEpsModalOpen(false)}
          onChanged={() => setMeasuredEpsRev((r) => r + 1)}
          candidates={epsilonCandidates}
          rdkit={rdkit}
          defaultSolvent={plateUv?.wells?.[0]?.solvent?.solvent || ''}
        />
      )}
    </div>
  );
};
