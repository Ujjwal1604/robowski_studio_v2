import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Crosshair,
  Download,
  Droplets,
  FileSpreadsheet,
  FlaskConical,
  Image as ImageIcon,
  Layers,
  Microscope,
  Plus,
  Power,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Upload,
  Wind,
  X,
} from 'lucide-react';
import type { RobotHardwareState } from '../../engine/predictor/backendClient';
import {
  DEFAULT_TARGET_MAX_AU,
  DEFAULT_TARGET_MIN_AU,
  OPTIMAL_ABSORBANCE_AU,
  TRUSTWORTHY_MAX_AU,
} from '../../engine/predictor/uvTargets';
import {
  DEFAULT_UV_CONDITIONS,
  type UvMeasurementConditions,
} from '../../engine/predictor/uvConditions';
import { getSolventUvCutoff } from '../../engine/predictor/uvPredictor';
import { PathlengthPicker } from './PathlengthPicker';
import { UvTermHelp, UvGlossaryCard } from './UvGlossary';
import {
  buildCleanNanoDropCsv,
  buildSampleUvVisDataset,
  computeDilutionPlan,
  deconvolveMixture,
  diagnoseSpectrum,
  findLocalPeaks,
  findSpectrumPeak,
  mergeNanoDropDatasets,
  parseNanoDropFile,
  processSpectrum,
  valueAtWavelength,
  type BaselineMode,
  type DeconvolutionReference,
  type DisplayTransform,
  type ParsedNanoDropDataset,
} from '../../utils/nanodropParser';
import { NumericInput } from './NumericInput';
import { ChartExportBar } from '../ui/ChartExportBar';
import type { InteractiveChartSpec } from '../../utils/chartExport';

const CURVE_COLORS = [
  '#2563eb',
  '#dc2626',
  '#059669',
  '#d97706',
  '#7c3aed',
  '#0891b2',
  '#db2777',
  '#4f46e5',
  '#65a30d',
  '#ea580c',
  '#0d9488',
  '#9333ea',
  '#0284c7',
  '#be123c',
  '#15803d',
  '#b45309',
];

function getCurveColor(idx: number): string {
  if (idx < CURVE_COLORS.length) return CURVE_COLORS[idx];
  const hue = Math.round(((idx - CURVE_COLORS.length) * 137.508 + 24) % 360);
  const lightness = idx % 2 === 0 ? 42 : 34;
  return `hsl(${hue}, 66%, ${lightness}%)`;
}

type LinearityPreset = 'pedestal' | 'cuvette_nd' | 'cuvette_std' | 'custom' | 'off';

interface NanoDropPanelProps {
  hw: RobotHardwareState | null;
  cmdBusy: boolean;
  onRunCommand: (command: string, params?: Record<string, any>) => Promise<unknown>;
  onToast?: (msg: string) => void;
  section?: 'all' | 'controls' | 'viewer';
  onOpenViewerTab?: () => void;
  onDatasetChange?: (dataset: ParsedNanoDropDataset | null) => void;
  externalDataset?: ParsedNanoDropDataset | null;
  /**
   * How the loaded dataset was measured, owned by whoever holds the dataset so that this tab and
   * the plate forecast cannot disagree about the cell or the blank. Left out, the panel keeps its
   * own copy, which is right when it is the only UV tab on screen.
   */
  conditions?: UvMeasurementConditions;
  onConditionsChange?: (next: UvMeasurementConditions) => void;
  /** The solvent the samples are in, so peaks can be kept out of its absorbing region. */
  solventName?: string;
}

interface RefSlot {
  spectrumId: string;
  refConcMm: string;
}

