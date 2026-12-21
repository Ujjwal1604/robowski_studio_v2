import React, { useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  Download,
  FlaskConical,
  Grid2x2Check,
  Layers,
  Plus,
  Trash2,
  Upload,
} from 'lucide-react';
import { useApp } from '../../context/AppContext';
import { TlcReproFiguresCard } from './TlcReproFiguresCard';
import { TlcFolderComparePanel } from './TlcFolderComparePanel';
import { TlcChannelTicks, useExcludedTlcChannels } from './TlcChannelPicker';
import {
  analyzeTlcDataset,
  buildDemoReplicateTlcDatasets,
  buildDemoTlcComparisonDatasets,
  buildPlateReproducibilityMatrix,
  compareTwoPlates,
  evaluatePlateReproducibility,
  exportReproducibilityReportCsv,
  exportTlcComparisonCsv,
  formatChannelLabel,
  parseTlcExportFile,
  restrictDatasetChannels,
  type AnalyzedLane,
  type ReferenceBand,
  type TlcChannelNorm,
  type TlcChannelViewMode,
  type TlcPlateDataset,
  type WellOutcome,
  lineUpRfForLane,
} from '../../engine/tlcAnalysisPipeline';
import {
  LaneComparatorStage,
  RfClusterAndTrendStage,
  TlcPlateHeatmapGrid,
  VirtualTlcPlateSvg,
  type PinnedLaneSlot,
  type SpotColorMode,
  type TlcHeatmapMetric,
} from './TlcAnalysisVisuals';
import {
  DiscrepantWellsTable,
  MultiPlateReproMatrix,
  ReproducibilityScorecard,
  RfParityAndDriftPlots,
  WellReproducibilityMatrixGrid,
  type ReproGridLens,
} from './TlcReproducibilityVisuals';

type PipelineMode = 'reproducibility' | 'discovery' | 'folders';
type LaneSortMode = 'plate' | 'worst-repro' | 'outcome' | 'newPct' | 'primaryRf' | 'spotCount' | string;
type OutcomeFilter = 'all' | 'hits' | 'partial' | 'sm-only' | 'multi-spot' | 'changed';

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

const OUTCOME_SORT_RANK: Record<WellOutcome, number> = {
  'clean-hit': 0,
  partial: 1,
  'multi-spot': 2,
  'sm-only': 3,
  empty: 4,
};

