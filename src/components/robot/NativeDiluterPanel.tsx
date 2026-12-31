import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Droplets,
  FileSpreadsheet,
  GitBranch,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Square,
  Trash2,
} from 'lucide-react';
import {
  calculateNativeDilutionPlan,
  containerCapacityMl,
  getStageSolventSources,
  NATIVE_DILUTER_SOLVENTS,
  resolveStageVolumes,
  suggestAutoSplitFactors,
  suggestSolventSplit,
  VOLATILE_DILUTION_SOLVENTS,
  type DilutionContainerKind,
  type DilutionDispenseOrder,
  type DilutionInputMode,
  type NativeDilutionStageConfig,
  type SolventSourceSlot,
} from '../../engine/robotDiluter';
import type {
  RobotCommandResult,
  RobotDeckPlateInfo,
  RobotHardwareState,
  RobotLiveStatus,
  RobotPlatePreset,
} from '../../engine/predictor/backendClient';
import { defaultDeckLayoutForHood } from '../../engine/robotDeckLayout';
import { CheckpointRecoveryBanner } from './CheckpointRecoveryBanner';
import { NumericInput } from './NumericInput';

interface NativeDiluterPanelProps {
  liveStatus: RobotLiveStatus | null;
  hw: RobotHardwareState | null;
  deckLayout?: RobotDeckPlateInfo[];
  defaultSolvent?: string;
  defaultCrudeVolumeUl?: number;
  defaultVialCount?: number;
  simMode: boolean;
  isConnected: boolean;
  cmdBusy: boolean;
  onRunCommand: (command: string, params?: Record<string, any>) => Promise<RobotCommandResult>;
}

const WELL_ROWS = 'ABCDEFGHIJKLMNOP';

function formatWellCode(idx: number, cols: number): string {
  const safeCols = Math.max(1, cols);
  const r = Math.floor(idx / safeCols);
  const c = (idx % safeCols) + 1;
  return `${WELL_ROWS[r] || `R${r + 1}`}${c}`;
}