function downloadTextFile(filename: string, content: string, mime = 'text/csv;charset=utf-8'): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadSvgAsPng(svgEl: SVGSVGElement, filename: string, bgColor = '#ffffff'): void {
  const clone = svgEl.cloneNode(true) as SVGSVGElement;
  const vb = svgEl.viewBox.baseVal;
  const w = vb?.width || 760;
  const h = vb?.height || 320;
  clone.setAttribute('width', String(w));
  clone.setAttribute('height', String(h));

  // Resolve CSS custom properties onto inline attributes so standalone SVG/PNG renders faithfully
  const cs = getComputedStyle(document.documentElement);
  const resolveVars = (s: string) =>
    s.replace(/var\((--[a-zA-Z0-9_-]+)\)/g, (_, vName) => cs.getPropertyValue(vName).trim() || '#64748b');

  const rawSvg = resolveVars(new XMLSerializer().serializeToString(clone));
  const svgBlob = new Blob([rawSvg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(svgBlob);
  const img = new Image();
  img.onload = () => {
    const scale = 2;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = resolveVars(bgColor);
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.scale(scale, scale);
      ctx.drawImage(img, 0, 0, w, h);
      canvas.toBlob((pngBlob) => {
        if (!pngBlob) return;
        const pngUrl = URL.createObjectURL(pngBlob);
        const a = document.createElement('a');
        a.href = pngUrl;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        window.setTimeout(() => URL.revokeObjectURL(pngUrl), 1000);
      }, 'image/png');
    }
    URL.revokeObjectURL(url);
  };
  img.onerror = () => URL.revokeObjectURL(url);
  img.src = url;
}

function serializeStandaloneSvg(svgEl: SVGSVGElement): string {
  const clone = svgEl.cloneNode(true) as SVGSVGElement;
  const vb = svgEl.viewBox.baseVal;
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.setAttribute('width', String(vb?.width || 760));
  clone.setAttribute('height', String(vb?.height || 320));
  const cs = getComputedStyle(document.documentElement);
  const raw = new XMLSerializer().serializeToString(clone);
  return raw.replace(/var\((--[a-zA-Z0-9_-]+)\)/g, (_, vName) => cs.getPropertyValue(vName).trim() || '#64748b');
}

function csvCell(v: string): string {
  return `"${v.replace(/"/g, '""')}"`;
}

function detectTopTwoPeaks(
  wavelengths: number[],
  spectraValues: number[][],
  minNm: number,
  maxNm: number
): [number | null, number | null] {
  const candidates: Array<{ wl: number; abs: number }> = [];
  for (const vals of spectraValues) {
    const peaks = findLocalPeaks(wavelengths, vals, minNm, maxNm, { maxPeaks: 4 });
    for (const p of peaks) {
      candidates.push({ wl: Math.round(p.wavelength), abs: p.absorbance });
    }
  }
  candidates.sort((a, b) => b.abs - a.abs);
  let first: number | null = null;
  let second: number | null = null;
  for (const c of candidates) {
    if (first === null) {
      first = c.wl;
    } else if (Math.abs(c.wl - first) >= 20) {
      second = c.wl;
      break;
    }
  }
  return [first, second];
}

export const NanoDropPanel: React.FC<NanoDropPanelProps> = ({
  hw,
  cmdBusy,
  onRunCommand,
  onToast,
  section = 'all',
  onOpenViewerTab,
  onDatasetChange,
  externalDataset,
  conditions: conditionsProp,
  onConditionsChange,
  solventName,
}) => {
  // The cell, the blank and the baseline belong to the measurement, not to this tab. When a
  // caller owns them they are shared with the plate forecast; when nobody does, a local copy
  // keeps this panel working on its own.
  const [localConditions, setLocalConditions] = useState<UvMeasurementConditions>(DEFAULT_UV_CONDITIONS);
  const conditions = conditionsProp ?? localConditions;
  const patchConditions = (patch: Partial<UvMeasurementConditions>) => {
    const next = { ...conditions, ...patch };
    if (onConditionsChange) onConditionsChange(next);
    else setLocalConditions(next);
  };
  const blankId = conditions.blankSpectrumId;
  const setBlankId = (next: string | ((prev: string) => string)) =>
    patchConditions({
      blankSpectrumId: typeof next === 'function' ? next(conditions.blankSpectrumId) : next,
    });
  const pathlengthCm = conditions.pathlengthCm;

  /**
   * Where the solvent stops being transparent. Below this a "peak" is the solvent, so sizing a
   * dilution on it, or calling it a λmax, is measuring the bottle. The plate forecast has always
   * refused to look below it; this tab used to start at 220 nm whatever was in the cuvette.
   */
  const solventCutoff = useMemo(() => getSolventUvCutoff(solventName), [solventName]);
  const usableFloorNm = solventName ? solventCutoff.cutoffNm + 10 : 220;

  const [subTab, setSubTab] = useState<'controls' | 'viewer'>(section === 'viewer' ? 'viewer' : 'controls');
  const activeSubTab: 'controls' | 'viewer' =
    section === 'controls' ? 'controls' : section === 'viewer' ? 'viewer' : subTab;
  const [ndModel, setNdModel] = useState<'nd_2000c' | 'nd_2000'>('nd_2000c');
  const [prepBusy, setPrepBusy] = useState<boolean>(false);

  // UV-Vis Viewer dataset & preprocessing state
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mergeInputRef = useRef<HTMLInputElement | null>(null);
  const mainSvgRef = useRef<SVGSVGElement | null>(null);
  const deconvSvgRef = useRef<SVGSVGElement | null>(null);

  const [dataset, setDataset] = useState<ParsedNanoDropDataset | null>(null);
  useEffect(() => {
    if (externalDataset && externalDataset !== dataset) {
      applyLoadedDataset(externalDataset, 'replace');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalDataset]);
  useEffect(() => {
    onDatasetChange?.(dataset);
  }, [dataset, onDatasetChange]);
  const [parseError, setParseError] = useState<string>('');
  const [skipRemove, setSkipRemove] = useState<boolean>(true);
  const [baselineMode, setBaselineMode] = useState<BaselineMode>('none');
  const [baselineRefNm, setBaselineRefNm] = useState<number>(700);
  const [smoothWindow, setSmoothWindow] = useState<0 | 5 | 9>(0);
  const [transform, setTransform] = useState<DisplayTransform>('absorbance');
  const [linearityPreset, setLinearityPreset] = useState<LinearityPreset>('pedestal');
  const [customLimitAu, setCustomLimitAu] = useState<number>(2.5);

  const [minNm, setMinNm] = useState<number>(220);
  const [maxNm, setMaxNm] = useState<number>(750);
  const [visibleIds, setVisibleIds] = useState<string[]>([]);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [sampleFilter, setSampleFilter] = useState<string>('');
  const [onlyFlagged, setOnlyFlagged] = useState<boolean>(false);

  // Chart interactive state: crosshair, drag-zoom, peak markers, visible-band strip, pinned probes
  const [hoverWl, setHoverWl] = useState<number | null>(null);
  const [dragZoom, setDragZoom] = useState<{ startWl: number; curWl: number; moved: boolean } | null>(null);
  const [showPeaks, setShowPeaks] = useState<boolean>(true);
  const [showVisBand, setShowVisBand] = useState<boolean>(true);
  const [probeWl1, setProbeWl1] = useState<number | null>(null);
  const [probeWl2, setProbeWl2] = useState<number | null>(null);
  const [activeProbe, setActiveProbe] = useState<'wl1' | 'wl2' | 'none'>('wl1');
  const [extinctionM, setExtinctionM] = useState<string>('');
  const [sortBy, setSortBy] = useState<'order' | 'peak' | 'wl1' | 'ratio'>('order');

  // Bottom analysis workspace switcher
  const [analysisTab, setAnalysisTab] = useState<'probes' | 'dilution' | 'deconv' | 'qc'>('probes');

  // Dilution Planner state (target window shared with the plate forecast)
  // Shared with the plate forecast, which used to disagree with this panel about what a good
  // reading is. See uvTargets.ts.
  const [dilutionMinAu, setDilutionMinAu] = useState<number>(DEFAULT_TARGET_MIN_AU);
  const [dilutionMaxAu, setDilutionMaxAu] = useState<number>(DEFAULT_TARGET_MAX_AU);
  const [dilutionFinalUl, setDilutionFinalUl] = useState<number>(300);
  const [dilutionMinPipetteUl, setDilutionMinPipetteUl] = useState<number>(10);
  const [dilutionMeasureBy, setDilutionMeasureBy] = useState<'peak' | 'wl1' | 'wl2'>('peak');
  const [dilutionStrategy, setDilutionStrategy] = useState<'per_sample' | 'uniform'>('per_sample');
  const [dilutionSnapNice, setDilutionSnapNice] = useState<boolean>(true);
  const [previewDiluted, setPreviewDiluted] = useState<boolean>(false);

  // Spectral Deconvolution state
  const [refSlots, setRefSlots] = useState<RefSlot[]>([
    { spectrumId: '', refConcMm: '' },
    { spectrumId: '', refConcMm: '' },
  ]);
  const [targetSampleId, setTargetSampleId] = useState<string>('');
  const [includeBaseline, setIncludeBaseline] = useState<boolean>(true);
  const [includeLinearDrift, setIncludeLinearDrift] = useState<boolean>(false);

  const ndConnected = Boolean(hw?.nanodropConnected);
  const activeNdId = (hw?.nanodropId === 'nd_2000' ? 'nd_2000' : ndModel) as 'nd_2000c' | 'nd_2000';

  const applyLoadedDataset = (parsed: ParsedNanoDropDataset, mode: 'replace' | 'merge') => {
    const next = mode === 'merge' && dataset ? mergeNanoDropDatasets(dataset, parsed) : parsed;
    setDataset(next);
    setParseError('');
    const wlMin = next.wavelengths[0] ?? 220;
    const wlMax = next.wavelengths[next.wavelengths.length - 1] ?? 750;
    if (mode === 'replace') {
      // Start above the solvent's own absorption, not at a fixed 220 nm: in DMSO or acetone the
      // tallest thing below the cutoff is the solvent, and everything downstream - auto-peaks,
      // lambda-max, the dilution sizing - would be measuring the bottle.
      const lo = Math.max(wlMin, usableFloorNm);
      const hi = Math.min(wlMax, 750);
      const rangeLo = lo < hi ? lo : wlMin;
      const rangeHi = lo < hi ? hi : wlMax;
      setMinNm(rangeLo);
      setMaxNm(rangeHi);
      // Auto-detect blank spectrum if clearly named Blank
      const autoBlank = next.spectra.find(
        (s) => !s.isMarkedRemove && /\b(blank|blnk|solvent|background)\b/i.test(s.originalName)
      );
      setBlankId(autoBlank ? autoBlank.id : '');
      const kept = next.spectra.filter((s) => !s.isMarkedRemove && (!autoBlank || s.id !== autoBlank.id));
      const initialShown = kept.slice(0, 8);
      setVisibleIds(initialShown.map((s) => s.id));
      setTargetSampleId(kept[kept.length - 1]?.id || next.spectra[0]?.id || '');
      setRefSlots([
        { spectrumId: kept[0]?.id || '', refConcMm: '' },
        { spectrumId: kept[1]?.id || '', refConcMm: '' },
      ]);
      // Auto-detect up to 2 strongest distinct local peaks from the actual loaded spectra
      const previewAbs = initialShown.map(
        (sp) =>
          processSpectrum(next.wavelengths, sp.values, {
            blankValues: autoBlank?.values || null,
            baselineMode: 'none',
            baselineRefNm: 700,
            smoothWindow: 0,
            transform: 'absorbance',
            minNm: rangeLo,
            maxNm: rangeHi,
          }).absorbanceValues
      );
      const [p1, p2] = detectTopTwoPeaks(next.wavelengths, previewAbs, rangeLo, rangeHi);
      setProbeWl1(p1);
      setProbeWl2(p2);
    } else {
      // Appending. Everything already chosen stays chosen: the point of adding a file is to put
      // more curves beside the ones being looked at, not to start the analysis again. Only a
      // choice the merge actually dropped is cleared.
      const nextIds = new Set(next.spectra.map((s) => s.id));
      const existingIds = new Set(dataset?.spectra.map((s) => s.id) || []);
      const newlyAdded = next.spectra.filter((s) => !existingIds.has(s.id) && !s.isMarkedRemove);
      setVisibleIds((prev) =>
        Array.from(
          new Set([
            ...prev.filter((id) => nextIds.has(id)),
            ...newlyAdded.slice(0, 8).map((s) => s.id),
          ])
        )
      );
      // Files measured over different ranges merge onto the overlap, which can leave the
      // displayed window hanging outside the grid.
      setMinNm((v) => Math.min(Math.max(v, wlMin), wlMax));
      setMaxNm((v) => Math.max(Math.min(v, wlMax), wlMin));
      setBlankId((prev) => {
        if (prev && nextIds.has(prev)) return prev;
        const autoBlank = next.spectra.find(
          (sp) => !sp.isMarkedRemove && /\b(blank|blnk|solvent|background)\b/i.test(sp.originalName)
        );
        return autoBlank ? autoBlank.id : '';
      });
      setTargetSampleId((prev) =>
        prev && nextIds.has(prev) ? prev : newlyAdded[newlyAdded.length - 1]?.id || ''
      );
      setRefSlots((prev) =>
        prev.map((slot) =>
          slot.spectrumId && !nextIds.has(slot.spectrumId) ? { ...slot, spectrumId: '' } : slot
        )
      );
    }
    onToast?.(
      mode === 'merge'
        ? `Added ${parsed.spectra.length} spectra from ${parsed.fileName} \u2014 ${next.spectra.length} now loaded`
        : `Loaded ${next.spectra.length} UV-Vis spectra from ${parsed.fileName}`
    );
  };

  const handleFilesLoad = async (files: FileList | File[] | null | undefined, mode: 'replace' | 'merge' = 'replace') => {
    if (!files || files.length === 0) return;
    const list = Array.from(files);
    try {
      // Several files picked at once are joined into one incoming dataset first. Whether that
      // lands beside what is already loaded or takes its place is then a single decision, made
      // in applyLoadedDataset, which is the only place that knows how to carry the blank, the
      // shown curves and the reference slots across the join.
      let incoming: ParsedNanoDropDataset | null = null;
      for (const file of list) {
        if (file.size > 25 * 1024 * 1024) {
          setParseError(`${file.name} is larger than 25 MB. Please upload a standard NanoDrop XML or CSV/TSV file.`);
          return;
        }
        const text = await file.text();
        const parsed = parseNanoDropFile(file.name, text);
        incoming = incoming ? mergeNanoDropDatasets(incoming, parsed) : parsed;
      }
      if (!incoming) return;
      applyLoadedDataset(incoming, mode === 'merge' && dataset ? 'merge' : 'replace');
    } catch (err: any) {
      setParseError(err?.message || 'Could not read NanoDrop file.');
    }
  };

  const handleLoadDemoPlate = () => {
    const demo = buildSampleUvVisDataset();
    applyLoadedDataset(demo, 'replace');
    setRefSlots([
      { spectrumId: demo.spectra[1]?.id || '', refConcMm: '1.0' },
      { spectrumId: demo.spectra[2]?.id || '', refConcMm: '1.0' },
    ]);
    setTargetSampleId(demo.spectra[5]?.id || '');
    setExtinctionM('1050');
    setSubTab('viewer');
    onToast?.('Loaded demo reaction plate (Blank + 2 standards + 7 reaction mixtures)');
  };

  const handlePrepAndReleaseCom = async () => {
    setPrepBusy(true);
    try {
      await onRunCommand('nanodrop_wash_cycle', { nd_id: ndModel });
      await onRunCommand('nanodrop_disconnect');
      onToast?.('Pedestal washed, dried, and COM port released for measure_spectrum.py');
    } finally {
      setPrepBusy(false);
    }
  };

  const keptSpectra = useMemo(() => {
    if (!dataset) return [];
    return dataset.spectra.filter((s) => (!skipRemove || !s.isMarkedRemove) && s.id !== blankId);
  }, [dataset, skipRemove, blankId]);

  const blankValues = useMemo(() => {
    if (!dataset || !blankId) return null;
    return dataset.spectra.find((s) => s.id === blankId)?.values || null;
  }, [dataset, blankId]);

  const effectiveLimitAu = useMemo<number | null>(() => {
    if (linearityPreset === 'pedestal') return 300;
    if (linearityPreset === 'cuvette_nd') return 1.5;
    if (linearityPreset === 'cuvette_std') return 2.5;
    if (linearityPreset === 'custom') return Number.isFinite(customLimitAu) && customLimitAu > 0 ? customLimitAu : null;
    return null;
  }, [linearityPreset, customLimitAu]);

  // Precompute processed absorbance, display curves, local peaks, and QC for every kept spectrum
  const processedById = useMemo(() => {
    const map = new Map<
      string,
      {
        absorbanceValues: number[];
        displayValues: number[];
        peak: ReturnType<typeof findSpectrumPeak>;
        localPeaks: ReturnType<typeof findLocalPeaks>;
        qc: ReturnType<typeof diagnoseSpectrum>;
      }
    >();
    if (!dataset) return map;
    for (const sp of keptSpectra) {
      const { absorbanceValues, displayValues } = processSpectrum(dataset.wavelengths, sp.values, {
        blankValues,
        baselineMode,
        baselineRefNm,
        smoothWindow,
        transform,
        minNm,
        maxNm,
      });
      const localPeaks = findLocalPeaks(dataset.wavelengths, absorbanceValues, minNm, maxNm, {
        maxPeaks: 4,
      });
      const peak =
        localPeaks.length > 0
          ? localPeaks.reduce((best, p) => (p.absorbance > best.absorbance ? p : best), localPeaks[0])
          : findSpectrumPeak(dataset.wavelengths, absorbanceValues, minNm, maxNm);
      const qc = diagnoseSpectrum(dataset.wavelengths, absorbanceValues, minNm, maxNm, {
        saturationLimitAu: effectiveLimitAu,
      });
      map.set(sp.id, { absorbanceValues, displayValues, peak, localPeaks, qc });
    }
    return map;
  }, [dataset, keptSpectra, blankValues, baselineMode, baselineRefNm, smoothWindow, transform, minNm, maxNm, effectiveLimitAu]);

  const qcSummary = useMemo(() => {
    let ok = 0;
    let warn = 0;
    let bad = 0;
    const flagged: Array<{ spectrum: (typeof keptSpectra)[number]; qc: ReturnType<typeof diagnoseSpectrum> }> = [];
    for (const sp of keptSpectra) {
      const entry = processedById.get(sp.id);
      if (!entry) continue;
      if (entry.qc.status === 'bad') {
        bad += 1;
        flagged.push({ spectrum: sp, qc: entry.qc });
      } else if (entry.qc.status === 'warn') {
        warn += 1;
        flagged.push({ spectrum: sp, qc: entry.qc });
      } else {
        ok += 1;
      }
    }
    return { ok, warn, bad, flagged };
  }, [keptSpectra, processedById]);

  const filteredSpectraList = useMemo(() => {
    const q = sampleFilter.trim().toLowerCase();
    return keptSpectra.filter((s) => {
      if (onlyFlagged) {
        const entry = processedById.get(s.id);
        if (!entry || entry.qc.status === 'ok') return false;
      }
      if (q && !s.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [keptSpectra, sampleFilter, onlyFlagged, processedById]);

  // Automated Dilution Planner (per-sample + single uniform plate factor targeting the shared window)
  const dilutionPlan = useMemo(() => {
    if (!dataset) return null;
    const inputs = keptSpectra.map((sp) => {
      const proc = processedById.get(sp.id);
      const absVals = proc?.absorbanceValues || sp.values;
      if (dilutionMeasureBy === 'wl1' && probeWl1 !== null) {
        return {
          id: sp.id,
          name: sp.name,
          currentAu: valueAtWavelength(dataset.wavelengths, absVals, probeWl1),
          referenceWl: probeWl1,
        };
      }
      if (dilutionMeasureBy === 'wl2' && probeWl2 !== null) {
        return {
          id: sp.id,
          name: sp.name,
          currentAu: valueAtWavelength(dataset.wavelengths, absVals, probeWl2),
          referenceWl: probeWl2,
        };
      }
      return {
        id: sp.id,
        name: sp.name,
        currentAu: proc?.peak?.absorbance ?? null,
        referenceWl: proc?.peak ? Math.round(proc.peak.wavelength) : null,
      };
    });
    return computeDilutionPlan(inputs, {
      targetMinAu: dilutionMinAu,
      targetMaxAu: dilutionMaxAu,
      finalVolumeUl: dilutionFinalUl,
      minPipetteUl: dilutionMinPipetteUl,
      snapToNice: dilutionSnapNice,
    });
  }, [
    dataset,
    keptSpectra,
    processedById,
    dilutionMeasureBy,
    probeWl1,
    probeWl2,
    dilutionMinAu,
    dilutionMaxAu,
    dilutionFinalUl,
    dilutionMinPipetteUl,
    dilutionSnapNice,
  ]);

  const activeDilutionPreview = previewDiluted && analysisTab === 'dilution' && transform === 'absorbance';

  const dilutionFactorById = useMemo(() => {
    const map = new Map<string, number>();
    if (!dilutionPlan) return map;
    if (dilutionStrategy === 'uniform' && dilutionPlan.uniform) {
      for (const r of dilutionPlan.rows) map.set(r.id, dilutionPlan.uniform.factor);
    } else {
      for (const r of dilutionPlan.rows) map.set(r.id, r.recommendedFactor);
    }
    return map;
  }, [dilutionPlan, dilutionStrategy]);

  const plottedCurves = useMemo(() => {
    if (!dataset) return [];
    const visSet = new Set(visibleIds);
    return keptSpectra
      .filter((s) => visSet.has(s.id))
      .map((s, idx) => {
        const proc = processedById.get(s.id);
        const rawVals = proc?.displayValues || s.values;
        const factor = activeDilutionPreview ? dilutionFactorById.get(s.id) ?? 1 : 1;
        const displayVals = factor > 1 ? rawVals.map((v) => v / factor) : rawVals;
        return {
          spectrum: s,
          absorbanceValues: proc?.absorbanceValues || s.values,
          values: displayVals,
          peak: proc?.peak || null,
          localPeaks: proc?.localPeaks || [],
          qc: proc?.qc || null,
          color: getCurveColor(idx),
        };
      });
  }, [dataset, keptSpectra, visibleIds, processedById, activeDilutionPreview, dilutionFactorById]);

  const yAxisLabel =
    activeDilutionPreview
      ? 'Preview Diluted Abs (AU)'
      : transform === 'normalized'
      ? 'Norm. Abs'
      : transform === 'deriv1'
      ? 'dA / dλ'
      : transform === 'deriv2'
      ? 'd²A / dλ²'
      : 'Abs (AU)';

  // Main interactive SVG plot geometry
  const plotGeom = useMemo(() => {
    if (!dataset || plottedCurves.length === 0) return null;
    const indices: number[] = [];
    for (let i = 0; i < dataset.wavelengths.length; i += 1) {
      const wl = dataset.wavelengths[i];
      if (wl >= minNm && wl <= maxNm) indices.push(i);
    }
    if (indices.length < 2) return null;

    let yMin = Infinity;
    let yMax = -Infinity;
    for (const c of plottedCurves) {
      for (const idx of indices) {
        const v = c.values[idx];
        if (Number.isFinite(v)) {
          if (v < yMin) yMin = v;
          if (v > yMax) yMax = v;
        }
      }
    }
    if (!Number.isFinite(yMin) || !Number.isFinite(yMax)) return null;
    if (Math.abs(yMax - yMin) < 1e-6) {
      yMin -= 0.1;
      yMax += 0.1;
    } else {
      const pad = (yMax - yMin) * 0.1;
      yMin = transform === 'absorbance' || transform === 'normalized' ? Math.min(0, yMin - pad * 0.45) : yMin - pad;
      yMax += pad * 1.1;
    }

    const w = 780;
    const h = 330;
    const padL = 58;
    const padR = 18;
    const padT = 18;
    const padB = showVisBand ? 44 : 34;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const x0 = dataset.wavelengths[indices[0]];
    const x1 = dataset.wavelengths[indices[indices.length - 1]];
    const xSpan = Math.max(1, x1 - x0);
    const ySpan = Math.max(1e-6, yMax - yMin);

    const mapX = (wl: number) => padL + ((wl - x0) / xSpan) * plotW;
    const mapY = (val: number) => padT + plotH - ((val - yMin) / ySpan) * plotH;
    const unmapX = (svgX: number) => x0 + Math.max(0, Math.min(1, (svgX - padL) / plotW)) * xSpan;

    const targetPoints = plottedCurves.length > 24 ? 220 : 420;
    const step = Math.max(1, Math.floor(indices.length / targetPoints));
    const sampled = indices.filter((_, k) => k % step === 0 || k === indices.length - 1);

    const paths = plottedCurves.map((c) => {
      const d = sampled
        .map(
          (idx, k) =>
            `${k === 0 ? 'M' : 'L'}${mapX(dataset.wavelengths[idx]).toFixed(1)},${mapY(c.values[idx]).toFixed(1)}`
        )
        .join(' ');
      return { ...c, d };
    });

    // Compute collision-free peak annotations for visible curves (top 2 peaks per curve, max 8 labels total)
    const peakMarkers: Array<{
      id: string;
      wl: number;
      val: number;
      sx: number;
      sy: number;
      color: string;
      sampleName: string;
    }> = [];
    if (showPeaks && (transform === 'absorbance' || transform === 'normalized')) {
      const rawMarkers: typeof peakMarkers = [];
      for (const c of plottedCurves) {
        const peaks = c.localPeaks.slice(0, 2);
        for (const p of peaks) {
          const dispVal = valueAtWavelength(dataset.wavelengths, c.values, p.wavelength);
          if (dispVal === null || !Number.isFinite(dispVal)) continue;
          rawMarkers.push({
            id: `${c.spectrum.id}_${p.wavelength}`,
            wl: p.wavelength,
            val: dispVal,
            sx: mapX(p.wavelength),
            sy: mapY(dispVal),
            color: c.color,
            sampleName: c.spectrum.name,
          });
        }
      }
      rawMarkers.sort((a, b) => b.val - a.val);
      for (const m of rawMarkers) {
        const collides = peakMarkers.some((ex) => Math.abs(ex.sx - m.sx) < 38 && Math.abs(ex.sy - m.sy) < 16);
        if (!collides) {
          peakMarkers.push(m);
          if (peakMarkers.length >= 8) break;
        }
      }
    }

    const xTicks = [0, 0.2, 0.4, 0.6, 0.8, 1].map((t) => Math.round(x0 + t * xSpan));
    const yTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => yMin + t * ySpan);

    return {
      w,
      h,
      padL,
      padR,
      padT,
      padB,
      plotW,
      plotH,
      x0,
      x1,
      yMin,
      yMax,
      mapX,
      mapY,
      unmapX,
      paths,
      peakMarkers,
      xTicks,
      yTicks,
    };
  }, [dataset, plottedCurves, minNm, maxNm, transform, showPeaks, showVisBand]);

  const toggleVisible = (id: string) => {
    setVisibleIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleAutoSnapPeaks = () => {
    if (!dataset) return;
    const curves = plottedCurves.length > 0 ? plottedCurves.map((c) => c.absorbanceValues) : keptSpectra.slice(0, 8).map((s) => processedById.get(s.id)?.absorbanceValues || s.values);
    const [p1, p2] = detectTopTwoPeaks(dataset.wavelengths, curves, minNm, maxNm);
    setProbeWl1(p1);
    setProbeWl2(p2);
    if (p1 === null) {
      onToast?.('No distinct local peaks detected in the current wavelength window');
    } else {
      onToast?.(p2 !== null ? `Snapped probes to λ₁=${p1} nm, λ₂=${p2} nm` : `Snapped λ₁=${p1} nm (no second distinct peak)`);
    }
  };

  // Probe wavelengths & Beer-Lambert table across all kept samples
  const probeRows = useMemo(() => {
    if (!dataset) return [];
    const lCm = pathlengthCm;
    const eps = Number(extinctionM);
    const canBeer = Number.isFinite(lCm) && lCm > 0 && Number.isFinite(eps) && eps > 0;

    const rows = keptSpectra.map((sp, idx) => {
      const proc = processedById.get(sp.id);
      const absVals = proc?.absorbanceValues || sp.values;
      const a1 = probeWl1 !== null ? valueAtWavelength(dataset.wavelengths, absVals, probeWl1) : null;
      const a2 = probeWl2 !== null ? valueAtWavelength(dataset.wavelengths, absVals, probeWl2) : null;
      const ratio = a1 !== null && a2 !== null && Math.abs(a2) > 1e-4 ? a1 / a2 : null;
      const concMm = canBeer && a1 !== null ? (a1 / (eps * lCm)) * 1000 : null;
      return {
        order: idx,
        spectrum: sp,
        peak: proc?.peak || null,
        qc: proc?.qc || null,
        a1,
        a2,
        ratio,
        concMm,
      };
    });

    if (sortBy === 'peak') {
      rows.sort((a, b) => (b.peak?.absorbance ?? -Infinity) - (a.peak?.absorbance ?? -Infinity));
    } else if (sortBy === 'wl1') {
      rows.sort((a, b) => (b.a1 ?? -Infinity) - (a.a1 ?? -Infinity));
    } else if (sortBy === 'ratio') {
      rows.sort((a, b) => (b.ratio ?? -Infinity) - (a.ratio ?? -Infinity));
    }
    return rows;
  }, [dataset, keptSpectra, processedById, probeWl1, probeWl2, pathlengthCm, extinctionM, sortBy]);

  // Deconvolution computation (uses blank + baseline/smooth preprocessed absorbance!)
  const activeReferences = useMemo<DeconvolutionReference[]>(() => {
    if (!dataset) return [];
    const seen = new Set<string>();
    const out: DeconvolutionReference[] = [];
    for (const slot of refSlots) {
      if (!slot.spectrumId || seen.has(slot.spectrumId)) continue;
      const sp = dataset.spectra.find((s) => s.id === slot.spectrumId);
      if (!sp) continue;
      seen.add(slot.spectrumId);
      const proc = processedById.get(sp.id);
      const conc = Number(slot.refConcMm);
      out.push({
        id: sp.id,
        name: sp.name,
        values: proc ? proc.absorbanceValues : sp.values,
        refConcMm: Number.isFinite(conc) && conc > 0 ? conc : undefined,
      });
    }
    return out;
  }, [dataset, refSlots, processedById]);

  const singleDeconv = useMemo(() => {
    if (analysisTab !== 'deconv' || !dataset || activeReferences.length === 0 || !targetSampleId) return null;
    const sp = dataset.spectra.find((s) => s.id === targetSampleId);
    if (!sp) return null;
    const proc = processedById.get(sp.id);
    const mixVals = proc ? proc.absorbanceValues : sp.values;
    return {
      sampleName: sp.name,
      result: deconvolveMixture(dataset.wavelengths, mixVals, activeReferences, {
        minNm,
        maxNm,
        includeBaseline,
        includeLinearDrift,
      }),
    };
  }, [analysisTab, dataset, activeReferences, targetSampleId, processedById, minNm, maxNm, includeBaseline, includeLinearDrift]);

  const batchDeconvRows = useMemo(() => {
    if (analysisTab !== 'deconv' || !dataset || activeReferences.length === 0) return [];
    const refIds = new Set(activeReferences.map((r) => r.id));
    return keptSpectra
      .filter((s) => !refIds.has(s.id))
      .map((s) => {
        const proc = processedById.get(s.id);
        const res = deconvolveMixture(
          dataset.wavelengths,
          proc ? proc.absorbanceValues : s.values,
          activeReferences,
          { minNm, maxNm, includeBaseline, includeLinearDrift }
        );
        return { spectrum: s, result: res };
      });
  }, [analysisTab, dataset, activeReferences, keptSpectra, processedById, minNm, maxNm, includeBaseline, includeLinearDrift]);

  // Deconvolution Fit + Residual SVG geometry
  const deconvChartGeom = useMemo(() => {
    const res = singleDeconv?.result;
    if (!res || res.wavelengths.length < 3) return null;
    const wls = res.wavelengths;
    const n = wls.length;
    const x0 = wls[0];
    const x1 = wls[n - 1];
    const xSpan = Math.max(1, x1 - x0);

    let yMin = 0;
    let yMax = -Infinity;
    for (let i = 0; i < n; i += 1) {
      yMin = Math.min(yMin, res.measured[i], res.fitted[i]);
      yMax = Math.max(yMax, res.measured[i], res.fitted[i]);
    }
    const pad = Math.max(0.05, (yMax - yMin) * 0.1);
    yMin -= pad * 0.35;
    yMax += pad;

    let resAbsMax = 0.01;
    for (let i = 0; i < n; i += 1) {
      resAbsMax = Math.max(resAbsMax, Math.abs(res.residual[i]));
    }
    resAbsMax *= 1.15;

    const w = 740;
    const fitH = 190;
    const gap = 14;
    const resH = 62;
    const padL = 54;
    const padR = 16;
    const padT = 12;
    const padB = 26;
    const totalH = padT + fitH + gap + resH + padB;
    const plotW = w - padL - padR;

    const mapX = (wl: number) => padL + ((wl - x0) / xSpan) * plotW;
    const mapFitY = (v: number) => padT + fitH - ((v - yMin) / Math.max(1e-6, yMax - yMin)) * fitH;
    const resTop = padT + fitH + gap;
    const mapResY = (v: number) => resTop + resH / 2 - (v / resAbsMax) * (resH / 2);

    const step = Math.max(1, Math.floor(n / 360));
    const idxList: number[] = [];
    for (let i = 0; i < n; i += step) idxList.push(i);
    if (idxList[idxList.length - 1] !== n - 1) idxList.push(n - 1);

    const toPath = (arr: number[], yFn: (v: number) => number) =>
      idxList.map((i, k) => `${k === 0 ? 'M' : 'L'}${mapX(wls[i]).toFixed(1)},${yFn(arr[i]).toFixed(1)}`).join(' ');

    const measuredPath = toPath(res.measured, mapFitY);
    const fittedPath = toPath(res.fitted, mapFitY);
    const residualPath = toPath(res.residual, mapResY);
    const zeroFitY = mapFitY(0);

    const compPaths = res.componentCurves.map((arr, j) => {
      const line = toPath(arr, mapFitY);
      const firstX = mapX(wls[idxList[0]]).toFixed(1);
      const lastX = mapX(wls[idxList[idxList.length - 1]]).toFixed(1);
      const area = `${line} L${lastX},${zeroFitY.toFixed(1)} L${firstX},${zeroFitY.toFixed(1)} Z`;
      return { line, area, color: CURVE_COLORS[j % CURVE_COLORS.length], name: activeReferences[j]?.name || `Ref ${j + 1}` };
    });

    const xTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => Math.round(x0 + t * xSpan));
    return {
      w,
      totalH,
      padL,
      padR,
      padT,
      fitH,
      resTop,
      resH,
      plotW,
      yMin,
      yMax,
      resAbsMax,
      mapX,
      mapFitY,
      mapResY,
      measuredPath,
      fittedPath,
      residualPath,
      compPaths,
      xTicks,
    };
  }, [singleDeconv, activeReferences]);

  const handleExportCleanCsv = () => {
    if (!dataset) return;
    const csv = buildCleanNanoDropCsv(dataset, {
      skipRemove,
      blankId,
      minNm,
      maxNm,
      baselineMode,
      baselineRefNm,
      smoothWindow,
    });
    const base = dataset.fileName.replace(/\.(xml|csv|tsv|txt)$/i, '');
    downloadTextFile(`${base}_clean.csv`, csv);
    onToast?.('Exported processed NanoDrop CSV');
  };

  const handleExportDilutionCsv = () => {
    if (!dataset || !dilutionPlan || dilutionPlan.rows.length === 0) return;
    const isUniform = dilutionStrategy === 'uniform' && dilutionPlan.uniform !== null;
    const headers = [
      'sample',
      'strategy',
      'ref_wavelength_nm',
      'current_AU',
      'dilution_factor',
      'valid_factor_range',
      'sample_uL',
      'solvent_uL',
      'final_uL',
      'predicted_AU',
      'status',
      'serial_recipe',
    ];
    const lines = [headers.map(csvCell).join(',')];
    for (const r of dilutionPlan.rows) {
      const factor = isUniform ? dilutionPlan.uniform!.factor : r.recommendedFactor;
      const sampleUl = isUniform ? dilutionPlan.uniform!.sampleUl : r.sampleUl;
      const solventUl = isUniform ? dilutionPlan.uniform!.solventUl : r.solventUl;
      const serial = isUniform ? dilutionPlan.uniform!.serialSteps : r.serialSteps;
      const predAu = r.currentAu !== null ? r.currentAu / factor : null;
      const statusLabel = isUniform
        ? predAu === null || (r.currentAu ?? 0) <= 0.01
          ? 'no_signal'
          : predAu < dilutionPlan.targetMinAu - 1e-6
          ? 'below_target'
          : predAu > dilutionPlan.targetMaxAu + 1e-6
          ? 'above_target'
          : 'in_range'
        : r.status;
      const serialText = serial
        ? `Step1 ${serial[0].factor}x (${serial[0].sampleUl}+${serial[0].solventUl}uL) -> Step2 ${serial[1].factor}x (${serial[1].sampleUl}+${serial[1].solventUl}uL)`
        : '';
      lines.push(
        [
          csvCell(r.name),
          csvCell(isUniform ? 'uniform_plate' : 'per_sample'),
          r.referenceWl !== null ? String(r.referenceWl) : '',
          r.currentAu !== null ? r.currentAu.toFixed(4) : '',
          String(factor),
          csvCell(r.validFactorRange ? `${r.validFactorRange[0]}x-${r.validFactorRange[1]}x` : ''),
          sampleUl.toFixed(1),
          solventUl.toFixed(1),
          dilutionPlan.finalVolumeUl.toFixed(1),
          predAu !== null ? predAu.toFixed(4) : '',
          csvCell(statusLabel),
          csvCell(serialText),
        ].join(',')
      );
    }
    const base = dataset.fileName.replace(/\.(xml|csv|tsv|txt)$/i, '');
    downloadTextFile(`${base}_dilution_plan.csv`, lines.join('\n'));
    onToast?.('Exported UV-Vis dilution worklist CSV');
  };

  const handleExportProbeCsv = () => {
    if (!dataset || probeRows.length === 0) return;
    const hasConc = probeRows.some((r) => r.concMm !== null);
    const headers = [
      'sample',
      'qc_status',
      'qc_flags',
      'peak_nm',
      'peak_AU',
      probeWl1 !== null ? `A_${probeWl1}nm` : 'A_wl1',
      probeWl2 !== null ? `A_${probeWl2}nm` : 'A_wl2',
      probeWl1 !== null && probeWl2 !== null ? `ratio_${probeWl1}_${probeWl2}` : 'ratio_wl1_wl2',
      ...(hasConc ? ['conc_mM'] : []),
    ];
    const lines = [headers.map(csvCell).join(',')];
    for (const r of probeRows) {
      lines.push(
        [
          csvCell(r.spectrum.name),
          csvCell(r.qc?.status || 'ok'),
          csvCell((r.qc?.flags || []).map((f) => f.label).join('; ')),
          r.peak ? String(r.peak.wavelength) : '',
          r.peak ? r.peak.absorbance.toFixed(5) : '',
          r.a1 !== null ? r.a1.toFixed(5) : '',
          r.a2 !== null ? r.a2.toFixed(5) : '',
          r.ratio !== null ? r.ratio.toFixed(4) : '',
          ...(hasConc ? [r.concMm !== null ? r.concMm.toFixed(4) : ''] : []),
        ].join(',')
      );
    }
    const base = dataset.fileName.replace(/\.(xml|csv|tsv|txt)$/i, '');
    downloadTextFile(`${base}_uv_summary.csv`, lines.join('\n'));
    onToast?.('Exported UV-Vis wavelength summary CSV');
  };

  const handleExportDeconvCsv = () => {
    if (!dataset || activeReferences.length === 0 || batchDeconvRows.length === 0) return;
    const cols = [
      'sample',
      ...activeReferences.flatMap((r) => [
        `${r.name}_weight`,
        `${r.name}_pct`,
        ...(r.refConcMm ? [`${r.name}_mM`] : []),
      ]),
      'baseline_AU',
      ...(includeLinearDrift ? ['slope_AU'] : []),
      'R2',
      'RMSE',
    ];
    const lines = [cols.map(csvCell).join(',')];
    for (const row of batchDeconvRows) {
      if (!row.result) continue;
      const r = row.result;
      const vals = [
        csvCell(row.spectrum.name),
        ...activeReferences.flatMap((ref, idx) => [
          r.weights[idx].toFixed(4),
          r.fractionsPct[idx].toFixed(2),
          ...(ref.refConcMm ? [(r.concentrationsMm[idx] ?? 0).toFixed(4)] : []),
        ]),
        r.baseline.toFixed(5),
        ...(includeLinearDrift ? [r.slope.toFixed(5)] : []),
        r.r2.toFixed(5),
        r.rmse.toFixed(5),
      ];
      lines.push(vals.join(','));
    }
    const base = dataset.fileName.replace(/\.(xml|csv|tsv|txt)$/i, '');
    downloadTextFile(`${base}_deconvolution.csv`, lines.join('\n'));
    onToast?.('Exported UV-Vis deconvolution CSV');
  };

  const isZoomed =
    dataset != null &&
    (minNm > (dataset.wavelengths[0] ?? 220) + 1 ||
      maxNm < (dataset.wavelengths[dataset.wavelengths.length - 1] ?? 750) - 1);

  return (
    <div className="card" style={{ marginBottom: '20px' }}>
      {/* Header + clean segmented sub-tab switcher */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          gap: '12px',
          flexWrap: 'wrap',
          paddingBottom: '12px',
          borderBottom: '1px solid var(--line)',
          marginBottom: '14px',
        }}
      >
        <div>
          <h2 style={{ display: 'flex', alignItems: 'center', gap: '8px', margin: 0 }}>
            <Microscope size={18} />
            {section === 'viewer'
              ? 'UV-Vis Spectral Viewer & Analysis'
              : section === 'controls'
              ? 'NanoDrop Pedestal & Lid Hardware'
              : 'NanoDrop UV-Vis Studio'}
          </h2>
          <div
            style={{
              marginTop: '4px',
              fontSize: '12px',
              color: 'var(--mut)',
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              flexWrap: 'wrap',
            }}
          >
            {section !== 'viewer' && <span>Pedestal &amp; lid control</span>}
            {section === 'all' && <span aria-hidden="true">·</span>}
            {/* Was six unexplained terms in one line: NanoDrop, AU, auto-peaks, NNLS,
                deconvolution, QC. Says what you can do here, not what it is built from. */}
            {section !== 'controls' && (
              <span>
                Load the readings your instrument saved, see them on a chart, work out how much to
                dilute, and find out what a mixture is made of.
              </span>
            )}
            {section !== 'viewer' && (
              <>
                <span aria-hidden="true">·</span>
                <span
                  className="mono"
                  style={{
                    fontWeight: 600,
                    color: ndConnected ? 'var(--ok)' : 'var(--fg2)',
                  }}
                >
                  {ndConnected
                    ? `● Connected (${activeNdId} · lid ${hw?.nanodropLidClosed ? 'closed' : 'open'})`
                    : '○ COM free for measure_spectrum.py'}
                </span>
              </>
            )}
          </div>
        </div>

        {section === 'all' && (
          <div
            role="tablist"
            aria-label="NanoDrop workspace mode"
            style={{
              display: 'inline-flex',
              gap: '4px',
              padding: '3px',
              borderRadius: '8px',
              background: 'var(--soft)',
              border: '1px solid var(--line)',
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeSubTab === 'controls'}
              onClick={() => setSubTab('controls')}
              style={{
                border: 'none',
                borderRadius: '6px',
                padding: '6px 12px',
                fontSize: '12px',
                fontWeight: activeSubTab === 'controls' ? 700 : 500,
                cursor: 'pointer',
                whiteSpace: 'nowrap',
                background: activeSubTab === 'controls' ? 'var(--panel)' : 'transparent',
                color: activeSubTab === 'controls' ? 'var(--fg)' : 'var(--mut)',
              }}
            >
              Pedestal &amp; Lid Controls
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeSubTab === 'viewer'}
              onClick={() => setSubTab('viewer')}
              style={{
                border: 'none',
                borderRadius: '6px',
                padding: '6px 12px',
                fontSize: '12px',
                fontWeight: activeSubTab === 'viewer' ? 700 : 500,
                cursor: 'pointer',
                whiteSpace: 'nowrap',
                background: activeSubTab === 'viewer' ? 'var(--panel)' : 'transparent',
                color: activeSubTab === 'viewer' ? 'var(--fg)' : 'var(--mut)',
              }}
            >
              Spectrum Viewer{dataset ? ` (${keptSpectra.length})` : ''}
            </button>
          </div>
        )}

        {section === 'controls' && onOpenViewerTab && (
          <button
            type="button"
            className="btn sm"
            onClick={onOpenViewerTab}
            style={{ whiteSpace: 'nowrap' }}
          >
            Open UV-Vis Tab →
          </button>
        )}
      </div>

      {/* ==================== TAB 1: HARDWARE CONTROLS ==================== */}
      {activeSubTab === 'controls' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          {/* COM Lock Warning Strip when browser holds NanoDrop Arduino port */}
          {ndConnected && (
            <div
              style={{
                padding: '9px 12px',
                borderRadius: '8px',
                background: 'color-mix(in srgb, var(--warn) 10%, var(--panel))',
                border: '1px solid color-mix(in srgb, var(--warn) 45%, var(--line))',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
                flexWrap: 'wrap',
                fontSize: '12px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <AlertTriangle size={14} style={{ color: 'var(--warn)', flexShrink: 0 }} />
                <span>
                  <strong>COM port active ({activeNdId === 'nd_2000' ? 'COM4' : 'COM6'}):</strong> Release the COM port
                  before launching <span className="mono">measure_spectrum.py</span> so the script can control the pedestal.
                </span>
              </div>
              <button
                type="button"
                className="btn sm"
                disabled={cmdBusy || prepBusy}
                onClick={() => onRunCommand('nanodrop_disconnect')}
                style={{ fontWeight: 600, whiteSpace: 'nowrap' }}
              >
                Release COM Port
              </button>
            </div>
          )}

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))',
              gap: '12px',
            }}
          >
            {/* Connection & Lid */}
            <div
              style={{
                padding: '14px',
                borderRadius: '8px',
                background: 'var(--soft)',
                border: '1px solid var(--line)',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: '8px',
                  marginBottom: '10px',
                  flexWrap: 'wrap',
                }}
              >
                <span style={{ fontWeight: 700, fontSize: '13px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <Power size={14} />
                  <span>Arduino Connection &amp; Pneumatic Lid</span>
                </span>
                <span className="mono" style={{ fontSize: '11.5px', color: 'var(--mut)' }}>
                  {ndModel === 'nd_2000c' ? 'COM6 · 2000c' : 'COM4 · 2000'}
                </span>
              </div>

              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center', marginBottom: '10px' }}>
                <select
                  value={ndModel}
                  onChange={(e) => setNdModel(e.target.value as 'nd_2000c' | 'nd_2000')}
                  aria-label="NanoDrop model"
                  style={{
                    height: '32px',
                    padding: '0 8px',
                    borderRadius: '6px',
                    border: '1px solid var(--line)',
                    background: 'var(--panel)',
                    color: 'var(--fg)',
                    fontSize: '12px',
                  }}
                >
                  <option value="nd_2000c">NanoDrop 2000c (COM6)</option>
                  <option value="nd_2000">NanoDrop 2000 (COM4)</option>
                </select>
                <button
                  type="button"
                  className="btn sm pri"
                  disabled={cmdBusy || prepBusy}
                  onClick={() => onRunCommand('nanodrop_connect', { nd_id: ndModel })}
                >
                  Connect
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={cmdBusy || prepBusy}
                  onClick={() => onRunCommand('nanodrop_disconnect')}
                  title="Close valves and free the NanoDrop COM port so measure_spectrum.py can run"
                >
                  Release COM
                </button>
              </div>

              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn sm"
                  disabled={cmdBusy || prepBusy}
                  onClick={() => onRunCommand('nanodrop_lid_open', { nd_id: ndModel })}
                >
                  Open Lid
                </button>
                {ndModel === 'nd_2000c' && (
                  <button
                    type="button"
                    className="btn sm"
                    disabled={cmdBusy || prepBusy}
                    onClick={() => onRunCommand('nanodrop_lid_half_open', { nd_id: ndModel })}
                  >
                    Half-Open Lid
                  </button>
                )}
                <button
                  type="button"
                  className="btn sm"
                  disabled={cmdBusy || prepBusy}
                  onClick={() => onRunCommand('nanodrop_lid_close', { nd_id: ndModel })}
                >
                  Close Lid
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={cmdBusy || prepBusy}
                  onClick={() => onRunCommand('move_to_nanodrop')}
                  title="Move gantry arm safely at traverse height directly over the NanoDrop pedestal"
                >
                  Move Arm Over Pedestal
                </button>
              </div>
            </div>

            {/* Pedestal Wash, Dry & 1-Click Pre-Scan Prep */}
            <div
              style={{
                padding: '14px',
                borderRadius: '8px',
                background: 'var(--soft)',
                border: '1px solid var(--line)',
              }}
            >
              <div
                style={{
                  fontWeight: 700,
                  fontSize: '13px',
                  marginBottom: '6px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                }}
              >
                <Droplets size={14} />
                <span>Pedestal Wash &amp; Pre-Scan Prep</span>
              </div>
              <div style={{ fontSize: '12px', color: 'var(--mut)', marginBottom: '10px', lineHeight: 1.45 }}>
                Executes the solvent flush, vacuum suction, and blower sequence from{' '}
                <span className="mono">nanodrop.py</span>. Use <strong>Wash &amp; Release COM</strong> to clean the
                pedestal and immediately hand off the serial port for automated plate scanning.
              </div>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn sm pri"
                  disabled={cmdBusy || prepBusy}
                  onClick={handlePrepAndReleaseCom}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}
                >
                  <Sparkles size={13} />
                  <span>{prepBusy ? 'Washing & Releasing…' : 'Wash & Release COM (~35s)'}</span>
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={cmdBusy || prepBusy}
                  onClick={() => onRunCommand('nanodrop_wash_cycle', { nd_id: ndModel })}
                >
                  Full Wash Only
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={cmdBusy || prepBusy}
                  onClick={() => onRunCommand('nanodrop_flush', { nd_id: ndModel })}
                >
                  Flush Solvent
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={cmdBusy || prepBusy}
                  onClick={() => onRunCommand('nanodrop_dry', { nd_id: ndModel })}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}
                >
                  <Wind size={13} />
                  <span>Vacuum &amp; Dry</span>
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={cmdBusy || prepBusy}
                  onClick={() => onRunCommand('nanodrop_close_all', { nd_id: ndModel })}
                  style={{
                    color: 'var(--bad)',
                    borderColor: 'color-mix(in srgb, var(--bad) 50%, var(--line))',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                  }}
                >
                  <ShieldAlert size={13} />
                  <span>Close All Valves</span>
                </button>
              </div>
            </div>
          </div>

          {/* Compact 4-Step Bench Workflow Bar */}
          <div
            style={{
              padding: '10px 14px',
              borderRadius: '8px',
              background: 'var(--bg)',
              border: '1px solid var(--line)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '12px',
              flexWrap: 'wrap',
              fontSize: '12px',
              color: 'var(--fg2)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <span>
                <strong>1.</strong> Wash &amp; dry pedestal
              </span>
              <span aria-hidden="true" style={{ color: 'var(--mut)' }}>→</span>
              <span>
                <strong>2.</strong> Release COM &amp; blank in NanoDrop software
              </span>
              <span aria-hidden="true" style={{ color: 'var(--mut)' }}>→</span>
              <span>
                <strong>3.</strong> Run <span className="mono">measure_spectrum.py</span> above
              </span>
              <span aria-hidden="true" style={{ color: 'var(--mut)' }}>→</span>
              <span>
                <strong>4.</strong> Drop exported <span className="mono">.xml</span> / <span className="mono">.csv</span> into Viewer
              </span>
            </div>
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                if (onOpenViewerTab) {
                  onOpenViewerTab();
                } else {
                  setSubTab('viewer');
                }
              }}
              style={{ whiteSpace: 'nowrap' }}
            >
              {onOpenViewerTab ? 'Open UV-Vis Tab →' : 'Open Spectrum Viewer'}
            </button>
          </div>
        </div>
      )}

      {/* ==================== TAB 2: SPECTRUM VIEWER & ANALYSIS ==================== */}
      {activeSubTab === 'viewer' && (
        <div>
          {/* Dropzone / Multi-File Loader */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
            onDrop={(e) => {
              e.preventDefault();
              e.stopPropagation();
              handleFilesLoad(e.dataTransfer.files, dataset ? 'merge' : 'replace');
            }}
            style={{
              padding: '14px',
              borderRadius: '8px',
              border: '1.5px dashed var(--line)',
              background: 'var(--soft)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '12px',
              flexWrap: 'wrap',
              marginBottom: '12px',
            }}
          >
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: '13px', fontWeight: 700, display: 'flex', alignItems: 'center', gap: '6px' }}>
                <Upload size={14} />
                <span>
                  {dataset
                    ? `${dataset.fileName}`
                    : 'Drop Thermo NanoDrop .xml, .csv, .tsv, or .txt UV-Vis files here'}
                </span>
              </div>
              <div style={{ fontSize: '12px', color: 'var(--mut)', marginTop: '3px', display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                {dataset ? (
                  <>
                    <span className="mono">{dataset.spectra.length} spectra</span>
                    <span aria-hidden="true">·</span>
                    <span className="mono">
                      {dataset.wavelengths[0]}–{dataset.wavelengths[dataset.wavelengths.length - 1]} nm
                    </span>
                    <span aria-hidden="true">·</span>
                    <span style={{ color: qcSummary.bad > 0 ? 'var(--bad)' : qcSummary.warn > 0 ? 'var(--warn)' : 'var(--ok)', fontWeight: 600 }}>
                      {qcSummary.bad > 0
                        ? `✖ ${qcSummary.bad} saturated`
                        : qcSummary.warn > 0
                        ? `▲ ${qcSummary.warn} QC notice${qcSummary.warn === 1 ? '' : 's'}`
                        : `● All ${qcSummary.ok} QC clean`}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>Drop more files here to add them to this set</span>
                  </>
                ) : (
                  <span>
                    Parses SpreadsheetML XML, CSV, and Thermo TSV exports locally in your browser. Pick several files at once, or keep adding them one at a time.
                  </span>
                )}
              </div>
            </div>

            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept=".xml,.csv,.tsv,.txt,.ndv"
                style={{ display: 'none' }}
                onChange={(e) => {
                  handleFilesLoad(e.target.files, 'replace');
                  e.target.value = '';
                }}
              />
              <input
                ref={mergeInputRef}
                type="file"
                multiple
                accept=".xml,.csv,.tsv,.txt,.ndv"
                style={{ display: 'none' }}
                onChange={(e) => {
                  handleFilesLoad(e.target.files, 'merge');
                  e.target.value = '';
                }}
              />
              {dataset && (
                <button
                  type="button"
                  className="btn sm pri"
                  onClick={() => mergeInputRef.current?.click()}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                  title="Add more XML or CSV files to the ones already loaded, on the same wavelength grid. Nothing already loaded is lost, and the blank, the shown curves and the reference slots stay as they are."
                >
                  <Plus size={13} />
                  <span>Add Files</span>
                </button>
              )}
              <button
                type="button"
                className={dataset ? 'btn sm' : 'btn sm pri'}
                onClick={() => fileInputRef.current?.click()}
                title={
                  dataset
                    ? 'Clear everything loaded and start again from the files you pick'
                    : undefined
                }
              >
                {dataset ? 'Start Over' : 'Choose UV-Vis File'}
              </button>
              {!dataset && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={handleLoadDemoPlate}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}
                >
                  <FlaskConical size={13} />
                  <span>Load Demo Plate</span>
                </button>
              )}
              {dataset && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={handleExportCleanCsv}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}
                >
                  <Download size={13} />
                  <span>Export CSV</span>
                </button>
              )}
            </div>
          </div>

          {parseError && (
            <div className="issue bad" style={{ marginBottom: '12px' }}>
              <AlertTriangle size={15} style={{ flexShrink: 0 }} />
              <span>{parseError}</span>
            </div>
          )}

          {dataset && dataset.warnings.length > 0 && (
            <div className="issue warn" style={{ marginBottom: '12px' }}>
              <AlertTriangle size={15} style={{ flexShrink: 0 }} />
              <span>{dataset.warnings.join(' ')}</span>
            </div>
          )}

          {dataset && (
            <>
              {/* Closed by default, so it costs one line until someone wants it. Every control on
                  this page in plain words - nothing here is removed or simplified away. */}
              <div style={{ marginBottom: '12px' }}>
                <UvGlossaryCard
                  terms={[
                    'absorbance',
                    'blank',
                    'baseline',
                    'smooth',
                    'mode',
                    'limit',
                    'pathlength',
                    'probeWavelength',
                    'lambdaMax',
                    'epsilon',
                    'targetWindow',
                    'deconvolution',
                    'qc',
                  ]}
                />
              </div>

              {/* Scientific Preprocessing & Display Toolbar */}
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '8px',
                  padding: '10px 12px',
                  borderRadius: '8px',
                  background: 'var(--soft)',
                  border: '1px solid var(--line)',
                  marginBottom: '12px',
                }}
              >
                {/* Row 1: Blank, Baseline, Smoothing, Display Mode */}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'center' }}>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px', color: 'var(--mut)' }}>
                    <span>Blank:</span>
                    <UvTermHelp term="blank" />
                    <select
                      value={blankId}
                      onChange={(e) => setBlankId(e.target.value)}
                      style={{
                        height: '30px',
                        maxWidth: '170px',
                        padding: '0 8px',
                        borderRadius: '6px',
                        border: '1px solid var(--line)',
                        background: 'var(--panel)',
                        color: 'var(--fg)',
                        fontSize: '12px',
                      }}
                    >
                      <option value="">None (raw)</option>
                      {dataset.spectra.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px', color: 'var(--mut)' }}>
                    <span>Baseline:</span>
                    <UvTermHelp term="baseline" />
                    <select
                      value={baselineMode}
                      onChange={(e) => setBaselineMode(e.target.value as BaselineMode)}
                      style={{
                        height: '30px',
                        padding: '0 8px',
                        borderRadius: '6px',
                        border: '1px solid var(--line)',
                        background: 'var(--panel)',
                        color: 'var(--fg)',
                        fontSize: '12px',
                      }}
                    >
                      <option value="none">None</option>
                      <option value="ref_wl">Zero at λ_ref</option>
                      <option value="linear_endpoints">Linear endpoints</option>
                    </select>
                  </label>

                  {baselineMode === 'ref_wl' && (
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '12px', color: 'var(--mut)' }}>
                      <span className="mono">λ_ref:</span>
                      <NumericInput
                        min={dataset.wavelengths[0] ?? 190}
                        max={dataset.wavelengths[dataset.wavelengths.length - 1] ?? 1000}
                        value={baselineRefNm}
                        onChange={(v) => setBaselineRefNm(v)}
                        className="mono"
                        style={{
                          width: '62px',
                          height: '30px',
                          padding: '0 6px',
                          borderRadius: '6px',
                          border: '1px solid var(--line)',
                          background: 'var(--panel)',
                          color: 'var(--fg)',
                          fontSize: '12px',
                        }}
                      />
                      <span>nm</span>
                    </label>
                  )}

                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px', color: 'var(--mut)' }}>
                    <span>Smooth:</span>
                    <UvTermHelp term="smooth" />
                    <select
                      value={smoothWindow}
                      onChange={(e) => setSmoothWindow(Number(e.target.value) as 0 | 5 | 9)}
                      style={{
                        height: '30px',
                        padding: '0 8px',
                        borderRadius: '6px',
                        border: '1px solid var(--line)',
                        background: 'var(--panel)',
                        color: 'var(--fg)',
                        fontSize: '12px',
                      }}
                    >
                      <option value={0}>Off</option>
                      <option value={5}>Savitzky-Golay 5-pt</option>
                      <option value={9}>Savitzky-Golay 9-pt</option>
                    </select>
                  </label>

                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px', color: 'var(--mut)' }}>
                    <span>Mode:</span>
                    <UvTermHelp term="mode" />
                    <select
                      value={transform}
                      onChange={(e) => setTransform(e.target.value as DisplayTransform)}
                      style={{
                        height: '30px',
                        padding: '0 8px',
                        borderRadius: '6px',
                        border: '1px solid var(--line)',
                        background: 'var(--panel)',
                        color: 'var(--fg)',
                        fontSize: '12px',
                      }}
                    >
                      <option value="absorbance">Absorbance (AU)</option>
                      <option value="normalized">Normalized (0–1)</option>
                      <option value="deriv1">1st Derivative (dA/dλ)</option>
                      <option value="deriv2">2nd Derivative (d²A/dλ²)</option>
                    </select>
                  </label>

                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px', color: 'var(--mut)' }}>
                    <span>Limit:</span>
                    <UvTermHelp term="limit" />
                    <select
                      value={linearityPreset}
                      onChange={(e) => setLinearityPreset(e.target.value as LinearityPreset)}
                      style={{
                        height: '30px',
                        padding: '0 8px',
                        borderRadius: '6px',
                        border: '1px solid var(--line)',
                        background: 'var(--panel)',
                        color: 'var(--fg)',
                        fontSize: '12px',
                      }}
                      title={
                        'Above this reading the instrument stops being trustworthy. Shown as a ' +
                        'line on the chart and used by the quality checks. Pick the holder you ' +
                        'used. The pedestal number is far larger than the others because pedestal ' +
                        'readings are reported as if the light had crossed a full 10 mm, though ' +
                        'the drop is a fraction of a millimetre thick.'
                      }
                    >
                      {/* "300 AU" reads like a typo beside 1.5 and 2.5, so the units it is quoted
                          in are spelled out rather than left for the tooltip alone. */}
                      <option value="pedestal">Pedestal (300 AU, 10 mm-equivalent)</option>
                      <option value="cuvette_nd">ND Cuvette (1.5 AU)</option>
                      <option value="cuvette_std">10mm Cuvette (2.5 AU)</option>
                      <option value="custom">Custom AU…</option>
                      <option value="off">Off</option>
                    </select>
                  </label>

                  {linearityPreset === 'custom' && (
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '12px', color: 'var(--mut)' }}>
                      <NumericInput
                        min={0.1}
                        max={1000}
                        step={0.5}
                        value={customLimitAu}
                        onChange={(v) => setCustomLimitAu(v)}
                        className="mono"
                        style={{
                          width: '64px',
                          height: '30px',
                          padding: '0 6px',
                          borderRadius: '6px',
                          border: '1px solid var(--line)',
                          background: 'var(--panel)',
                          color: 'var(--fg)',
                          fontSize: '12px',
                        }}
                      />
                      <span>AU</span>
                    </label>
                  )}

                  {dataset.removedCount > 0 && (
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={skipRemove}
                        onChange={(e) => setSkipRemove(e.target.checked)}
                      />
                      <span>Skip {dataset.removedCount} “remove”</span>
                    </label>
                  )}
                </div>

                {/* Row 2: Wavelength Range, Zoom Presets, Peak/Band toggles, Figure Exports */}
                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: '8px',
                    alignItems: 'center',
                    paddingTop: '8px',
                    borderTop: '1px solid var(--line2)',
                  }}
                >
                  {solventName && (
                    <span
                      title={`${solventCutoff.note} Anything below ${solventCutoff.cutoffNm} nm is mostly the solvent absorbing, not your compound, so a peak there is not worth sizing a dilution on.`}
                      style={{
                        fontSize: '11.5px',
                        padding: '2px 8px',
                        borderRadius: '5px',
                        background: 'var(--soft)',
                        color: minNm < usableFloorNm ? 'var(--warn)' : 'var(--mut)',
                        fontWeight: minNm < usableFloorNm ? 700 : 400,
                      }}
                    >
                      {solventCutoff.solvent} is opaque below {solventCutoff.cutoffNm} nm
                      {minNm < usableFloorNm ? ` — you are looking at ${minNm} nm` : ''}
                    </span>
                  )}
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                    <span style={{ fontSize: '12px', color: 'var(--mut)' }}>Range (nm):</span>
                    <NumericInput
                      min={150}
                      max={1100}
                      value={minNm}
                      onChange={(v) => setMinNm(v)}
                      className="mono"
                      style={{
                        width: '64px',
                        height: '28px',
                        padding: '0 6px',
                        borderRadius: '6px',
                        border: '1px solid var(--line)',
                        background: 'var(--panel)',
                        color: 'var(--fg)',
                        fontSize: '12px',
                      }}
                    />
                    <span style={{ fontSize: '12px', color: 'var(--mut)' }}>–</span>
                    <NumericInput
                      min={150}
                      max={1100}
                      value={maxNm}
                      onChange={(v) => setMaxNm(v)}
                      className="mono"
                      style={{
                        width: '64px',
                        height: '28px',
                        padding: '0 6px',
                        borderRadius: '6px',
                        border: '1px solid var(--line)',
                        background: 'var(--panel)',
                        color: 'var(--fg)',
                        fontSize: '12px',
                      }}
                    />
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => {
                        setMinNm(dataset.wavelengths[0] ?? 190);
                        setMaxNm(dataset.wavelengths[dataset.wavelengths.length - 1] ?? 850);
                      }}
                    >
                      Full
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => {
                        setMinNm(220);
                        setMaxNm(400);
                      }}
                    >
                      UV
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => {
                        setMinNm(380);
                        setMaxNm(700);
                      }}
                    >
                      Vis
                    </button>
                    {isZoomed && (
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => {
                          setMinNm(dataset.wavelengths[0] ?? 220);
                          setMaxNm(dataset.wavelengths[dataset.wavelengths.length - 1] ?? 750);
                        }}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                      >
                        <RotateCcw size={12} />
                        <span>Reset Zoom</span>
                      </button>
                    )}
                  </div>

                  <div style={{ display: 'inline-flex', gap: '10px', alignItems: 'center', marginLeft: 'auto', flexWrap: 'wrap' }}>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '12px', cursor: 'pointer' }}>
                      <input type="checkbox" checked={showPeaks} onChange={(e) => setShowPeaks(e.target.checked)} />
                      <span>Peak labels</span>
                    </label>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '12px', cursor: 'pointer' }}>
                      <input type="checkbox" checked={showVisBand} onChange={(e) => setShowVisBand(e.target.checked)} />
                      <span>Vis color bar</span>
                    </label>
                    {plotGeom && (
                      <>
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => {
                            if (!mainSvgRef.current) return;
                            const base = dataset.fileName.replace(/\.(xml|csv|tsv|txt)$/i, '');
                            downloadTextFile(`${base}_spectrum.svg`, serializeStandaloneSvg(mainSvgRef.current), 'image/svg+xml;charset=utf-8');
                            onToast?.('Exported vector SVG spectrum');
                          }}
                          style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                        >
                          <Download size={12} />
                          <span>SVG</span>
                        </button>
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => {
                            if (!mainSvgRef.current) return;
                            const base = dataset.fileName.replace(/\.(xml|csv|tsv|txt)$/i, '');
                            downloadSvgAsPng(mainSvgRef.current, `${base}_spectrum.png`, 'var(--bg)');
                            onToast?.('Exported 2× high-DPI PNG spectrum');
                          }}
                          style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                        >
                          <ImageIcon size={12} />
                          <span>PNG</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </div>

              {/* Interactive SVG UV-Vis Spectrum Chart */}
              {plotGeom ? (
                <div
                  style={{
                    borderRadius: '8px',
                    border: '1px solid var(--line)',
                    background: 'var(--bg)',
                    padding: '10px 12px',
                    marginBottom: '12px',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '8px',
                      flexWrap: 'wrap',
                      marginBottom: '6px',
                      fontSize: '11.5px',
                      color: 'var(--mut)',
                    }}
                  >
                    <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                      <span>
                        <strong style={{ color: 'var(--fg)' }}>{plottedCurves.length}</strong> curve{plottedCurves.length === 1 ? '' : 's'}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>Drag to zoom</span>
                      <span aria-hidden="true">·</span>
                      <span>Double-click to reset</span>
                      {hoverWl != null && (
                        <>
                          <span aria-hidden="true">·</span>
                          <strong className="mono" style={{ color: 'var(--acc)' }}>Cursor {hoverWl} nm</strong>
                        </>
                      )}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                      <span style={{ fontSize: '11px', color: 'var(--mut)' }}>Click sets:</span>
                      <div
                        style={{
                          display: 'inline-flex',
                          border: '1px solid var(--line)',
                          borderRadius: '6px',
                          overflow: 'hidden',
                          background: 'var(--panel)',
                        }}
                      >
                        {(
                          [
                            { id: 'wl1', label: 'λ₁', color: 'var(--acc)' },
                            { id: 'wl2', label: 'λ₂', color: '#0d9488' },
                            { id: 'none', label: 'Off', color: 'var(--fg)' },
                          ] as const
                        ).map((opt) => {
                          const isAct = activeProbe === opt.id;
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              onClick={() => setActiveProbe(opt.id)}
                              className="mono"
                              style={{
                                border: 'none',
                                padding: '2px 7px',
                                fontSize: '11px',
                                fontWeight: isAct ? 700 : 500,
                                cursor: 'pointer',
                                background: isAct ? 'color-mix(in srgb, var(--acc) 16%, var(--panel))' : 'transparent',
                                color: isAct ? opt.color : 'var(--mut)',
                              }}
                              title={
                                opt.id === 'none'
                                  ? 'Disable click-to-place probes (drag-to-zoom still works)'
                                  : `Click anywhere on the spectrum to move ${opt.label}`
                              }
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>

                      {/* λ₁ indicator + clear */}
                      <span
                        className="mono"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '3px',
                          fontSize: '11px',
                          color: probeWl1 !== null ? 'var(--acc)' : 'var(--mut)',
                          fontWeight: probeWl1 !== null ? 600 : 400,
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => setActiveProbe('wl1')}
                          style={{
                            border: 'none',
                            background: 'transparent',
                            color: 'inherit',
                            font: 'inherit',
                            padding: 0,
                            cursor: 'pointer',
                          }}
                          title="Select λ₁ for chart clicks"
                        >
                          λ₁={probeWl1 !== null ? `${probeWl1} nm` : '—'}
                        </button>
                        {probeWl1 !== null && (
                          <button
                            type="button"
                            onClick={() => setProbeWl1(null)}
                            aria-label="Clear λ₁ probe"
                            title="Clear λ₁ probe line"
                            style={{
                              border: 'none',
                              background: 'transparent',
                              color: 'var(--mut)',
                              padding: '0 2px',
                              cursor: 'pointer',
                              display: 'inline-flex',
                              alignItems: 'center',
                            }}
                          >
                            <X size={11} />
                          </button>
                        )}
                      </span>

                      {/* λ₂ indicator + clear */}
                      <span
                        className="mono"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '3px',
                          fontSize: '11px',
                          color: probeWl2 !== null ? '#0d9488' : 'var(--mut)',
                          fontWeight: probeWl2 !== null ? 600 : 400,
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => setActiveProbe('wl2')}
                          style={{
                            border: 'none',
                            background: 'transparent',
                            color: 'inherit',
                            font: 'inherit',
                            padding: 0,
                            cursor: 'pointer',
                          }}
                          title="Select λ₂ for chart clicks"
                        >
                          λ₂={probeWl2 !== null ? `${probeWl2} nm` : '—'}
                        </button>
                        {probeWl2 !== null && (
                          <button
                            type="button"
                            onClick={() => setProbeWl2(null)}
                            aria-label="Clear λ₂ probe"
                            title="Clear λ₂ probe line"
                            style={{
                              border: 'none',
                              background: 'transparent',
                              color: 'var(--mut)',
                              padding: '0 2px',
                              cursor: 'pointer',
                              display: 'inline-flex',
                              alignItems: 'center',
                            }}
                          >
                            <X size={11} />
                          </button>
                        )}
                      </span>

                      <button
                        type="button"
                        className="btn sm"
                        onClick={handleAutoSnapPeaks}
                        style={{ height: '22px', padding: '0 7px', fontSize: '11px' }}
                        title="Auto-snap λ₁ and λ₂ to the two strongest distinct local peaks in the plotted spectra"
                      >
                        Auto-Peaks
                      </button>

                      <ChartExportBar
                        svgRef={mainSvgRef}
                        compact
                        filename={`UV_Vis_Spectra_${dataset.fileName.replace(/\.(xml|csv|tsv|txt)$/i, '')}`}
                        title={`UV-Vis Spectra (${plottedCurves.length} curves)`}
                        subtitle={`${minNm}–${maxNm} nm · ${transform}`}
                        interactiveSpec={(): InteractiveChartSpec => {
                          const xIdx: number[] = [];
                          for (let i = 0; i < dataset.wavelengths.length; i++) {
                            const wl = dataset.wavelengths[i];
                            if (wl >= minNm && wl <= maxNm) xIdx.push(i);
                          }
                          const vLines: Array<{ value: number; label: string; color?: string; dashed?: boolean }> = [];
                          if (probeWl1 !== null) vLines.push({ value: probeWl1, label: `λ₁ ${probeWl1} nm`, color: '#2563eb', dashed: true });
                          if (probeWl2 !== null) vLines.push({ value: probeWl2, label: `λ₂ ${probeWl2} nm`, color: '#0d9488', dashed: true });
                          return {
                            kind: 'line',
                            title: `Measured UV-Vis Spectra (${plottedCurves.length} curves)`,
                            subtitle: `${dataset.fileName} · ${minNm}–${maxNm} nm`,
                            xLabel: 'Wavelength (nm)',
                            yLabel: transform === 'normalized' ? 'Normalized Intensity' : transform === 'deriv1' ? 'dA / dλ' : transform === 'deriv2' ? 'd²A / dλ²' : 'Absorbance (AU)',
                            xUnit: 'nm',
                            yUnit: transform === 'absorbance' ? 'AU' : '',
                            xMin: minNm,
                            xMax: maxNm,
                            yMin: plotGeom.yMin,
                            yMax: plotGeom.yMax,
                            xDecimals: 0,
                            yDecimals: 4,
                            vLines,
                            series: plottedCurves.map((c) => ({
                              name: c.spectrum.name,
                              color: c.color,
                              points: xIdx.map((idx) => ({ x: dataset.wavelengths[idx], y: c.values[idx] })),
                            })),
                          };
                        }}
                      />
                    </div>
                  </div>

                  <div style={{ position: 'relative' }}>
                    <svg
                      ref={mainSvgRef}
                      viewBox={`0 0 ${plotGeom.w} ${plotGeom.h}`}
                      style={{ width: '100%', height: 'auto', display: 'block', cursor: 'crosshair', userSelect: 'none' }}
                      onDoubleClick={() => {
                        setMinNm(dataset.wavelengths[0] ?? 220);
                        setMaxNm(dataset.wavelengths[dataset.wavelengths.length - 1] ?? 750);
                      }}
                      onMouseDown={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        const svgX = ((e.clientX - rect.left) / rect.width) * plotGeom.w;
                        if (svgX >= plotGeom.padL && svgX <= plotGeom.w - plotGeom.padR) {
                          const wl = Math.round(plotGeom.unmapX(svgX));
                          setDragZoom({ startWl: wl, curWl: wl, moved: false });
                        }
                      }}
                      onMouseMove={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        const svgX = ((e.clientX - rect.left) / rect.width) * plotGeom.w;
                        if (svgX >= plotGeom.padL && svgX <= plotGeom.w - plotGeom.padR) {
                          const wl = Math.round(plotGeom.unmapX(svgX));
                          setHoverWl(wl);
                          setDragZoom((prev) =>
                            prev ? { ...prev, curWl: wl, moved: prev.moved || Math.abs(wl - prev.startWl) >= 5 } : null
                          );
                        } else {
                          setHoverWl(null);
                        }
                      }}
                      onMouseUp={(e) => {
                        if (!dragZoom) return;
                        const lo = Math.min(dragZoom.startWl, dragZoom.curWl);
                        const hi = Math.max(dragZoom.startWl, dragZoom.curWl);
                        if (dragZoom.moved && hi - lo >= 8) {
                          setMinNm(lo);
                          setMaxNm(hi);
                        } else if (e.shiftKey) {
                          setProbeWl2(dragZoom.curWl);
                        } else if (activeProbe === 'wl1') {
                          setProbeWl1(dragZoom.curWl);
                        } else if (activeProbe === 'wl2') {
                          setProbeWl2(dragZoom.curWl);
                        }
                        setDragZoom(null);
                      }}
                      onMouseLeave={() => {
                        setHoverWl(null);
                        setDragZoom(null);
                      }}
                    >
                      <defs>
                        <linearGradient id="uvVisSpectrumGrad" x1="0%" y1="0%" x2="100%" y2="0%">
                          <stop offset="0%" stopColor="#7c3aed" />
                          <stop offset="16%" stopColor="#3b82f6" />
                          <stop offset="32%" stopColor="#06b6d4" />
                          <stop offset="48%" stopColor="#22c55e" />
                          <stop offset="65%" stopColor="#eab308" />
                          <stop offset="82%" stopColor="#f97316" />
                          <stop offset="100%" stopColor="#dc2626" />
                        </linearGradient>
                      </defs>

                      {/* Y-axis label */}
                      <text
                        x={14}
                        y={plotGeom.padT + plotGeom.plotH / 2}
                        textAnchor="middle"
                        fontSize="10"
                        fill="var(--mut)"
                        className="mono"
                        transform={`rotate(-90 14 ${plotGeom.padT + plotGeom.plotH / 2})`}
                      >
                        {yAxisLabel}
                      </text>

                      {/* Grid lines & Y ticks */}
                      {plotGeom.yTicks.map((yt, i) => {
                        const y = plotGeom.mapY(yt);
                        return (
                          <g key={`y-${i}`}>
                            <line
                              x1={plotGeom.padL}
                              x2={plotGeom.w - plotGeom.padR}
                              y1={y}
                              y2={y}
                              stroke="var(--line2)"
                              strokeWidth="1"
                            />
                            <text
                              x={plotGeom.padL - 7}
                              y={y + 3.5}
                              textAnchor="end"
                              fontSize="10"
                              fill="var(--mut)"
                              className="mono"
                            >
                              {Math.abs(yt) < 0.01 && yt !== 0 ? yt.toExponential(1) : yt.toFixed(2)}
                            </text>
                          </g>
                        );
                      })}

                      {/* X grid lines & ticks */}
                      {plotGeom.xTicks.map((xt, i) => {
                        const x = plotGeom.mapX(xt);
                        return (
                          <g key={`x-${i}`}>
                            <line
                              x1={x}
                              x2={x}
                              y1={plotGeom.padT}
                              y2={plotGeom.padT + plotGeom.plotH}
                              stroke="var(--line2)"
                              strokeWidth="1"
                              strokeDasharray="3,3"
                            />
                            <text
                              x={x}
                              y={plotGeom.h - 8}
                              textAnchor="middle"
                              fontSize="10"
                              fill="var(--mut)"
                              className="mono"
                            >
                              {xt} nm
                            </text>
                          </g>
                        );
                      })}

                      {/* Subtle UV / Visible reference color strip along X-axis floor */}
                      {showVisBand && (() => {
                        const stripY = plotGeom.padT + plotGeom.plotH + 4;
                        const visStart = Math.max(plotGeom.x0, 380);
                        const visEnd = Math.min(plotGeom.x1, 750);
                        return (
                          <g opacity="0.72">
                            <rect
                              x={plotGeom.padL}
                              y={stripY}
                              width={plotGeom.plotW}
                              height="5"
                              rx="2.5"
                              fill="var(--line)"
                              opacity="0.55"
                            />
                            {visEnd > visStart && (
                              <rect
                                x={plotGeom.mapX(visStart)}
                                y={stripY}
                                width={Math.max(2, plotGeom.mapX(visEnd) - plotGeom.mapX(visStart))}
                                height="5"
                                rx="2.5"
                                fill="url(#uvVisSpectrumGrad)"
                              />
                            )}
                          </g>
                        );
                      })()}

                      {/* Zero baseline */}
                      {plotGeom.yMin < 0 && plotGeom.yMax > 0 && (
                        <line
                          x1={plotGeom.padL}
                          x2={plotGeom.w - plotGeom.padR}
                          y1={plotGeom.mapY(0)}
                          y2={plotGeom.mapY(0)}
                          stroke="var(--mut)"
                          strokeWidth="1"
                          strokeDasharray="4,3"
                        />
                      )}

                      {/* Target Absorbance Band (default from uvTargets.ts) when Dilution Planner is active */}
                      {analysisTab === 'dilution' &&
                        transform === 'absorbance' &&
                        dilutionPlan &&
                        plotGeom.yMax > dilutionPlan.targetMinAu &&
                        plotGeom.yMin < dilutionPlan.targetMaxAu && (() => {
                          const yTop = Math.max(plotGeom.padT, plotGeom.mapY(dilutionPlan.targetMaxAu));
                          const yBot = Math.min(plotGeom.padT + plotGeom.plotH, plotGeom.mapY(dilutionPlan.targetMinAu));
                          if (yBot <= yTop) return null;
                          return (
                            <g pointerEvents="none">
                              <rect
                                x={plotGeom.padL}
                                y={yTop}
                                width={plotGeom.plotW}
                                height={yBot - yTop}
                                fill="var(--ok)"
                                fillOpacity="0.11"
                              />
                              <line
                                x1={plotGeom.padL}
                                x2={plotGeom.w - plotGeom.padR}
                                y1={yTop}
                                y2={yTop}
                                stroke="var(--ok)"
                                strokeWidth="1"
                                strokeDasharray="4,3"
                                opacity="0.7"
                              />
                              <line
                                x1={plotGeom.padL}
                                x2={plotGeom.w - plotGeom.padR}
                                y1={yBot}
                                y2={yBot}
                                stroke="var(--ok)"
                                strokeWidth="1"
                                strokeDasharray="4,3"
                                opacity="0.7"
                              />
                              <text
                                x={plotGeom.w - plotGeom.padR - 4}
                                y={yTop + 11}
                                textAnchor="end"
                                fontSize="9.5"
                                fontWeight="700"
                                fill="var(--ok)"
                                className="mono"
                              >
                                Target {dilutionPlan.targetMinAu.toFixed(2)}–{dilutionPlan.targetMaxAu.toFixed(2)} AU
                                {activeDilutionPreview ? ' (Preview Diluted)' : ''}
                              </text>
                            </g>
                          );
                        })()}

                      {/* Configurable linearity / saturation limit line when in range */}
                      {transform === 'absorbance' &&
                        effectiveLimitAu !== null &&
                        plotGeom.yMax >= effectiveLimitAu * 0.85 &&
                        plotGeom.yMin < effectiveLimitAu && (
                          <g>
                            <line
                              x1={plotGeom.padL}
                              x2={plotGeom.w - plotGeom.padR}
                              y1={plotGeom.mapY(effectiveLimitAu)}
                              y2={plotGeom.mapY(effectiveLimitAu)}
                              stroke="var(--bad)"
                              strokeWidth="1"
                              strokeDasharray="5,3"
                              opacity="0.65"
                            />
                            <text
                              x={plotGeom.w - plotGeom.padR - 4}
                              y={plotGeom.mapY(effectiveLimitAu) - 4}
                              textAnchor="end"
                              fontSize="9"
                              fill="var(--bad)"
                              className="mono"
                            >
                              {effectiveLimitAu} AU limit
                            </text>
                          </g>
                        )}

                      {/* Pinned Wavelength Probe Markers (λ₁ and λ₂) */}
                      {[
                        probeWl1 !== null ? { wl: probeWl1, label: `λ₁ ${probeWl1}`, color: 'var(--acc)' } : null,
                        probeWl2 !== null ? { wl: probeWl2, label: `λ₂ ${probeWl2}`, color: '#0d9488' } : null,
                      ]
                        .filter((pr): pr is { wl: number; label: string; color: string } => pr !== null)
                        .map(
                          (pr) =>
                            pr.wl >= plotGeom.x0 &&
                            pr.wl <= plotGeom.x1 && (
                            <g key={pr.label}>
                              <line
                                x1={plotGeom.mapX(pr.wl)}
                                x2={plotGeom.mapX(pr.wl)}
                                y1={plotGeom.padT}
                                y2={plotGeom.padT + plotGeom.plotH}
                                stroke={pr.color}
                                strokeWidth="1"
                                strokeDasharray="4,3"
                                opacity="0.6"
                              />
                              <text
                                x={plotGeom.mapX(pr.wl) + 3}
                                y={plotGeom.padT + 10}
                                fontSize="9"
                                fontWeight="700"
                                fill={pr.color}
                                className="mono"
                              >
                                {pr.label}
                              </text>
                            </g>
                          )
                      )}

                      {/* Spectrum curves */}
                      {plotGeom.paths.map((p) => {
                        const isDimmed = focusedId !== null && focusedId !== p.spectrum.id;
                        const isDense = plotGeom.paths.length > 20;
                        return (
                          <path
                            key={p.spectrum.id}
                            d={p.d}
                            fill="none"
                            stroke={p.color}
                            strokeWidth={focusedId === p.spectrum.id ? '2.5' : isDense ? '1.15' : '1.75'}
                            strokeOpacity={isDimmed ? (isDense ? 0.14 : 0.22) : isDense ? 0.78 : 0.95}
                            strokeLinejoin="round"
                          />
                        );
                      })}

                      {/* Auto-detected Peak Markers */}
                      {plotGeom.peakMarkers.map((m) => (
                        <g key={m.id} pointerEvents="none">
                          <polygon
                            points={`${m.sx.toFixed(1)},${(m.sy - 3).toFixed(1)} ${(m.sx - 3.5).toFixed(1)},${(m.sy - 9).toFixed(1)} ${(m.sx + 3.5).toFixed(1)},${(m.sy - 9).toFixed(1)}`}
                            fill={m.color}
                          />
                          <text
                            x={m.sx}
                            y={Math.max(plotGeom.padT + 9, m.sy - 11)}
                            textAnchor="middle"
                            fontSize="9"
                            fontWeight="700"
                            fill={m.color}
                            className="mono"
                          >
                            {Math.round(m.wl)}
                          </text>
                        </g>
                      ))}

                      {/* Drag-to-Zoom selection overlay */}
                      {dragZoom && dragZoom.moved && (
                        <rect
                          x={plotGeom.mapX(Math.min(dragZoom.startWl, dragZoom.curWl))}
                          y={plotGeom.padT}
                          width={Math.max(
                            2,
                            plotGeom.mapX(Math.max(dragZoom.startWl, dragZoom.curWl)) -
                              plotGeom.mapX(Math.min(dragZoom.startWl, dragZoom.curWl))
                          )}
                          height={plotGeom.plotH}
                          fill="var(--acc)"
                          fillOpacity="0.14"
                          stroke="var(--acc)"
                          strokeWidth="1"
                          strokeDasharray="3,2"
                        />
                      )}

                      {/* Hover Crosshair + Snapped Data Dots */}
                      {hoverWl != null && hoverWl >= plotGeom.x0 && hoverWl <= plotGeom.x1 && (
                        <g pointerEvents="none">
                          <line
                            x1={plotGeom.mapX(hoverWl)}
                            x2={plotGeom.mapX(hoverWl)}
                            y1={plotGeom.padT}
                            y2={plotGeom.padT + plotGeom.plotH}
                            stroke="var(--fg)"
                            strokeWidth="1"
                            strokeDasharray="3,2"
                            opacity="0.55"
                          />
                          {(plottedCurves.length > 24
                            ? plottedCurves
                                .map((c) => ({ c, val: valueAtWavelength(dataset.wavelengths, c.values, hoverWl) }))
                                .filter((x) => x.val !== null && Number.isFinite(x.val))
                                .sort((a, b) => {
                                  if (a.c.spectrum.id === focusedId) return -1;
                                  if (b.c.spectrum.id === focusedId) return 1;
                                  return (b.val as number) - (a.val as number);
                                })
                                .slice(0, 12)
                            : plottedCurves.map((c) => ({
                                c,
                                val: valueAtWavelength(dataset.wavelengths, c.values, hoverWl),
                              }))
                          ).map(({ c, val }) => {
                            if (val === null || !Number.isFinite(val)) return null;
                            return (
                              <circle
                                key={`dot-${c.spectrum.id}`}
                                cx={plotGeom.mapX(hoverWl)}
                                cy={plotGeom.mapY(val)}
                                r={plottedCurves.length > 24 ? '2.8' : '3.4'}
                                fill={c.color}
                                stroke="var(--bg)"
                                strokeWidth="1.2"
                              />
                            );
                          })}
                        </g>
                      )}
                    </svg>

                    {/* Floating Precision Crosshair HUD (auto-flips left/right so it never blocks cursor) */}
                    {hoverWl != null && hoverWl >= plotGeom.x0 && hoverWl <= plotGeom.x1 && (() => {
                      const rankedAtHover = plottedCurves
                        .map((c) => ({ c, val: valueAtWavelength(dataset.wavelengths, c.values, hoverWl) }))
                        .sort((a, b) => {
                          if (a.c.spectrum.id === focusedId) return -1;
                          if (b.c.spectrum.id === focusedId) return 1;
                          return (b.val ?? -Infinity) - (a.val ?? -Infinity);
                        });
                      return (
                        <div
                          style={{
                            position: 'absolute',
                            top: '12px',
                            ...(hoverWl > (plotGeom.x0 + plotGeom.x1) / 2 ? { left: '68px' } : { right: '26px' }),
                            pointerEvents: 'none',
                            padding: '7px 10px',
                            borderRadius: '6px',
                            background: 'color-mix(in srgb, var(--panel) 94%, transparent)',
                            border: '1px solid var(--line)',
                            fontSize: '11px',
                            minWidth: '155px',
                            maxWidth: '240px',
                          }}
                        >
                          <div className="mono" style={{ fontWeight: 700, marginBottom: '4px', color: 'var(--fg)' }}>
                            λ = {hoverWl} nm
                          </div>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                            {rankedAtHover.slice(0, 8).map(({ c, val }) => (
                              <div
                                key={c.spectrum.id}
                                style={{
                                  display: 'flex',
                                  justifyContent: 'space-between',
                                  alignItems: 'center',
                                  gap: '10px',
                                }}
                              >
                                <span
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '5px',
                                    minWidth: 0,
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap',
                                  }}
                                >
                                  <span style={{ width: '8px', height: '2.5px', background: c.color, flexShrink: 0 }} />
                                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{c.spectrum.name}</span>
                                </span>
                                <span className="mono" style={{ fontWeight: 600, flexShrink: 0 }}>
                                  {val !== null ? val.toFixed(transform === 'deriv2' ? 5 : 3) : '—'}
                                </span>
                              </div>
                            ))}
                            {plottedCurves.length > 8 && (
                              <div style={{ color: 'var(--mut)', fontSize: '10.5px' }}>
                                +{plottedCurves.length - 8} more curves (top 8 shown)
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })()}
                  </div>

                  {/* Clean Interactive Curve Legend (compact scrollable when many curves are plotted) */}
                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: plottedCurves.length > 16 ? '6px 10px' : '10px 14px',
                      marginTop: '8px',
                      paddingTop: '8px',
                      borderTop: '1px solid var(--line2)',
                      fontSize: plottedCurves.length > 16 ? '11px' : '11.5px',
                      maxHeight: plottedCurves.length > 16 ? '92px' : undefined,
                      overflowY: plottedCurves.length > 16 ? 'auto' : undefined,
                    }}
                  >
                    {plottedCurves.map((c) => {
                      const isFocused = focusedId === c.spectrum.id;
                      const qcGlyph = c.qc?.status === 'bad' ? '✖' : c.qc?.status === 'warn' ? '▲' : null;
                      return (
                        <button
                          key={c.spectrum.id}
                          type="button"
                          onMouseEnter={() => setFocusedId(c.spectrum.id)}
                          onMouseLeave={() => setFocusedId(null)}
                          onClick={() => setFocusedId((prev) => (prev === c.spectrum.id ? null : c.spectrum.id))}
                          style={{
                            border: 'none',
                            background: 'transparent',
                            padding: 0,
                            cursor: 'pointer',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '5px',
                            color: isFocused ? 'var(--fg)' : 'var(--fg2)',
                            fontWeight: isFocused ? 700 : 500,
                          }}
                          title={c.qc?.flags.map((f) => `${f.label}: ${f.detail}`).join('\n') || c.spectrum.name}
                        >
                          <span style={{ width: '10px', height: '3px', borderRadius: '1px', background: c.color, flexShrink: 0 }} />
                          <span style={{ maxWidth: '140px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {c.spectrum.name}
                          </span>
                          {plottedCurves.length <= 16 && c.peak && (
                            <span className="mono" style={{ color: 'var(--mut)', fontSize: '11px' }}>
                              {Math.round(c.peak.wavelength)} nm ({c.peak.absorbance.toFixed(2)})
                            </span>
                          )}
                          {qcGlyph && (
                            <span
                              style={{
                                color: c.qc?.status === 'bad' ? 'var(--bad)' : 'var(--warn)',
                                fontWeight: 700,
                                fontSize: '11px',
                              }}
                            >
                              {qcGlyph}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div className="hint" style={{ marginBottom: '12px' }}>
                  Select one or more samples below to plot their UV-Vis spectra.
                </div>
              )}

              {/* Sample Selector Strip with QC filter */}
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: '8px',
                  background: 'var(--soft)',
                  border: '1px solid var(--line)',
                  marginBottom: '14px',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '8px',
                    flexWrap: 'wrap',
                    marginBottom: '8px',
                  }}
                >
                  <span style={{ fontSize: '12px', fontWeight: 700 }}>
                    Samples ({plottedCurves.length} / {keptSpectra.length} plotted) — click to toggle on chart
                  </span>
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                    <input
                      type="text"
                      value={sampleFilter}
                      onChange={(e) => setSampleFilter(e.target.value)}
                      placeholder="Filter samples…"
                      style={{
                        height: '28px',
                        width: '140px',
                        padding: '0 8px',
                        borderRadius: '6px',
                        border: '1px solid var(--line)',
                        background: 'var(--panel)',
                        color: 'var(--fg)',
                        fontSize: '12px',
                      }}
                    />
                    {qcSummary.flagged.length > 0 && (
                      <button
                        type="button"
                        className={`btn sm${onlyFlagged ? ' pri' : ''}`}
                        onClick={() => setOnlyFlagged((v) => !v)}
                      >
                        QC Flagged ({qcSummary.flagged.length})
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => setVisibleIds(filteredSpectraList.map((s) => s.id))}
                    >
                      Select All ({filteredSpectraList.length})
                    </button>
                    <button type="button" className="btn sm" onClick={() => setVisibleIds([])}>
                      Clear
                    </button>
                  </div>
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '5px', maxHeight: '112px', overflowY: 'auto' }}>
                  {filteredSpectraList.map((s) => {
                    const on = visibleIds.includes(s.id);
                    const qc = processedById.get(s.id)?.qc;
                    const qcMark = qc?.status === 'bad' ? ' ✖' : qc?.status === 'warn' ? ' ▲' : '';
                    return (
                      <button
                        key={s.id}
                        type="button"
                        className={`btn sm${on ? ' pri' : ''}`}
                        onClick={() => toggleVisible(s.id)}
                        title={qc?.flags.map((f) => `${f.label}: ${f.detail}`).join(' · ') || s.name}
                      >
                        {s.name}
                        {qcMark}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Analysis Workspace Switcher: Wavelength Probes & Beer-Lambert | Deconvolution | QC Audit */}
              <div
                style={{
                  borderRadius: '8px',
                  border: '1px solid var(--line)',
                  background: 'var(--soft)',
                  padding: '12px 14px',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '10px',
                    flexWrap: 'wrap',
                    paddingBottom: '10px',
                    borderBottom: '1px solid var(--line)',
                    marginBottom: '12px',
                  }}
                >
                  <div
                    role="tablist"
                    aria-label="UV-Vis analysis modules"
                    style={{
                      display: 'inline-flex',
                      gap: '4px',
                      padding: '3px',
                      borderRadius: '7px',
                      background: 'var(--bg)',
                      border: '1px solid var(--line)',
                    }}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={analysisTab === 'probes'}
                      onClick={() => setAnalysisTab('probes')}
                      style={{
                        border: 'none',
                        borderRadius: '5px',
                        padding: '5px 10px',
                        fontSize: '12px',
                        fontWeight: analysisTab === 'probes' ? 700 : 500,
                        cursor: 'pointer',
                        whiteSpace: 'nowrap',
                        background: analysisTab === 'probes' ? 'var(--panel)' : 'transparent',
                        color: analysisTab === 'probes' ? 'var(--fg)' : 'var(--mut)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '5px',
                      }}
                    >
                      <Crosshair size={13} />
                      {/* Named for what you get out of it. "Beer-Lambert" is the law behind the
                          concentration column, not a thing the reader is looking for. */}
                      <span>Readings &amp; Concentrations</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={analysisTab === 'dilution'}
                      onClick={() => setAnalysisTab('dilution')}
                      style={{
                        border: 'none',
                        borderRadius: '5px',
                        padding: '5px 10px',
                        fontSize: '12px',
                        fontWeight: analysisTab === 'dilution' ? 700 : 500,
                        cursor: 'pointer',
                        whiteSpace: 'nowrap',
                        background: analysisTab === 'dilution' ? 'var(--panel)' : 'transparent',
                        color: analysisTab === 'dilution' ? 'var(--fg)' : 'var(--mut)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '5px',
                      }}
                    >
                      <Droplets size={13} />
                      <span>
                        Dilution Planner
                        {dilutionPlan && dilutionPlan.counts.dilute + dilutionPlan.counts.serial > 0
                          ? ` (${dilutionPlan.counts.dilute + dilutionPlan.counts.serial})`
                          : ''}
                      </span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={analysisTab === 'deconv'}
                      onClick={() => setAnalysisTab('deconv')}
                      style={{
                        border: 'none',
                        borderRadius: '5px',
                        padding: '5px 10px',
                        fontSize: '12px',
                        fontWeight: analysisTab === 'deconv' ? 700 : 500,
                        cursor: 'pointer',
                        whiteSpace: 'nowrap',
                        background: analysisTab === 'deconv' ? 'var(--panel)' : 'transparent',
                        color: analysisTab === 'deconv' ? 'var(--fg)' : 'var(--mut)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '5px',
                      }}
                    >
                      <Layers size={13} />
                      {/* The most capable thing in the panel had the least approachable name. */}
                      <span>Unmix a Mixture</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={analysisTab === 'qc'}
                      onClick={() => setAnalysisTab('qc')}
                      style={{
                        border: 'none',
                        borderRadius: '5px',
                        padding: '5px 10px',
                        fontSize: '12px',
                        fontWeight: analysisTab === 'qc' ? 700 : 500,
                        cursor: 'pointer',
                        whiteSpace: 'nowrap',
                        background: analysisTab === 'qc' ? 'var(--panel)' : 'transparent',
                        color: analysisTab === 'qc' ? 'var(--fg)' : 'var(--mut)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '5px',
                      }}
                    >
                      <ShieldCheck size={13} />
                      <span>
                        Reading Problems
                        {qcSummary.flagged.length > 0 ? ` (${qcSummary.flagged.length})` : ''}
                      </span>
                    </button>
                  </div>

                  {analysisTab === 'probes' && probeRows.length > 0 && (
                    <button
                      type="button"
                      className="btn sm pri"
                      onClick={handleExportProbeCsv}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}
                    >
                      <FileSpreadsheet size={13} />
                      <span>Export Summary CSV</span>
                    </button>
                  )}
                  {analysisTab === 'dilution' && dilutionPlan && dilutionPlan.rows.length > 0 && (
                    <button
                      type="button"
                      className="btn sm pri"
                      onClick={handleExportDilutionCsv}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}
                    >
                      <Download size={13} />
                      <span>Export Dilution CSV</span>
                    </button>
                  )}
                  {analysisTab === 'deconv' && batchDeconvRows.length > 0 && (
                    <button
                      type="button"
                      className="btn sm pri"
                      onClick={handleExportDeconvCsv}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}
                    >
                      <Download size={13} />
                      <span>Export Fit CSV ({batchDeconvRows.length})</span>
                    </button>
                  )}
                </div>

                {/* ANALYSIS SUB-TAB 1: WAVELENGTH PROBES & BEER-LAMBERT */}
                {analysisTab === 'probes' && (
                  <div>
                    <div
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        gap: '10px',
                        alignItems: 'center',
                        marginBottom: '10px',
                        fontSize: '12px',
                      }}
                    >
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                        <span style={{ color: 'var(--mut)' }}>Probe λ₁ (nm):</span>
                        <input
                          type="number"
                          min={dataset.wavelengths[0] ?? 190}
                          max={dataset.wavelengths[dataset.wavelengths.length - 1] ?? 1000}
                          value={probeWl1 ?? ''}
                          placeholder="none"
                          onChange={(e) => {
                            const raw = e.target.value.trim();
                            if (!raw) {
                              setProbeWl1(null);
                            } else {
                              const n = Number(raw);
                              if (Number.isFinite(n)) setProbeWl1(Math.round(n));
                            }
                          }}
                          className="mono"
                          style={{
                            width: '68px',
                            height: '28px',
                            padding: '0 6px',
                            borderRadius: '6px',
                            border: '1px solid var(--line)',
                            background: 'var(--panel)',
                            color: 'var(--fg)',
                            fontSize: '12px',
                          }}
                        />
                        {probeWl1 !== null && (
                          <button
                            type="button"
                            onClick={() => setProbeWl1(null)}
                            className="btn sm"
                            style={{ height: '24px', padding: '0 5px' }}
                            title="Clear λ₁ probe"
                            aria-label="Clear λ₁ probe"
                          >
                            <X size={12} />
                          </button>
                        )}
                      </label>
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                        <span style={{ color: 'var(--mut)' }}>Probe λ₂ (nm):</span>
                        <input
                          type="number"
                          min={dataset.wavelengths[0] ?? 190}
                          max={dataset.wavelengths[dataset.wavelengths.length - 1] ?? 1000}
                          value={probeWl2 ?? ''}
                          placeholder="none"
                          onChange={(e) => {
                            const raw = e.target.value.trim();
                            if (!raw) {
                              setProbeWl2(null);
                            } else {
                              const n = Number(raw);
                              if (Number.isFinite(n)) setProbeWl2(Math.round(n));
                            }
                          }}
                          className="mono"
                          style={{
                            width: '68px',
                            height: '28px',
                            padding: '0 6px',
                            borderRadius: '6px',
                            border: '1px solid var(--line)',
                            background: 'var(--panel)',
                            color: 'var(--fg)',
                            fontSize: '12px',
                          }}
                        />
                        {probeWl2 !== null && (
                          <button
                            type="button"
                            onClick={() => setProbeWl2(null)}
                            className="btn sm"
                            style={{ height: '24px', padding: '0 5px' }}
                            title="Clear λ₂ probe"
                            aria-label="Clear λ₂ probe"
                          >
                            <X size={12} />
                          </button>
                        )}
                      </label>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={handleAutoSnapPeaks}
                        style={{ height: '28px', padding: '0 8px', fontSize: '11.5px' }}
                      >
                        Auto-Peaks
                      </button>
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                        <span style={{ color: 'var(--mut)' }}>ε at λ₁ (M⁻¹cm⁻¹):</span>
                        <input
                          type="number"
                          min={0}
                          step="any"
                          value={extinctionM}
                          onChange={(e) => setExtinctionM(e.target.value)}
                          placeholder="optional"
                          className="mono"
                          style={{
                            width: '88px',
                            height: '28px',
                            padding: '0 6px',
                            borderRadius: '6px',
                            border: '1px solid var(--line)',
                            background: 'var(--panel)',
                            color: 'var(--fg)',
                            fontSize: '12px',
                          }}
                        />
                      </label>
                      <PathlengthPicker
                        value={pathlengthCm}
                        onChange={(cm) => patchConditions({ pathlengthCm: cm })}
                      />
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', marginLeft: 'auto' }}>
                        <span style={{ color: 'var(--mut)' }}>Sort:</span>
                        <select
                          value={sortBy}
                          onChange={(e) => setSortBy(e.target.value as 'order' | 'peak' | 'wl1' | 'ratio')}
                          style={{
                            height: '28px',
                            padding: '0 8px',
                            borderRadius: '6px',
                            border: '1px solid var(--line)',
                            background: 'var(--panel)',
                            color: 'var(--fg)',
                            fontSize: '12px',
                          }}
                        >
                          <option value="order">File order</option>
                          <option value="peak">Highest peak</option>
                          <option value="wl1">Highest A(λ₁)</option>
                          <option value="ratio">Highest A(λ₁)/A(λ₂)</option>
                        </select>
                      </label>
                    </div>

                    <div style={{ overflowX: 'auto', maxHeight: '260px' }}>
                      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                        <thead>
                          <tr style={{ borderBottom: '1px solid var(--line)', textAlign: 'left', color: 'var(--mut)', fontSize: '11px' }}>
                            <th style={{ padding: '6px 8px 6px 0' }}>Sample</th>
                            <th style={{ padding: '6px 8px' }}>QC</th>
                            <th style={{ padding: '6px 8px', textAlign: 'right' }}>Peak λ_max</th>
                            <th style={{ padding: '6px 8px', textAlign: 'right' }}>
                              {probeWl1 !== null ? `A(${probeWl1} nm)` : 'A(λ₁)'}
                            </th>
                            <th style={{ padding: '6px 8px', textAlign: 'right' }}>
                              {probeWl2 !== null ? `A(${probeWl2} nm)` : 'A(λ₂)'}
                            </th>
                            <th style={{ padding: '6px 8px', textAlign: 'right' }}>Ratio λ₁/λ₂</th>
                            {probeRows.some((r) => r.concMm !== null) && (
                              <th style={{ padding: '6px 0 6px 8px', textAlign: 'right' }}>Conc (mM)</th>
                            )}
                          </tr>
                        </thead>
                        <tbody>
                          {probeRows.map((r) => {
                            const isPlotted = visibleIds.includes(r.spectrum.id);
                            return (
                              <tr
                                key={r.spectrum.id}
                                onClick={() => toggleVisible(r.spectrum.id)}
                                style={{
                                  borderBottom: '1px solid var(--line2)',
                                  cursor: 'pointer',
                                  background: isPlotted
                                    ? 'color-mix(in srgb, var(--acc) 7%, transparent)'
                                    : undefined,
                                }}
                                title="Click row to toggle curve on chart"
                              >
                                <td style={{ padding: '6px 8px 6px 0', fontWeight: isPlotted ? 700 : 500 }}>
                                  {r.spectrum.name}
                                </td>
                                <td
                                  className="mono"
                                  style={{
                                    padding: '6px 8px',
                                    fontSize: '11px',
                                    fontWeight: 600,
                                    color:
                                      r.qc?.status === 'bad'
                                        ? 'var(--bad)'
                                        : r.qc?.status === 'warn'
                                        ? 'var(--warn)'
                                        : 'var(--ok)',
                                  }}
                                >
                                  {r.qc?.status === 'bad'
                                    ? `✖ ${r.qc.flags[0]?.label}`
                                    : r.qc?.status === 'warn'
                                    ? `▲ ${r.qc.flags[0]?.label}`
                                    : '● OK'}
                                </td>
                                <td className="mono" style={{ padding: '6px 8px', textAlign: 'right' }}>
                                  {r.peak ? `${Math.round(r.peak.wavelength)} nm (${r.peak.absorbance.toFixed(3)})` : '—'}
                                </td>
                                <td className="mono" style={{ padding: '6px 8px', textAlign: 'right', fontWeight: 600 }}>
                                  {r.a1 !== null ? r.a1.toFixed(4) : '—'}
                                </td>
                                <td className="mono" style={{ padding: '6px 8px', textAlign: 'right' }}>
                                  {r.a2 !== null ? r.a2.toFixed(4) : '—'}
                                </td>
                                <td className="mono" style={{ padding: '6px 8px', textAlign: 'right' }}>
                                  {r.ratio !== null ? r.ratio.toFixed(3) : '—'}
                                </td>
                                {probeRows.some((x) => x.concMm !== null) && (
                                  <td className="mono" style={{ padding: '6px 0 6px 8px', textAlign: 'right', fontWeight: 700, color: 'var(--acc)' }}>
                                    {r.concMm !== null ? r.concMm.toFixed(3) : '—'}
                                  </td>
                                )}
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {/* ANALYSIS SUB-TAB 2: AUTOMATED DILUTION PLANNER (SHARED TARGET WINDOW) */}
                {analysisTab === 'dilution' && dilutionPlan && (
                  <div>
                    {/* Top Strategy & Uniform Plate Summary Banner */}
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '10px',
                        flexWrap: 'wrap',
                        padding: '10px 12px',
                        borderRadius: '7px',
                        background: 'var(--panel)',
                        border: '1px solid var(--line)',
                        marginBottom: '10px',
                      }}
                    >
                      <div style={{ fontSize: '12px', lineHeight: 1.45, flex: '1 1 300px' }}>
                        {dilutionPlan.uniform ? (
                          <>
                            <div style={{ fontWeight: 700, color: 'var(--fg)' }}>
                              {dilutionPlan.uniform.coversAll ? (
                                <>
                                  Single Uniform Factor for All:{' '}
                                  <span className="mono" style={{ color: 'var(--ok)' }}>
                                    {dilutionPlan.uniform.factor}×
                                  </span>
                                  <span style={{ fontWeight: 500, color: 'var(--fg2)' }}>
                                    {' '}
                                    — brings all {dilutionPlan.uniform.inRangeCount}/{dilutionPlan.uniform.totalMeasurable} samples strictly into{' '}
                                    <span className="mono">
                                      {dilutionPlan.targetMinAu.toFixed(2)}–{dilutionPlan.targetMaxAu.toFixed(2)} AU
                                    </span>
                                  </span>
                                </>
                              ) : (
                                <>
                                  Best Single Plate Factor:{' '}
                                  <span className="mono" style={{ color: 'var(--acc)' }}>
                                    {dilutionPlan.uniform.factor}×
                                  </span>
                                  <span style={{ fontWeight: 500, color: 'var(--fg2)' }}>
                                    {' '}
                                    — covers {dilutionPlan.uniform.inRangeCount}/{dilutionPlan.uniform.totalMeasurable} samples in{' '}
                                    <span className="mono">
                                      {dilutionPlan.targetMinAu.toFixed(2)}–{dilutionPlan.targetMaxAu.toFixed(2)} AU
                                    </span>{' '}
                                    ({dilutionPlan.uniform.tooHighCount} high, {dilutionPlan.uniform.tooLowCount} low)
                                  </span>
                                </>
                              )}
                            </div>
                            <div className="mono" style={{ fontSize: '11.5px', color: 'var(--mut)', marginTop: '2px' }}>
                              Uniform recipe ({dilutionPlan.finalVolumeUl} µL):{' '}
                              {dilutionPlan.uniform.serialSteps
                                ? `2-step serial: ${dilutionPlan.uniform.serialSteps[0].factor}× (${dilutionPlan.uniform.serialSteps[0].sampleUl} + ${dilutionPlan.uniform.serialSteps[0].solventUl} µL) → ${dilutionPlan.uniform.serialSteps[1].factor}× (${dilutionPlan.uniform.serialSteps[1].sampleUl} + ${dilutionPlan.uniform.serialSteps[1].solventUl} µL)`
                                : `${dilutionPlan.uniform.sampleUl} µL sample + ${dilutionPlan.uniform.solventUl} µL solvent`}
                              {dilutionPlan.uniform.commonRange
                                ? ` · Valid uniform window: ${dilutionPlan.uniform.commonRange[0]}×–${dilutionPlan.uniform.commonRange[1]}×`
                                : ' · Plate spans >2× range — use Per-Sample factors for 100% coverage'}
                            </div>
                          </>
                        ) : (
                          <div style={{ color: 'var(--mut)' }}>No measurable absorbance peaks found in the current window.</div>
                        )}
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <div
                          style={{
                            display: 'inline-flex',
                            border: '1px solid var(--line)',
                            borderRadius: '6px',
                            overflow: 'hidden',
                            background: 'var(--bg)',
                          }}
                        >
                          {(
                            [
                              { id: 'per_sample', label: 'Per-Sample' },
                              { id: 'uniform', label: 'Uniform Plate' },
                            ] as const
                          ).map((opt) => {
                            const active = dilutionStrategy === opt.id;
                            return (
                              <button
                                key={opt.id}
                                type="button"
                                onClick={() => setDilutionStrategy(opt.id)}
                                style={{
                                  border: 'none',
                                  padding: '4px 9px',
                                  fontSize: '11.5px',
                                  fontWeight: active ? 700 : 500,
                                  cursor: 'pointer',
                                  background: active ? 'var(--panel)' : 'transparent',
                                  color: active ? 'var(--fg)' : 'var(--mut)',
                                }}
                              >
                                {opt.label}
                              </button>
                            );
                          })}
                        </div>
                        <button
                          type="button"
                          className={`btn sm${activeDilutionPreview ? ' pri' : ''}`}
                          onClick={() => {
                            if (transform !== 'absorbance') setTransform('absorbance');
                            setPreviewDiluted((v) => !v);
                          }}
                          title="Scale the curves on the UV-Vis chart by their suggested dilution factors to preview post-dilution absorbance"
                        >
                          {activeDilutionPreview ? 'Showing Diluted Preview' : 'Preview Diluted on Chart'}
                        </button>
                      </div>
                    </div>

                    {/* Target Window & Pipetting Constraints Row */}
                    <div
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        gap: '10px',
                        alignItems: 'center',
                        marginBottom: '10px',
                        fontSize: '12px',
                      }}
                    >
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                        <span style={{ color: 'var(--mut)' }}>Target (AU):</span>
                        <NumericInput
                          min={0.05}
                          max={20}
                          step={0.05}
                          value={dilutionMinAu}
                          onChange={(v) => setDilutionMinAu(v)}
                          className="mono"
                          style={{
                            width: '58px',
                            height: '28px',
                            padding: '0 6px',
                            borderRadius: '6px',
                            border: '1px solid var(--line)',
                            background: 'var(--panel)',
                            color: 'var(--fg)',
                            fontSize: '12px',
                          }}
                        />
                        <span style={{ color: 'var(--mut)' }}>–</span>
                        <NumericInput
                          min={0.1}
                          max={50}
                          step={0.05}
                          value={dilutionMaxAu}
                          onChange={(v) => setDilutionMaxAu(v)}
                          className="mono"
                          style={{
                            width: '58px',
                            height: '28px',
                            padding: '0 6px',
                            borderRadius: '6px',
                            border: '1px solid var(--line)',
                            background: 'var(--panel)',
                            color: 'var(--fg)',
                            fontSize: '12px',
                          }}
                        />
                      </div>

                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                        <span style={{ color: 'var(--mut)' }}>Final Vol (µL):</span>
                        <NumericInput
                          min={20}
                          max={5000}
                          step={50}
                          value={dilutionFinalUl}
                          onChange={(v) => setDilutionFinalUl(v)}
                          className="mono"
                          style={{
                            width: '66px',
                            height: '28px',
                            padding: '0 6px',
                            borderRadius: '6px',
                            border: '1px solid var(--line)',
                            background: 'var(--panel)',
                            color: 'var(--fg)',
                            fontSize: '12px',
                          }}
                        />
                      </label>

                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                        <span style={{ color: 'var(--mut)' }}>Min Transfer (µL):</span>
                        <NumericInput
                          min={1}
                          max={100}
                          step={1}
                          value={dilutionMinPipetteUl}
                          onChange={(v) => setDilutionMinPipetteUl(v)}
                          className="mono"
                          style={{
                            width: '54px',
                            height: '28px',
                            padding: '0 6px',
                            borderRadius: '6px',
                            border: '1px solid var(--line)',
                            background: 'var(--panel)',
                            color: 'var(--fg)',
                            fontSize: '12px',
                          }}
                        />
                      </label>

                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                        <span style={{ color: 'var(--mut)' }}>Measure:</span>
                        <select
                          value={dilutionMeasureBy}
                          onChange={(e) => setDilutionMeasureBy(e.target.value as 'peak' | 'wl1' | 'wl2')}
                          style={{
                            height: '28px',
                            padding: '0 8px',
                            borderRadius: '6px',
                            border: '1px solid var(--line)',
                            background: 'var(--panel)',
                            color: 'var(--fg)',
                            fontSize: '12px',
                          }}
                        >
                          <option value="peak">Peak λ_max ({minNm}–{maxNm} nm)</option>
                          {probeWl1 !== null && <option value="wl1">Probe λ₁ ({probeWl1} nm)</option>}
                          {probeWl2 !== null && <option value="wl2">Probe λ₂ ({probeWl2} nm)</option>}
                        </select>
                      </label>

                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={dilutionSnapNice}
                          onChange={(e) => setDilutionSnapNice(e.target.checked)}
                        />
                        <span style={{ color: 'var(--fg2)' }}>Clean ratios (2×, 4×, 5×…)</span>
                      </label>
                    </div>

                    {/* Dilution Worklist Table */}
                    <div style={{ overflowX: 'auto', maxHeight: '280px' }}>
                      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                        <thead>
                          <tr style={{ borderBottom: '1px solid var(--line)', textAlign: 'left', color: 'var(--mut)', fontSize: '11px' }}>
                            <th style={{ padding: '6px 8px 6px 0' }}>Sample</th>
                            <th style={{ padding: '6px 8px', textAlign: 'right' }}>Ref λ</th>
                            <th style={{ padding: '6px 8px', textAlign: 'right' }}>Current AU</th>
                            <th style={{ padding: '6px 8px', textAlign: 'right' }}>Factor</th>
                            <th style={{ padding: '6px 8px', textAlign: 'right' }}>Valid Window</th>
                            <th style={{ padding: '6px 8px' }}>Pipette Recipe ({dilutionPlan.finalVolumeUl} µL)</th>
                            <th style={{ padding: '6px 8px', textAlign: 'right' }}>Predicted AU</th>
                            <th style={{ padding: '6px 0 6px 8px', textAlign: 'right' }}>Status</th>
                          </tr>
                        </thead>
                        <tbody>
                          {dilutionPlan.rows.map((r) => {
                            const isUniform = dilutionStrategy === 'uniform' && dilutionPlan.uniform !== null;
                            const factor = isUniform ? dilutionPlan.uniform!.factor : r.recommendedFactor;
                            const sampleUl = isUniform ? dilutionPlan.uniform!.sampleUl : r.sampleUl;
                            const solventUl = isUniform ? dilutionPlan.uniform!.solventUl : r.solventUl;
                            const serial = isUniform ? dilutionPlan.uniform!.serialSteps : r.serialSteps;
                            const predAu = r.currentAu !== null ? r.currentAu / factor : null;
                            const inTarget =
                              predAu !== null &&
                              (r.currentAu ?? 0) > 0.01 &&
                              predAu >= dilutionPlan.targetMinAu - 1e-6 &&
                              predAu <= dilutionPlan.targetMaxAu + 1e-6;
                            const tooHigh = predAu !== null && predAu > dilutionPlan.targetMaxAu + 1e-6;
                            const isPlotted = visibleIds.includes(r.id);

                            let statusText = 'In Range';
                            let statusColor = 'var(--ok)';
                            if (r.status === 'no_signal') {
                              statusText = 'No Signal';
                              statusColor = 'var(--mut)';
                            } else if (isUniform) {
                              if (tooHigh) {
                                statusText = 'Still High';
                                statusColor = 'var(--bad)';
                              } else if (!inTarget) {
                                statusText = 'Below Min';
                                statusColor = 'var(--warn)';
                              } else {
                                statusText = factor > 1 ? 'OK (Diluted)' : 'OK (1×)';
                              }
                            } else if (r.status === 'too_dilute') {
                              statusText = 'Too Dilute';
                              statusColor = 'var(--warn)';
                            } else if (r.status === 'serial_dilute') {
                              statusText = '2-Step Serial';
                              statusColor = 'var(--acc)';
                            } else if (r.status === 'dilute') {
                              statusText = 'Dilute';
                              statusColor = 'var(--acc)';
                            }

                            return (
                              <tr
                                key={r.id}
                                onClick={() => toggleVisible(r.id)}
                                style={{
                                  borderBottom: '1px solid var(--line2)',
                                  cursor: 'pointer',
                                  background: isPlotted
                                    ? 'color-mix(in srgb, var(--acc) 7%, transparent)'
                                    : undefined,
                                }}
                                title="Click row to toggle curve on chart"
                              >
                                <td style={{ padding: '6px 8px 6px 0', fontWeight: isPlotted ? 700 : 500 }}>
                                  {r.name}
                                </td>
                                <td className="mono" style={{ padding: '6px 8px', textAlign: 'right', color: 'var(--mut)' }}>
                                  {r.referenceWl !== null ? `${r.referenceWl} nm` : '—'}
                                </td>
                                <td className="mono" style={{ padding: '6px 8px', textAlign: 'right' }}>
                                  {r.currentAu !== null ? r.currentAu.toFixed(3) : '—'}
                                </td>
                                <td
                                  className="mono"
                                  style={{
                                    padding: '6px 8px',
                                    textAlign: 'right',
                                    fontWeight: 700,
                                    color: factor > 1 ? 'var(--acc)' : 'var(--fg)',
                                  }}
                                >
                                  {factor}×
                                </td>
                                <td className="mono" style={{ padding: '6px 8px', textAlign: 'right', color: 'var(--mut)', fontSize: '11px' }}>
                                  {r.validFactorRange ? `${r.validFactorRange[0]}×–${r.validFactorRange[1]}×` : '—'}
                                </td>
                                <td className="mono" style={{ padding: '6px 8px', fontSize: '11.5px', color: 'var(--fg2)' }}>
                                  {r.status === 'no_signal' ? (
                                    '—'
                                  ) : factor <= 1 ? (
                                    'Undiluted (1×)'
                                  ) : serial ? (
                                    <span>
                                      S1: {serial[0].factor}× ({serial[0].sampleUl}+{serial[0].solventUl} µL) → S2: {serial[1].factor}× ({serial[1].sampleUl}+{serial[1].solventUl} µL)
                                    </span>
                                  ) : (
                                    <span>
                                      {sampleUl} µL + {solventUl} µL solvent
                                    </span>
                                  )}
                                </td>
                                <td
                                  className="mono"
                                  style={{
                                    padding: '6px 8px',
                                    textAlign: 'right',
                                    fontWeight: 700,
                                    color: inTarget ? 'var(--ok)' : tooHigh ? 'var(--bad)' : 'var(--warn)',
                                  }}
                                >
                                  {predAu !== null ? predAu.toFixed(3) : '—'}
                                </td>
                                <td
                                  className="mono"
                                  style={{
                                    padding: '6px 0 6px 8px',
                                    textAlign: 'right',
                                    fontSize: '11px',
                                    fontWeight: 600,
                                    color: statusColor,
                                    whiteSpace: 'nowrap',
                                  }}
                                >
                                  {statusText}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {/* ANALYSIS SUB-TAB 3: MULTI-COMPONENT DECONVOLUTION + VISUAL FIT & RESIDUALS */}
                {analysisTab === 'deconv' && (
                  <div>
                    <div style={{ fontSize: '12px', color: 'var(--mut)', marginBottom: '10px' }}>
                      Select 1–4 pure reference spectra to decompose mixtures via exact non-negative least squares over{' '}
                      <span className="mono">{minNm}–{maxNm} nm</span>. Click any row in the batch table to inspect its fit &amp; residual plot.
                    </div>

                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 210px), 1fr))',
                        gap: '8px',
                        marginBottom: '10px',
                      }}
                    >
                      {refSlots.map((slot, idx) => (
                        <div
                          key={idx}
                          style={{
                            padding: '8px 10px',
                            borderRadius: '8px',
                            background: 'var(--panel)',
                            border: '1px solid var(--line)',
                          }}
                        >
                          <div style={{ fontSize: '11.5px', fontWeight: 700, marginBottom: '5px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                            <span style={{ width: '8px', height: '8px', borderRadius: '2px', background: CURVE_COLORS[idx % CURVE_COLORS.length] }} />
                            <span>Reference {idx + 1}</span>
                          </div>
                          <select
                            value={slot.spectrumId}
                            onChange={(e) =>
                              setRefSlots((prev) =>
                                prev.map((s, i) => (i === idx ? { ...s, spectrumId: e.target.value } : s))
                              )
                            }
                            style={{
                              width: '100%',
                              height: '30px',
                              padding: '0 6px',
                              borderRadius: '6px',
                              border: '1px solid var(--line)',
                              background: 'var(--bg)',
                              color: 'var(--fg)',
                              fontSize: '12px',
                              marginBottom: '6px',
                            }}
                          >
                            <option value="">— Unused —</option>
                            {keptSpectra.map((sp) => (
                              <option key={sp.id} value={sp.id}>
                                {sp.name}
                              </option>
                            ))}
                          </select>
                          <input
                            type="number"
                            min={0}
                            step="any"
                            value={slot.refConcMm}
                            onChange={(e) =>
                              setRefSlots((prev) =>
                                prev.map((s, i) => (i === idx ? { ...s, refConcMm: e.target.value } : s))
                              )
                            }
                            placeholder="Known ref conc (mM, optional)"
                            className="mono"
                            style={{
                              width: '100%',
                              height: '28px',
                              padding: '0 8px',
                              borderRadius: '6px',
                              border: '1px solid var(--line)',
                              background: 'var(--bg)',
                              color: 'var(--fg)',
                              fontSize: '11.5px',
                            }}
                          />
                        </div>
                      ))}
                    </div>

                    <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center', marginBottom: '12px' }}>
                      {refSlots.length < 4 && (
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => setRefSlots((prev) => [...prev, { spectrumId: '', refConcMm: '' }])}
                        >
                          + Add Reference
                        </button>
                      )}
                      {refSlots.length > 1 && (
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => setRefSlots((prev) => prev.slice(0, -1))}
                        >
                          Remove Last Ref
                        </button>
                      )}
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={includeBaseline}
                          onChange={(e) => setIncludeBaseline(e.target.checked)}
                        />
                        <span>Constant offset</span>
                      </label>
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={includeLinearDrift}
                          onChange={(e) => setIncludeLinearDrift(e.target.checked)}
                        />
                        <span>Linear drift (a + b·λ)</span>
                      </label>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginLeft: 'auto' }}>
                        <span style={{ fontSize: '12px', color: 'var(--mut)' }}>Inspect sample:</span>
                        <select
                          value={targetSampleId}
                          onChange={(e) => setTargetSampleId(e.target.value)}
                          style={{
                            height: '30px',
                            maxWidth: '185px',
                            padding: '0 8px',
                            borderRadius: '6px',
                            border: '1px solid var(--line)',
                            background: 'var(--panel)',
                            color: 'var(--fg)',
                            fontSize: '12px',
                          }}
                        >
                          {keptSpectra.map((sp) => (
                            <option key={sp.id} value={sp.id}>
                              {sp.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                    {/* Visual Fit + Component Breakdown + Residual Plot */}
                    {singleDeconv?.result && (
                      <div
                        style={{
                          padding: '12px',
                          borderRadius: '8px',
                          background: 'var(--panel)',
                          border: '1px solid var(--line)',
                          marginBottom: '12px',
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: '10px',
                            flexWrap: 'wrap',
                            marginBottom: '8px',
                          }}
                        >
                          <div style={{ fontWeight: 700, fontSize: '12.5px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                            <CheckCircle2
                              size={14}
                              style={{ color: singleDeconv.result.r2 >= 0.98 ? 'var(--ok)' : 'var(--warn)' }}
                            />
                            <span>NNLS Fit · {singleDeconv.sampleName}</span>
                          </div>
                          <span className="mono" style={{ fontSize: '12px', color: 'var(--fg2)' }}>
                            R² = <strong>{singleDeconv.result.r2.toFixed(4)}</strong> · RMSE ={' '}
                            {singleDeconv.result.rmse.toFixed(4)} AU · offset ={' '}
                            {singleDeconv.result.baseline >= 0 ? '+' : ''}
                            {singleDeconv.result.baseline.toFixed(4)}
                          </span>
                        </div>

                        {deconvChartGeom && (
                          <div
                            style={{
                              borderRadius: '6px',
                              border: '1px solid var(--line2)',
                              background: 'var(--bg)',
                              padding: '8px',
                              marginBottom: '10px',
                            }}
                          >
                            <div
                              style={{
                                display: 'flex',
                                gap: '12px',
                                flexWrap: 'wrap',
                                fontSize: '11px',
                                color: 'var(--mut)',
                                marginBottom: '4px',
                              }}
                            >
                              <span><strong style={{ color: 'var(--fg)' }}>—</strong> Measured</span>
                              <span><strong style={{ color: '#dc2626' }}>- -</strong> NNLS Fit</span>
                              {deconvChartGeom.compPaths.map((cp, i) => (
                                <span key={i} style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                                  <span style={{ width: '8px', height: '8px', background: cp.color, opacity: 0.45, borderRadius: '2px' }} />
                                  <span>{cp.name}</span>
                                </span>
                              ))}
                              <span style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                                <span>Bottom strip: Residual (Measured − Fit)</span>
                                <ChartExportBar
                                  svgRef={deconvSvgRef}
                                  compact
                                  filename={`UV_Deconvolution_${singleDeconv.sampleName}`}
                                  title={`NNLS Spectral Deconvolution · ${singleDeconv.sampleName}`}
                                  subtitle={`R² = ${singleDeconv.result.r2.toFixed(4)} · RMSE = ${singleDeconv.result.rmse.toFixed(4)} AU`}
                                  interactiveSpec={(): InteractiveChartSpec => {
                                    const wls = singleDeconv.result.wavelengths;
                                    return {
                                      kind: 'line',
                                      title: `NNLS Deconvolution · ${singleDeconv.sampleName}`,
                                      subtitle: `R² = ${singleDeconv.result.r2.toFixed(4)} · RMSE = ${singleDeconv.result.rmse.toFixed(4)} AU`,
                                      xLabel: 'Wavelength (nm)',
                                      yLabel: 'Absorbance (AU)',
                                      xUnit: 'nm',
                                      yUnit: 'AU',
                                      xDecimals: 0,
                                      yDecimals: 4,
                                      series: [
                                        {
                                          name: `Measured (${singleDeconv.sampleName})`,
                                          color: '#0f172a',
                                          points: wls.map((x, i) => ({ x, y: singleDeconv.result.measured[i] })),
                                        },
                                        {
                                          name: 'NNLS Fit',
                                          color: '#dc2626',
                                          dashed: true,
                                          points: wls.map((x, i) => ({ x, y: singleDeconv.result.fitted[i] })),
                                        },
                                        ...singleDeconv.result.componentCurves.map((arr, j) => ({
                                          name: activeReferences[j]?.name || `Ref ${j + 1}`,
                                          color: CURVE_COLORS[j % CURVE_COLORS.length],
                                          fillOpacity: 0.1,
                                          points: wls.map((x, i) => ({ x, y: arr[i] })),
                                        })),
                                        {
                                          name: 'Residual (Meas − Fit)',
                                          color: '#64748b',
                                          dashed: true,
                                          points: wls.map((x, i) => ({ x, y: singleDeconv.result.residual[i] })),
                                        },
                                      ],
                                    };
                                  }}
                                />
                              </span>
                            </div>

                            <svg
                              ref={deconvSvgRef}
                              viewBox={`0 0 ${deconvChartGeom.w} ${deconvChartGeom.totalH}`}
                              style={{ width: '100%', height: 'auto', display: 'block' }}
                              role="img"
                              aria-label="Spectral deconvolution measured vs fitted curve and residual error"
                            >
                              {/* Component shaded fills */}
                              {deconvChartGeom.compPaths.map((cp, i) => (
                                <g key={`comp-${i}`}>
                                  <path d={cp.area} fill={cp.color} fillOpacity="0.14" />
                                  <path d={cp.line} fill="none" stroke={cp.color} strokeWidth="1.2" opacity="0.7" />
                                </g>
                              ))}

                              {/* Fit frame grid */}
                              {[0, 0.5, 1].map((t, i) => {
                                const v = deconvChartGeom.yMin + t * (deconvChartGeom.yMax - deconvChartGeom.yMin);
                                const y = deconvChartGeom.mapFitY(v);
                                return (
                                  <g key={`fy-${i}`}>
                                    <line x1={deconvChartGeom.padL} x2={deconvChartGeom.w - deconvChartGeom.padR} y1={y} y2={y} stroke="var(--line2)" strokeWidth="1" />
                                    <text x={deconvChartGeom.padL - 6} y={y + 3} textAnchor="end" fontSize="9.5" fill="var(--mut)" className="mono">
                                      {v.toFixed(2)}
                                    </text>
                                  </g>
                                );
                              })}

                              {/* Measured (solid) & Fitted (dashed) */}
                              <path d={deconvChartGeom.measuredPath} fill="none" stroke="var(--fg)" strokeWidth="1.8" />
                              <path d={deconvChartGeom.fittedPath} fill="none" stroke="#dc2626" strokeWidth="1.7" strokeDasharray="5,3" />

                              {/* Residual strip */}
                              <rect
                                x={deconvChartGeom.padL}
                                y={deconvChartGeom.resTop}
                                width={deconvChartGeom.plotW}
                                height={deconvChartGeom.resH}
                                fill="var(--soft)"
                                stroke="var(--line2)"
                                strokeWidth="1"
                              />
                              <line
                                x1={deconvChartGeom.padL}
                                x2={deconvChartGeom.w - deconvChartGeom.padR}
                                y1={deconvChartGeom.mapResY(0)}
                                y2={deconvChartGeom.mapResY(0)}
                                stroke="var(--mut)"
                                strokeWidth="0.9"
                                strokeDasharray="3,3"
                              />
                              <text
                                x={deconvChartGeom.padL - 6}
                                y={deconvChartGeom.resTop + 10}
                                textAnchor="end"
                                fontSize="8.5"
                                fill="var(--mut)"
                                className="mono"
                              >
                                +{deconvChartGeom.resAbsMax.toFixed(3)}
                              </text>
                              <text
                                x={deconvChartGeom.padL - 6}
                                y={deconvChartGeom.resTop + deconvChartGeom.resH - 3}
                                textAnchor="end"
                                fontSize="8.5"
                                fill="var(--mut)"
                                className="mono"
                              >
                                -{deconvChartGeom.resAbsMax.toFixed(3)}
                              </text>
                              <path d={deconvChartGeom.residualPath} fill="none" stroke="var(--acc)" strokeWidth="1.35" />

                              {/* X ticks */}
                              {deconvChartGeom.xTicks.map((xt, i) => (
                                <text
                                  key={`dx-${i}`}
                                  x={deconvChartGeom.mapX(xt)}
                                  y={deconvChartGeom.totalH - 7}
                                  textAnchor="middle"
                                  fontSize="9.5"
                                  fill="var(--mut)"
                                  className="mono"
                                >
                                  {xt} nm
                                </text>
                              ))}
                            </svg>
                          </div>
                        )}

                        <div
                          style={{
                            display: 'grid',
                            gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 160px), 1fr))',
                            gap: '8px',
                          }}
                        >
                          {activeReferences.map((ref, idx) => (
                            <div
                              key={ref.id}
                              style={{
                                padding: '8px 10px',
                                borderRadius: '6px',
                                background: 'var(--soft)',
                                border: '1px solid var(--line2)',
                              }}
                            >
                              <div
                                style={{
                                  fontSize: '11.5px',
                                  color: 'var(--mut)',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: '5px',
                                }}
                              >
                                <span style={{ width: '7px', height: '7px', borderRadius: '2px', background: CURVE_COLORS[idx % CURVE_COLORS.length], flexShrink: 0 }} />
                                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{ref.name}</span>
                              </div>
                              <div className="mono" style={{ fontSize: '17px', fontWeight: 700, marginTop: '2px' }}>
                                {singleDeconv.result!.fractionsPct[idx].toFixed(1)}%
                              </div>
                              <div className="mono" style={{ fontSize: '11px', color: 'var(--fg2)' }}>
                                wt {singleDeconv.result!.weights[idx].toFixed(3)}
                                {singleDeconv.result!.concentrationsMm[idx] != null
                                  ? ` · ${singleDeconv.result!.concentrationsMm[idx]!.toFixed(3)} mM`
                                  : ''}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Batch deconvolution table */}
                    {batchDeconvRows.length > 0 && (
                      <div style={{ overflowX: 'auto', maxHeight: '240px' }}>
                        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                          <thead>
                            <tr style={{ borderBottom: '1px solid var(--line)', textAlign: 'left', color: 'var(--mut)', fontSize: '11px' }}>
                              <th style={{ padding: '6px 8px 6px 0' }}>Sample</th>
                              {activeReferences.map((ref) => (
                                <th key={ref.id} style={{ padding: '6px 8px', textAlign: 'right' }}>
                                  {ref.name} {ref.refConcMm ? '(mM / %)' : '(% / wt)'}
                                </th>
                              ))}
                              <th style={{ padding: '6px 0 6px 8px', textAlign: 'right' }}>R²</th>
                            </tr>
                          </thead>
                          <tbody>
                            {batchDeconvRows.map(({ spectrum, result }) => (
                              <tr
                                key={spectrum.id}
                                onClick={() => setTargetSampleId(spectrum.id)}
                                style={{
                                  borderBottom: '1px solid var(--line2)',
                                  cursor: 'pointer',
                                  background:
                                    targetSampleId === spectrum.id
                                      ? 'color-mix(in srgb, var(--acc) 9%, transparent)'
                                      : undefined,
                                }}
                              >
                                <td style={{ padding: '6px 8px 6px 0', fontWeight: 600 }}>{spectrum.name}</td>
                                {activeReferences.map((ref, idx) => (
                                  <td key={ref.id} className="mono" style={{ padding: '6px 8px', textAlign: 'right' }}>
                                    {result
                                      ? ref.refConcMm && result.concentrationsMm[idx] != null
                                        ? `${result.concentrationsMm[idx]!.toFixed(3)} mM (${result.fractionsPct[idx].toFixed(0)}%)`
                                        : `${result.fractionsPct[idx].toFixed(1)}% (${result.weights[idx].toFixed(2)})`
                                      : '—'}
                                  </td>
                                ))}
                                <td
                                  className="mono"
                                  style={{
                                    padding: '6px 0 6px 8px',
                                    textAlign: 'right',
                                    color: result && result.r2 >= 0.98 ? 'var(--ok)' : 'var(--warn)',
                                    fontWeight: 600,
                                  }}
                                >
                                  {result ? result.r2.toFixed(4) : '—'}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                )}

                {/* ANALYSIS SUB-TAB 3: AUTOMATED SPECTRUM QC AUDIT */}
                {analysisTab === 'qc' && (
                  <div>
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '10px',
                        flexWrap: 'wrap',
                        marginBottom: '10px',
                        fontSize: '12px',
                      }}
                    >
                      <div className="mono" style={{ display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
                        <span style={{ color: 'var(--ok)', fontWeight: 600 }}>● Clean: {qcSummary.ok}</span>
                        <span style={{ color: 'var(--warn)', fontWeight: 600 }}>▲ Warnings: {qcSummary.warn}</span>
                        <span style={{ color: 'var(--bad)', fontWeight: 600 }}>✖ Saturated: {qcSummary.bad}</span>
                      </div>
                      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                        {qcSummary.flagged.some((f) => f.qc.flags.some((fl) => fl.code === 'scatter_drift')) &&
                          baselineMode === 'none' && (
                            <button
                              type="button"
                              className="btn sm pri"
                              onClick={() => {
                                setBaselineMode('ref_wl');
                                setBaselineRefNm(700);
                                onToast?.('Applied 700 nm reference baseline correction');
                              }}
                            >
                              Auto-Zero Baseline at 700 nm
                            </button>
                          )}
                        {qcSummary.flagged.length > 0 && (
                          <button
                            type="button"
                            className="btn sm"
                            onClick={() => setVisibleIds(qcSummary.flagged.slice(0, 12).map((f) => f.spectrum.id))}
                          >
                            Plot All Flagged ({qcSummary.flagged.length})
                          </button>
                        )}
                      </div>
                    </div>

                    {qcSummary.flagged.length === 0 ? (
                      <div
                        style={{
                          padding: '14px',
                          borderRadius: '8px',
                          background: 'var(--panel)',
                          border: '1px solid var(--line)',
                          fontSize: '12.5px',
                          color: 'var(--ok)',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                        }}
                      >
                        <Activity size={15} />
                        <span>
                          All {qcSummary.ok} spectra pass automated UV-Vis quality checks (linear range, clean baseline, no bubble drops).
                        </span>
                      </div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '240px', overflowY: 'auto' }}>
                        {qcSummary.flagged.map(({ spectrum, qc }) => (
                          <div
                            key={spectrum.id}
                            onClick={() => setVisibleIds([spectrum.id])}
                            style={{
                              padding: '9px 12px',
                              borderRadius: '6px',
                              background: 'var(--panel)',
                              border: '1px solid var(--line)',
                              cursor: 'pointer',
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'flex-start',
                              gap: '10px',
                              flexWrap: 'wrap',
                              fontSize: '12px',
                            }}
                            title="Click to isolate this spectrum on the chart"
                          >
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontWeight: 700, marginBottom: '2px' }}>
                                {spectrum.name}
                              </div>
                              <div style={{ color: 'var(--fg2)', fontSize: '11.5px' }}>
                                {qc.flags.map((f) => `${f.label}: ${f.detail}`).join(' · ')}
                              </div>
                            </div>
                            <span
                              className="mono"
                              style={{
                                fontSize: '11px',
                                fontWeight: 700,
                                color: qc.status === 'bad' ? 'var(--bad)' : 'var(--warn)',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {qc.status === 'bad' ? '✖ Action needed' : '▲ Review'}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
};