export const TlcAnalysisPipelinePanel: React.FC = () => {
  const { toast } = useApp();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [pipelineMode, setPipelineMode] = useState<PipelineMode>('reproducibility');
  const [datasets, setDatasets] = useState<TlcPlateDataset[]>([]);
  const [primaryId, setPrimaryId] = useState<string>('');
  const [compareId, setCompareId] = useState<string>('');
  const [isDragging, setIsDragging] = useState<boolean>(false);

  // Calibration & filter controls
  const [channelMode, setChannelMode] = useState<TlcChannelViewMode>('merged');
  const [rfTolerance, setRfTolerance] = useState<number>(0.03);
  const [minStrength, setMinStrength] = useState<number>(0.15);
  const [referenceBands, setReferenceBands] = useState<ReferenceBand[]>([]);
  const [manualRfDraft, setManualRfDraft] = useState<string>('0.50');

  // Visual presentation state
  const [reproLens, setReproLens] = useState<ReproGridLens>('similarity');
  const [colorMode, setColorMode] = useState<SpotColorMode>('role');
  const [pairedCompare, setPairedCompare] = useState<boolean>(true);
  const [sortMode, setSortMode] = useState<LaneSortMode>('plate');
  const [outcomeFilter, setOutcomeFilter] = useState<OutcomeFilter>('all');
  const [heatmapMetric, setHeatmapMetric] = useState<TlcHeatmapMetric>('outcome');
  const [selectedContainerId, setSelectedContainerId] = useState<number>(0);
  const [pinnedRefs, setPinnedRefs] = useState<Array<{ datasetId: string; containerId: number }>>([]);

  const primaryDataset = useMemo(
    () => datasets.find((d) => d.id === primaryId) || datasets[0] || null,
    [datasets, primaryId]
  );

  const compareDataset = useMemo(
    () => (compareId && compareId !== primaryDataset?.id ? datasets.find((d) => d.id === compareId) || null : null),
    [datasets, compareId, primaryDataset?.id]
  );

  // Channels left out of comparisons (e.g. Visible when no stain was used)
  const [excludedChannels, setExcludedChannels] = useExcludedTlcChannels();
  const keptChannels = useMemo(
    () => (['UV254', 'UV366', 'White'] as TlcChannelNorm[]).filter((c) => !excludedChannels.includes(c)),
    [excludedChannels]
  );
  const effectiveChannelMode: TlcChannelViewMode =
    channelMode !== 'merged' && excludedChannels.includes(channelMode) ? 'merged' : channelMode;

  // Analyze all loaded datasets with current channel/tolerance/threshold settings
  const allAnalyses = useMemo(
    () =>
      datasets.map((ds) =>
        analyzeTlcDataset(restrictDatasetChannels(ds, keptChannels), {
          channelMode: effectiveChannelMode,
          rfTolerance,
          minStrength,
          referenceBands,
        })
      ),
    [datasets, keptChannels, effectiveChannelMode, rfTolerance, minStrength, referenceBands]
  );

  const analysisById = useMemo(() => {
    const map: Record<string, ReturnType<typeof analyzeTlcDataset>> = {};
    for (const an of allAnalyses) {
      map[an.dataset.id] = an;
    }
    return map;
  }, [allAnalyses]);

  const analysisA = primaryDataset ? analysisById[primaryDataset.id] || null : null;
  const analysisB = compareDataset ? analysisById[compareDataset.id] || null : null;

  const diffMap = useMemo(() => {
    if (!analysisA || !analysisB) return null;
    return compareTwoPlates(analysisA, analysisB, rfTolerance);
  }, [analysisA, analysisB, rfTolerance]);

  const reproReport = useMemo(() => {
    if (!analysisA || !analysisB) return null;
    return evaluatePlateReproducibility(analysisA, analysisB, rfTolerance, effectiveChannelMode);
  }, [analysisA, analysisB, rfTolerance, effectiveChannelMode]);

  // Lane comparator: draw Plate B's lanes on Plate A's Rf scale using the plate line-up.
  const comparatorLineUp = useMemo(
    () =>
      reproReport && reproReport.alignment.some((al) => al.applied)
        ? {
            datasetId: reproReport.datasetIdB,
            map: (rf: number, laneId: number) => lineUpRfForLane(reproReport, laneId, rf),
          }
        : null,
    [reproReport]
  );

  const multiPlateMatrix = useMemo(() => {
    if (allAnalyses.length < 2) return [];
    return buildPlateReproducibilityMatrix(allAnalyses, rfTolerance, effectiveChannelMode);
  }, [allAnalyses, rfTolerance, effectiveChannelMode]);

  // Filtered and sorted lanes for Virtual TLC Plate
  const visibleLanes = useMemo<AnalyzedLane[]>(() => {
    if (!analysisA) return [];
    let list = [...analysisA.lanes];

    if (pipelineMode === 'discovery') {
      if (outcomeFilter === 'hits') {
        list = list.filter((l) => l.outcome === 'clean-hit');
      } else if (outcomeFilter === 'partial') {
        list = list.filter((l) => l.outcome === 'partial');
      } else if (outcomeFilter === 'sm-only') {
        list = list.filter((l) => l.outcome === 'sm-only');
      } else if (outcomeFilter === 'multi-spot') {
        list = list.filter((l) => l.outcome === 'multi-spot');
      } else if (outcomeFilter === 'changed' && diffMap) {
        list = list.filter((l) => {
          const d = diffMap[l.lane.containerId];
          return d && d.status !== 'unchanged' && d.status !== 'missing';
        });
      }
    }

    if (sortMode === 'worst-repro' && reproReport) {
      list.sort((a, b) => {
        const wa = reproReport.byContainerId[a.lane.containerId];
        const wb = reproReport.byContainerId[b.lane.containerId];
        const sa = wa ? wa.similarityPct : 100;
        const sb = wb ? wb.similarityPct : 100;
        return sa - sb || a.lane.containerId - b.lane.containerId;
      });
    } else if (sortMode === 'outcome') {
      list.sort((a, b) => {
        const r = OUTCOME_SORT_RANK[a.outcome] - OUTCOME_SORT_RANK[b.outcome];
        return r !== 0 ? r : b.newProductSharePct - a.newProductSharePct;
      });
    } else if (sortMode === 'newPct') {
      list.sort((a, b) => b.newProductSharePct - a.newProductSharePct || a.lane.containerId - b.lane.containerId);
    } else if (sortMode === 'primaryRf') {
      list.sort((a, b) => (a.primaryRf ?? -1) - (b.primaryRf ?? -1));
    } else if (sortMode === 'spotCount') {
      list.sort((a, b) => b.spots.length - a.spots.length || a.lane.containerId - b.lane.containerId);
    } else if (sortMode.startsWith('reag:')) {
      const code = sortMode.slice(5);
      list.sort(
        (a, b) =>
          (a.lane.reagents[code] ?? -1) - (b.lane.reagents[code] ?? -1) ||
          b.newProductSharePct - a.newProductSharePct
      );
    } else {
      list.sort((a, b) => a.lane.containerId - b.lane.containerId);
    }

    return list;
  }, [analysisA, pipelineMode, outcomeFilter, diffMap, sortMode, reproReport]);

  // Pinned lane slots & currently selected slot
  const pinnedSlots = useMemo<PinnedLaneSlot[]>(() => {
    const out: PinnedLaneSlot[] = [];
    for (const ref of pinnedRefs) {
      const an = analysisById[ref.datasetId];
      const lane = an?.byContainerId[ref.containerId];
      if (an && lane) {
        out.push({
          key: `${ref.datasetId}:${ref.containerId}`,
          datasetId: ref.datasetId,
          datasetLabel: an.dataset.label,
          containerId: ref.containerId,
          well: lane.lane.well,
          analyzed: lane,
        });
      }
    }
    return out;
  }, [pinnedRefs, analysisById]);

  const pinnedKeys = useMemo(() => new Set(pinnedSlots.map((p) => p.key)), [pinnedSlots]);

  const selectedSlot = useMemo<PinnedLaneSlot | null>(() => {
    if (!analysisA) return null;
    const lane = analysisA.byContainerId[selectedContainerId] || analysisA.lanes[0];
    if (!lane) return null;
    return {
      key: `${analysisA.dataset.id}:${lane.lane.containerId}`,
      datasetId: analysisA.dataset.id,
      datasetLabel: analysisA.dataset.label,
      containerId: lane.lane.containerId,
      well: lane.lane.well,
      analyzed: lane,
    };
  }, [analysisA, selectedContainerId]);

  const compareSameWellSlot = useMemo<PinnedLaneSlot | null>(() => {
    if (!analysisB || !selectedSlot) return null;
    const lane = analysisB.byContainerId[selectedSlot.containerId];
    if (!lane) return null;
    return {
      key: `${analysisB.dataset.id}:${lane.lane.containerId}`,
      datasetId: analysisB.dataset.id,
      datasetLabel: analysisB.dataset.label,
      containerId: lane.lane.containerId,
      well: lane.lane.well,
      analyzed: lane,
    };
  }, [analysisB, selectedSlot]);

  // Handlers
  const ingestFiles = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    const loaded: TlcPlateDataset[] = [];
    const errors: string[] = [];

    for (const file of list) {
      try {
        const text = await file.text();
        const parsed = parseTlcExportFile(file.name, text);
        loaded.push(...parsed);
      } catch (err: any) {
        errors.push(`${file.name}: ${err?.message || 'parse error'}`);
      }
    }

    if (loaded.length > 0) {
      setDatasets((prev) => {
        const nonDemo = prev.filter((d) => d.format !== 'demo');
        const next = [...nonDemo, ...loaded];
        if (!nonDemo.length) {
          setPrimaryId(loaded[0].id);
          setCompareId(loaded[1]?.id || '');
          setReferenceBands([]);
          setPinnedRefs([]);
          setSelectedContainerId(loaded[0].lanes[0]?.containerId ?? 0);
          if (loaded.length >= 2) {
            setPipelineMode('reproducibility');
            setPairedCompare(true);
          }
        } else {
          if (!compareId) {
            setCompareId(loaded[0].id);
          }
          if (next.length >= 2) {
            setPairedCompare(true);
          }
        }
        return next;
      });
      toast(`Loaded ${loaded.length} TLC plate dataset${loaded.length === 1 ? '' : 's'}.`);
    }
    if (errors.length > 0) {
      toast(errors[0]);
    }
  };

  const handleLoadReplicateDemo = () => {
    const demo = buildDemoReplicateTlcDatasets();
    setDatasets(demo);
    setPrimaryId(demo[0].id);
    setCompareId(demo[1].id);
    setPipelineMode('reproducibility');
    setChannelMode('merged');
    setRfTolerance(0.03);
    setMinStrength(0.15);
    setReferenceBands([]);
    setReproLens('similarity');
    setSelectedContainerId(16); // B8 outlier well in Replicate 2
    setPinnedRefs([]);
    setPairedCompare(true);
    setSortMode('worst-repro');
    toast('Loaded 3-plate Replicate Demo — click any cell in the 3×3 matrix to compare Replicate 1, 2, and 3.');
  };

  const handleLoadReactionDemo = () => {
    const demo = buildDemoTlcComparisonDatasets();
    setDatasets(demo);
    setPrimaryId(demo[0].id);
    setCompareId(demo[1].id);
    setPipelineMode('discovery');
    setChannelMode('merged');
    setRfTolerance(0.03);
    setMinStrength(0.15);
    setReferenceBands([
      { id: 'demo_sm1', rf: 0.72, role: 'sm', label: 'SM 0.72 (Aldehyde)' },
      { id: 'demo_sm2', rf: 0.24, role: 'sm', label: 'SM 0.24 (Amine)' },
      { id: 'demo_tgt', rf: 0.41, role: 'target', label: 'Target 0.41' },
    ]);
    setSelectedContainerId(22);
    setPinnedRefs([
      { datasetId: demo[0].id, containerId: 1 },
      { datasetId: demo[0].id, containerId: 22 },
      { datasetId: demo[1].id, containerId: 22 },
    ]);
    setHeatmapMetric('outcome');
    setOutcomeFilter('all');
    setSortMode('plate');
    toast('Loaded 2-plate Reaction Demo (25 °C · 2 h vs. 80 °C · 6 h).');
  };

  const handleSwapPlates = () => {
    if (!primaryDataset || !compareDataset) return;
    const oldA = primaryDataset.id;
    const oldB = compareDataset.id;
    setPrimaryId(oldB);
    setCompareId(oldA);
  };

  const handleSelectMatrixPair = (idA: string, idB: string) => {
    setPrimaryId(idA);
    setCompareId(idB);
    setPinnedRefs([]);
  };

  const handleInspectWellPair = (cid: number) => {
    setSelectedContainerId(cid);
    if (primaryDataset && compareDataset) {
      setPinnedRefs([
        { datasetId: primaryDataset.id, containerId: cid },
        { datasetId: compareDataset.id, containerId: cid },
      ]);
    }
  };

  const handleAddReferenceBand = (rf: number, role: 'sm' | 'target', customLabel?: string) => {
    const clamped = Math.round(Math.max(0, Math.min(1, rf)) * 1000) / 1000;
    setReferenceBands((prev) => {
      if (prev.some((b) => b.role === role && Math.abs(b.rf - clamped) < 0.015)) return prev;
      return [
        ...prev,
        {
          id: `band_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
          rf: clamped,
          role,
          label: customLabel || `${role === 'sm' ? 'SM' : 'Target'} ${clamped.toFixed(2)}`,
        },
      ];
    });
  };

  const handleSetSmFromWell = (cidStr: string) => {
    if (!cidStr || !analysisA) return;
    const cid = Number(cidStr);
    const lane = analysisA.byContainerId[cid];
    if (!lane || lane.spots.length === 0) {
      toast('Selected control well has no spots above the current strength threshold.');
      return;
    }
    const newBands: ReferenceBand[] = lane.spots.map((sp, i) => ({
      id: `sm_w_${cid}_${i}_${Date.now().toString(36)}`,
      rf: sp.rf,
      role: 'sm',
      label: `SM ${sp.rf.toFixed(2)} (${lane.lane.well})`,
    }));
    setReferenceBands((prev) => [...prev.filter((b) => b.role !== 'sm'), ...newBands]);
    toast(`Calibrated ${newBands.length} Starting Material Rf band${newBands.length === 1 ? '' : 's'} from well ${lane.lane.well}.`);
  };

  const handleTogglePin = (datasetId: string, containerId: number) => {
    const key = `${datasetId}:${containerId}`;
    setPinnedRefs((prev) => {
      if (prev.some((p) => `${p.datasetId}:${p.containerId}` === key)) {
        return prev.filter((p) => `${p.datasetId}:${p.containerId}` !== key);
      }
      if (prev.length >= 6) {
        toast('You can compare up to 6 pinned lanes at once. Unpin one to add another.');
        return prev;
      }
      return [...prev, { datasetId, containerId }];
    });
  };

  const handleRemoveDataset = (id: string) => {
    setDatasets((prev) => {
      const next = prev.filter((d) => d.id !== id);
      if (primaryId === id) setPrimaryId(next[0]?.id || '');
      if (compareId === id) {
        const nextPrimary = primaryId === id ? next[0]?.id || '' : primaryId;
        const alt = next.find((d) => d.id !== nextPrimary);
        setCompareId(alt?.id || '');
      }
      return next;
    });
    setPinnedRefs((prev) => prev.filter((p) => p.datasetId !== id));
  };

  const handleExportReproCsv = () => {
    if (!reproReport) return;
    const csv = exportReproducibilityReportCsv(reproReport);
    const safeA = reproReport.labelA.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 28);
    const safeB = reproReport.labelB.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 28);
    downloadCsvFile(`${safeA}_vs_${safeB}_Reproducibility.csv`, csv);
    toast('Exported TLC reproducibility matrix report CSV.');
  };

  const handleExportComparisonCsv = () => {
    if (!analysisA) return;
    const csv = exportTlcComparisonCsv(analysisA, analysisB, diffMap);
    const safeName = analysisA.dataset.label.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 48);
    downloadCsvFile(`${safeName}_TLC_Comparison.csv`, csv);
    toast('Exported TLC comparison analysis CSV.');
  };

  // Diff summary stats for discovery mode
  const diffStats = useMemo(() => {
    if (!diffMap) return null;
    const items = Object.values(diffMap);
    const changed = items.filter((d) => d.status !== 'unchanged' && d.status !== 'missing').length;
    const gained = items.filter((d) => d.status === 'new-product' || d.status === 'shifted').length;
    const validSims = items.filter((d) => d.status !== 'missing');
    const avgSim =
      validSims.length > 0
        ? Math.round(validSims.reduce((acc, d) => acc + d.fingerprintSimilarityPct, 0) / validSims.length)
        : 0;
    return { changed, gained, avgSim };
  }, [diffMap]);

  const availableChannels: TlcChannelViewMode[] = useMemo(() => {
    const chs: TlcChannelViewMode[] = ['merged'];
    for (const c of ['UV254', 'UV366', 'White'] as TlcChannelNorm[]) {
      if (primaryDataset?.channels.includes(c) && keptChannels.includes(c)) chs.push(c);
    }
    return chs;
  }, [primaryDataset, keptChannels]);
  const presentChannels = useMemo(() => {
    const set = new Set<TlcChannelNorm>();
    for (const d of [primaryDataset, compareDataset]) for (const c of d?.channels ?? []) set.add(c);
    return [...set];
  }, [primaryDataset, compareDataset]);

  const openFolderPlates = (a: TlcPlateDataset, b: TlcPlateDataset) => {
    const stamp = Date.now();
    const da = { ...a, id: `${a.id}:A:${stamp}` };
    const db = { ...b, id: `${b.id}:B:${stamp}` };
    setDatasets((prev) => [...prev, da, db]);
    setPrimaryId(da.id);
    setCompareId(db.id);
    setPipelineMode('reproducibility');
    toast(`Opened ${a.label} vs ${b.label} in the Reproducibility view.`);
  };

  const modeSwitch = (
    <div className="seg">
      <button
        type="button"
        className={pipelineMode === 'reproducibility' ? 'on' : ''}
        onClick={() => setPipelineMode('reproducibility')}
      >
        Reproducibility &amp; Plate Diff
      </button>
      <button
        type="button"
        className={pipelineMode === 'discovery' ? 'on' : ''}
        onClick={() => setPipelineMode('discovery')}
      >
        Hit Discovery &amp; SM Calibration
      </button>
      <button
        type="button"
        className={pipelineMode === 'folders' ? 'on' : ''}
        onClick={() => setPipelineMode('folders')}
        title="Compare two plates from two densitogram folders (get_lanes.py output), no exports needed"
      >
        Densitogram Folders
      </button>
    </div>
  );

  if (pipelineMode === 'folders') {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div className="card" style={{ padding: '10px 14px' }}>{modeSwitch}</div>
        <TlcFolderComparePanel
          onOpenInReproducibility={openFolderPlates}
          excludedChannels={excludedChannels}
          onExcludedChannels={setExcludedChannels}
        />
      </div>
    );
  }

  // EMPTY STATE: Clean scientific ingestion dropzone
  if (!primaryDataset || !analysisA) {
    return (
      <div
        className="card"
        onDragOver={(e) => {
          e.preventDefault();
          setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setIsDragging(false);
          if (e.dataTransfer.files?.length) ingestFiles(e.dataTransfer.files);
        }}
        style={{
          padding: '44px 28px',
          textAlign: 'center',
          border: isDragging ? '2px dashed var(--acc)' : '1px dashed var(--line)',
          background: isDragging ? 'var(--accbg)' : 'var(--panel)',
          transition: 'border-color 150ms ease, background 150ms ease',
        }}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept=".json,.csv,.tsv,.txt"
          multiple
          style={{ display: 'none' }}
          onChange={(e) => {
            if (e.target.files?.length) ingestFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <Layers size={30} style={{ color: 'var(--acc)', margin: '0 auto 12px' }} />
        <h3 style={{ margin: '0 0 6px', fontSize: 16, fontWeight: 700, color: 'var(--fg)' }}>
          Drop Exported TLC CSV or JSON Plates to Check Reproducibility or Compare Runs
        </h3>
        <p style={{ margin: '0 auto 20px', maxWidth: 620, fontSize: 13, color: 'var(--mut)', lineHeight: 1.55 }}>
          Upload 2 or more replicate plates exported from <strong>TLC Map</strong> (CSV or JSON — single plate or multi-set)
          to compute an <strong>N×N plate reproducibility matrix</strong>, 54-well similarity &amp; ΔRf diff map with row/column marginals,
          Rf parity &amp; Bland–Altman front-tilt diagnostics, and side-by-side lane overlays.
        </p>
        <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn pri"
            onClick={() => fileInputRef.current?.click()}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}
          >
            <Upload size={14} />
            Upload Exported TLC Plates
          </button>
          <button
            type="button"
            className="btn"
            onClick={handleLoadReplicateDemo}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}
          >
            <Grid2x2Check size={14} />
            Load 3-Plate Replicate Demo
          </button>
          <button
            type="button"
            className="btn"
            onClick={handleLoadReactionDemo}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}
          >
            <FlaskConical size={14} />
            Reaction Demo (25 °C vs 80 °C)
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => setPipelineMode('folders')}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}
            title="Compare two plates from two densitogram folders (get_lanes.py output), no exports needed"
          >
            <Layers size={14} />
            Compare Densitogram Folders
          </button>
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <input
        ref={fileInputRef}
        type="file"
        accept=".json,.csv,.tsv,.txt"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files?.length) ingestFiles(e.target.files);
          e.target.value = '';
        }}
      />

      {/* TOP PIPELINE RIBBON: Mode Switch, Plate A / B Selection, Add Files, Demos, Export */}
      <div
        className="card"
        style={{
          padding: '10px 14px',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
      >
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          {/* Primary Pipeline Mode Switch */}
          {modeSwitch}

          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 7 }}>
            <button
              type="button"
              className="btn sm pri"
              onClick={() => fileInputRef.current?.click()}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
            >
              <Upload size={13} />
              Add Plates
            </button>
            <button
              type="button"
              className="btn sm"
              onClick={handleLoadReplicateDemo}
              title="Load 3 replicate plates (Ref, Good Repro, and Tilted + Outliers)"
            >
              3-Plate Replicate Demo
            </button>
            <button
              type="button"
              className="btn sm"
              onClick={handleLoadReactionDemo}
              title="Load 25 °C vs 80 °C reaction hit-discovery demo"
            >
              Reaction Demo
            </button>
            <button
              type="button"
              className="btn sm"
              onClick={
                pipelineMode === 'reproducibility' && reproReport
                  ? handleExportReproCsv
                  : handleExportComparisonCsv
              }
              style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
            >
              <Download size={13} />
              Export CSV
            </button>
            <button
              type="button"
              className="btn sm"
              onClick={() => handleRemoveDataset(primaryDataset.id)}
              title={`Remove "${primaryDataset.label}" from workspace`}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--bad)' }}
            >
              <Trash2 size={12} />
            </button>
          </div>
        </div>

        {/* Plate Pair Selectors + Channel & Threshold Scrubbers */}
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            paddingTop: 8,
            borderTop: '1px solid var(--line2)',
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--fg2)' }}>
              <strong style={{ color: 'var(--fg)' }}>Plate A</strong>
              <select
                value={primaryDataset.id}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setPrimaryId(nextId);
                  if (compareId === nextId) {
                    const alt = datasets.find((d) => d.id !== nextId);
                    setCompareId(alt?.id || '');
                  }
                }}
                style={{
                  height: 28,
                  padding: '0 8px',
                  borderRadius: 6,
                  border: '1px solid var(--line)',
                  background: 'var(--panel)',
                  color: 'var(--fg)',
                  fontSize: 12,
                  maxWidth: 230,
                }}
              >
                {datasets.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.label} ({d.lanes.length} lanes)
                  </option>
                ))}
              </select>
            </label>

            {compareDataset && (
              <button
                type="button"
                className="btn sm"
                onClick={handleSwapPlates}
                title="Swap Plate A and Plate B"
                style={{ height: 28, padding: '0 7px' }}
              >
                <ArrowLeftRight size={12} />
              </button>
            )}

            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--fg2)' }}>
              <strong style={{ color: 'var(--fg)' }}>Plate B</strong>
              <select
                value={compareDataset?.id || ''}
                onChange={(e) => {
                  setCompareId(e.target.value);
                  if (!e.target.value && heatmapMetric === 'diff') setHeatmapMetric('outcome');
                }}
                style={{
                  height: 28,
                  padding: '0 8px',
                  borderRadius: 6,
                  border: '1px solid var(--line)',
                  background: 'var(--panel)',
                  color: 'var(--fg)',
                  fontSize: 12,
                  maxWidth: 230,
                }}
              >
                <option value="">None (Single Plate)</option>
                {datasets
                  .filter((d) => d.id !== primaryDataset.id)
                  .map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.label} ({d.lanes.length} lanes)
                    </option>
                  ))}
              </select>
            </label>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, fontSize: 11.5 }}>
            <div className="seg sm">
              {availableChannels.map((ch) => (
                <button
                  key={ch}
                  type="button"
                  className={effectiveChannelMode === ch ? 'on' : ''}
                  onClick={() => setChannelMode(ch)}
                >
                  {formatChannelLabel(ch)}
                </button>
              ))}
            </div>
            <TlcChannelTicks present={presentChannels} excluded={excludedChannels} onChange={setExcludedChannels} />

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--fg2)' }}>
              <span>Rf tol</span>
              <input
                type="range"
                min={0.01}
                max={0.08}
                step={0.005}
                value={rfTolerance}
                onChange={(e) => setRfTolerance(Number(e.target.value))}
                style={{ width: 72, accentColor: 'var(--acc)' }}
              />
              <span className="mono" style={{ width: 42, fontWeight: 600, color: 'var(--fg)' }}>
                ±{rfTolerance.toFixed(2)}
              </span>
            </label>

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--fg2)' }}>
              <span>Min str</span>
              <input
                type="range"
                min={0}
                max={0.6}
                step={0.05}
                value={minStrength}
                onChange={(e) => setMinStrength(Number(e.target.value))}
                style={{ width: 72, accentColor: 'var(--acc)' }}
              />
              <span className="mono" style={{ width: 32, fontWeight: 600, color: 'var(--fg)' }}>
                {minStrength.toFixed(2)}
              </span>
            </label>
          </div>
        </div>

        {/* SM / Target Calibration Row (shown in Hit Discovery mode) */}
        {pipelineMode === 'discovery' && (
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              paddingTop: 8,
              borderTop: '1px solid var(--line2)',
              fontSize: 11.5,
            }}
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
              <span style={{ fontWeight: 600, color: 'var(--fg2)' }}>SM / Target Calibration</span>
              <select
                value=""
                onChange={(e) => handleSetSmFromWell(e.target.value)}
                title="Extract all spots from a starting-material control well as SM reference bands"
                style={{
                  height: 26,
                  padding: '0 6px',
                  borderRadius: 5,
                  border: '1px solid var(--line)',
                  background: 'var(--soft)',
                  color: 'var(--fg)',
                  fontSize: 11.5,
                }}
              >
                <option value="">Set SM from control well…</option>
                {analysisA.lanes
                  .filter((l) => l.spots.length > 0)
                  .map((l) => (
                    <option key={l.lane.containerId} value={l.lane.containerId}>
                      {l.lane.well} ({l.spots.map((s) => s.rf.toFixed(2)).join(', ')})
                    </option>
                  ))}
              </select>

              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <input
                  type="number"
                  min={0}
                  max={1}
                  step={0.01}
                  value={manualRfDraft}
                  onChange={(e) => setManualRfDraft(e.target.value)}
                  className="mono"
                  style={{
                    width: 58,
                    height: 26,
                    padding: '0 5px',
                    borderRadius: 5,
                    border: '1px solid var(--line)',
                    background: 'var(--panel)',
                    color: 'var(--fg)',
                    fontSize: 11.5,
                  }}
                />
                <button
                  type="button"
                  className="btn sm"
                  style={{ height: 26, padding: '0 8px', fontSize: 11 }}
                  onClick={() => {
                    const v = Number(manualRfDraft);
                    if (Number.isFinite(v)) handleAddReferenceBand(v, 'sm');
                  }}
                >
                  <Plus size={11} style={{ marginRight: 2 }} />
                  SM Rf
                </button>
                <button
                  type="button"
                  className="btn sm"
                  style={{ height: 26, padding: '0 8px', fontSize: 11 }}
                  onClick={() => {
                    const v = Number(manualRfDraft);
                    if (Number.isFinite(v)) handleAddReferenceBand(v, 'target');
                  }}
                >
                  <Plus size={11} style={{ marginRight: 2 }} />
                  Target Rf
                </button>
              </div>
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12 }}>
              {referenceBands.length === 0 ? (
                <span style={{ color: 'var(--mut)' }}>No SM or Target bands pinned yet</span>
              ) : (
                <>
                  {referenceBands.map((b) => (
                    <span
                      key={b.id}
                      className="mono"
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                        color: b.role === 'sm' ? '#d97706' : '#0d9488',
                        fontWeight: 600,
                      }}
                    >
                      {b.label}
                      <button
                        type="button"
                        onClick={() => setReferenceBands((prev) => prev.filter((x) => x.id !== b.id))}
                        title={`Remove ${b.label}`}
                        style={{
                          border: 'none',
                          background: 'transparent',
                          color: 'var(--mut)',
                          padding: 0,
                          lineHeight: 1,
                          fontSize: 13,
                        }}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                  <button
                    type="button"
                    onClick={() => setReferenceBands([])}
                    style={{
                      border: 'none',
                      background: 'transparent',
                      color: 'var(--mut)',
                      textDecoration: 'underline',
                      fontSize: 11,
                      padding: 0,
                    }}
                  >
                    Clear all
                  </button>
                </>
              )}
            </div>
          </div>
        )}
      </div>

      {/* ================================================================= */}
      {/* MODE 1: REPRODUCIBILITY & PLATE DIFF SUITE                        */}
      {/* ================================================================= */}
      {pipelineMode === 'reproducibility' ? (
        !reproReport || !analysisB ? (
          <div className="card" style={{ padding: '32px 24px', textAlign: 'center' }}>
            <Grid2x2Check size={26} style={{ color: 'var(--acc)', margin: '0 auto 10px' }} />
            <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--fg)', marginBottom: 6 }}>
              Add a Second TLC Plate to Evaluate Reproducibility
            </div>
            <p style={{ margin: '0 auto 18px', maxWidth: 520, fontSize: 12.5, color: 'var(--mut)', lineHeight: 1.55 }}>
              You currently have <strong>{primaryDataset.label}</strong> loaded. Upload a replicate plate CSV/JSON
              (or load the 3-plate Replicate Demo) to generate the N×N reproducibility matrix, 54-well similarity &amp; ΔRf diff map,
              and Rf parity / front-tilt diagnostics.
            </p>
            <div style={{ display: 'flex', justifyContent: 'center', gap: 10, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn pri"
                onClick={() => fileInputRef.current?.click()}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
              >
                <Upload size={14} />
                Upload Second Plate (CSV / JSON)
              </button>
              <button
                type="button"
                className="btn"
                onClick={handleLoadReplicateDemo}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
              >
                <Grid2x2Check size={14} />
                Load 3-Plate Replicate Demo
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => setPipelineMode('discovery')}
              >
                Switch to Single-Plate Hit Discovery
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* 1. Verdict & Quantitative Scorecard */}
            <ReproducibilityScorecard report={reproReport} onExportCsv={handleExportReproCsv} />

            {/* 2. N×N Multi-Plate Reproducibility Matrix */}
            <MultiPlateReproMatrix
              matrix={multiPlateMatrix}
              activeIdA={primaryDataset.id}
              activeIdB={compareDataset!.id}
              onSelectPair={handleSelectMatrixPair}
            />

            {/* 2b. Figures for slides (static PNG/SVG + interactive HTML) */}
            {analysisA && analysisB && (
              <TlcReproFiguresCard
                report={reproReport}
                analysisA={analysisA}
                analysisB={analysisB}
                channelMode={effectiveChannelMode}
                selectedContainerId={selectedContainerId}
              />
            )}

            {/* 3. Asymmetric Split: Left 54-Well Repro Matrix (w/ Row & Col Marginals) | Right Paired Lane Comparator */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(380px, 1fr))',
                gap: 14,
                alignItems: 'start',
              }}
            >
              <WellReproducibilityMatrixGrid
                report={reproReport}
                lens={reproLens}
                onLensChange={setReproLens}
                selectedContainerId={selectedContainerId}
                pinnedKeys={pinnedKeys}
                onSelectWell={setSelectedContainerId}
                onInspectWellPair={handleInspectWellPair}
              />

              <LaneComparatorStage
                selectedSlot={selectedSlot}
                compareSameWellSlot={compareSameWellSlot}
                pinnedSlots={pinnedSlots}
                referenceBands={referenceBands}
                rfTolerance={rfTolerance}
                colorMode={colorMode}
                onPinSlot={handleTogglePin}
                onUnpinKey={(key) =>
                  setPinnedRefs((prev) => prev.filter((p) => `${p.datasetId}:${p.containerId}` !== key))
                }
                onClearPins={() => setPinnedRefs([])}
                channelMode={effectiveChannelMode}
                lineUp={comparatorLineUp}
                onQuickAddBand={(rf, role) => {
                  handleAddReferenceBand(rf, role);
                  toast(`Added ${role === 'sm' ? 'SM' : 'Target'} reference band at Rf ${rf.toFixed(2)}.`);
                }}
              />
            </div>

            {/* 4. Rf Parity & Bland-Altman Front-Tilt Diagnostics */}
            <RfParityAndDriftPlots
              report={reproReport}
              selectedContainerId={selectedContainerId}
              onSelectWell={setSelectedContainerId}
            />

            {/* 5. Ranked Discrepant Wells Table */}
            <DiscrepantWellsTable
              report={reproReport}
              selectedContainerId={selectedContainerId}
              onInspectWellPair={handleInspectWellPair}
            />

            {/* 6. Full Paired Virtual TLC Plate (A|B side-by-side) */}
            <div className="card" style={{ padding: 14 }}>
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  marginBottom: 10,
                }}
              >
                <div>
                  <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--fg)' }}>
                    Paired Virtual TLC Plate (Plate A | Plate B Side-by-Side)
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--mut)' }}>
                    Each well renders Plate A on the left half and Plate B on the right half · Sort worst-first to audit diverging lanes immediately
                  </div>
                </div>

                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                  <select
                    value={sortMode}
                    onChange={(e) => setSortMode(e.target.value)}
                    style={{
                      height: 26,
                      padding: '0 7px',
                      borderRadius: 5,
                      border: '1px solid var(--line)',
                      background: 'var(--panel)',
                      color: 'var(--fg)',
                      fontSize: 11.5,
                    }}
                  >
                    <option value="worst-repro">Sort: Worst Reproducibility First</option>
                    <option value="plate">Sort: Plate Order (A1–F9)</option>
                    <option value="spotCount">Sort: Spot Count ↓</option>
                    <option value="primaryRf">Sort: Primary Rf ↑</option>
                  </select>

                  <div className="seg sm">
                    <button
                      type="button"
                      className={colorMode === 'role' ? 'on' : ''}
                      onClick={() => setColorMode('role')}
                    >
                      By Role
                    </button>
                    <button
                      type="button"
                      className={colorMode === 'channel' ? 'on' : ''}
                      onClick={() => setColorMode('channel')}
                    >
                      By Channel
                    </button>
                  </div>
                </div>
              </div>

              <VirtualTlcPlateSvg
                lanes={visibleLanes}
                compareAnalysis={analysisB}
                pairedCompare={true}
                referenceBands={referenceBands}
                rfTolerance={rfTolerance}
                colorMode={colorMode}
                selectedContainerId={selectedContainerId}
                pinnedKeys={pinnedKeys}
                primaryDatasetId={primaryDataset.id}
                primaryLabel={primaryDataset.label}
                compareLabel={compareDataset?.label || ''}
                onSelectWell={setSelectedContainerId}
                onTogglePin={handleTogglePin}
                onQuickAddBand={(rf, role) => {
                  handleAddReferenceBand(rf, role);
                  toast(`Added ${role === 'sm' ? 'SM' : 'Target'} reference band at Rf ${rf.toFixed(2)}.`);
                }}
              />
            </div>
          </>
        )
      ) : (
        /* ================================================================= */
        /* MODE 2: HIT DISCOVERY & SM CALIBRATION                            */
        /* ================================================================= */
        <>
          {/* UNBOXED PRECISION KPI STRIP */}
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
              <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--mut)' }}>
                Active Plate Lanes
              </div>
              <div className="mono" style={{ fontSize: 20, fontWeight: 700, color: 'var(--fg)', marginTop: 2 }}>
                {analysisA.lanes.length - analysisA.counts.empty}
                <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--mut)', marginLeft: 5 }}>
                  / {analysisA.lanes.length} lanes
                </span>
              </div>
              <div style={{ fontSize: 11, color: 'var(--mut)', marginTop: 1 }}>
                {primaryDataset.channels.join(' · ')} · {primaryDataset.format.toUpperCase()}
              </div>
            </div>

            <div>
              <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--mut)' }}>
                Clean Hits &amp; Partial Conversion
              </div>
              <div className="mono" style={{ fontSize: 20, fontWeight: 700, color: 'var(--ok)', marginTop: 2 }}>
                {analysisA.counts['clean-hit']} hit · {analysisA.counts.partial} part
              </div>
              <div style={{ fontSize: 11, color: 'var(--mut)', marginTop: 1 }}>
                {analysisA.hitRatePct}% active hit rate · {analysisA.counts['sm-only']} SM · {analysisA.counts['multi-spot']} multi
              </div>
            </div>

            <div>
              <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--mut)' }}>
                Mean New-Spot Area Share
              </div>
              <div className="mono" style={{ fontSize: 20, fontWeight: 700, color: 'var(--accfg)', marginTop: 2 }}>
                {analysisA.meanNewProductPct}%
              </div>
              <div style={{ fontSize: 11, color: 'var(--mut)', marginTop: 1 }}>
                {referenceBands.filter((b) => b.role === 'sm').length > 0
                  ? `Calibrated vs. ${referenceBands.filter((b) => b.role === 'sm').length} SM band(s) (±${rfTolerance.toFixed(2)})`
                  : 'Pick a control well above to separate SM from new spots'}
              </div>
            </div>

            <div>
              <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--mut)' }}>
                {diffStats ? 'Plate A → Plate B Progression' : 'Recurring Rf Species'}
              </div>
              {diffStats ? (
                <>
                  <div className="mono" style={{ fontSize: 20, fontWeight: 700, color: 'var(--fg)', marginTop: 2 }}>
                    {diffStats.changed} changed · {diffStats.avgSim}% sim
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--mut)', marginTop: 1 }}>
                    {diffStats.gained} wells gained new spot(s) in Plate B
                  </div>
                </>
              ) : (
                <>
                  <div className="mono" style={{ fontSize: 20, fontWeight: 700, color: 'var(--fg)', marginTop: 2 }}>
                    {analysisA.clusters.length} Rf bands
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--mut)', marginTop: 1 }}>
                    {analysisA.clusters.slice(0, 3).map((c) => c.meanRf.toFixed(2)).join(', ') || '—'}
                  </div>
                </>
              )}
            </div>
          </div>

          {/* STAGE 1: VIRTUAL RECONSTRUCTED TLC PLATE */}
          <div className="card" style={{ padding: 14 }}>
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                marginBottom: 10,
              }}
            >
              <div>
                <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--fg)' }}>
                  Virtual Reconstructed TLC Plate
                  <span className="mono" style={{ fontWeight: 500, fontSize: 12, color: 'var(--mut)', marginLeft: 8 }}>
                    {visibleLanes.length} of {analysisA.lanes.length} lanes shown
                  </span>
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--mut)' }}>
                  Spots scaled by exported area &amp; intensity · Sort by outcome or concentration to reveal plate-wide trends
                </div>
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                <div className="seg sm">
                  {(
                    [
                      ['all', 'All'],
                      ['hits', 'Hits'],
                      ['partial', 'Partial'],
                      ['sm-only', 'SM'],
                      ['multi-spot', 'Multi'],
                      ...(diffMap ? ([['changed', 'Changed']] as Array<[OutcomeFilter, string]>) : []),
                    ] as Array<[OutcomeFilter, string]>
                  ).map(([f, label]) => (
                    <button
                      key={f}
                      type="button"
                      className={outcomeFilter === f ? 'on' : ''}
                      onClick={() => setOutcomeFilter(f)}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <select
                  value={sortMode}
                  onChange={(e) => setSortMode(e.target.value)}
                  title="Reorder lanes on the virtual TLC plate"
                  style={{
                    height: 26,
                    padding: '0 7px',
                    borderRadius: 5,
                    border: '1px solid var(--line)',
                    background: 'var(--panel)',
                    color: 'var(--fg)',
                    fontSize: 11.5,
                  }}
                >
                  <option value="plate">Sort: Plate (A1–F9)</option>
                  <option value="outcome">Sort: Hits First</option>
                  <option value="newPct">Sort: New Prod % ↓</option>
                  <option value="primaryRf">Sort: Primary Rf ↑</option>
                  <option value="spotCount">Sort: Spot Count ↓</option>
                  {primaryDataset.reagentCodes.map((c) => (
                    <option key={c} value={`reag:${c}`}>
                      Sort: {c} Concentration ↑
                    </option>
                  ))}
                </select>

                <div className="seg sm">
                  <button
                    type="button"
                    className={colorMode === 'role' ? 'on' : ''}
                    onClick={() => setColorMode('role')}
                  >
                    By Role
                  </button>
                  <button
                    type="button"
                    className={colorMode === 'channel' ? 'on' : ''}
                    onClick={() => setColorMode('channel')}
                  >
                    By Channel
                  </button>
                </div>

                {analysisB && (
                  <label
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      fontSize: 11.5,
                      color: 'var(--fg2)',
                      cursor: 'pointer',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={pairedCompare}
                      onChange={(e) => setPairedCompare(e.target.checked)}
                    />
                    Paired A|B
                  </label>
                )}
              </div>
            </div>

            <VirtualTlcPlateSvg
              lanes={visibleLanes}
              compareAnalysis={analysisB}
              pairedCompare={pairedCompare}
              referenceBands={referenceBands}
              rfTolerance={rfTolerance}
              colorMode={colorMode}
              selectedContainerId={selectedContainerId}
              pinnedKeys={pinnedKeys}
              primaryDatasetId={primaryDataset.id}
              primaryLabel={primaryDataset.label}
              compareLabel={compareDataset?.label || ''}
              onSelectWell={setSelectedContainerId}
              onTogglePin={handleTogglePin}
              onQuickAddBand={(rf, role) => {
                handleAddReferenceBand(rf, role);
                toast(`Added ${role === 'sm' ? 'SM' : 'Target'} reference band at Rf ${rf.toFixed(2)}.`);
              }}
            />
          </div>

          {/* STAGE 2: Left 54-Well Heatmap | Right Lane Comparator & Densitogram */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))',
              gap: 14,
              alignItems: 'start',
            }}
          >
            <TlcPlateHeatmapGrid
              analysis={analysisA}
              diffMap={diffMap}
              metric={heatmapMetric}
              onMetricChange={setHeatmapMetric}
              selectedContainerId={selectedContainerId}
              pinnedKeys={pinnedKeys}
              onSelectWell={setSelectedContainerId}
              onTogglePin={handleTogglePin}
            />

            <LaneComparatorStage
              selectedSlot={selectedSlot}
              compareSameWellSlot={compareSameWellSlot}
              pinnedSlots={pinnedSlots}
              referenceBands={referenceBands}
              rfTolerance={rfTolerance}
              colorMode={colorMode}
              onPinSlot={handleTogglePin}
              onUnpinKey={(key) =>
                setPinnedRefs((prev) => prev.filter((p) => `${p.datasetId}:${p.containerId}` !== key))
              }
              onClearPins={() => setPinnedRefs([])}
              channelMode={effectiveChannelMode}
              onQuickAddBand={(rf, role) => {
                handleAddReferenceBand(rf, role);
                toast(`Added ${role === 'sm' ? 'SM' : 'Target'} reference band at Rf ${rf.toFixed(2)}.`);
              }}
            />
          </div>

          {/* STAGE 3: PLATE-WIDE Rf CLUSTERS & CONDITION DOSE-RESPONSE TREND */}
          <RfClusterAndTrendStage
            analysisA={analysisA}
            analysisB={analysisB}
            onQuickAddBand={(rf, role) => {
              handleAddReferenceBand(rf, role);
              toast(`Marked Rf ${rf.toFixed(2)} as ${role === 'sm' ? 'Starting Material' : 'Target Product'}.`);
            }}
            onSelectWell={setSelectedContainerId}
          />
        </>
      )}
    </div>
  );
};
