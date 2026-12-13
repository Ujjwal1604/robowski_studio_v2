import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Download,
  FlaskConical,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import { useApp } from '../../context/AppContext';
import { getCanonicalRunConditions } from '../../engine/conditions';
import { getRDKitInstance } from '../../utils/rdkit';
import type { ParsedNanoDropDataset } from '../../utils/nanodropParser';
import {
  calibrateEpsilonScaleFromMeasured,
  extractWellForPrediction,
  getSuggestedWellDisplay,
  predictPlateUv,
  predictWellReactions,
  UV_PRED_WAVELENGTHS,
  type DilutionSizingBasis,
  type MeasuredReferenceSpec,
  type PlateUvSummary,
  type WellPredictionResult,
  type WellUvPrediction,
} from '../../engine/predictor';

interface PlateUvPredictorPanelProps {
  measuredDataset: ParsedNanoDropDataset | null;
}

type HeatmapMetric = 'diagnostic' | 'lambda' | 'dilution' | 'peakAbs';

const ROW_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];
const COLS = [1, 2, 3, 4, 5, 6, 7, 8, 9];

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

/** Normalize well name matching against NanoDrop sample names (e.g. "A1", "P1_A1", "Well A1"). */
function findMatchingMeasuredSpectrum(
  dataset: ParsedNanoDropDataset | null,
  wellLabel: string
): string {
  if (!dataset || dataset.spectra.length === 0) return '';
  const clean = wellLabel.trim().toUpperCase();
  const baseRc = clean.replace(/^P\d+_/, '');
  const exact = dataset.spectra.find(
    (s) => !s.isMarkedRemove && s.name.trim().toUpperCase() === clean
  );
  if (exact) return exact.id;
  const rx = new RegExp(`(^|[^A-Z0-9])${clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Z0-9]|$)`, 'i');
  const byFull = dataset.spectra.find((s) => !s.isMarkedRemove && rx.test(s.name));
  if (byFull) return byFull.id;
  if (baseRc !== clean) {
    const rxBase = new RegExp(`(^|[^A-Z0-9])${baseRc}([^A-Z0-9]|$)`, 'i');
    const byBase = dataset.spectra.find((s) => !s.isMarkedRemove && rxBase.test(s.name));
    if (byBase) return byBase.id;
  }
  return '';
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
}) => {
  const { state, run, triMeta, toast, setView } = useApp();

  const [rdkit, setRdkit] = useState<any>(null);
  const [plateIndex, setPlateIndex] = useState<number>(0);
  const [selectedWellPos, setSelectedWellPos] = useState<number>(0);

  // Instrument & Beer-Lambert parameters
  const [pathlengthCm, setPathlengthCm] = useState<number>(1.0);
  const [targetMinAu, setTargetMinAu] = useState<number>(0.5);
  const [targetMaxAu, setTargetMaxAu] = useState<number>(1.0);
  const [conversionPct, setConversionPct] = useState<number>(50);
  const [dilutionBasis, setDilutionBasis] = useState<DilutionSizingBasis>('diagnostic');
  const [epsilonScale, setEpsilonScale] = useState<number>(1.0);
  const [calibrationNote, setCalibrationNote] = useState<string | null>(null);
  const [measuredOverlayDilution, setMeasuredOverlayDilution] = useState<number>(10);
  const [heatmapMetric, setHeatmapMetric] = useState<HeatmapMetric>('diagnostic');

  // Spectrum display options
  const [viewDiluted, setViewDiluted] = useState<boolean>(true);
  const [wlWindow, setWlWindow] = useState<'full' | 'uv' | 'usable'>('full');
  const [showProductOnly, setShowProductOnly] = useState<boolean>(false);
  const [overlayMode, setOverlayMode] = useState<'auto' | 'none' | string>('auto');
  const [normalizeOverlay, setNormalizeOverlay] = useState<boolean>(false);
  const [hoverWlIdx, setHoverWlIdx] = useState<number | null>(null);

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
    if (!plateChemSignature || reagentsWithSmilesCount === 0) return;
    if (lastAutoSigRef.current === plateChemSignature) return;
    lastAutoSigRef.current = plateChemSignature;
    runPlateReactionPrediction(false);
  }, [plateChemSignature, reagentsWithSmilesCount, runPlateReactionPrediction]);

  // Build measuredRefs map from user bindings + loaded measuredDataset
  const measuredRefs = useMemo<Record<string, MeasuredReferenceSpec>>(() => {
    if (!measuredDataset) return {};
    const out: Record<string, MeasuredReferenceSpec> = {};
    for (const [code, binding] of Object.entries(reagentRefBindings)) {
      if (!binding?.spectrumId || !(binding.refConcMm > 0)) continue;
      const spec = measuredDataset.spectra.find((s) => s.id === binding.spectrumId);
      if (!spec) continue;
      out[code] = {
        spectrumId: spec.id,
        sampleName: spec.name,
        wavelengths: measuredDataset.wavelengths,
        values: spec.values,
        refConcMm: binding.refConcMm,
        pathlengthCm,
      };
    }
    return out;
  }, [measuredDataset, reagentRefBindings, pathlengthCm]);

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
  ]);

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

    // Optional measured overlay from loaded NanoDrop dataset
    let measuredSpecId: string | null = null;
    let measuredSpecName: string | null = null;
    let measuredValues: Array<number | null> | null = null;
    if (measuredDataset && overlayMode !== 'none') {
      const resolvedId =
        overlayMode === 'auto'
          ? findMatchingMeasuredSpectrum(measuredDataset, selectedWell.wellLabel)
          : overlayMode;
      const spec = measuredDataset.spectra.find((s) => s.id === resolvedId);
      if (spec) {
        measuredSpecId = spec.id;
        measuredSpecName = spec.name;
        const rawInterp = interpolateMeasuredOnGrid(
          measuredDataset.wavelengths,
          spec.values,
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
    overlayMode,
    normalizeOverlay,
    showProductOnly,
    targetMaxAu,
  ]);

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
    ];
    const lines = [headers.map(csvCell).join(',')];
    for (const w of plateUv.wells) {
      const row = run.rows[w.wellIndex];
      const grp = row ? getSuggestedWellDisplay(row, run, triMeta || []) : '';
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
    if (!selectedWell || !measuredDataset || !chartSeries?.measuredSpecId) return;
    const spec = measuredDataset.spectra.find((s) => s.id === chartSeries.measuredSpecId);
    if (!spec) return;
    const cal = calibrateEpsilonScaleFromMeasured(
      selectedWell,
      measuredDataset.wavelengths,
      spec.values,
      {
        measuredDilution: measuredOverlayDilution,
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
      `Well ${selectedWell.wellLabel} (${spec.name} @ ${measuredOverlayDilution}×, ${cal.anchorWlNm} nm)`
    );
    toast(
      `Calibrated plate ε scale to ${cal.scale.toFixed(2)}× from ${selectedWell.wellLabel} at ${cal.anchorWlNm} nm`
    );
  };

  // Empty state if no run exists
  if (!run || !run.rows.length || !plateUv) {
    return (
      <div className="card" style={{ padding: '32px 24px', textAlign: 'center' }}>
        <FlaskConical size={28} style={{ color: 'var(--mut)', margin: '0 auto 10px' }} />
        <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--fg)', marginBottom: 6 }}>
          No plate recipe loaded yet
        </div>
        <div style={{ fontSize: 13, color: 'var(--mut)', maxWidth: 480, margin: '0 auto 16px' }}>
          Configure your reagents with SMILES strings and concentrations in Setup to forecast UV-Vis
          spectra, product wavelength shifts, and dilution factors across all 54 wells.
        </div>
        <button type="button" className="btn pri" onClick={() => setView('setup')}>
          Go to Setup
        </button>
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

          {/* Pathlength toggle (including NanoDrop 2000c auto-ranging pedestal gaps) */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg2)' }}>Path</span>
            <div className="seg sm">
              <button
                type="button"
                className={pathlengthCm === 1.0 ? 'on' : ''}
                onClick={() => setPathlengthCm(1.0)}
                title="10 mm (1.0 cm) standard cuvette or 10 mm-normalized NanoDrop reading"
              >
                10 mm Cuvette
              </button>
              <button
                type="button"
                className={pathlengthCm === 0.1 ? 'on' : ''}
                onClick={() => setPathlengthCm(0.1)}
                title="1.0 mm (0.1 cm) longest NanoDrop pedestal drop gap"
              >
                1 mm Pedestal
              </button>
              <button
                type="button"
                className={pathlengthCm === 0.01 ? 'on' : ''}
                onClick={() => setPathlengthCm(0.01)}
                title="0.1 mm (0.01 cm) NanoDrop mid-range pedestal gap"
              >
                0.1 mm Pedestal
              </button>
              <button
                type="button"
                className={pathlengthCm === 0.005 ? 'on' : ''}
                onClick={() => setPathlengthCm(0.005)}
                title="0.05 mm (0.005 cm) NanoDrop 2000/2000c minimum auto-range gap for concentrated samples"
              >
                0.05 mm ND Auto
              </button>
            </div>
          </div>

          {/* Dilution Sizing Basis */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg2)' }}>Size Dilution By</span>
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
            <span style={{ fontWeight: 600 }}>Target AU</span>
            <input
              type="number"
              step="0.05"
              min="0.1"
              max="2.0"
              value={targetMinAu}
              onChange={(e) => setTargetMinAu(Math.max(0.05, Number(e.target.value) || 0.5))}
              className="font-mono tabular-nums"
              style={{
                width: 54,
                height: 28,
                padding: '0 6px',
                borderRadius: 6,
                border: '1px solid var(--line)',
                background: 'var(--panel)',
                color: 'var(--fg)',
                fontSize: 12,
                textAlign: 'right',
              }}
            />
            <span>–</span>
            <input
              type="number"
              step="0.05"
              min="0.2"
              max="3.0"
              value={targetMaxAu}
              onChange={(e) => setTargetMaxAu(Math.max(0.2, Number(e.target.value) || 1.0))}
              className="font-mono tabular-nums"
              style={{
                width: 54,
                height: 28,
                padding: '0 6px',
                borderRadius: 6,
                border: '1px solid var(--line)',
                background: 'var(--panel)',
                color: 'var(--fg)',
                fontSize: 12,
                textAlign: 'right',
              }}
            />
          </div>

          {/* Global empirical ε scale factor */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--fg2)' }}>
            <span
              style={{ fontWeight: 600 }}
              title="Scales empirical molar absorptivities across uncalibrated species (auto-set when calibrating from a measured well)"
            >
              ε Scale
            </span>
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
              className="font-mono tabular-nums"
              style={{
                width: 58,
                height: 28,
                padding: '0 6px',
                borderRadius: 6,
                border: epsilonScale !== 1 ? '1px solid var(--acc)' : '1px solid var(--line)',
                background: 'var(--panel)',
                color: 'var(--fg)',
                fontSize: 12,
                textAlign: 'right',
              }}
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
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {predProgress.running && (
            <span
              className="font-mono tabular-nums"
              style={{ fontSize: 12, color: 'var(--accfg)', marginRight: 4 }}
            >
              Modeling products {predProgress.done}/{predProgress.total}…
            </span>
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
            Uniform Plate Dilution
          </div>
          <div className="font-mono tabular-nums" style={{ fontSize: 18, fontWeight: 700, color: 'var(--accfg)', marginTop: 2 }}>
            {formatDilutionFactor(plateUv.uniformDilutionFactor)}
          </div>
          <div style={{ fontSize: 11, color: 'var(--mut)', marginTop: 1 }}>
            {plateUv.wellsNeedingDilution} well{plateUv.wellsNeedingDilution === 1 ? '' : 's'} &gt; {targetMaxAu.toFixed(2)} AU ·{' '}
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
            Predicted UV Contrast
          </div>
          <div className="font-mono tabular-nums" style={{ fontSize: 18, fontWeight: 700, color: 'var(--fg)', marginTop: 2 }}>
            {plateUv.wellsWithShift} shift · {plateUv.wellsOverlapped} ovlp
          </div>
          <div style={{ fontSize: 11, color: 'var(--mut)', marginTop: 1 }}>
            {plateUv.wellsUvSilent} UV-silent · {Object.keys(measuredRefs).length} measured ref
            {Object.keys(measuredRefs).length === 1 ? '' : 's'} active
          </div>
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

                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, fontSize: 11.5 }}>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer', color: 'var(--fg2)' }}>
                    <input
                      type="checkbox"
                      checked={showProductOnly}
                      onChange={(e) => setShowProductOnly(e.target.checked)}
                    />
                    Product-only
                  </label>

                  {measuredChoices.length > 0 && (
                    <>
                      <select
                        value={overlayMode}
                        onChange={(e) => setOverlayMode(e.target.value)}
                        style={{
                          height: 26,
                          padding: '0 6px',
                          borderRadius: 5,
                          border: '1px solid var(--line)',
                          background: 'var(--panel)',
                          color: 'var(--fg)',
                          fontSize: 11.5,
                          maxWidth: 165,
                        }}
                      >
                        <option value="auto">Overlay: Auto-match ({selectedWell.wellLabel})</option>
                        <option value="none">Overlay: Off</option>
                        {measuredChoices.map((sp) => (
                          <option key={sp.id} value={sp.id}>
                            {sp.name}
                          </option>
                        ))}
                      </select>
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
                              value={measuredOverlayDilution}
                              onChange={(e) =>
                                setMeasuredOverlayDilution(Math.max(1, Number(e.target.value) || 1))
                              }
                              title="Dilution factor used when measuring this NanoDrop sample"
                              className="font-mono tabular-nums"
                              style={{
                                width: 46,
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
                    </>
                  )}
                </div>
              </div>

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
                          λ {selectedWell.diagnosticWlNm} nm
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
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <i style={{ width: 14, height: 2, background: '#dc2626', display: 'inline-block' }} />
                      Measured: {chartSeries.measuredSpecName}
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
                      {hoverMeasuredAu != null ? ` · Meas: ${formatAu(hoverMeasuredAu)}` : ''}
                    </>
                  ) : (
                    <span style={{ color: 'var(--mut)' }}>
                      Rec. dilution: <strong>{formatDilutionFactor(selectedWell.recommendedDilution)}</strong> →{' '}
                      {selectedWell.projectedAbsAfterDilution.toFixed(2)} AU
                    </span>
                  )}
                </div>
              </div>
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
                        <td style={{ fontSize: 11.5, color: 'var(--fg2)', maxWidth: 220 }}>
                          {sp.profile.visibleColorHint ? (
                            <span style={{ fontWeight: 600, color: 'var(--fg)' }}>
                              {sp.profile.visibleColorHint}
                            </span>
                          ) : sp.profile.notes[0] ? (
                            <span>{sp.profile.notes[0]}</span>
                          ) : (
                            <span style={{ color: 'var(--mut)' }}>Colorless (UV only)</span>
                          )}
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
            with measured spectra or use NNLS Deconvolution in Measured Spectra &amp; Analysis.
          </div>
        </div>
      )}
    </div>
  );
};