function parseWellRangeText(raw: string, maxWells: number): number[] {
  const out = new Set<number>();
  const tokens = raw
    .split(/[,\s]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  for (const tok of tokens) {
    if (tok.includes('-')) {
      const [aRaw, bRaw] = tok.split('-');
      const a = Number.parseInt(aRaw, 10);
      const b = Number.parseInt(bRaw, 10);
      if (Number.isFinite(a) && Number.isFinite(b)) {
        const lo = Math.max(0, Math.min(a, b));
        const hi = Math.min(maxWells - 1, Math.max(a, b));
        for (let i = lo; i <= hi; i += 1) out.add(i);
      }
    } else {
      const v = Number.parseInt(tok, 10);
      if (Number.isFinite(v) && v >= 0 && v < maxWells) out.add(v);
    }
  }
  return Array.from(out).sort((a, b) => a - b);
}

function makeStage(partial: Partial<NativeDilutionStageConfig> & { id: string }): NativeDilutionStageConfig {
  const solvent = partial.solvent || 'ethanol';
  return {
    label: partial.label || 'Stage 1',
    inputMode: partial.inputMode || 'factor',
    targetFactor: partial.targetFactor ?? 20,
    finalVolumeUl: partial.finalVolumeUl ?? 1000,
    aliquotUl: partial.aliquotUl ?? 50,
    solventUl: partial.solventUl ?? 950,
    preDiluteSourceUl: partial.preDiluteSourceUl ?? 0,
    srcPlate: partial.srcPlate ?? 0,
    dstPlate: partial.dstPlate ?? 1,
    srcPresetId: partial.srcPresetId || 'default_54',
    dstPresetId: partial.dstPresetId || 'default_54',
    solvent,
    sampleSolvent: partial.sampleSolvent,
    sourceKind: partial.sourceKind || 'jar',
    sourcePlate: partial.sourcePlate ?? 6,
    sourcePos: partial.sourcePos ?? 0,
    sourceFillMl: partial.sourceFillMl ?? 85,
    dispenseOrder: partial.dispenseOrder || 'solvent_first',
    prewet: partial.prewet ?? VOLATILE_DILUTION_SOLVENTS.has(solvent),
    mixAfter: partial.mixAfter ?? true,
    mixCycles: partial.mixCycles ?? 3,
    freshTipPerVial: partial.freshTipPerVial ?? true,
    id: partial.id,
  };
}

export const NativeDiluterPanel: React.FC<NativeDiluterPanelProps> = ({
  liveStatus,
  hw,
  deckLayout,
  defaultSolvent = 'ethanol',
  defaultCrudeVolumeUl = 500,
  defaultVialCount = 54,
  simMode,
  isConnected,
  cmdBusy,
  onRunCommand,
}) => {
  const activeDeck = useMemo(
    () => (deckLayout && deckLayout.length > 0 ? deckLayout : defaultDeckLayoutForHood('right')),
    [deckLayout]
  );
  const jarDeckPlates = useMemo(
    () => activeDeck.filter((p) => p.kind === 'jar' && p.slotCount > 0),
    [activeDeck]
  );
  const bottleDeckPlates = useMemo(
    () => activeDeck.filter((p) => p.kind === 'bottle' && p.slotCount > 0),
    [activeDeck]
  );
  const defaultJarPlate = (jarDeckPlates[0]?.plateId ?? 6) as 3 | 4 | 5 | 6 | 7;
  const defaultBottlePlate = (bottleDeckPlates[0]?.plateId ?? 3) as 3 | 4 | 5 | 6 | 7;

  const initialSolvent = (NATIVE_DILUTER_SOLVENTS as readonly string[]).includes(defaultSolvent)
    ? defaultSolvent
    : 'ethanol';

  const [crudeVolumeUl, setCrudeVolumeUl] = useState<number>(Math.max(50, Math.round(defaultCrudeVolumeUl || 500)));
  const [quickPreDiluteUl, setQuickPreDiluteUl] = useState<number>(0);
  const [quickTargetFactor, setQuickTargetFactor] = useState<number>(20);
  const [quickFinalUl, setQuickFinalUl] = useState<number>(1000);

  const [stages, setStages] = useState<NativeDilutionStageConfig[]>(() => [
    makeStage({
      id: 'stage_1',
      label: 'Stage 1 (Primary Dilution)',
      targetFactor: 20,
      finalVolumeUl: 1000,
      srcPlate: 0,
      dstPlate: 1,
      solvent: initialSolvent,
      sourceKind: jarDeckPlates.length > 0 ? 'jar' : 'bottle',
      sourcePlate: jarDeckPlates.length > 0 ? defaultJarPlate : defaultBottlePlate,
      sourcePos: 0,
      sourceFillMl: jarDeckPlates.length > 0 ? 85 : 35,
    }),
  ]);

  const [selectedWells, setSelectedWells] = useState<number[]>(() => {
    const cnt = Math.max(1, Math.min(54, Math.round(defaultVialCount || 54)));
    return Array.from({ length: cnt }, (_, i) => i);
  });
  const [wellRangeInput, setWellRangeInput] = useState<string>('');
  const [dropTipAtEnd, setDropTipAtEnd] = useState<boolean>(true);
  const [enableExcelLog, setEnableExcelLog] = useState<boolean>(false);
  const [excelLogPath, setExcelLogPath] = useState<string>('');
  const [showAdvancedStageIdx, setShowAdvancedStageIdx] = useState<Record<string, boolean>>({});
  const [launching, setLaunching] = useState<boolean>(false);

  const presets: RobotPlatePreset[] = hw?.platePresets || [];
  const activeJob = hw?.nativeDilution || null;
  const jobRunning = Boolean(activeJob?.active);
  const jobPaused = Boolean(activeJob?.active && activeJob?.state === 'paused');

  // Keep stage solvent container plates aligned when switching between Left (Roboski#1) and Right (Robowski#2) decks
  useEffect(() => {
    if (jobRunning) return;
    const normalizeSlot = (slot: SolventSourceSlot): { slot: SolventSourceSlot; changed: boolean } => {
      const pool = slot.sourceKind === 'jar' ? jarDeckPlates : bottleDeckPlates;
      const match = pool.find((p) => p.plateId === slot.sourcePlate);
      if (match && slot.sourcePos < match.slotCount) return { slot, changed: false };
      if (pool.length > 0) {
        const fallback = pool[0];
        return {
          changed: true,
          slot: {
            ...slot,
            sourcePlate: fallback.plateId as 3 | 4 | 5 | 6 | 7,
            sourcePos: Math.min(slot.sourcePos, Math.max(0, fallback.slotCount - 1)),
          },
        };
      }
      const altPool = slot.sourceKind === 'jar' ? bottleDeckPlates : jarDeckPlates;
      if (altPool.length > 0) {
        const fallback = altPool[0];
        const altKind: DilutionContainerKind = slot.sourceKind === 'jar' ? 'bottle' : 'jar';
        const cap = containerCapacityMl(altKind);
        return {
          changed: true,
          slot: {
            sourceKind: altKind,
            sourcePlate: fallback.plateId as 3 | 4 | 5 | 6 | 7,
            sourcePos: 0,
            sourceFillMl:
              altKind === 'jar'
                ? Math.max(50, Math.min(cap, slot.sourceFillMl || 85))
                : Math.min(cap, slot.sourceFillMl > cap || !slot.sourceFillMl ? 35 : slot.sourceFillMl),
          },
        };
      }
      return { slot, changed: false };
    };

    setStages((prev) => {
      let changed = false;
      const next = prev.map((st) => {
        const primary = normalizeSlot({
          sourceKind: st.sourceKind,
          sourcePlate: st.sourcePlate,
          sourcePos: st.sourcePos,
          sourceFillMl: st.sourceFillMl,
        });
        let extrasChanged = false;
        const nextExtras = st.extraSolventSources?.map((ex) => {
          const norm = normalizeSlot(ex);
          if (norm.changed) extrasChanged = true;
          return norm.slot;
        });
        if (!primary.changed && !extrasChanged) return st;
        changed = true;
        return {
          ...st,
          sourceKind: primary.slot.sourceKind,
          sourcePlate: primary.slot.sourcePlate,
          sourcePos: primary.slot.sourcePos,
          sourceFillMl: primary.slot.sourceFillMl,
          ...(nextExtras ? { extraSolventSources: nextExtras } : {}),
        };
      });
      return changed ? next : prev;
    });
  }, [jarDeckPlates, bottleDeckPlates, jobRunning]);

  // Grid dimensions follow Stage 1's source/dest plate preset (default 6x9 = 54 vials)
  const gridMeta = useMemo(() => {
    const first = stages[0];
    const preset =
      first && first.srcPresetId !== 'default_54'
        ? presets.find((p) => p.id === first.srcPresetId)
        : first && first.dstPresetId !== 'default_54'
        ? presets.find((p) => p.id === first.dstPresetId)
        : undefined;
    const rows = preset ? preset.rows : 6;
    const cols = preset ? preset.cols : 9;
    return { rows, cols, total: rows * cols, name: preset ? preset.name : '54-vial (6×9)' };
  }, [stages, presets]);

  // Clamp selected wells if plate format shrinks
  useEffect(() => {
    setSelectedWells((prev) => {
      const filtered = prev.filter((w) => w < gridMeta.total);
      return filtered.length === prev.length ? prev : filtered.length > 0 ? filtered : [0];
    });
  }, [gridMeta.total]);

  const plan = useMemo(
    () => calculateNativeDilutionPlan(stages, selectedWells.length, crudeVolumeUl),
    [stages, selectedWells.length, crudeVolumeUl]
  );

  const updateStage = (id: string, patch: Partial<NativeDilutionStageConfig>) => {
    setStages((prev) =>
      prev.map((st) => {
        if (st.id !== id) return st;
        const next: NativeDilutionStageConfig = { ...st, ...patch };
        if (patch.solvent && patch.prewet === undefined) {
          next.prewet = VOLATILE_DILUTION_SOLVENTS.has(patch.solvent);
        }
        if (patch.sourceKind === 'bottle') {
          if (!bottleDeckPlates.some((p) => p.plateId === next.sourcePlate)) {
            next.sourcePlate = defaultBottlePlate;
            next.sourcePos = 0;
          }
          const cap = containerCapacityMl('bottle');
          next.sourceFillMl =
            st.sourceKind !== 'bottle' && (next.sourceFillMl > cap || !next.sourceFillMl)
              ? 35
              : Math.min(cap, next.sourceFillMl || 35);
        } else if (patch.sourceKind === 'jar') {
          if (!jarDeckPlates.some((p) => p.plateId === next.sourcePlate)) {
            next.sourcePlate = defaultJarPlate;
            next.sourcePos = 0;
          }
          const cap = containerCapacityMl('jar');
          next.sourceFillMl =
            st.sourceKind !== 'jar'
              ? Math.max(50, Math.min(cap, next.sourceFillMl || 85))
              : Math.min(cap, next.sourceFillMl || 85);
        }
        // Keep factor <-> volume synchronized when switching modes
        if (patch.inputMode && patch.inputMode !== st.inputMode) {
          const stageIdx = prev.findIndex((s) => s.id === st.id);
          const solved = plan.stages[stageIdx] ?? resolveStageVolumes(st, stageIdx === 0 ? crudeVolumeUl : undefined);
          if (patch.inputMode === 'volume') {
            next.aliquotUl = solved.aliquotUl;
            next.solventUl = solved.solventUl;
          } else {
            const fac =
              'stageFactor' in solved && typeof solved.stageFactor === 'number'
                ? solved.stageFactor
                : solved.aliquotUl > 0
                ? solved.finalVialUl / solved.aliquotUl
                : 20;
            next.targetFactor = Number(Math.max(1.1, fac).toFixed(2));
            next.finalVolumeUl = Math.max(100, Math.round(solved.finalVialUl || st.finalVolumeUl || 1000));
          }
        }
        return next;
      })
    );
    if (patch.preDiluteSourceUl !== undefined && stages[0]?.id === id) {
      setQuickPreDiluteUl(Math.max(0, Number(patch.preDiluteSourceUl) || 0));
    }
  };

  const handleQuickPreDiluteChange = (v: number) => {
    const safeVal = Math.max(0, Number(v) || 0);
    setQuickPreDiluteUl(safeVal);
    setStages((prev) =>
      prev.map((st, idx) => (idx === 0 ? { ...st, preDiluteSourceUl: safeVal } : st))
    );
  };

  const handleAutoPlanFactor = (factorOverride?: number) => {
    const target = Math.max(1.1, Number(factorOverride ?? quickTargetFactor) || 20);
    if (factorOverride !== undefined) setQuickTargetFactor(target);
    const finalV = Math.max(100, Math.min(2000, Number(quickFinalUl) || 1000));
    const preDiluteUl = Math.max(0, Number(quickPreDiluteUl) || 0);
    const inSourceFactor = crudeVolumeUl > 0 && preDiluteUl > 0 ? (crudeVolumeUl + preDiluteUl) / crudeVolumeUl : 1;
    const remainingTotalFactor = target / inSourceFactor;
    const baseSolvent = stages[0]?.solvent || initialSolvent;

    if (preDiluteUl > 0 && remainingTotalFactor <= 1.001) {
      setStages([
        makeStage({
          id: `stage_${Date.now()}_0`,
          label: `Stage 1 (${Number(inSourceFactor.toFixed(2))}× in-source)`,
          inputMode: 'factor',
          targetFactor: target,
          finalVolumeUl: finalV,
          preDiluteSourceUl: preDiluteUl,
          srcPlate: 0,
          dstPlate: 1,
          solvent: baseSolvent,
          sourceKind: jarDeckPlates.length > 0 ? 'jar' : 'bottle',
          sourcePlate: jarDeckPlates.length > 0 ? defaultJarPlate : defaultBottlePlate,
          sourcePos: 0,
          sourceFillMl: jarDeckPlates.length > 0 ? 85 : 35,
        }),
      ]);
      return;
    }

    const splits = suggestAutoSplitFactors(remainingTotalFactor, finalV, 15, 2);

    const newStages: NativeDilutionStageConfig[] = splits.map((xferFac, idx) => {
      const srcPlate = (idx === 0 ? 0 : 1) as 0 | 1 | 2;
      const dstPlate = (idx === 0 ? 1 : 2) as 0 | 1 | 2;
      const stagePreDilute = idx === 0 ? preDiluteUl : 0;
      const stageTotalFac = idx === 0 ? Number((inSourceFactor * xferFac).toFixed(2)) : xferFac;
      return makeStage({
        id: `stage_${Date.now()}_${idx}`,
        label: splits.length === 1 ? `Stage 1 (${stageTotalFac}×)` : `Stage ${idx + 1} (${stageTotalFac}×)`,
        inputMode: 'factor',
        targetFactor: stageTotalFac,
        finalVolumeUl: finalV,
        preDiluteSourceUl: stagePreDilute,
        srcPlate,
        dstPlate,
        solvent: baseSolvent,
        sourceKind: jarDeckPlates.length > 0 ? 'jar' : 'bottle',
        sourcePlate: jarDeckPlates.length > 0 ? defaultJarPlate : defaultBottlePlate,
        sourcePos: idx === 0 ? 0 : 1,
        sourceFillMl: jarDeckPlates.length > 0 ? 85 : 35,
      });
    });
    setStages(newStages);
  };

  const addStage = (mode: 'serial' | 'parallel') => {
    if (stages.length >= 4) return;
    const last = stages[stages.length - 1];
    const nextIdx = stages.length + 1;
    const srcPlate = (mode === 'serial' ? last.dstPlate : stages[0].srcPlate) as 0 | 1 | 2;
    const candidatePlates: Array<0 | 1 | 2> = [0, 1, 2];
    const dstPlate =
      candidatePlates.find((p) => p !== srcPlate && p !== last.dstPlate) ??
      candidatePlates.find((p) => p !== srcPlate) ??
      2;

    setStages((prev) => [
      ...prev,
      makeStage({
        id: `stage_${Date.now()}`,
        label: mode === 'serial' ? `Stage ${nextIdx} (Serial)` : `Stage ${nextIdx} (Parallel)`,
        inputMode: last.inputMode,
        targetFactor: 20,
        finalVolumeUl: last.finalVolumeUl,
        aliquotUl: 50,
        solventUl: 950,
        srcPlate,
        dstPlate,
        solvent: last.solvent,
        sourceKind: last.sourceKind,
        sourcePlate: last.sourceKind === 'jar' ? defaultJarPlate : defaultBottlePlate,
        sourcePos: last.sourceKind === 'jar' ? (last.sourcePos === 0 ? 1 : 0) : Math.min(7, last.sourcePos + 1),
        sourceFillMl: last.sourceKind === 'jar' ? 85 : 35,
      }),
    ]);
  };

  const removeStage = (id: string) => {
    setStages((prev) => (prev.length <= 1 ? prev : prev.filter((s) => s.id !== id)));
  };

  const getOccupiedSlots = (excludeStageId?: string): Set<string> => {
    const used = new Set<string>();
    stages.forEach((s) => {
      if (excludeStageId && s.id === excludeStageId) return;
      getStageSolventSources(s).forEach((src) => {
        used.add(`${src.sourcePlate}:${src.sourcePos}`);
      });
    });
    return used;
  };

  const handleAutoSplitSolvent = (stageId: string, maxFillOverride?: number) => {
    const stageIdx = stages.findIndex((s) => s.id === stageId);
    if (stageIdx < 0) return;
    const st = stages[stageIdx];
    const solved = plan.stages[stageIdx];
    const neededMl = Math.max(0.1, solved?.solventNeededMl ?? 0);
    const availablePlates = st.sourceKind === 'jar' ? jarDeckPlates : bottleDeckPlates;
    if (availablePlates.length === 0) return;
    const split = suggestSolventSplit({
      neededMl,
      sourceKind: st.sourceKind,
      availablePlates,
      preferredPlate: st.sourcePlate,
      preferredPos: st.sourcePos,
      maxFillPerContainerMl: maxFillOverride ?? (st.sourceKind === 'jar' ? 90 : 35),
      occupiedSlots: getOccupiedSlots(stageId),
    });
    if (split.length === 0) return;
    const [primary, ...extras] = split;
    updateStage(stageId, {
      sourceKind: primary.sourceKind,
      sourcePlate: primary.sourcePlate,
      sourcePos: primary.sourcePos,
      sourceFillMl: primary.sourceFillMl,
      extraSolventSources: extras.length > 0 ? extras : undefined,
    });
  };

  const handleAddExtraSource = (stageId: string) => {
    const st = stages.find((s) => s.id === stageId);
    if (!st) return;
    const currentExtras = st.extraSolventSources || [];
    if (currentExtras.length >= 5) return;

    const occupied = getOccupiedSlots();
    const pool = st.sourceKind === 'jar' ? jarDeckPlates : bottleDeckPlates;
    let chosenPlate = st.sourcePlate;
    let chosenPos = st.sourcePos;
    let found = false;

    const orderedPlates = [...pool].sort((a, b) =>
      a.plateId === st.sourcePlate ? -1 : b.plateId === st.sourcePlate ? 1 : a.plateId - b.plateId
    );
    for (const pl of orderedPlates) {
      for (let pos = 0; pos < pl.slotCount; pos += 1) {
        if (!occupied.has(`${pl.plateId}:${pos}`)) {
          chosenPlate = pl.plateId as 3 | 4 | 5 | 6 | 7;
          chosenPos = pos;
          found = true;
          break;
        }
      }
      if (found) break;
    }
    if (!found && orderedPlates.length > 0) {
      const pl = orderedPlates[0];
      chosenPlate = pl.plateId as 3 | 4 | 5 | 6 | 7;
      chosenPos = Math.min(pl.slotCount - 1, (st.sourcePos + currentExtras.length + 1) % Math.max(1, pl.slotCount));
    }

    const nextSlot: SolventSourceSlot = {
      sourceKind: st.sourceKind,
      sourcePlate: chosenPlate,
      sourcePos: chosenPos,
      sourceFillMl: st.sourceKind === 'jar' ? 85 : 35,
    };
    updateStage(stageId, {
      extraSolventSources: [...currentExtras, nextSlot],
    });
  };

  const handleUpdateExtraSource = (stageId: string, extraIdx: number, patch: Partial<SolventSourceSlot>) => {
    setStages((prev) =>
      prev.map((st) => {
        if (st.id !== stageId) return st;
        const extras = [...(st.extraSolventSources || [])];
        const cur = extras[extraIdx];
        if (!cur) return st;
        const next: SolventSourceSlot = { ...cur, ...patch };
        if (patch.sourceKind && patch.sourceKind !== cur.sourceKind) {
          const cap = containerCapacityMl(patch.sourceKind);
          next.sourceFillMl =
            patch.sourceKind === 'jar'
              ? Math.max(50, Math.min(cap, next.sourceFillMl || 85))
              : Math.min(cap, next.sourceFillMl > cap || !next.sourceFillMl ? 35 : next.sourceFillMl);
        }
        extras[extraIdx] = next;
        return { ...st, extraSolventSources: extras };
      })
    );
  };

  const handleRemoveExtraSource = (stageId: string, extraIdx: number) => {
    setStages((prev) =>
      prev.map((st) => {
        if (st.id !== stageId) return st;
        const extras = (st.extraSolventSources || []).filter((_, i) => i !== extraIdx);
        return { ...st, extraSolventSources: extras.length > 0 ? extras : undefined };
      })
    );
  };

  const toggleWell = (idx: number) => {
    if (jobRunning) return;
    setSelectedWells((prev) =>
      prev.includes(idx) ? prev.filter((w) => w !== idx) : [...prev, idx].sort((a, b) => a - b)
    );
  };

  const toggleRow = (r: number) => {
    if (jobRunning) return;
    const rowWells = Array.from({ length: gridMeta.cols }, (_, c) => r * gridMeta.cols + c);
    const allSelected = rowWells.every((w) => selectedWells.includes(w));
    setSelectedWells((prev) => {
      const s = new Set(prev);
      rowWells.forEach((w) => (allSelected ? s.delete(w) : s.add(w)));
      return Array.from(s).sort((a, b) => a - b);
    });
  };

  const toggleCol = (c: number) => {
    if (jobRunning) return;
    const colWells = Array.from({ length: gridMeta.rows }, (_, r) => r * gridMeta.cols + c);
    const allSelected = colWells.every((w) => selectedWells.includes(w));
    setSelectedWells((prev) => {
      const s = new Set(prev);
      colWells.forEach((w) => (allSelected ? s.delete(w) : s.add(w)));
      return Array.from(s).sort((a, b) => a - b);
    });
  };

  const buildCommandPayload = (resumeFrom?: { stage_index: number; phase: string; well_offset: number }) => {
    const payloadStages = stages.map((st, idx) => {
      const solved = plan.stages[idx] ?? resolveStageVolumes(st, idx === 0 ? crudeVolumeUl : undefined);
      const stageSources = getStageSolventSources(st);
      return {
        label: st.label || `Stage ${idx + 1}`,
        src_plate: st.srcPlate,
        dst_plate: st.dstPlate,
        src_preset_id: st.srcPresetId || 'default_54',
        dst_preset_id: st.dstPresetId || 'default_54',
        aliquot_ul: solved.aliquotUl,
        solvent_ul: solved.solventUl,
        pre_dilute_source_ul: solved.preDiluteSourceUl,
        solvent: st.solvent,
        sample_solvent: st.sampleSolvent || st.solvent,
        source_kind: st.sourceKind,
        source_plate: st.sourcePlate,
        source_pos: st.sourcePos,
        source_fill_ml: st.sourceFillMl,
        solvent_sources: stageSources.map((src) => ({
          source_kind: src.sourceKind,
          source_plate: src.sourcePlate,
          source_pos: src.sourcePos,
          source_fill_ml: src.sourceFillMl,
        })),
        dispense_order: st.dispenseOrder,
        prewet: st.prewet,
        mix_after: st.mixAfter,
        mix_cycles: st.mixCycles,
        fresh_tip_per_vial: st.freshTipPerVial,
      };
    });

    return {
      crude_volume_ul: crudeVolumeUl,
      wells: selectedWells,
      stages: payloadStages,
      drop_tip_at_end: dropTipAtEnd,
      ...(resumeFrom ? { resume_from: resumeFrom } : {}),
      ...(enableExcelLog && excelLogPath.trim() ? { log_excel_path: excelLogPath.trim() } : {}),
    };
  };

  const handleStart = async (resumePoint?: { stageIndex: number; phase: string; wellOffset: number } | null) => {
    setLaunching(true);
    try {
      const resumeArg = resumePoint
        ? {
            stage_index: resumePoint.stageIndex,
            phase: resumePoint.phase,
            well_offset: resumePoint.wellOffset,
          }
        : undefined;
      await onRunCommand('native_dilute_start', buildCommandPayload(resumeArg));
    } finally {
      setLaunching(false);
    }
  };

  const canRun = (simMode || isConnected) && !cmdBusy && !launching && !jobRunning && selectedWells.length > 0 && plan.ok;
  const needsHomingWarning = (simMode || isConnected) && hw && (!hw.connected || !hw.homed);

  const progressPct = activeJob
    ? Math.min(100, Math.round((activeJob.completedOps / Math.max(1, activeJob.totalOps)) * 100))
    : 0;

  const dilutionCheckpoint = useMemo(
    () => (hw?.recoverableCheckpoints || []).find((cp) => cp.jobType === 'native_dilution') || null,
    [hw?.recoverableCheckpoints]
  );

  return (
    <div className="card" style={{ marginBottom: '16px', padding: '18px' }}>
      <CheckpointRecoveryBanner
        checkpoint={dilutionCheckpoint}
        disabled={cmdBusy || launching || jobRunning}
        isHomed={Boolean(hw?.connected && hw?.homed)}
        onResume={async () => {
          await onRunCommand('resume_checkpoint', { job_type: 'native_dilution' });
        }}
        onDiscard={async () => {
          await onRunCommand('discard_checkpoint', { job_type: 'native_dilution' });
        }}
      />
      {/* Header Row */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          gap: '12px',
          flexWrap: 'wrap',
          paddingBottom: '14px',
          borderBottom: '1px solid var(--line)',
          marginBottom: '16px',
        }}
      >
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Droplets size={17} style={{ color: 'var(--acc)' }} />
            <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 700, letterSpacing: '-0.01em' }}>
              Native Multi-Stage Diluter
            </h3>
          </div>
          <p style={{ margin: '4px 0 0', fontSize: '12.5px', color: 'var(--fg2)', maxWidth: '70ch' }}>
            Run 1 to 4 serial or parallel dilutions directly through your Zeus pipetter—no Excel sheet required.
            Enter a target dilution factor or exact µL, track live jar and vial heights automatically, and pause or resume at any well.
          </p>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', fontSize: '12px', color: 'var(--mut)' }}>
          <span className="mono" style={{ fontVariantNumeric: 'tabular-nums' }}>
            {stages.length} stage{stages.length === 1 ? '' : 's'}
          </span>
          <span aria-hidden="true">·</span>
          <span className="mono" style={{ fontVariantNumeric: 'tabular-nums' }}>
            {selectedWells.length} well{selectedWells.length === 1 ? '' : 's'}
          </span>
          <span aria-hidden="true">·</span>
          <span className="mono" style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--acc)', fontWeight: 700 }}>
            {plan.overallCumulativeFactor.toLocaleString()}× final
          </span>
        </div>
      </div>

      {/* Quick Target-Factor Auto-Planner Bar */}
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-end',
          justifyContent: 'space-between',
          gap: '12px',
          flexWrap: 'wrap',
          padding: '12px 14px',
          borderRadius: '8px',
          background: 'var(--soft)',
          border: '1px solid var(--line)',
          marginBottom: '16px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'flex-end', gap: '12px', flexWrap: 'wrap' }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '11.5px', color: 'var(--fg2)' }}>
            <span>Crude volume in source (µL)</span>
            <NumericInput
              min={10}
              max={2000}
              step={25}
              integer={false}
              value={crudeVolumeUl}
              disabled={jobRunning}
              onChange={(v) => setCrudeVolumeUl(v)}
              className="mono"
              style={{
                width: '108px',
                padding: '6px 8px',
                borderRadius: '6px',
                border: '1px solid var(--line)',
                background: 'var(--panel)',
                color: 'var(--fg)',
                fontSize: '12.5px',
              }}
            />
          </label>

          <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '11.5px', color: 'var(--fg2)' }}>
            <span>
              Dilute in source (µL)
              {quickPreDiluteUl > 0 && crudeVolumeUl > 0 && (
                <strong className="mono" style={{ marginLeft: '5px', color: 'var(--acc)' }}>
                  {Number(((crudeVolumeUl + quickPreDiluteUl) / crudeVolumeUl).toFixed(2))}×
                </strong>
              )}
            </span>
            <NumericInput
              min={0}
              max={Math.max(0, 2000 - crudeVolumeUl)}
              step={50}
              integer={false}
              value={quickPreDiluteUl}
              disabled={jobRunning}
              onChange={handleQuickPreDiluteChange}
              className="mono"
              style={{
                width: '116px',
                padding: '6px 8px',
                borderRadius: '6px',
                border: `1px solid ${quickPreDiluteUl > 0 ? 'var(--acc)' : 'var(--line)'}`,
                background: 'var(--panel)',
                color: 'var(--fg)',
                fontSize: '12.5px',
              }}
            />
          </label>

          <div style={{ height: '32px', width: '1px', background: 'var(--line)' }} />

          <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '11.5px', color: 'var(--fg2)' }}>
            <span>Quick target factor (×)</span>
            <NumericInput
              min={1.1}
              max={5000}
              step={5}
              integer={false}
              value={quickTargetFactor}
              disabled={jobRunning}
              onChange={(v) => setQuickTargetFactor(v)}
              className="mono"
              style={{
                width: '104px',
                padding: '6px 8px',
                borderRadius: '6px',
                border: '1px solid var(--line)',
                background: 'var(--panel)',
                color: 'var(--fg)',
                fontSize: '12.5px',
              }}
            />
          </label>

          <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '11.5px', color: 'var(--fg2)' }}>
            <span>Final vial vol (µL)</span>
            <NumericInput
              min={100}
              max={2000}
              step={50}
              integer={false}
              value={quickFinalUl}
              disabled={jobRunning}
              onChange={(v) => setQuickFinalUl(v)}
              className="mono"
              style={{
                width: '100px',
                padding: '6px 8px',
                borderRadius: '6px',
                border: '1px solid var(--line)',
                background: 'var(--panel)',
                color: 'var(--fg)',
                fontSize: '12.5px',
              }}
            />
          </label>

          <button
            type="button"
            className="btn sm"
            disabled={jobRunning}
            onClick={() => handleAutoPlanFactor()}
            style={{
              background: 'var(--acc)',
              color: '#fff',
              borderColor: 'var(--acc)',
              fontWeight: 600,
              whiteSpace: 'nowrap',
            }}
          >
            Auto-Plan Stages
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
          <span style={{ fontSize: '11.5px', color: 'var(--mut)' }}>Presets:</span>
          {[10, 20, 50, 100, 200, 500, 1000].map((fac) => (
            <button
              key={fac}
              type="button"
              className="btn sm"
              disabled={jobRunning}
              onClick={() => handleAutoPlanFactor(fac)}
              style={{
                padding: '4px 8px',
                fontSize: '11.5px',
                fontVariantNumeric: 'tabular-nums',
                whiteSpace: 'nowrap',
              }}
            >
              {fac}×
            </button>
          ))}
        </div>
      </div>

      {/* Main Asymmetric Split: Left = Multi-Stage Builder, Right = Well Selector / Live Progress Map */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))',
          gap: '16px',
          alignItems: 'start',
        }}
      >
        {/* LEFT COLUMN: Stage Cards */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          {stages.map((st, idx) => {
            const solved = plan.stages[idx];
            const advOpen = Boolean(showAdvancedStageIdx[st.id]);
            const srcPresetsForPlate = presets.filter((p) => p.plateSlot === st.srcPlate);
            const dstPresetsForPlate = presets.filter((p) => p.plateSlot === st.dstPlate);
            const containerSlotMax = st.sourceKind === 'jar' ? 1 : 7;

            return (
              <div
                key={st.id}
                style={{
                  border: '1px solid var(--line)',
                  borderRadius: '8px',
                  background: 'var(--panel)',
                  padding: '14px',
                }}
              >
                {/* Stage Header */}
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '10px',
                    flexWrap: 'wrap',
                    marginBottom: '12px',
                    paddingBottom: '8px',
                    borderBottom: '1px solid var(--line2)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <span className="mono" style={{ fontSize: '12px', fontWeight: 700, color: 'var(--acc)' }}>
                      0{idx + 1}.
                    </span>
                    <input
                      type="text"
                      value={st.label}
                      disabled={jobRunning}
                      onChange={(e) => updateStage(st.id, { label: e.target.value })}
                      style={{
                        fontSize: '13.5px',
                        fontWeight: 700,
                        border: 'none',
                        background: 'transparent',
                        color: 'var(--fg)',
                        padding: '2px 4px',
                        width: '190px',
                      }}
                    />
                    <span className="mono" style={{ fontSize: '12px', color: 'var(--fg2)', fontVariantNumeric: 'tabular-nums' }}>
                      plate{st.srcPlate} → plate{st.dstPlate} · {solved?.stageFactor ?? 1}×
                      {stages.length > 1 && solved ? ` (${solved.cumulativeFactor}× cum.)` : ''}
                    </span>
                  </div>

                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                    {/* Input Mode Segmented Control */}
                    <div
                      role="group"
                      aria-label={`Stage ${idx + 1} input mode`}
                      style={{
                        display: 'inline-flex',
                        padding: '2px',
                        borderRadius: '6px',
                        background: 'var(--soft)',
                        border: '1px solid var(--line)',
                      }}
                    >
                      {(
                        [
                          { key: 'factor', text: 'By Factor (×)' },
                          { key: 'volume', text: 'By Volume (µL)' },
                        ] as Array<{ key: DilutionInputMode; text: string }>
                      ).map((m) => (
                        <button
                          key={m.key}
                          type="button"
                          disabled={jobRunning}
                          onClick={() => updateStage(st.id, { inputMode: m.key })}
                          style={{
                            padding: '4px 8px',
                            borderRadius: '4px',
                            border: 'none',
                            fontSize: '11.5px',
                            fontWeight: st.inputMode === m.key ? 700 : 500,
                            background: st.inputMode === m.key ? 'var(--panel)' : 'transparent',
                            color: st.inputMode === m.key ? 'var(--fg)' : 'var(--mut)',
                            cursor: jobRunning ? 'not-allowed' : 'pointer',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {m.text}
                        </button>
                      ))}
                    </div>

                    {stages.length > 1 && (
                      <button
                        type="button"
                        className="btn sm"
                        disabled={jobRunning}
                        onClick={() => removeStage(st.id)}
                        title="Remove this dilution stage"
                        style={{ padding: '5px 7px', color: 'var(--bad)' }}
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>
                </div>

                {/* Row 1: In-Source Pre-Dilution (First-Line) + Remaining Factor/Volume + Realized Recipe Readout */}
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))',
                    gap: '10px',
                    marginBottom: '12px',
                  }}
                >
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '11.5px', color: 'var(--fg2)' }}>
                    <span>
                      Dilute in plate{st.srcPlate} (µL)
                      {solved && solved.sourcePreDiluteFactor > 1 && (
                        <strong className="mono" style={{ marginLeft: '4px', color: 'var(--acc)' }}>
                          {solved.sourcePreDiluteFactor}×
                        </strong>
                      )}
                    </span>
                    <NumericInput
                      min={0}
                      max={1900}
                      step={50}
                      integer={false}
                      value={st.preDiluteSourceUl}
                      disabled={jobRunning}
                      onChange={(v) => updateStage(st.id, { preDiluteSourceUl: v })}
                      className="mono"
                      style={{
                        padding: '6px 8px',
                        borderRadius: '6px',
                        border: `1px solid ${st.preDiluteSourceUl > 0 ? 'var(--acc)' : 'var(--line)'}`,
                        background: 'var(--soft)',
                        color: 'var(--fg)',
                        fontSize: '13px',
                        fontWeight: 600,
                      }}
                    />
                  </label>

                  {st.inputMode === 'factor' ? (
                    <>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '11.5px', color: 'var(--fg2)' }}>
                        <span>Total stage factor (×)</span>
                        <NumericInput
                          min={1.05}
                          max={200}
                          step={1}
                          integer={false}
                          value={st.targetFactor}
                          disabled={jobRunning}
                          onChange={(v) => updateStage(st.id, { targetFactor: v })}
                          className="mono"
                          style={{
                            padding: '6px 8px',
                            borderRadius: '6px',
                            border: '1px solid var(--line)',
                            background: 'var(--soft)',
                            color: 'var(--fg)',
                            fontSize: '13px',
                            fontWeight: 600,
                          }}
                        />
                      </label>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '11.5px', color: 'var(--fg2)' }}>
                        <span>Final vial volume (µL)</span>
                        <NumericInput
                          min={50}
                          max={2000}
                          step={50}
                          integer={false}
                          value={st.finalVolumeUl}
                          disabled={jobRunning}
                          onChange={(v) => updateStage(st.id, { finalVolumeUl: v })}
                          className="mono"
                          style={{
                            padding: '6px 8px',
                            borderRadius: '6px',
                            border: '1px solid var(--line)',
                            background: 'var(--soft)',
                            color: 'var(--fg)',
                            fontSize: '13px',
                            fontWeight: 600,
                          }}
                        />
                      </label>
                    </>
                  ) : (
                    <>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '11.5px', color: 'var(--fg2)' }}>
                        <span>Sample aliquot (µL)</span>
                        <NumericInput
                          min={st.preDiluteSourceUl > 0 ? 0 : 1}
                          max={1900}
                          step={5}
                          integer={false}
                          value={st.aliquotUl}
                          disabled={jobRunning}
                          onChange={(v) => updateStage(st.id, { aliquotUl: v })}
                          className="mono"
                          style={{
                            padding: '6px 8px',
                            borderRadius: '6px',
                            border: '1px solid var(--line)',
                            background: 'var(--soft)',
                            color: 'var(--fg)',
                            fontSize: '13px',
                            fontWeight: 600,
                          }}
                        />
                      </label>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '11.5px', color: 'var(--fg2)' }}>
                        <span>Diluting solvent (µL)</span>
                        <NumericInput
                          min={0}
                          max={1950}
                          step={25}
                          integer={false}
                          value={st.solventUl}
                          disabled={jobRunning}
                          onChange={(v) => updateStage(st.id, { solventUl: v })}
                          className="mono"
                          style={{
                            padding: '6px 8px',
                            borderRadius: '6px',
                            border: '1px solid var(--line)',
                            background: 'var(--soft)',
                            color: 'var(--fg)',
                            fontSize: '13px',
                            fontWeight: 600,
                          }}
                        />
                      </label>
                    </>
                  )}

                  {/* Computed Pipetting Recipe Readout */}
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent: 'center',
                      padding: '6px 10px',
                      borderRadius: '6px',
                      background: 'var(--soft)',
                      border: '1px solid var(--line2)',
                      fontSize: '11.5px',
                    }}
                  >
                    <span style={{ color: 'var(--mut)', marginBottom: '2px' }}>
                      {solved && solved.preDiluteSourceUl > 0
                        ? solved.aliquotUl === 0
                          ? `In-source only (plate${st.srcPlate})`
                          : `In-source + remaining transfer`
                        : 'Pipetted per vial'}
                    </span>
                    <span className="mono" style={{ fontWeight: 700, color: 'var(--fg)', fontVariantNumeric: 'tabular-nums' }}>
                      {solved && solved.preDiluteSourceUl > 0
                        ? solved.aliquotUl === 0
                          ? `+${solved.preDiluteSourceUl} µL in plate${st.srcPlate}`
                          : `+${solved.preDiluteSourceUl} src → ${solved.aliquotUl} + ${solved.solventUl} = ${solved.finalVialUl} µL`
                        : `${solved?.aliquotUl ?? 0} µL + ${solved?.solventUl ?? 0} µL = ${solved?.finalVialUl ?? 0} µL`}
                    </span>
                    <span className="mono" style={{ fontSize: '11px', color: 'var(--fg2)', fontVariantNumeric: 'tabular-nums' }}>
                      Realized {solved?.stageFactor ?? 1}×
                      {solved && solved.sourcePreDiluteFactor > 1 && solved.aliquotUl > 0
                        ? ` (${solved.sourcePreDiluteFactor}× src × ${solved.transferStageFactor}× xfer)`
                        : ''}
                      {' · '}
                      {solved?.sampleTip || '—'} sample / {solved?.solventTip || solved?.preDiluteTip || '—'} solv
                    </span>
                  </div>
                </div>

                {/* Row 2: Plate Routing + Solvent Container */}
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(115px, 1fr))',
                    gap: '8px',
                    marginBottom: '10px',
                  }}
                >
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px', color: 'var(--fg2)' }}>
                    <span>Source plate</span>
                    <select
                      value={st.srcPlate}
                      disabled={jobRunning}
                      onChange={(e) => updateStage(st.id, { srcPlate: Number(e.target.value) as 0 | 1 | 2, srcPresetId: 'default_54' })}
                      style={{
                        padding: '6px 8px',
                        borderRadius: '6px',
                        border: '1px solid var(--line)',
                        background: 'var(--panel)',
                        color: 'var(--fg)',
                        fontSize: '12px',
                      }}
                    >
                      <option value={0}>plate0 (A)</option>
                      <option value={1}>plate1 (B)</option>
                      <option value={2}>plate2 (C)</option>
                    </select>
                  </label>

                  <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px', color: 'var(--fg2)' }}>
                    <span>Dest plate</span>
                    <select
                      value={st.dstPlate}
                      disabled={jobRunning}
                      onChange={(e) => updateStage(st.id, { dstPlate: Number(e.target.value) as 0 | 1 | 2, dstPresetId: 'default_54' })}
                      style={{
                        padding: '6px 8px',
                        borderRadius: '6px',
                        border: '1px solid var(--line)',
                        background: 'var(--panel)',
                        color: 'var(--fg)',
                        fontSize: '12px',
                      }}
                    >
                      <option value={0}>plate0 (A)</option>
                      <option value={1}>plate1 (B)</option>
                      <option value={2}>plate2 (C)</option>
                    </select>
                  </label>

                  <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px', color: 'var(--fg2)' }}>
                    <span>Diluting solvent</span>
                    <select
                      value={st.solvent}
                      disabled={jobRunning}
                      onChange={(e) => updateStage(st.id, { solvent: e.target.value })}
                      style={{
                        padding: '6px 8px',
                        borderRadius: '6px',
                        border: '1px solid var(--line)',
                        background: 'var(--panel)',
                        color: 'var(--fg)',
                        fontSize: '12px',
                      }}
                    >
                      {NATIVE_DILUTER_SOLVENTS.map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px', color: 'var(--fg2)' }}>
                    <span>Container</span>
                    <select
                      value={`${st.sourceKind}:${st.sourcePlate}:${st.sourcePos}`}
                      disabled={jobRunning}
                      onChange={(e) => {
                        const [kind, pl, pos] = e.target.value.split(':');
                        updateStage(st.id, {
                          sourceKind: kind as DilutionContainerKind,
                          sourcePlate: Number(pl) as 3 | 4 | 5 | 6 | 7,
                          sourcePos: Number(pos),
                        });
                      }}
                      style={{
                        padding: '6px 8px',
                        borderRadius: '6px',
                        border: '1px solid var(--line)',
                        background: 'var(--panel)',
                        color: 'var(--fg)',
                        fontSize: '12px',
                      }}
                    >
                      {jarDeckPlates.length > 0 && (
                        <optgroup label={`100 mL Jars (${jarDeckPlates.map((p) => `plate${p.plateId}`).join(' / ')})`}>
                          {jarDeckPlates.flatMap((pl) =>
                            Array.from({ length: pl.slotCount }, (_, pos) => (
                              <option key={`j-${pl.plateId}-${pos}`} value={`jar:${pl.plateId}:${pos}`}>
                                Jar plate{pl.plateId} · pos {pos}
                              </option>
                            ))
                          )}
                        </optgroup>
                      )}
                      {bottleDeckPlates.length > 0 && (
                        <optgroup label={`20 / 40 mL Bottles (${bottleDeckPlates.map((p) => `plate${p.plateId}`).join(' / ')})`}>
                          {bottleDeckPlates.flatMap((pl) =>
                            Array.from({ length: pl.slotCount }, (_, pos) => (
                              <option key={`b-${pl.plateId}-${pos}`} value={`bottle:${pl.plateId}:${pos}`}>
                                Bottle plate{pl.plateId} · pos {pos}
                              </option>
                            ))
                          )}
                        </optgroup>
                      )}
                    </select>
                  </label>

                  <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px', color: 'var(--fg2)' }}>
                    <span>Filled (mL)</span>
                    <NumericInput
                      min={1}
                      max={containerCapacityMl(st.sourceKind)}
                      step={st.sourceKind === 'jar' ? 5 : 1}
                      integer={false}
                      value={st.sourceFillMl}
                      disabled={jobRunning}
                      onChange={(v) => updateStage(st.id, { sourceFillMl: v })}
                      className="mono"
                      style={{
                        padding: '6px 8px',
                        borderRadius: '6px',
                        border: '1px solid var(--line)',
                        background: 'var(--panel)',
                        color: 'var(--fg)',
                        fontSize: '12px',
                      }}
                    />
                  </label>
                </div>

                {/* Extra Backup Solvent Containers (when splitting > 35 mL across multiple 40 mL bottles or jars) */}
                {st.extraSolventSources && st.extraSolventSources.length > 0 && (
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '6px',
                      marginBottom: '10px',
                      padding: '8px 10px',
                      borderRadius: '6px',
                      background: 'var(--soft)',
                      border: '1px solid var(--line2)',
                    }}
                  >
                    {st.extraSolventSources.map((extra, extraIdx) => {
                      const alloc = solved?.solventAllocations[extraIdx + 1]?.allocatedMl ?? 0;
                      return (
                        <div
                          key={`${st.id}-extra-${extraIdx}`}
                          style={{
                            display: 'grid',
                            gridTemplateColumns: 'auto 1fr 96px auto',
                            gap: '8px',
                            alignItems: 'center',
                          }}
                        >
                          <span
                            className="mono"
                            style={{
                              fontSize: '11px',
                              fontWeight: 600,
                              color: 'var(--fg2)',
                              whiteSpace: 'nowrap',
                              fontVariantNumeric: 'tabular-nums',
                            }}
                          >
                            #{extraIdx + 2} ({alloc.toFixed(1)} mL)
                          </span>
                          <select
                            value={`${extra.sourceKind}:${extra.sourcePlate}:${extra.sourcePos}`}
                            disabled={jobRunning}
                            onChange={(e) => {
                              const [kind, pl, pos] = e.target.value.split(':');
                              handleUpdateExtraSource(st.id, extraIdx, {
                                sourceKind: kind as DilutionContainerKind,
                                sourcePlate: Number(pl) as 3 | 4 | 5 | 6 | 7,
                                sourcePos: Number(pos),
                              });
                            }}
                            style={{
                              padding: '5px 8px',
                              borderRadius: '6px',
                              border: '1px solid var(--line)',
                              background: 'var(--panel)',
                              color: 'var(--fg)',
                              fontSize: '12px',
                            }}
                          >
                            {jarDeckPlates.length > 0 && (
                              <optgroup label={`100 mL Jars (${jarDeckPlates.map((p) => `plate${p.plateId}`).join(' / ')})`}>
                                {jarDeckPlates.flatMap((pl) =>
                                  Array.from({ length: pl.slotCount }, (_, pos) => (
                                    <option key={`ej-${pl.plateId}-${pos}`} value={`jar:${pl.plateId}:${pos}`}>
                                      Jar plate{pl.plateId} · pos {pos}
                                    </option>
                                  ))
                                )}
                              </optgroup>
                            )}
                            {bottleDeckPlates.length > 0 && (
                              <optgroup label={`20 / 40 mL Bottles (${bottleDeckPlates.map((p) => `plate${p.plateId}`).join(' / ')})`}>
                                {bottleDeckPlates.flatMap((pl) =>
                                  Array.from({ length: pl.slotCount }, (_, pos) => (
                                    <option key={`eb-${pl.plateId}-${pos}`} value={`bottle:${pl.plateId}:${pos}`}>
                                      Bottle plate{pl.plateId} · pos {pos}
                                    </option>
                                  ))
                                )}
                              </optgroup>
                            )}
                          </select>
                          <NumericInput
                            min={1}
                            max={containerCapacityMl(extra.sourceKind)}
                            step={extra.sourceKind === 'jar' ? 5 : 1}
                            integer={false}
                            value={extra.sourceFillMl}
                            disabled={jobRunning}
                            onChange={(v) => handleUpdateExtraSource(st.id, extraIdx, { sourceFillMl: v })}
                            className="mono"
                            style={{
                              padding: '5px 8px',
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
                            disabled={jobRunning}
                            onClick={() => handleRemoveExtraSource(st.id, extraIdx)}
                            title="Remove backup solvent container"
                            style={{ padding: '5px 7px', color: 'var(--bad)' }}
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Solvent Split Helper Bar */}
                {solved && solved.solventNeededMl > 0 && (() => {
                  const defaultMaxFill = st.sourceKind === 'jar' ? 90 : 35;
                  const availablePlates = st.sourceKind === 'jar' ? jarDeckPlates : bottleDeckPlates;
                  const recommended = availablePlates.length > 0
                    ? suggestSolventSplit({
                        neededMl: solved.solventNeededMl,
                        sourceKind: st.sourceKind,
                        availablePlates,
                        preferredPlate: st.sourcePlate,
                        preferredPos: st.sourcePos,
                        maxFillPerContainerMl: defaultMaxFill,
                        occupiedSlots: getOccupiedSlots(st.id),
                      })
                    : [];
                  const totalSources = 1 + (st.extraSolventSources?.length || 0);
                  const stageSourceKeys = new Set(
                    getStageSolventSources(st).map((s) => `${s.sourceKind}:${s.sourcePlate}:${s.sourcePos}`)
                  );
                  const hasContainerIssue = plan.containers.some(
                    (c) => stageSourceKeys.has(`${c.sourceKind}:${c.sourcePlate}:${c.sourcePos}`) && !c.ok
                  );
                  const needsMultiContainer = recommended.length > 1;
                  const showHighlight = hasContainerIssue || (needsMultiContainer && totalSources < recommended.length);

                  return (
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '8px',
                        flexWrap: 'wrap',
                        marginBottom: '10px',
                        padding: '6px 9px',
                        borderRadius: '6px',
                        background: showHighlight ? 'rgba(217, 119, 6, 0.08)' : 'var(--soft)',
                        border: `1px solid ${showHighlight ? 'var(--warn, #d97706)' : 'var(--line2)'}`,
                        fontSize: '11.5px',
                      }}
                    >
                      <span className="mono" style={{ color: 'var(--fg2)', fontVariantNumeric: 'tabular-nums' }}>
                        Solvent needed: <strong>{solved.solventNeededMl} mL</strong>
                        {totalSources > 1
                          ? ` across ${totalSources} containers`
                          : st.sourceKind === 'bottle'
                          ? ` (40 mL max · 2.0 mL dead)`
                          : ` (100 mL max · 7.4 mL dead)`}
                      </span>

                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                        {needsMultiContainer && (
                          <button
                            type="button"
                            className="btn sm"
                            disabled={jobRunning}
                            onClick={() => handleAutoSplitSolvent(st.id, defaultMaxFill)}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '4px',
                              padding: '3px 8px',
                              fontSize: '11px',
                              fontWeight: 600,
                              borderColor: showHighlight ? 'var(--acc)' : 'var(--line)',
                              color: showHighlight ? 'var(--acc)' : 'var(--fg)',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            <GitBranch size={11} />
                            <span>
                              Auto-split ({recommended.length} × ≤{defaultMaxFill} mL {st.sourceKind === 'jar' ? 'jars' : 'bottles'})
                            </span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn sm"
                          disabled={jobRunning || (st.extraSolventSources?.length || 0) >= 5}
                          onClick={() => handleAddExtraSource(st.id)}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '4px',
                            padding: '3px 8px',
                            fontSize: '11px',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          <Plus size={11} />
                          <span>Add backup {st.sourceKind === 'jar' ? 'jar' : 'bottle'}</span>
                        </button>
                      </div>
                    </div>
                  );
                })()}

                {/* Row 3: Dispense Technique + Advanced Toggle */}
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '10px',
                    flexWrap: 'wrap',
                    fontSize: '12px',
                    color: 'var(--fg2)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={st.prewet}
                        disabled={jobRunning}
                        onChange={(e) => updateStage(st.id, { prewet: e.target.checked })}
                      />
                      <span>Pre-wet tip</span>
                    </label>

                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={st.mixAfter}
                        disabled={jobRunning}
                        onChange={(e) => updateStage(st.id, { mixAfter: e.target.checked })}
                      />
                      <span>Mix ({st.mixCycles}×)</span>
                    </label>

                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={st.freshTipPerVial}
                        disabled={jobRunning}
                        onChange={(e) => updateStage(st.id, { freshTipPerVial: e.target.checked })}
                      />
                      <span>Fresh tip / vial</span>
                    </label>
                  </div>

                  <button
                    type="button"
                    onClick={() =>
                      setShowAdvancedStageIdx((prev) => ({ ...prev, [st.id]: !prev[st.id] }))
                    }
                    style={{
                      background: 'none',
                      border: 'none',
                      color: 'var(--acc)',
                      fontSize: '11.5px',
                      fontWeight: 600,
                      cursor: 'pointer',
                      padding: 0,
                    }}
                  >
                    {advOpen ? 'Hide options' : 'More options (order / mix / custom plate)'}
                  </button>
                </div>

                {advOpen && (
                  <div
                    style={{
                      marginTop: '10px',
                      paddingTop: '10px',
                      borderTop: '1px solid var(--line2)',
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))',
                      gap: '8px',
                    }}
                  >
                    <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px', color: 'var(--fg2)' }}>
                      <span>Dispense order</span>
                      <select
                        value={st.dispenseOrder}
                        disabled={jobRunning}
                        onChange={(e) => updateStage(st.id, { dispenseOrder: e.target.value as DilutionDispenseOrder })}
                        style={{
                          padding: '5px 7px',
                          borderRadius: '6px',
                          border: '1px solid var(--line)',
                          background: 'var(--panel)',
                          color: 'var(--fg)',
                          fontSize: '12px',
                        }}
                      >
                        <option value="solvent_first">Solvent first → Sample (recommended)</option>
                        <option value="sample_first">Sample first → Solvent</option>
                      </select>
                    </label>

                    <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px', color: 'var(--fg2)' }}>
                      <span>Mix cycles (0–8)</span>
                      <NumericInput
                        min={0}
                        max={8}
                        value={st.mixCycles}
                        disabled={jobRunning || !st.mixAfter}
                        onChange={(v) => updateStage(st.id, { mixCycles: v })}
                        className="mono"
                        style={{
                          padding: '5px 7px',
                          borderRadius: '6px',
                          border: '1px solid var(--line)',
                          background: 'var(--panel)',
                          color: 'var(--fg)',
                          fontSize: '12px',
                        }}
                      />
                    </label>

                    {srcPresetsForPlate.length > 0 && (
                      <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px', color: 'var(--fg2)' }}>
                        <span>Source plate format</span>
                        <select
                          value={st.srcPresetId}
                          disabled={jobRunning}
                          onChange={(e) => updateStage(st.id, { srcPresetId: e.target.value })}
                          style={{
                            padding: '5px 7px',
                            borderRadius: '6px',
                            border: '1px solid var(--line)',
                            background: 'var(--panel)',
                            color: 'var(--fg)',
                            fontSize: '12px',
                          }}
                        >
                          <option value="default_54">Default 54-vial (6×9)</option>
                          {srcPresetsForPlate.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name} ({p.rows}×{p.cols})
                            </option>
                          ))}
                        </select>
                      </label>
                    )}

                    {dstPresetsForPlate.length > 0 && (
                      <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px', color: 'var(--fg2)' }}>
                        <span>Dest plate format</span>
                        <select
                          value={st.dstPresetId}
                          disabled={jobRunning}
                          onChange={(e) => updateStage(st.id, { dstPresetId: e.target.value })}
                          style={{
                            padding: '5px 7px',
                            borderRadius: '6px',
                            border: '1px solid var(--line)',
                            background: 'var(--panel)',
                            color: 'var(--fg)',
                            fontSize: '12px',
                          }}
                        >
                          <option value="default_54">Default 54-vial (6×9)</option>
                          {dstPresetsForPlate.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name} ({p.rows}×{p.cols})
                            </option>
                          ))}
                        </select>
                      </label>
                    )}

                    <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px', color: 'var(--fg2)' }}>
                      <span>Container slot (0–{containerSlotMax})</span>
                      <NumericInput
                        min={0}
                        max={containerSlotMax}
                        value={st.sourcePos}
                        disabled={jobRunning}
                        onChange={(v) => updateStage(st.id, { sourcePos: v })}
                        className="mono"
                        style={{
                          padding: '5px 7px',
                          borderRadius: '6px',
                          border: '1px solid var(--line)',
                          background: 'var(--panel)',
                          color: 'var(--fg)',
                          fontSize: '12px',
                        }}
                      />
                    </label>
                  </div>
                )}

                {solved && solved.warnings.length > 0 && (
                  <div style={{ marginTop: '8px', fontSize: '11.5px', color: 'var(--bad)' }}>
                    {solved.warnings.map((w, wi) => (
                      <div key={wi} style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
                        <AlertTriangle size={12} />
                        <span>{w}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}

          {/* Add Serial / Parallel Stage Controls */}
          {stages.length < 4 && (
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn sm"
                disabled={jobRunning}
                onClick={() => addStage('serial')}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', whiteSpace: 'nowrap' }}
              >
                <Plus size={13} />
                <span>Add Serial Stage (Chain Next Plate)</span>
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={jobRunning}
                onClick={() => addStage('parallel')}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', whiteSpace: 'nowrap' }}
              >
                <GitBranch size={13} />
                <span>Add Parallel Dilution (Same Source)</span>
              </button>
            </div>
          )}
        </div>

        {/* RIGHT COLUMN: Well Selector + Live Stage Progress Map */}
        <div
          style={{
            border: '1px solid var(--line)',
            borderRadius: '8px',
            background: 'var(--panel)',
            padding: '14px',
          }}
        >
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '8px',
              flexWrap: 'wrap',
              marginBottom: '10px',
            }}
          >
            <div>
              <div style={{ fontSize: '13.5px', fontWeight: 700 }}>
                {jobRunning ? 'Live Dilution Progress Map' : `Select Wells (${gridMeta.name})`}
              </div>
              <div style={{ fontSize: '11.5px', color: 'var(--mut)' }}>
                {jobRunning && activeJob
                  ? `Stage ${activeJob.currentStageIndex + 1}/${activeJob.totalStages} · ${activeJob.currentPhase || 'running'} · ${progressPct}%`
                  : 'Click individual wells or row/column headers to dilute all, a range, or specific vials.'}
              </div>
            </div>

            {!jobRunning && (
              <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => setSelectedWells(Array.from({ length: gridMeta.total }, (_, i) => i))}
                >
                  All ({gridMeta.total})
                </button>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => setSelectedWells(Array.from({ length: Math.ceil(gridMeta.total / 2) }, (_, i) => i))}
                >
                  First Half
                </button>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => setSelectedWells([])}
                >
                  Clear
                </button>
              </div>
            )}
          </div>

          {/* Interactive Plate Grid (doubles as live status heatmap while running) */}
          <div style={{ overflowX: 'auto', marginBottom: '10px' }}>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: `24px repeat(${gridMeta.cols}, minmax(26px, 1fr))`,
                gap: '3px',
                alignItems: 'center',
              }}
            >
              <div />
              {Array.from({ length: gridMeta.cols }, (_, c) => (
                <button
                  key={`col-${c}`}
                  type="button"
                  disabled={jobRunning}
                  onClick={() => toggleCol(c)}
                  title={`Toggle column ${c + 1}`}
                  className="mono"
                  style={{
                    border: 'none',
                    background: 'transparent',
                    color: 'var(--mut)',
                    fontSize: '10.5px',
                    fontWeight: 600,
                    cursor: jobRunning ? 'default' : 'pointer',
                    padding: '2px 0',
                    textAlign: 'center',
                  }}
                >
                  {c + 1}
                </button>
              ))}

              {Array.from({ length: gridMeta.rows }, (_, r) => (
                <React.Fragment key={`row-${r}`}>
                  <button
                    type="button"
                    disabled={jobRunning}
                    onClick={() => toggleRow(r)}
                    title={`Toggle row ${WELL_ROWS[r] || r + 1}`}
                    className="mono"
                    style={{
                      border: 'none',
                      background: 'transparent',
                      color: 'var(--mut)',
                      fontSize: '10.5px',
                      fontWeight: 600,
                      cursor: jobRunning ? 'default' : 'pointer',
                      padding: '2px 0',
                      textAlign: 'center',
                    }}
                  >
                    {WELL_ROWS[r] || r + 1}
                  </button>

                  {Array.from({ length: gridMeta.cols }, (_, c) => {
                    const idx = r * gridMeta.cols + c;
                    const isSelected = selectedWells.includes(idx);
                    const liveWState = activeJob?.wellStatuses?.[idx];
                    const isCurrent = Boolean(jobRunning && activeJob?.currentWell === idx);

                    let bg = isSelected ? 'var(--acc)' : 'var(--soft)';
                    let fg = isSelected ? '#ffffff' : 'var(--mut)';
                    let border = isSelected ? 'var(--acc)' : 'var(--line)';

                    if (activeJob && liveWState) {
                      if (liveWState === 'done') {
                        bg = 'var(--ok)';
                        fg = '#ffffff';
                        border = 'var(--ok)';
                      } else if (liveWState === 'failed') {
                        bg = 'var(--bad)';
                        fg = '#ffffff';
                        border = 'var(--bad)';
                      } else if (liveWState === 'transfer') {
                        bg = '#2563eb';
                        fg = '#ffffff';
                        border = '#2563eb';
                      } else if (liveWState === 'solvent') {
                        bg = '#0891b2';
                        fg = '#ffffff';
                        border = '#0891b2';
                      } else if (isSelected) {
                        bg = 'var(--soft)';
                        fg = 'var(--fg)';
                        border = 'var(--line)';
                      }
                    }

                    return (
                      <button
                        key={idx}
                        type="button"
                        disabled={jobRunning}
                        onClick={() => toggleWell(idx)}
                        title={`Well #${idx} (${formatWellCode(idx, gridMeta.cols)})${liveWState ? ` — ${liveWState}` : ''}`}
                        className="mono"
                        style={{
                          height: '26px',
                          borderRadius: '5px',
                          border: isCurrent ? '2px solid var(--fg)' : `1px solid ${border}`,
                          background: bg,
                          color: fg,
                          fontSize: '10.5px',
                          fontWeight: 600,
                          fontVariantNumeric: 'tabular-nums',
                          cursor: jobRunning ? 'default' : 'pointer',
                          padding: 0,
                          transition: 'opacity 0.12s ease',
                        }}
                      >
                        {idx}
                      </button>
                    );
                  })}
                </React.Fragment>
              ))}
            </div>
          </div>

          {/* Quick Range Input when idle */}
          {!jobRunning && (
            <div style={{ display: 'flex', gap: '6px', alignItems: 'center', marginBottom: '12px' }}>
              <input
                type="text"
                value={wellRangeInput}
                onChange={(e) => setWellRangeInput(e.target.value)}
                placeholder="Range e.g. 0-17, 25, 30-35"
                className="mono"
                style={{
                  flex: 1,
                  padding: '5px 8px',
                  borderRadius: '6px',
                  border: '1px solid var(--line)',
                  background: 'var(--soft)',
                  color: 'var(--fg)',
                  fontSize: '12px',
                }}
              />
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  const parsed = parseWellRangeText(wellRangeInput, gridMeta.total);
                  if (parsed.length > 0) setSelectedWells(parsed);
                }}
              >
                Apply Range
              </button>
            </div>
          )}

          {/* Solvent Container Live Usage Table */}
          <div
            style={{
              paddingTop: '10px',
              borderTop: '1px solid var(--line2)',
              fontSize: '12px',
            }}
          >
            <div style={{ fontWeight: 700, marginBottom: '6px', color: 'var(--fg)' }}>
              Solvent Containers & Auto Z-Height
            </div>
            {plan.containers.length === 0 ? (
              <div style={{ color: 'var(--mut)', fontSize: '11.5px' }}>No solvent dispensing configured.</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                {plan.containers.map((c) => (
                  <div
                    key={c.key}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '8px',
                      flexWrap: 'wrap',
                      padding: '6px 8px',
                      borderRadius: '6px',
                      background: 'var(--soft)',
                      border: `1px solid ${c.ok ? 'var(--line2)' : 'var(--bad)'}`,
                    }}
                  >
                    <div className="mono" style={{ fontSize: '11.5px' }}>
                      <strong>{c.solvent}</strong> · {c.sourceKind} plate{c.sourcePlate}[{c.sourcePos}]
                    </div>
                    <div
                      className="mono"
                      style={{
                        fontSize: '11.5px',
                        fontVariantNumeric: 'tabular-nums',
                        color: c.ok ? 'var(--fg2)' : 'var(--bad)',
                      }}
                    >
                      Need {c.neededMl} mL / Fill {c.fillMl} mL · Z {c.startZ}→{c.endZ}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Pre-Flight Summary Strip */}
      <div
        style={{
          marginTop: '16px',
          padding: '12px 14px',
          borderRadius: '8px',
          background: 'var(--soft)',
          border: '1px solid var(--line)',
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
          gap: '12px',
        }}
      >
        <div>
          <div style={{ fontSize: '11px', color: 'var(--mut)' }}>Destination Dilution Factors</div>
          <div className="mono" style={{ fontSize: '14px', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
            {Object.entries(plan.finalFactorByPlate)
              .map(([pl, fac]) => `plate${pl}: ${fac}×`)
              .join(' · ') || '—'}
          </div>
        </div>
        <div>
          <div style={{ fontSize: '11px', color: 'var(--mut)' }}>Tips Required</div>
          <div className="mono" style={{ fontSize: '14px', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
            {plan.totalTips} total{' '}
            <span style={{ fontSize: '11.5px', fontWeight: 500, color: 'var(--fg2)' }}>
              ({plan.tips[50] > 0 ? `${plan.tips[50]}×50µL ` : ''}
              {plan.tips[300] > 0 ? `${plan.tips[300]}×300µL ` : ''}
              {plan.tips[1000] > 0 ? `${plan.tips[1000]}×1000µL` : ''})
            </span>
          </div>
        </div>
        <div>
          <div style={{ fontSize: '11px', color: 'var(--mut)' }}>Estimated Runtime</div>
          <div className="mono" style={{ fontSize: '14px', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
            {plan.estimatedLabel}
          </div>
        </div>
        <div>
          <div style={{ fontSize: '11px', color: 'var(--mut)' }}>Excel Dependency</div>
          <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--ok)' }}>
            {enableExcelLog && excelLogPath.trim() ? 'Logging factors to .xlsx' : 'None (Direct Zeus Run)'}
          </div>
        </div>
      </div>

      {/* Global Warnings */}
      {plan.warnings.length > 0 && (
        <div
          style={{
            marginTop: '12px',
            padding: '10px 12px',
            borderRadius: '8px',
            border: '1px solid var(--bad)',
            background: 'var(--panel)',
            color: 'var(--bad)',
            fontSize: '12px',
            display: 'flex',
            flexDirection: 'column',
            gap: '4px',
          }}
        >
          {plan.warnings.map((w, i) => (
            <div key={i} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <AlertTriangle size={13} />
              <span>{w}</span>
            </div>
          ))}
        </div>
      )}

      {/* Optional Excel Factor Logging + Run Controls */}
      <div
        style={{
          marginTop: '14px',
          paddingTop: '14px',
          borderTop: '1px solid var(--line)',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '12px',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap', fontSize: '12px' }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={dropTipAtEnd}
              disabled={jobRunning}
              onChange={(e) => setDropTipAtEnd(e.target.checked)}
            />
            <span>Discard tip at end</span>
          </label>

          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={enableExcelLog}
              disabled={jobRunning}
              onChange={(e) => {
                setEnableExcelLog(e.target.checked);
                if (e.target.checked && !excelLogPath && liveStatus?.activeRun?.relativePath) {
                  setExcelLogPath(liveStatus.activeRun.relativePath);
                }
              }}
            />
            <FileSpreadsheet size={13} style={{ color: 'var(--mut)' }} />
            <span>Log realized factors to Excel (.xlsx)</span>
          </label>

          {enableExcelLog && (
            <input
              type="text"
              value={excelLogPath}
              disabled={jobRunning}
              onChange={(e) => setExcelLogPath(e.target.value)}
              placeholder="C:\\Users\\...\\run.xlsx (writes dilution_log sheet)"
              className="mono"
              style={{
                width: '280px',
                padding: '5px 8px',
                borderRadius: '6px',
                border: '1px solid var(--line)',
                background: 'var(--soft)',
                color: 'var(--fg)',
                fontSize: '11.5px',
              }}
            />
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          {needsHomingWarning && !jobRunning && (
            <button
              type="button"
              className="btn sm"
              disabled={cmdBusy}
              onClick={() => onRunCommand('init_hardware', {})}
              style={{ whiteSpace: 'nowrap' }}
            >
              Connect & Home First
            </button>
          )}

          {!jobRunning && activeJob?.resumePoint && (activeJob.state === 'stopped' || activeJob.state === 'error') && (
            <button
              type="button"
              className="btn sm"
              disabled={!canRun}
              onClick={() => handleStart(activeJob.resumePoint)}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                whiteSpace: 'nowrap',
              }}
            >
              <RotateCcw size={13} />
              <span>
                Resume from Stage {activeJob.resumePoint.stageIndex + 1}, Well #
                {activeJob.wells[activeJob.resumePoint.wellOffset] ?? activeJob.resumePoint.wellOffset}
              </span>
            </button>
          )}

          {!jobRunning ? (
            <button
              type="button"
              className="btn"
              disabled={!canRun}
              onClick={() => handleStart(null)}
              style={{
                background: canRun ? 'var(--acc)' : 'var(--soft)',
                color: canRun ? '#ffffff' : 'var(--mut)',
                borderColor: canRun ? 'var(--acc)' : 'var(--line)',
                fontWeight: 700,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                whiteSpace: 'nowrap',
              }}
            >
              <Play size={14} />
              <span>
                {launching
                  ? 'Starting…'
                  : simMode
                  ? `Simulate ${stages.length}-Stage Dilution`
                  : `Run ${stages.length}-Stage Dilution`}
              </span>
            </button>
          ) : (
            <>
              {jobPaused ? (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => onRunCommand('native_dilute_resume', {})}
                  style={{
                    background: 'var(--ok)',
                    color: '#fff',
                    borderColor: 'var(--ok)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px',
                    fontWeight: 700,
                  }}
                >
                  <Play size={12} />
                  <span>Resume</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => onRunCommand('native_dilute_pause', {})}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px',
                    fontWeight: 600,
                  }}
                >
                  <Pause size={12} />
                  <span>Pause</span>
                </button>
              )}

              <button
                type="button"
                className="btn sm"
                onClick={() => onRunCommand('native_dilute_stop', {})}
                style={{
                  background: 'var(--bad)',
                  color: '#fff',
                  borderColor: 'var(--bad)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                  fontWeight: 700,
                }}
              >
                <Square size={11} />
                <span>Stop After Well</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Live Execution Progress Bar & Console */}
      {activeJob && (
        <div
          style={{
            marginTop: '14px',
            paddingTop: '12px',
            borderTop: '1px solid var(--line2)',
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
              fontSize: '12px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              {activeJob.state === 'completed' ? (
                <CheckCircle2 size={14} style={{ color: 'var(--ok)' }} />
              ) : activeJob.state === 'error' ? (
                <AlertTriangle size={14} style={{ color: 'var(--bad)' }} />
              ) : (
                <Droplets size={14} style={{ color: 'var(--acc)' }} />
              )}
              <strong>{activeJob.message}</strong>
            </div>
            <span className="mono" style={{ fontSize: '11.5px', color: 'var(--mut)', fontVariantNumeric: 'tabular-nums' }}>
              {activeJob.completedOps}/{activeJob.totalOps} ops ({progressPct}%)
            </span>
          </div>

          <div
            style={{
              height: '6px',
              borderRadius: '3px',
              background: 'var(--soft)',
              overflow: 'hidden',
              marginBottom: '10px',
            }}
          >
            <div
              style={{
                width: `${progressPct}%`,
                height: '100%',
                background:
                  activeJob.state === 'error'
                    ? 'var(--bad)'
                    : activeJob.state === 'completed'
                    ? 'var(--ok)'
                    : 'var(--acc)',
                transition: 'width 0.2s ease',
              }}
            />
          </div>

          {/* Per-stage status list */}
          <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', fontSize: '11.5px', marginBottom: '8px' }}>
            {activeJob.stages.map((sp) => (
              <span key={sp.index} className="mono" style={{ color: sp.state === 'completed' ? 'var(--ok)' : sp.state === 'error' ? 'var(--bad)' : 'var(--fg2)' }}>
                {sp.index + 1}. {sp.label} ({sp.stageFactor}×): {sp.completedWells}/{sp.totalWells} · {sp.state}
              </span>
            ))}
          </div>

          {activeJob.logTail && activeJob.logTail.length > 0 && (
            <pre
              className="mono"
              style={{
                margin: 0,
                padding: '10px',
                borderRadius: '6px',
                background: '#0f172a',
                color: '#e2e8f0',
                fontSize: '11px',
                maxHeight: '150px',
                overflowY: 'auto',
                whiteSpace: 'pre-wrap',
              }}
            >
              {activeJob.logTail.slice(-30).join('\n')}
            </pre>
          )}
        </div>
      )}
    </div>
  );
};
