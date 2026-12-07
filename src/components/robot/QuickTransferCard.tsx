import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  CheckCircle2,
  Compass,
  Droplets,
  FlaskConical,
  Grid3X3,
  Pause,
  Play,
  RotateCcw,
  Square,
} from 'lucide-react';
import { surfaceHeight } from '../../engine';
import { volumeFromSurfaceHeight } from '../../engine/deckTiming';
import type {
  RobotDeckPlateInfo,
  RobotHardwareState,
  RobotTipRackSummary,
} from '../../engine/predictor/backendClient';
import {
  defaultDeckLayoutForHood,
  getMaxSlotForDeckPlate,
} from '../../engine/robotDeckLayout';
import type { RunResult } from '../../types';
import {
  buildFlexibleTransferPairs,
  buildPlacementAnchors,
  buildPlateFormatOptions,
  formatWellCode,
  parseWellCode,
  resolvePlateFormat,
  rowLetter,
  type ReplicateLayout,
  type TransferMappingMode,
} from '../../utils/plateFormats';
import { PlateCalibrationPanel } from './PlateCalibrationPanel';
import { CheckpointRecoveryBanner } from './CheckpointRecoveryBanner';
import { NumericInput } from './NumericInput';

const TRANSFER_SOLVENTS = [
  'ethanol',
  'water',
  'DMF',
  'Dioxane',
  'DCE',
  'MeCN',
  'CHCl3',
  'DMSO',
  'glycerin',
  'TolueneMix',
] as const;

interface QuickTransferCardProps {
  run: RunResult | null;
  measuredSurfaceZ?: Record<string, number>;
  hw: RobotHardwareState | null;
  deckLayout?: RobotDeckPlateInfo[];
  tipRacks?: RobotTipRackSummary[];
  cmdBusy: boolean;
  selectedPlate: number;
  selectedSlot: number;
  onRunCommand: (command: string, params?: Record<string, any>) => Promise<any>;
  /** Restricts the card to Transfers (single/plate) or Plate Setup when embedded inside Tab 4's segmented switcher */
  sectionMode?: 'all' | 'transfers' | 'calibrate';
  /** Callback when a user clicks a "Calibrate plate..." link while sectionMode === 'transfers' */
  onRequestCalibrateTab?: () => void;
}

export const QuickTransferCard: React.FC<QuickTransferCardProps> = ({
  run,
  measuredSurfaceZ,
  hw,
  deckLayout,
  tipRacks = [],
  cmdBusy,
  selectedPlate,
  selectedSlot,
  onRunCommand,
  sectionMode = 'all',
  onRequestCalibrateTab,
}) => {
  const activeDeck = useMemo(
    () => (deckLayout && deckLayout.length > 0 ? deckLayout : defaultDeckLayoutForHood('right')),
    [deckLayout]
  );
  const srcOrderedDeck = useMemo(
    () => [
      ...activeDeck.filter((p) => p.kind !== 'vial' && p.kind !== 'well'),
      ...activeDeck.filter((p) => p.kind === 'vial' || p.kind === 'well'),
    ],
    [activeDeck]
  );
  const dstOrderedDeck = useMemo(
    () => [
      ...activeDeck.filter((p) => p.kind === 'vial' || p.kind === 'well'),
      ...activeDeck.filter((p) => p.kind !== 'vial' && p.kind !== 'well'),
    ],
    [activeDeck]
  );
  const ptJob = hw?.plateTransfer || null;
  const ptActive = Boolean(ptJob?.active);
  const presets = hw?.platePresets || [];

  const [mode, setMode] = useState<'single' | 'plate' | 'calibrate'>(
    sectionMode === 'calibrate' ? 'calibrate' : 'single'
  );
  const [calibrateSlotHint, setCalibrateSlotHint] = useState<0 | 1 | 2>(1);

  useEffect(() => {
    if (sectionMode === 'calibrate' && mode !== 'calibrate') {
      setMode('calibrate');
    } else if (sectionMode === 'transfers' && mode === 'calibrate') {
      setMode('single');
    }
  }, [sectionMode, mode]);

  // Auto-open Plate-to-Plate tab if a plate job is actively running
  useEffect(() => {
    if (ptActive) setMode('plate');
  }, [ptActive]);

  // --- Single Transfer state ---
  const [srcPlate, setSrcPlate] = useState<number>(3);
  const [srcPresetId, setSrcPresetId] = useState<string>('default_54');
  const [srcSlot, setSrcSlot] = useState<number>(0);
  const [srcZ, setSrcZ] = useState<number>(1900);

  const [dstPlate, setDstPlate] = useState<number>(0);
  const [dstPresetId, setDstPresetId] = useState<string>('default_54');
  const [dstSlot, setDstSlot] = useState<number>(0);
  const [dstZ, setDstZ] = useState<number>(2100);

  const [volumeUl, setVolumeUl] = useState<number>(150);
  const [solvent, setSolvent] = useState<string>('ethanol');
  const [tipType, setTipType] = useState<'auto' | '50ul' | '300ul' | '1000ul'>('auto');
  const [pickTip, setPickTip] = useState<boolean>(true);
  const [prewet, setPrewet] = useState<boolean>(false);
  const [mixAfter, setMixAfter] = useState<boolean>(false);
  const [dropTip, setDropTip] = useState<boolean>(true);

  // --- Plate-to-Plate Transfer state ---
  const [ptSrcPlate, setPtSrcPlate] = useState<0 | 1 | 2>(0);
  const [ptDstPlate, setPtDstPlate] = useState<0 | 1 | 2>(1);
  const [ptSrcPresetId, setPtSrcPresetId] = useState<string>('default_54');
  const [ptDstPresetId, setPtDstPresetId] = useState<string>('default_54');
  const [ptSelectedWells, setPtSelectedWells] = useState<number[]>(
    Array.from({ length: 54 }, (_, i) => i)
  );
  const [ptMappingMode, setPtMappingMode] = useState<TransferMappingMode>('layout');
  const [ptDstStartWell, setPtDstStartWell] = useState<number>(0);
  const [ptFillOrder, setPtFillOrder] = useState<'row' | 'col'>('row');
  const [ptReplicates, setPtReplicates] = useState<1 | 2 | 3 | 4>(1);
  const [ptReplicateLayout, setPtReplicateLayout] = useState<ReplicateLayout>('row');
  const [ptTrimSelectionOffset, setPtTrimSelectionOffset] = useState<boolean>(false);
  const [ptShowDestPreview, setPtShowDestPreview] = useState<boolean>(false);
  const [ptCustomPairs, setPtCustomPairs] = useState<Array<[number, number]>>([]);
  const [ptCustomActiveSrc, setPtCustomActiveSrc] = useState<number>(0);
  const [ptRangeFrom, setPtRangeFrom] = useState<string>('A1');
  const [ptRangeTo, setPtRangeTo] = useState<string>('F9');
  const [ptRangeError, setPtRangeError] = useState<string>('');
  const [ptDragMode, setPtDragMode] = useState<'select' | 'deselect' | null>(null);
  const [ptHoveredSrc, setPtHoveredSrc] = useState<number | null>(null);
  const [ptHoveredDst, setPtHoveredDst] = useState<number | null>(null);
  const [ptVolumeUl, setPtVolumeUl] = useState<number>(50);
  const [ptSolvent, setPtSolvent] = useState<string>('ethanol');
  const [ptTipType, setPtTipType] = useState<'auto' | '50ul' | '300ul' | '1000ul'>('auto');
  const [ptSrcZ, setPtSrcZ] = useState<number>(2160);
  const [ptDstZ, setPtDstZ] = useState<number>(2100);
  const [ptChangeTipEach, setPtChangeTipEach] = useState<boolean>(true);
  const [ptPrewet, setPtPrewet] = useState<boolean>(false);
  const [ptMixAfter, setPtMixAfter] = useState<boolean>(false);
  const [ptDropAtEnd, setPtDropAtEnd] = useState<boolean>(true);
  const [ptConfirmStart, setPtConfirmStart] = useState<boolean>(false);
  const [ptHighZConfirmed, setPtHighZConfirmed] = useState<boolean>(false);
  const [singleHighZConfirmed, setSingleHighZConfirmed] = useState<boolean>(false);

  // End well-grid brush drag cleanly on pointer release anywhere
  useEffect(() => {
    if (!ptDragMode) return;
    const stopDrag = () => setPtDragMode(null);
    window.addEventListener('mouseup', stopDrag);
    return () => window.removeEventListener('mouseup', stopDrag);
  }, [ptDragMode]);

  useEffect(() => {
    if (!ptConfirmStart) return;
    const t = window.setTimeout(() => setPtConfirmStart(false), 7000);
    return () => window.clearTimeout(t);
  }, [ptConfirmStart]);

  // Resolve plate formats for Single Transfer
  const singleSrcOpts = useMemo(
    () => (srcPlate <= 2 ? buildPlateFormatOptions(srcPlate as 0 | 1 | 2, presets) : []),
    [srcPlate, presets]
  );
  const singleDstOpts = useMemo(
    () => (dstPlate <= 2 ? buildPlateFormatOptions(dstPlate as 0 | 1 | 2, presets) : []),
    [dstPlate, presets]
  );
  const singleSrcFmt = useMemo(
    () => (srcPlate <= 2 ? resolvePlateFormat(srcPlate as 0 | 1 | 2, srcPresetId, presets) : null),
    [srcPlate, srcPresetId, presets]
  );
  const singleDstFmt = useMemo(
    () => (dstPlate <= 2 ? resolvePlateFormat(dstPlate as 0 | 1 | 2, dstPresetId, presets) : null),
    [dstPlate, dstPresetId, presets]
  );
  useEffect(() => {
    const sInfo = activeDeck.find((p) => p.plateId === srcPlate);
    if (!sInfo || sInfo.slotCount <= 0) {
      const next =
        activeDeck.find((p) => p.slotCount > 0 && p.kind === 'bottle') ||
        activeDeck.find((p) => p.slotCount > 0);
      if (next) {
        setSrcPlate(next.plateId);
        setSrcSlot(0);
      }
    }
    const dInfo = activeDeck.find((p) => p.plateId === dstPlate);
    if (!dInfo || dInfo.slotCount <= 0) {
      const next =
        activeDeck.find((p) => p.slotCount > 0 && p.kind === 'vial') ||
        activeDeck.find((p) => p.slotCount > 0);
      if (next) {
        setDstPlate(next.plateId);
        setDstSlot(0);
      }
    }
  }, [activeDeck, srcPlate, dstPlate]);

  const singleSrcMaxSlot = singleSrcFmt
    ? singleSrcFmt.rows * singleSrcFmt.cols - 1
    : getMaxSlotForDeckPlate(activeDeck, srcPlate);
  const singleDstMaxSlot = singleDstFmt
    ? singleDstFmt.rows * singleDstFmt.cols - 1
    : getMaxSlotForDeckPlate(activeDeck, dstPlate);

  // Resolve plate formats for Plate-to-Plate Transfer
  const ptSrcOpts = useMemo(
    () => buildPlateFormatOptions(ptSrcPlate, presets),
    [ptSrcPlate, presets]
  );
  const ptDstOpts = useMemo(
    () => buildPlateFormatOptions(ptDstPlate, presets),
    [ptDstPlate, presets]
  );
  const ptSrcFmt = useMemo(
    () => resolvePlateFormat(ptSrcPlate, ptSrcPresetId, presets),
    [ptSrcPlate, ptSrcPresetId, presets]
  );
  const ptDstFmt = useMemo(
    () => resolvePlateFormat(ptDstPlate, ptDstPresetId, presets),
    [ptDstPlate, ptDstPresetId, presets]
  );

  const srcTotalWells = ptSrcFmt.rows * ptSrcFmt.cols;
  const dstTotalWells = ptDstFmt.rows * ptDstFmt.cols;
  const sameShape = ptSrcFmt.rows === ptDstFmt.rows && ptSrcFmt.cols === ptDstFmt.cols;
  const showDestGrid =
    !sameShape ||
    ptMappingMode !== 'layout' ||
    ptDstStartWell !== 0 ||
    ptReplicates > 1 ||
    ptTrimSelectionOffset ||
    ptShowDestPreview;

  // Keep selected wells and destination start well clamped when plate format changes
  useEffect(() => {
    setPtSelectedWells((prev) => {
      const clamped = prev.filter((w) => w >= 0 && w < srcTotalWells);
      return clamped.length > 0 ? clamped : Array.from({ length: srcTotalWells }, (_, i) => i);
    });
    setPtCustomActiveSrc((prev) => (prev >= 0 && prev < srcTotalWells ? prev : 0));
    setPtCustomPairs((prev) => prev.filter(([sw]) => sw >= 0 && sw < srcTotalWells));
    setPtRangeFrom('A1');
    setPtRangeTo(formatWellCode(Math.max(0, srcTotalWells - 1), ptSrcFmt.cols));
    setPtRangeError('');
  }, [srcTotalWells, ptSrcFmt.id, ptSrcFmt.cols]);

  useEffect(() => {
    setPtDstStartWell((prev) => (prev >= 0 && prev < dstTotalWells ? prev : 0));
    setPtCustomPairs((prev) => prev.filter(([, dw]) => dw >= 0 && dw < dstTotalWells));
  }, [dstTotalWells, ptDstFmt.id]);

  // Keep single-transfer preset IDs valid when slots or presets change
  useEffect(() => {
    if (srcPlate <= 2 && singleSrcFmt && singleSrcFmt.id !== srcPresetId) {
      setSrcPresetId(singleSrcFmt.id);
    }
    setSrcSlot((s) => Math.min(singleSrcMaxSlot, s));
  }, [srcPlate, singleSrcFmt, srcPresetId, singleSrcMaxSlot]);

  useEffect(() => {
    if (dstPlate <= 2 && singleDstFmt && singleDstFmt.id !== dstPresetId) {
      setDstPresetId(singleDstFmt.id);
    }
    setDstSlot((s) => Math.min(singleDstMaxSlot, s));
  }, [dstPlate, singleDstFmt, dstPresetId, singleDstMaxSlot]);

  useEffect(() => {
    if (ptSrcFmt.id !== ptSrcPresetId) setPtSrcPresetId(ptSrcFmt.id);
  }, [ptSrcFmt.id, ptSrcPresetId]);

  useEffect(() => {
    if (ptDstFmt.id !== ptDstPresetId) setPtDstPresetId(ptDstFmt.id);
  }, [ptDstFmt.id, ptDstPresetId]);

  // Build exact [srcWell, dstWell] transfer pairs using the active flexible mapping mode
  const {
    pairs: ptPairs,
    overflowCount: ptOverflowCount,
    overflowSrcWells: ptOverflowSrcWells,
  } = useMemo(
    () =>
      buildFlexibleTransferPairs(
        ptSelectedWells,
        ptSrcFmt.rows,
        ptSrcFmt.cols,
        ptDstFmt.rows,
        ptDstFmt.cols,
        {
          mode: ptMappingMode,
          startDstIdx: ptDstStartWell,
          fillOrder: ptFillOrder,
          replicates: ptReplicates,
          replicateLayout: ptReplicateLayout,
          trimSelectionOffset: ptTrimSelectionOffset,
          customPairs: ptCustomPairs,
        }
      ),
    [
      ptSelectedWells,
      ptSrcFmt.rows,
      ptSrcFmt.cols,
      ptDstFmt.rows,
      ptDstFmt.cols,
      ptMappingMode,
      ptDstStartWell,
      ptFillOrder,
      ptReplicates,
      ptReplicateLayout,
      ptTrimSelectionOffset,
      ptCustomPairs,
    ]
  );

  const overflowSrcSet = useMemo(() => new Set(ptOverflowSrcWells), [ptOverflowSrcWells]);

  const srcToDstsMap = useMemo(() => {
    const m = new Map<number, number[]>();
    for (const [sw, dw] of ptPairs) {
      const list = m.get(sw);
      if (list) list.push(dw);
      else m.set(sw, [dw]);
    }
    return m;
  }, [ptPairs]);

  const dstToSrcsMap = useMemo(() => {
    const m = new Map<number, number[]>();
    for (const [sw, dw] of ptPairs) {
      const list = m.get(dw);
      if (list) list.push(sw);
      else m.set(dw, [sw]);
    }
    return m;
  }, [ptPairs]);

  // Quick 1-click destination placement anchors (e.g., Q1–Q4 for 24->96, Top-Left/Center/Bottom-Right for 54->96)
  const placementAnchors = useMemo(() => {
    if (ptMappingMode !== 'layout' && ptMappingMode !== 'transpose') return [];
    let bRows = ptSrcFmt.rows;
    let bCols = ptSrcFmt.cols;
    if (ptTrimSelectionOffset && ptSelectedWells.length > 0) {
      let minR = ptSrcFmt.rows;
      let maxR = 0;
      let minC = ptSrcFmt.cols;
      let maxC = 0;
      for (const sw of ptSelectedWells) {
        const r = Math.floor(sw / ptSrcFmt.cols);
        const c = sw % ptSrcFmt.cols;
        if (r < minR) minR = r;
        if (r > maxR) maxR = r;
        if (c < minC) minC = c;
        if (c > maxC) maxC = c;
      }
      bRows = Math.max(1, maxR - minR + 1);
      bCols = Math.max(1, maxC - minC + 1);
    }
    const effRows = ptMappingMode === 'transpose' ? bCols : bRows;
    const effCols = ptMappingMode === 'transpose' ? bRows : bCols;
    const finalRows =
      ptReplicates > 1 && ptReplicateLayout === 'col' ? effRows * ptReplicates : effRows;
    const finalCols =
      ptReplicates > 1 && ptReplicateLayout === 'row' ? effCols * ptReplicates : effCols;
    return buildPlacementAnchors(finalRows, finalCols, ptDstFmt.rows, ptDstFmt.cols);
  }, [
    ptMappingMode,
    ptSrcFmt.rows,
    ptSrcFmt.cols,
    ptDstFmt.rows,
    ptDstFmt.cols,
    ptTrimSelectionOffset,
    ptSelectedWells,
    ptReplicates,
    ptReplicateLayout,
  ]);

  const deckStocks = useMemo(() => {
    if (!run) return [];
    const list: Array<{
      key: string;
      label: string;
      plateId: number;
      slotId: number;
      z: number;
      measured: boolean;
      solvent: string;
    }> = [];

    if (run.deck) {
      const sKind = run.deck.solvent_kind === 'jar' ? 'jar' : 'bottle';
      const sMl = Number(run.solventRecommendedMl) || 0;
      const saved = measuredSurfaceZ?.solvent;
      const estZ = Math.round(surfaceHeight(sKind, sMl * 1000));
      const z = typeof saved === 'number' && Number.isFinite(saved) ? Math.round(saved) : estZ;
      const matchedSolvent =
        TRANSFER_SOLVENTS.find(
          (sv) => sv.toLowerCase() === (run.reactionSolvent || '').toLowerCase()
        ) || 'ethanol';
      list.push({
        key: 'solvent',
        label: `Solvent (${run.reactionSolvent || 'solvent'})`,
        plateId: run.deck.solvent_plate,
        slotId: run.deck.solvent_container,
        z: Math.max(880, Math.min(2200, z)),
        measured: typeof saved === 'number' && Number.isFinite(saved),
        solvent: matchedSolvent,
      });
    }

    for (const [key, s] of Object.entries(run.stocks || {})) {
      if (s.source_only) continue;
      const plateId = s.breadboard_plate_id;
      const slotId = s.container_id;
      const kind = plateId >= 6 ? 'jar' : 'bottle';
      const ml = Number(s.prep_volume_ml) || 0;
      const saved = measuredSurfaceZ?.[key];
      const estZ = Math.round(surfaceHeight(kind, ml * 1000));
      const z = typeof saved === 'number' && Number.isFinite(saved) ? Math.round(saved) : estZ;
      const matchedSolvent =
        TRANSFER_SOLVENTS.find((sv) => sv.toLowerCase() === (s.solvent || '').toLowerCase()) ||
        'ethanol';
      list.push({
        key,
        label: s.substance || key,
        plateId,
        slotId,
        z: Math.max(880, Math.min(2200, z)),
        measured: typeof saved === 'number' && Number.isFinite(saved),
        solvent: matchedSolvent,
      });
    }

    return list.sort((a, b) => a.plateId - b.plateId || a.slotId - b.slotId);
  }, [run, measuredSurfaceZ]);

  const TIP_CAPACITY_MAP: Record<'50ul' | '300ul' | '1000ul', number> = {
    '50ul': 50,
    '300ul': 300,
    '1000ul': 1000,
  };

  const effectiveTip =
    tipType !== 'auto'
      ? tipType
      : volumeUl <= 50
      ? '50ul'
      : volumeUl <= 300
      ? '300ul'
      : '1000ul';

  const singleTipCap = TIP_CAPACITY_MAP[effectiveTip];
  const singleVolumeInvalid = volumeUl > 1000 || (tipType !== 'auto' && volumeUl > singleTipCap);

  const ptEffectiveTip: '50ul' | '300ul' | '1000ul' =
    ptTipType !== 'auto'
      ? ptTipType
      : ptVolumeUl <= 50
      ? '50ul'
      : ptVolumeUl <= 300
      ? '300ul'
      : '1000ul';

  const ptTipCap = TIP_CAPACITY_MAP[ptEffectiveTip];
  const ptVolumeInvalid = ptVolumeUl > 1000 || (ptTipType !== 'auto' && ptVolumeUl > ptTipCap);

  const ptHas96OrDenser = srcTotalWells >= 96 || dstTotalWells >= 96;
  const ptTipsNeeded = ptPairs.length === 0 ? 0 : ptChangeTipEach ? ptPairs.length : 1;
  const ptMatchingRack = tipRacks.find((r) => r.tipType === ptEffectiveTip);
  const ptTipShortage = ptMatchingRack != null && ptTipsNeeded > ptMatchingRack.remaining;

  const ptEstSec =
    ptPairs.length * ((ptChangeTipEach ? 14 : 8) + (ptPrewet ? 4 : 0) + (ptMixAfter ? 4 : 0));
  const ptEstLabel = ptEstSec < 60 ? `~${ptEstSec}s` : `~${Math.round(ptEstSec / 60)} min`;

  const selectedSet = useMemo(() => new Set(ptSelectedWells), [ptSelectedWells]);
  const completedSrcSet = useMemo(
    () =>
      new Set(
        ptJob?.completedPairs
          ? ptJob.completedPairs.map((p) => p[0])
          : ptJob?.completedList || []
      ),
    [ptJob?.completedPairs, ptJob?.completedList]
  );
  const completedDstSet = useMemo(
    () =>
      new Set(
        ptJob?.completedPairs
          ? ptJob.completedPairs.map((p) => p[1])
          : ptJob?.completedList || []
      ),
    [ptJob?.completedPairs, ptJob?.completedList]
  );

  const setWellSelection = (id: number, shouldSelect: boolean) => {
    setPtSelectedWells((prev) => {
      const has = prev.includes(id);
      if (shouldSelect && !has) return [...prev, id].sort((a, b) => a - b);
      if (!shouldSelect && has) return prev.filter((x) => x !== id);
      return prev;
    });
  };

  const toggleRow = (rowIdx: number) => {
    const rowWells = Array.from({ length: ptSrcFmt.cols }, (_, c) => rowIdx * ptSrcFmt.cols + c);
    const allIn = rowWells.every((w) => selectedSet.has(w));
    setPtSelectedWells((prev) => {
      const s = new Set(prev);
      for (const w of rowWells) {
        if (allIn) s.delete(w);
        else s.add(w);
      }
      return Array.from(s).sort((a, b) => a - b);
    });
  };

  const toggleCol = (colIdx: number) => {
    const colWells = Array.from({ length: ptSrcFmt.rows }, (_, r) => r * ptSrcFmt.cols + colIdx);
    const allIn = colWells.every((w) => selectedSet.has(w));
    setPtSelectedWells((prev) => {
      const s = new Set(prev);
      for (const w of colWells) {
        if (allIn) s.delete(w);
        else s.add(w);
      }
      return Array.from(s).sort((a, b) => a - b);
    });
  };

  const selectHalfCols = (side: 'left' | 'right') => {
    const mid = Math.ceil(ptSrcFmt.cols / 2);
    const arr: number[] = [];
    for (let r = 0; r < ptSrcFmt.rows; r += 1) {
      for (let c = 0; c < ptSrcFmt.cols; c += 1) {
        if ((side === 'left' && c < mid) || (side === 'right' && c >= mid)) {
          arr.push(r * ptSrcFmt.cols + c);
        }
      }
    }
    setPtSelectedWells(arr);
  };

  const invertSelection = () => {
    const next: number[] = [];
    for (let i = 0; i < srcTotalWells; i += 1) {
      if (!selectedSet.has(i)) next.push(i);
    }
    setPtSelectedWells(next);
  };

  const applyWellBlockRange = () => {
    const a = parseWellCode(ptRangeFrom, ptSrcFmt.rows, ptSrcFmt.cols);
    const b = parseWellCode(ptRangeTo, ptSrcFmt.rows, ptSrcFmt.cols);
    if (a === null || b === null) {
      setPtRangeError(`Enter valid wells between A1 and ${formatWellCode(srcTotalWells - 1, ptSrcFmt.cols)}.`);
      return;
    }
    setPtRangeError('');
    const r1 = Math.floor(a / ptSrcFmt.cols);
    const c1 = a % ptSrcFmt.cols;
    const r2 = Math.floor(b / ptSrcFmt.cols);
    const c2 = b % ptSrcFmt.cols;
    const rLo = Math.min(r1, r2);
    const rHi = Math.max(r1, r2);
    const cLo = Math.min(c1, c2);
    const cHi = Math.max(c1, c2);
    const arr: number[] = [];
    for (let r = rLo; r <= rHi; r += 1) {
      for (let c = cLo; c <= cHi; c += 1) {
        arr.push(r * ptSrcFmt.cols + c);
      }
    }
    setPtSelectedWells(arr);
  };

  const pickBestFormatForSlot = (slot: 0 | 1 | 2) => {
    const opts = buildPlateFormatOptions(slot, presets);
    const custom = opts.find((o) => !o.isBuiltIn);
    return custom || opts[0];
  };

  const handleSwapPlateEndpoints = () => {
    if (ptActive) return;
    const nextSrcPlate = ptDstPlate;
    const nextDstPlate = ptSrcPlate;
    const nextSrcPreset = ptDstFmt.id;
    const nextDstPreset = ptSrcFmt.id;
    const nextSrcZ = ptDstZ;
    const nextDstZ = ptSrcZ;
    setPtSrcPlate(nextSrcPlate);
    setPtDstPlate(nextDstPlate);
    setPtSrcPresetId(nextSrcPreset);
    setPtDstPresetId(nextDstPreset);
    setPtSrcZ(nextSrcZ);
    setPtDstZ(nextDstZ);
  };

  const liveZ = hw?.currentZ ?? null;
  const linkedHoverSrcSet = useMemo(() => {
    const s = new Set<number>();
    if (ptHoveredSrc !== null) {
      s.add(ptHoveredSrc);
    } else if (ptHoveredDst !== null) {
      for (const sw of dstToSrcsMap.get(ptHoveredDst) || []) s.add(sw);
    }
    return s;
  }, [ptHoveredSrc, ptHoveredDst, dstToSrcsMap]);

  const linkedHoverDstSet = useMemo(() => {
    const s = new Set<number>();
    if (ptHoveredDst !== null) {
      s.add(ptHoveredDst);
    } else if (ptHoveredSrc !== null) {
      for (const dw of srcToDstsMap.get(ptHoveredSrc) || []) s.add(dw);
    }
    return s;
  }, [ptHoveredSrc, ptHoveredDst, srcToDstsMap]);

  const switchMappingMode = (nextMode: TransferMappingMode) => {
    if (nextMode === 'custom' && ptMappingMode !== 'custom' && ptCustomPairs.length === 0 && ptPairs.length > 0) {
      setPtCustomPairs(ptPairs.map(([sw, dw]) => [sw, dw]));
      setPtCustomActiveSrc(ptPairs[0][0]);
    }
    setPtMappingMode(nextMode);
  };

  const toggleCustomPair = (srcWell: number, dstWell: number) => {
    setPtCustomPairs((prev) => {
      const idx = prev.findIndex(([sw, dw]) => sw === srcWell && dw === dstWell);
      if (idx >= 0) {
        return prev.filter((_, i) => i !== idx);
      }
      return [...prev, [srcWell, dstWell]];
    });
  };

  const selectRemainingFromLastJob = () => {
    if (!ptJob) return;
    setPtSrcPlate(ptJob.srcPlate as 0 | 1 | 2);
    setPtDstPlate(ptJob.dstPlate as 0 | 1 | 2);
    if (ptJob.srcPresetId) setPtSrcPresetId(ptJob.srcPresetId);
    if (ptJob.dstPresetId) setPtDstPresetId(ptJob.dstPresetId);
    setPtVolumeUl(ptJob.volumeUl);
    setPtSolvent(ptJob.solvent);

    if (ptJob.pairs && ptJob.pairs.length > 0) {
      const donePairKeys = new Set(
        (ptJob.completedPairs || []).map(([sw, dw]) => `${sw}:${dw}`)
      );
      const remainingPairs = ptJob.pairs.filter(
        ([sw, dw]) => !donePairKeys.has(`${sw}:${dw}`)
      );
      if (remainingPairs.length > 0) {
        // If all remaining pairs are 1-to-1 same position, stay in layout mode; otherwise load exact remaining pairs into Custom Map
        const isPureSamePos =
          remainingPairs.every(([sw, dw]) => sw === dw) &&
          ptJob.srcRows === ptJob.dstRows &&
          ptJob.srcCols === ptJob.dstCols;
        if (isPureSamePos) {
          setPtMappingMode('layout');
          setPtDstStartWell(0);
          setPtReplicates(1);
          setPtSelectedWells(remainingPairs.map(([sw]) => sw));
        } else {
          setPtCustomPairs(remainingPairs.map(([sw, dw]) => [sw, dw]));
          setPtCustomActiveSrc(remainingPairs[0][0]);
          setPtMappingMode('custom');
        }
      }
      return;
    }

    const doneSrc = new Set(ptJob.completedList || []);
    const remaining = (ptJob.wells || []).filter((w) => !doneSrc.has(w));
    if (remaining.length > 0) {
      setPtSelectedWells(remaining);
    }
  };

  const applyStockPreset = (st: (typeof deckStocks)[number]) => {
    setSrcPlate(st.plateId);
    setSrcSlot(st.slotId);
    setSrcZ(st.z);
    setSolvent(st.solvent);
  };

  const applySelectedDeckAs = (which: 'src' | 'dst') => {
    if (which === 'src') {
      setSrcPlate(selectedPlate);
      setSrcSlot(selectedSlot);
      const matched = deckStocks.find(
        (s) => s.plateId === selectedPlate && s.slotId === selectedSlot
      );
      if (matched) {
        setSrcZ(matched.z);
        setSolvent(matched.solvent);
      } else if (selectedPlate <= 2) {
        setSrcZ(2050);
      }
    } else {
      setDstPlate(selectedPlate);
      setDstSlot(selectedSlot);
      setDstZ(selectedPlate <= 2 ? 2100 : 1950);
    }
  };

  const formatSingleSlot = (plateId: number, slotId: number, fmt: ReturnType<typeof resolvePlateFormat> | null) => {
    if (plateId <= 2 && fmt) {
      return `${formatWellCode(slotId, fmt.cols)} (#${slotId})`;
    }
    return `pos ${slotId}`;
  };

  const handleRunSingle = () => {
    onRunCommand('single_transfer', {
      src_plate: srcPlate,
      src_slot: srcSlot,
      src_preset_id: srcPlate <= 2 ? srcPresetId : 'default_54',
      dst_plate: dstPlate,
      dst_slot: dstSlot,
      dst_preset_id: dstPlate <= 2 ? dstPresetId : 'default_54',
      volume_ul: Math.max(1, Math.min(2000, Number(volumeUl) || 100)),
      solvent,
      tip_type: tipType,
      src_z: Math.max(880, Math.min(2200, Math.round(srcZ))),
      dst_z: Math.max(880, Math.min(2200, Math.round(dstZ))),
      pick_tip: pickTip,
      prewet,
      mix_after: mixAfter,
      drop_tip: dropTip,
    });
  };

  // Pre-run dry-aspiration Z risk guards (require explicit user confirmation or 1-click safe Z fix)
  const ptHighSrcZRisk = useMemo(() => {
    if (ptSrcFmt.id === 'default_54') {
      if (ptSrcZ < 2145) {
        const minVolUl = Math.max(0, Math.round(volumeFromSurfaceHeight('vial', ptSrcZ)));
        const clearanceMm = ((2190 - ptSrcZ) / 10).toFixed(1);
        return {
          recommendedZ: 2160,
          headline: `Dry aspiration risk — Aspirate Z=${ptSrcZ} stops ${clearanceMm} mm above the vial floor`,
          detail: `Your source vials must hold at least ~${minVolUl} µL each to reach Z=${ptSrcZ}, otherwise the tip will draw air.`,
          confirmLabel: `I confirm my source vials hold at least ~${minVolUl} µL (meniscus above Z=${ptSrcZ})`,
        };
      }
      return null;
    }
    if (ptSrcZ < ptSrcFmt.defaultZ - 35) {
      const deltaMm = ((ptSrcFmt.defaultZ - ptSrcZ) / 10).toFixed(1);
      return {
        recommendedZ: ptSrcFmt.defaultZ,
        headline: `Dry aspiration risk — Aspirate Z=${ptSrcZ} is ${deltaMm} mm above calibrated plate Z (${ptSrcFmt.defaultZ})`,
        detail: `Unless your wells are filled high enough to reach Z=${ptSrcZ}, the tip may stop above the liquid surface and draw air.`,
        confirmLabel: `I confirm my source wells are filled above Z=${ptSrcZ}`,
      };
    }
    return null;
  }, [ptSrcFmt.id, ptSrcFmt.defaultZ, ptSrcZ]);

  const singleHighSrcZRisk = useMemo(() => {
    if (srcPlate > 2 || !singleSrcFmt) return null;
    if (singleSrcFmt.id === 'default_54') {
      if (srcZ < 2145) {
        const minVolUl = Math.max(0, Math.round(volumeFromSurfaceHeight('vial', srcZ)));
        const clearanceMm = ((2190 - srcZ) / 10).toFixed(1);
        return {
          recommendedZ: 2160,
          headline: `Dry aspiration risk — Source Z=${srcZ} stops ${clearanceMm} mm above the vial floor`,
          detail: `Your source vial must hold at least ~${minVolUl} µL to reach Z=${srcZ}, otherwise the tip will draw air.`,
          confirmLabel: `I confirm plate${srcPlate} source vial holds at least ~${minVolUl} µL`,
        };
      }
      return null;
    }
    if (srcZ < singleSrcFmt.defaultZ - 35) {
      const deltaMm = ((singleSrcFmt.defaultZ - srcZ) / 10).toFixed(1);
      return {
        recommendedZ: singleSrcFmt.defaultZ,
        headline: `Dry aspiration risk — Source Z=${srcZ} is ${deltaMm} mm above calibrated plate Z (${singleSrcFmt.defaultZ})`,
        detail: `Unless your well is filled above Z=${srcZ}, the tip may draw air.`,
        confirmLabel: `I confirm the source well is filled above Z=${srcZ}`,
      };
    }
    return null;
  }, [srcPlate, singleSrcFmt?.id, singleSrcFmt?.defaultZ, srcZ]);

  useEffect(() => {
    setPtHighZConfirmed(false);
    setPtConfirmStart(false);
  }, [ptSrcZ, ptSrcFmt?.id, ptSrcPlate]);

  useEffect(() => {
    setSingleHighZConfirmed(false);
  }, [srcZ, singleSrcFmt?.id, srcPlate]);

  const handleStartPlateTransfer = () => {
    if (ptPairs.length === 0) return;
    if (ptHighSrcZRisk && !ptHighZConfirmed) return;
    setPtConfirmStart(false);
    onRunCommand('plate_transfer_start', {
      src_plate: ptSrcPlate,
      dst_plate: ptDstPlate,
      src_preset_id: ptSrcFmt.id,
      dst_preset_id: ptDstFmt.id,
      wells: ptPairs.map((p) => p[0]),
      pairs: ptPairs,
      volume_ul: Math.max(1, Math.min(2000, Number(ptVolumeUl) || 50)),
      solvent: ptSolvent,
      tip_type: ptTipType,
      src_z: Math.max(880, Math.min(2200, Math.round(ptSrcZ))),
      dst_z: Math.max(880, Math.min(2200, Math.round(ptDstZ))),
      change_tip_each_vial: ptChangeTipEach,
      prewet: ptPrewet,
      mix_after: ptMixAfter,
      drop_tip_at_end: ptDropAtEnd,
    });
  };

  const openCalibrateForSlot = (slot: 0 | 1 | 2) => {
    setCalibrateSlotHint(slot);
    if (sectionMode === 'transfers' && onRequestCalibrateTab) {
      onRequestCalibrateTab();
    } else {
      setMode('calibrate');
    }
  };

  const ptRemainingUnfinished = ptJob
    ? (ptJob.pairs ? ptJob.pairs.length : (ptJob.wells || []).length) -
      (ptJob.completedPairs ? ptJob.completedPairs.length : (ptJob.completedList || []).length)
    : 0;

  const transferCheckpoint = useMemo(
    () => (hw?.recoverableCheckpoints || []).find((cp) => cp.jobType === 'plate_transfer') || null,
    [hw?.recoverableCheckpoints]
  );

  return (
    <div
      style={{
        marginTop: '14px',
        padding: '14px',
        borderRadius: '10px',
        background: 'var(--soft)',
        border: '1px solid var(--line)',
      }}
    >
      {sectionMode !== 'calibrate' && (
        <CheckpointRecoveryBanner
          checkpoint={transferCheckpoint}
          disabled={cmdBusy || ptActive}
          isHomed={Boolean(hw?.connected && hw?.homed)}
          onResume={async () => {
            await onRunCommand('resume_checkpoint', { job_type: 'plate_transfer' });
          }}
          onDiscard={async () => {
            await onRunCommand('discard_checkpoint', { job_type: 'plate_transfer' });
          }}
        />
      )}
      {/* Header + 3-mode switcher */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          gap: '10px',
          flexWrap: 'wrap',
          marginBottom: '10px',
        }}
      >
        <div>
          <div
            style={{
              fontWeight: 700,
              fontSize: '13.5px',
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
            }}
          >
            {mode === 'plate' ? (
              <Grid3X3 size={15} />
            ) : mode === 'calibrate' ? (
              <Compass size={15} />
            ) : (
              <Droplets size={15} />
            )}
            <span>
              {mode === 'plate'
                ? 'Live Plate-to-Plate Transfer (54-Vial, 96-Well, 24-Well & Mixed)'
                : mode === 'calibrate'
                ? 'Plate Formats & 3-Corner Calibration'
                : 'Quick Single Transfer (No Excel Needed)'}
            </span>
          </div>
          <div style={{ fontSize: '12px', color: 'var(--mut)', marginTop: '2px' }}>
            {mode === 'plate'
              ? 'Transfer between matching or mixed plate formats (e.g., 54-vial → 96-well, 24-well → 96-well, or 96-well → 96-well) with live progress and safe stop/resume.'
              : mode === 'calibrate'
              ? 'Teach any 96-well, 24-well, 48-well, or custom plate once using just 3 corners—the robot calculates the exact well gap and plate tilt automatically.'
              : 'Top up a missed vial, make one blank, or move solvent from any bottle/jar to any vial or calibrated plate well.'}
          </div>
        </div>

        {sectionMode !== 'calibrate' && (
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
            <button
              type="button"
              className={`btn sm${mode === 'single' ? ' pri' : ''}`}
              onClick={() => setMode('single')}
            >
              Single Transfer
            </button>
            <button
              type="button"
              className={`btn sm${mode === 'plate' ? ' pri' : ''}`}
              onClick={() => setMode('plate')}
            >
              Plate-to-Plate{ptActive ? ' (Running)' : ''}
            </button>
            {sectionMode === 'all' && (
              <button
                type="button"
                className={`btn sm${mode === 'calibrate' ? ' pri' : ''}`}
                onClick={() => setMode('calibrate')}
              >
                Plate Setup{presets.length > 0 ? ` (${presets.length})` : ''}
              </button>
            )}
          </div>
        )}
      </div>

      {/* ==================== MODE A: SINGLE TRANSFER ==================== */}
      {mode === 'single' && (
        <>
          {deckStocks.length > 0 && (
            <div style={{ marginBottom: '10px' }}>
              <div style={{ fontSize: '11.5px', color: 'var(--mut)', marginBottom: '5px' }}>
                Quick-pick source from current run’s bottles:
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                {deckStocks.map((st) => {
                  const active = srcPlate === st.plateId && srcSlot === st.slotId;
                  return (
                    <button
                      key={st.key}
                      type="button"
                      className={`btn sm${active ? ' pri' : ''}`}
                      onClick={() => applyStockPreset(st)}
                      title={`plate${st.plateId} pos ${st.slotId} · ${st.solvent} · z=${st.z}${st.measured ? ' (measured)' : ' (estimated)'}`}
                    >
                      {st.label} · p{st.plateId}[{st.slotId}]
                      {st.measured ? ' ✓' : ''}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 240px), 1fr))',
              gap: '10px',
              marginBottom: '10px',
            }}
          >
            {/* Source */}
            <div
              style={{
                padding: '10px 12px',
                borderRadius: '8px',
                background: 'var(--panel)',
                border: '1px solid var(--line)',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  marginBottom: '8px',
                  gap: '6px',
                }}
              >
                <span style={{ fontSize: '12px', fontWeight: 700 }}>1. Aspirate From (Source)</span>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => applySelectedDeckAs('src')}
                  title={`Use currently selected deck map slot (plate${selectedPlate} pos ${selectedSlot})`}
                >
                  Use Map Slot
                </button>
              </div>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                <select
                  value={srcPlate}
                  onChange={(e) => {
                    const pl = Number(e.target.value);
                    setSrcPlate(pl);
                    setSrcPresetId('default_54');
                    setSrcSlot(0);
                  }}
                  style={{
                    flex: '1 1 130px',
                    height: '32px',
                    padding: '0 8px',
                    borderRadius: '6px',
                    border: '1px solid var(--line)',
                    background: 'var(--bg)',
                    color: 'var(--fg)',
                    fontSize: '12px',
                  }}
                >
                  {srcOrderedDeck.map((pl) => (
                    <option key={pl.plateId} value={pl.plateId} disabled={pl.slotCount <= 0}>
                      {pl.label}
                    </option>
                  ))}
                </select>
                <NumericInput
                  min={0}
                  max={singleSrcMaxSlot}
                  value={srcSlot}
                  onChange={(v) => setSrcSlot(v)}
                  className="mono"
                  aria-label="Source slot"
                  style={{
                    width: '66px',
                    height: '32px',
                    padding: '0 8px',
                    borderRadius: '6px',
                    border: '1px solid var(--line)',
                    background: 'var(--bg)',
                    color: 'var(--fg)',
                    fontSize: '12px',
                  }}
                />
              </div>

              {srcPlate <= 2 && singleSrcOpts.length > 0 && (
                <div style={{ marginTop: '6px' }}>
                  <select
                    value={srcPresetId}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      setSrcPresetId(nextId);
                      const chosen = singleSrcOpts.find((o) => o.id === nextId);
                      if (chosen) {
                        setSrcZ(chosen.defaultZ);
                        setSrcSlot((s) => Math.min(chosen.rows * chosen.cols - 1, s));
                      }
                    }}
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
                  >
                    {singleSrcOpts.map((o) => (
                      <option key={o.id} value={o.id}>
                        Format: {o.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '8px',
                  marginTop: '8px',
                  fontSize: '11.5px',
                  color: 'var(--fg2)',
                }}
              >
                <label htmlFor="qt-src-z">
                  Liquid Z ({formatSingleSlot(srcPlate, srcSlot, singleSrcFmt)}):
                </label>
                <NumericInput
                  id="qt-src-z"
                  min={880}
                  max={2200}
                  step={10}
                  value={srcZ}
                  onChange={(v) => setSrcZ(v)}
                  className="mono"
                  style={{
                    width: '84px',
                    height: '28px',
                    padding: '0 8px',
                    borderRadius: '6px',
                    border: '1px solid var(--line)',
                    background: 'var(--bg)',
                    color: 'var(--fg)',
                    fontSize: '12px',
                  }}
                />
              </div>
            </div>

            {/* Destination */}
            <div
              style={{
                padding: '10px 12px',
                borderRadius: '8px',
                background: 'var(--panel)',
                border: '1px solid var(--line)',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  marginBottom: '8px',
                  gap: '6px',
                }}
              >
                <span style={{ fontSize: '12px', fontWeight: 700 }}>2. Dispense Into (Destination)</span>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => applySelectedDeckAs('dst')}
                  title={`Use currently selected deck map slot (plate${selectedPlate} pos ${selectedSlot})`}
                >
                  Use Map Slot
                </button>
              </div>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                <select
                  value={dstPlate}
                  onChange={(e) => {
                    const pl = Number(e.target.value);
                    setDstPlate(pl);
                    setDstPresetId('default_54');
                    setDstSlot(0);
                    setDstZ(pl <= 2 ? 2100 : 1950);
                  }}
                  style={{
                    flex: '1 1 130px',
                    height: '32px',
                    padding: '0 8px',
                    borderRadius: '6px',
                    border: '1px solid var(--line)',
                    background: 'var(--bg)',
                    color: 'var(--fg)',
                    fontSize: '12px',
                  }}
                >
                  {dstOrderedDeck.map((pl) => (
                    <option key={pl.plateId} value={pl.plateId} disabled={pl.slotCount <= 0}>
                      {pl.label}
                    </option>
                  ))}
                </select>
                <NumericInput
                  min={0}
                  max={singleDstMaxSlot}
                  value={dstSlot}
                  onChange={(v) => setDstSlot(v)}
                  className="mono"
                  aria-label="Destination slot"
                  style={{
                    width: '66px',
                    height: '32px',
                    padding: '0 8px',
                    borderRadius: '6px',
                    border: '1px solid var(--line)',
                    background: 'var(--bg)',
                    color: 'var(--fg)',
                    fontSize: '12px',
                  }}
                />
              </div>

              {dstPlate <= 2 && singleDstOpts.length > 0 && (
                <div style={{ marginTop: '6px' }}>
                  <select
                    value={dstPresetId}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      setDstPresetId(nextId);
                      const chosen = singleDstOpts.find((o) => o.id === nextId);
                      if (chosen) {
                        setDstZ(chosen.defaultZ);
                        setDstSlot((s) => Math.min(chosen.rows * chosen.cols - 1, s));
                      }
                    }}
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
                  >
                    {singleDstOpts.map((o) => (
                      <option key={o.id} value={o.id}>
                        Format: {o.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '8px',
                  marginTop: '8px',
                  fontSize: '11.5px',
                  color: 'var(--fg2)',
                }}
              >
                <label htmlFor="qt-dst-z">
                  Dispense Z ({formatSingleSlot(dstPlate, dstSlot, singleDstFmt)}):
                </label>
                <NumericInput
                  id="qt-dst-z"
                  min={880}
                  max={2200}
                  step={10}
                  value={dstZ}
                  onChange={(v) => setDstZ(v)}
                  className="mono"
                  style={{
                    width: '84px',
                    height: '28px',
                    padding: '0 8px',
                    borderRadius: '6px',
                    border: '1px solid var(--line)',
                    background: 'var(--bg)',
                    color: 'var(--fg)',
                    fontSize: '12px',
                  }}
                />
              </div>
            </div>

            {/* Volume, Solvent, Tip */}
            <div
              style={{
                padding: '10px 12px',
                borderRadius: '8px',
                background: 'var(--panel)',
                border: '1px solid var(--line)',
              }}
            >
              <div style={{ fontSize: '12px', fontWeight: 700, marginBottom: '8px' }}>
                3. Volume, Solvent &amp; Tip
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px' }}>
                <div>
                  <label style={{ fontSize: '11px', color: 'var(--mut)', display: 'block', marginBottom: '2px' }}>
                    Volume (µL)
                  </label>
                  <NumericInput
                    min={1}
                    max={1000}
                    step={10}
                    integer={false}
                    value={volumeUl}
                    onChange={(v) => setVolumeUl(v)}
                    className="mono"
                    style={{
                      width: '100%',
                      height: '32px',
                      padding: '0 8px',
                      borderRadius: '6px',
                      border: '1px solid var(--line)',
                      background: 'var(--bg)',
                      color: 'var(--fg)',
                      fontSize: '12.5px',
                    }}
                  />
                </div>
                <div>
                  <label style={{ fontSize: '11px', color: 'var(--mut)', display: 'block', marginBottom: '2px' }}>
                    Solvent profile
                  </label>
                  <select
                    value={solvent}
                    onChange={(e) => setSolvent(e.target.value)}
                    style={{
                      width: '100%',
                      height: '32px',
                      padding: '0 8px',
                      borderRadius: '6px',
                      border: '1px solid var(--line)',
                      background: 'var(--bg)',
                      color: 'var(--fg)',
                      fontSize: '12px',
                    }}
                  >
                    {TRANSFER_SOLVENTS.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div style={{ marginTop: '8px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                <span style={{ fontSize: '11.5px', color: 'var(--fg2)' }}>Tip size:</span>
                <select
                  value={tipType}
                  onChange={(e) => setTipType(e.target.value as 'auto' | '50ul' | '300ul' | '1000ul')}
                  style={{
                    height: '28px',
                    padding: '0 8px',
                    borderRadius: '6px',
                    border: '1px solid var(--line)',
                    background: 'var(--bg)',
                    color: 'var(--fg)',
                    fontSize: '12px',
                  }}
                >
                  <option value="auto">Auto ({effectiveTip.replace('ul', ' µL')})</option>
                  <option value="50ul">50 µL tip</option>
                  <option value="300ul">300 µL tip</option>
                  <option value="1000ul">1000 µL tip</option>
                </select>
              </div>
              {singleVolumeInvalid && (
                <div style={{ fontSize: '11px', color: 'var(--bad)', fontWeight: 600, marginTop: '6px' }}>
                  {volumeUl > 1000
                    ? 'Single-pass transfers are limited to 1000 µL max.'
                    : `Volume (${volumeUl} µL) exceeds the selected ${singleTipCap} µL tip capacity — pick a larger tip or Auto.`}
                </div>
              )}
            </div>
          </div>

          {singleHighSrcZRisk && (
            <div
              style={{
                padding: '9px 11px',
                borderRadius: '7px',
                marginBottom: '10px',
                background: 'color-mix(in srgb, var(--bad) 10%, var(--panel))',
                border: '1px solid var(--bad)',
                fontSize: '12px',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '8px',
                  flexWrap: 'wrap',
                  marginBottom: '6px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '7px', fontWeight: 700, color: 'var(--bad)' }}>
                  <AlertTriangle size={15} style={{ flexShrink: 0 }} />
                  <span>{singleHighSrcZRisk.headline}</span>
                </div>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => setSrcZ(singleHighSrcZRisk.recommendedZ)}
                  style={{ fontWeight: 600, whiteSpace: 'nowrap' }}
                >
                  Lower Source Z to {singleHighSrcZRisk.recommendedZ}
                </button>
              </div>
              <div style={{ color: 'var(--fg2)', marginBottom: '6px' }}>{singleHighSrcZRisk.detail}</div>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontWeight: 600 }}>
                <input
                  type="checkbox"
                  checked={singleHighZConfirmed}
                  onChange={(e) => setSingleHighZConfirmed(e.target.checked)}
                />
                <span>{singleHighSrcZRisk.confirmLabel}</span>
              </label>
            </div>
          )}

          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '10px',
              flexWrap: 'wrap',
              paddingTop: '8px',
              borderTop: '1px solid var(--line2)',
            }}
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px', fontSize: '12px' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' }}>
                <input type="checkbox" checked={pickTip} onChange={(e) => setPickTip(e.target.checked)} />
                <span>Pick fresh tip</span>
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' }}>
                <input type="checkbox" checked={prewet} onChange={(e) => setPrewet(e.target.checked)} />
                <span>Pre-wet tip</span>
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' }}>
                <input type="checkbox" checked={mixAfter} onChange={(e) => setMixAfter(e.target.checked)} />
                <span>Mix 3× after dispense</span>
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' }}>
                <input type="checkbox" checked={dropTip} onChange={(e) => setDropTip(e.target.checked)} />
                <span>Drop tip when done</span>
              </label>
            </div>

            <button
              type="button"
              className="btn sm pri"
              disabled={cmdBusy || ptActive || singleVolumeInvalid || Boolean(singleHighSrcZRisk && !singleHighZConfirmed)}
              onClick={handleRunSingle}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
            >
              <Play size={13} />
              <span>Run Single Transfer</span>
            </button>
          </div>

          <div
            style={{
              marginTop: '8px',
              fontSize: '11.5px',
              color: 'var(--fg2)',
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              flexWrap: 'wrap',
            }}
          >
            <FlaskConical size={12} style={{ color: 'var(--acc)', flexShrink: 0 }} />
            <span>
              Plan: draw <strong className="mono">{volumeUl} µL</strong> of <strong>{solvent}</strong> from{' '}
              <span className="mono">
                plate{srcPlate} {formatSingleSlot(srcPlate, srcSlot, singleSrcFmt)} (z={srcZ})
              </span>
            </span>
            <ArrowRight size={12} style={{ color: 'var(--mut)' }} />
            <span className="mono">
              plate{dstPlate} {formatSingleSlot(dstPlate, dstSlot, singleDstFmt)} (z={dstZ})
            </span>
            <span>
              with a <strong>{effectiveTip.replace('ul', ' µL')}</strong> tip (auto-probe OFF).
            </span>
          </div>
        </>
      )}

      {/* ==================== MODE B: PLATE-TO-PLATE TRANSFER ==================== */}
      {mode === 'plate' && (
        <div>
          {/* Live / Last Plate Transfer Progress Banner */}
          {ptJob && (
            <div
              style={{
                padding: '10px 12px',
                borderRadius: '8px',
                marginBottom: '12px',
                background:
                  ptJob.state === 'error'
                    ? 'color-mix(in srgb, var(--bad) 10%, var(--panel))'
                    : ptJob.state === 'paused'
                    ? 'color-mix(in srgb, var(--warn) 14%, var(--panel))'
                    : ptJob.state === 'completed'
                    ? 'color-mix(in srgb, var(--ok) 10%, var(--panel))'
                    : 'color-mix(in srgb, var(--acc) 10%, var(--panel))',
                border: `1px solid ${
                  ptJob.state === 'error'
                    ? 'var(--bad)'
                    : ptJob.state === 'paused'
                    ? 'var(--warn)'
                    : ptJob.state === 'completed'
                    ? 'var(--ok)'
                    : 'var(--acc)'
                }`,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: '10px',
                  flexWrap: 'wrap',
                  marginBottom: '6px',
                }}
              >
                <div style={{ fontSize: '12.5px', fontWeight: 700, display: 'flex', alignItems: 'center', gap: '6px' }}>
                  {ptJob.state === 'completed' ? (
                    <CheckCircle2 size={15} style={{ color: 'var(--ok)' }} />
                  ) : ptJob.state === 'error' ? (
                    <AlertTriangle size={15} style={{ color: 'var(--bad)' }} />
                  ) : ptJob.state === 'paused' ? (
                    <AlertTriangle size={15} style={{ color: 'var(--warn)' }} />
                  ) : (
                    <FlaskConical size={15} style={{ color: 'var(--acc)' }} />
                  )}
                  <span>{ptJob.message}</span>
                </div>

                <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                  <span className="mono" style={{ fontSize: '12px', fontWeight: 700 }}>
                    {ptJob.completedWells} / {ptJob.totalWells} wells
                  </span>
                  {ptActive ? (
                    ptJob.state === 'paused' ? (
                      <>
                        {ptJob.pauseReason === 'tip_rack_empty' ? (
                          <button
                            type="button"
                            className="btn sm"
                            onClick={() =>
                              onRunCommand('plate_transfer_resume', {
                                reload_tip_type: ptJob.waitingTipType || ptJob.tipType,
                              })
                            }
                            style={{
                              background: 'var(--ok)',
                              color: '#ffffff',
                              borderColor: 'var(--ok)',
                              fontWeight: 700,
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '5px',
                            }}
                          >
                            <Play size={12} />
                            <span>
                              Refill {(ptJob.waitingTipType || ptJob.tipType).replace('ul', ' µL')} Rack &amp; Resume
                            </span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn sm"
                            onClick={() => onRunCommand('plate_transfer_resume', {})}
                            style={{
                              background: 'var(--ok)',
                              color: '#ffffff',
                              borderColor: 'var(--ok)',
                              fontWeight: 700,
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '5px',
                            }}
                          >
                            <Play size={12} />
                            <span>Resume Transfer</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => onRunCommand('plate_transfer_stop')}
                          style={{
                            background: 'var(--bad)',
                            color: '#ffffff',
                            borderColor: 'var(--bad)',
                            fontWeight: 700,
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '5px',
                          }}
                        >
                          <Square size={12} />
                          <span>Stop</span>
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => onRunCommand('plate_transfer_pause')}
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
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => onRunCommand('plate_transfer_stop')}
                          style={{
                            background: 'var(--bad)',
                            color: '#ffffff',
                            borderColor: 'var(--bad)',
                            fontWeight: 700,
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '5px',
                          }}
                        >
                          <Square size={12} />
                          <span>Stop After Current Well</span>
                        </button>
                      </>
                    )
                  ) : (
                    ptRemainingUnfinished > 0 && (
                      <button
                        type="button"
                        className="btn sm"
                        onClick={selectRemainingFromLastJob}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}
                      >
                        <RotateCcw size={12} />
                        <span>Select Remaining {ptRemainingUnfinished} Wells</span>
                      </button>
                    )
                  )}
                </div>
              </div>

              {/* Explicit Refill Action Prompt when paused for empty tip rack */}
              {ptActive && ptJob.state === 'paused' && ptJob.pauseReason === 'tip_rack_empty' && (
                <div
                  style={{
                    marginBottom: '8px',
                    padding: '8px 10px',
                    borderRadius: '6px',
                    background: 'var(--panel)',
                    border: '1px solid var(--warn)',
                    fontSize: '12px',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '10px',
                    flexWrap: 'wrap',
                  }}
                >
                  <span>
                    <strong>Action needed:</strong> The{' '}
                    <strong>{(ptJob.waitingTipType || ptJob.tipType).replace('ul', ' µL')}</strong> tip rack is empty
                    (Zeus is safely raised at traverse height). Replace with a full box on the deck, then click{' '}
                    <strong>Refill &amp; Resume</strong> to finish the remaining{' '}
                    <strong>{Math.max(1, ptJob.totalWells - ptJob.completedWells)}</strong> well(s).
                  </span>
                </div>
              )}

              <div
                style={{
                  height: '7px',
                  borderRadius: '999px',
                  background: 'var(--bg)',
                  overflow: 'hidden',
                  border: '1px solid var(--line2)',
                }}
              >
                <div
                  style={{
                    width: `${
                      ptJob.totalWells > 0
                        ? Math.round((ptJob.completedWells / ptJob.totalWells) * 100)
                        : 0
                    }%`,
                    height: '100%',
                    background:
                      ptJob.state === 'error'
                        ? 'var(--bad)'
                        : ptJob.state === 'paused'
                        ? 'var(--warn)'
                        : ptJob.state === 'completed'
                        ? 'var(--ok)'
                        : 'var(--acc)',
                    transition: 'width 0.3s ease',
                  }}
                />
              </div>
            </div>
          )}

          {/* Source & Destination Plates + Swap + Volume/Solvent/Tip */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 245px), 1fr))',
              gap: '10px',
              marginBottom: '10px',
            }}
          >
            {/* Source Plate & Format */}
            <div
              style={{
                padding: '10px 12px',
                borderRadius: '8px',
                background: 'var(--panel)',
                border: '1px solid var(--line)',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '7px', gap: '6px' }}>
                <span style={{ fontSize: '12px', fontWeight: 700 }}>1. Source Plate</span>
                <div style={{ display: 'flex', gap: '4px' }}>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={ptActive}
                    onClick={handleSwapPlateEndpoints}
                    title="Swap Source and Destination plates, formats, and Z depths"
                    style={{
                      fontSize: '10.5px',
                      padding: '2px 7px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '3px',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    <ArrowLeftRight size={11} /> Swap
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={ptActive}
                    onClick={() => openCalibrateForSlot(ptSrcPlate)}
                    style={{ fontSize: '10.5px', padding: '2px 7px', whiteSpace: 'nowrap' }}
                  >
                    + Calibrate
                  </button>
                </div>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                <select
                  value={ptSrcPlate}
                  disabled={ptActive}
                  onChange={(e) => {
                    const p = Number(e.target.value) as 0 | 1 | 2;
                    setPtSrcPlate(p);
                    const bestSrc = pickBestFormatForSlot(p);
                    setPtSrcPresetId(bestSrc.id);
                    setPtSrcZ(bestSrc.defaultZ);
                    if (p === ptDstPlate) {
                      const nextDst = ((p + 1) % 3) as 0 | 1 | 2;
                      setPtDstPlate(nextDst);
                      const bestDst = pickBestFormatForSlot(nextDst);
                      setPtDstPresetId(bestDst.id);
                      setPtDstZ(bestDst.defaultZ);
                    }
                  }}
                  style={{
                    width: '100%',
                    height: '30px',
                    padding: '0 8px',
                    borderRadius: '6px',
                    border: '1px solid var(--line)',
                    background: 'var(--bg)',
                    color: 'var(--fg)',
                    fontSize: '12px',
                  }}
                >
                  <option value={0}>plate0 (Plate A)</option>
                  <option value={1}>plate1 (Plate B)</option>
                  <option value={2}>plate2 (Plate C)</option>
                </select>
                <select
                  value={ptSrcFmt.id}
                  disabled={ptActive}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setPtSrcPresetId(nextId);
                    const chosen = ptSrcOpts.find((o) => o.id === nextId);
                    if (chosen) setPtSrcZ(chosen.defaultZ);
                  }}
                  style={{
                    width: '100%',
                    height: '30px',
                    padding: '0 8px',
                    borderRadius: '6px',
                    border: '1px solid var(--line)',
                    background: 'var(--bg)',
                    color: 'var(--fg)',
                    fontSize: '12px',
                  }}
                >
                  {ptSrcOpts.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name}
                    </option>
                  ))}
                </select>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '11.5px', color: 'var(--mut)' }}>
                    Aspirate Z <span className="mono" style={{ opacity: 0.85 }}>({(ptSrcZ / 10).toFixed(1)} mm)</span>
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                    {liveZ !== null && (
                      <button
                        type="button"
                        className="btn sm"
                        disabled={ptActive}
                        onClick={() => setPtSrcZ(Math.max(880, Math.min(2200, Math.round(liveZ))))}
                        title="Copy robot's current Z height into Source Aspirate Z"
                        style={{ fontSize: '10px', padding: '2px 6px', whiteSpace: 'nowrap' }}
                      >
                        Live {liveZ}
                      </button>
                    )}
                    <NumericInput
                      min={880}
                      max={2200}
                      step={10}
                      disabled={ptActive}
                      value={ptSrcZ}
                      onChange={(v) => setPtSrcZ(v)}
                      className="mono"
                      style={{
                        width: '74px',
                        height: '28px',
                        padding: '0 6px',
                        borderRadius: '6px',
                        border: '1px solid var(--line)',
                        background: 'var(--bg)',
                        color: 'var(--fg)',
                        fontSize: '12px',
                      }}
                    />
                  </div>
                </div>
              </div>
            </div>

            {/* Destination Plate & Format */}
            <div
              style={{
                padding: '10px 12px',
                borderRadius: '8px',
                background: 'var(--panel)',
                border: '1px solid var(--line)',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '7px', gap: '6px' }}>
                <span style={{ fontSize: '12px', fontWeight: 700 }}>2. Destination Plate</span>
                <button
                  type="button"
                  className="btn sm"
                  disabled={ptActive}
                  onClick={() => openCalibrateForSlot(ptDstPlate)}
                  style={{ fontSize: '10.5px', padding: '2px 7px', whiteSpace: 'nowrap' }}
                >
                  + Calibrate
                </button>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                <select
                  value={ptDstPlate}
                  disabled={ptActive}
                  onChange={(e) => {
                    const p = Number(e.target.value) as 0 | 1 | 2;
                    setPtDstPlate(p);
                    const bestDst = pickBestFormatForSlot(p);
                    setPtDstPresetId(bestDst.id);
                    setPtDstZ(bestDst.defaultZ);
                    if (p === ptSrcPlate) {
                      const nextSrc = ((p + 2) % 3) as 0 | 1 | 2;
                      setPtSrcPlate(nextSrc);
                      const bestSrc = pickBestFormatForSlot(nextSrc);
                      setPtSrcPresetId(bestSrc.id);
                      setPtSrcZ(bestSrc.defaultZ);
                    }
                  }}
                  style={{
                    width: '100%',
                    height: '30px',
                    padding: '0 8px',
                    borderRadius: '6px',
                    border: '1px solid var(--line)',
                    background: 'var(--bg)',
                    color: 'var(--fg)',
                    fontSize: '12px',
                  }}
                >
                  <option value={0}>plate0 (Plate A)</option>
                  <option value={1}>plate1 (Plate B)</option>
                  <option value={2}>plate2 (Plate C)</option>
                </select>
                <select
                  value={ptDstFmt.id}
                  disabled={ptActive}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setPtDstPresetId(nextId);
                    const chosen = ptDstOpts.find((o) => o.id === nextId);
                    if (chosen) setPtDstZ(chosen.defaultZ);
                  }}
                  style={{
                    width: '100%',
                    height: '30px',
                    padding: '0 8px',
                    borderRadius: '6px',
                    border: '1px solid var(--line)',
                    background: 'var(--bg)',
                    color: 'var(--fg)',
                    fontSize: '12px',
                  }}
                >
                  {ptDstOpts.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name}
                    </option>
                  ))}
                </select>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '11.5px', color: 'var(--mut)' }}>
                    Dispense Z <span className="mono" style={{ opacity: 0.85 }}>({(ptDstZ / 10).toFixed(1)} mm)</span>
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                    {liveZ !== null && (
                      <button
                        type="button"
                        className="btn sm"
                        disabled={ptActive}
                        onClick={() => setPtDstZ(Math.max(880, Math.min(2200, Math.round(liveZ))))}
                        title="Copy robot's current Z height into Destination Dispense Z"
                        style={{ fontSize: '10px', padding: '2px 6px', whiteSpace: 'nowrap' }}
                      >
                        Live {liveZ}
                      </button>
                    )}
                    <NumericInput
                      min={880}
                      max={2200}
                      step={10}
                      disabled={ptActive}
                      value={ptDstZ}
                      onChange={(v) => setPtDstZ(v)}
                      className="mono"
                      style={{
                        width: '74px',
                        height: '28px',
                        padding: '0 6px',
                        borderRadius: '6px',
                        border: '1px solid var(--line)',
                        background: 'var(--bg)',
                        color: 'var(--fg)',
                        fontSize: '12px',
                      }}
                    />
                  </div>
                </div>
              </div>
            </div>

            {/* Volume, Solvent, Tip */}
            <div
              style={{
                padding: '10px 12px',
                borderRadius: '8px',
                background: 'var(--panel)',
                border: '1px solid var(--line)',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '7px' }}>
                <span style={{ fontSize: '12px', fontWeight: 700 }}>3. Volume, Solvent &amp; Tip</span>
                <span className="mono" style={{ fontSize: '11px', color: 'var(--mut)' }}>
                  Total {((ptPairs.length * ptVolumeUl) / 1000).toFixed(2)} mL
                </span>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px' }}>
                <div>
                  <label style={{ fontSize: '11px', color: 'var(--mut)', display: 'block', marginBottom: '2px' }}>
                    Volume / well (µL)
                  </label>
                  <NumericInput
                    min={1}
                    max={1000}
                    step={5}
                    integer={false}
                    disabled={ptActive}
                    value={ptVolumeUl}
                    onChange={(v) => setPtVolumeUl(v)}
                    className="mono"
                    style={{
                      width: '100%',
                      height: '30px',
                      padding: '0 8px',
                      borderRadius: '6px',
                      border: '1px solid var(--line)',
                      background: 'var(--bg)',
                      color: 'var(--fg)',
                      fontSize: '12px',
                    }}
                  />
                </div>
                <div>
                  <label style={{ fontSize: '11px', color: 'var(--mut)', display: 'block', marginBottom: '2px' }}>
                    Solvent profile
                  </label>
                  <select
                    value={ptSolvent}
                    disabled={ptActive}
                    onChange={(e) => setPtSolvent(e.target.value)}
                    style={{
                      width: '100%',
                      height: '30px',
                      padding: '0 8px',
                      borderRadius: '6px',
                      border: '1px solid var(--line)',
                      background: 'var(--bg)',
                      color: 'var(--fg)',
                      fontSize: '12px',
                    }}
                  >
                    {TRANSFER_SOLVENTS.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div style={{ marginTop: '8px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                <span style={{ fontSize: '11.5px', color: 'var(--fg2)' }}>Tip size:</span>
                <select
                  value={ptTipType}
                  disabled={ptActive}
                  onChange={(e) => setPtTipType(e.target.value as 'auto' | '50ul' | '300ul' | '1000ul')}
                  style={{
                    height: '28px',
                    padding: '0 8px',
                    borderRadius: '6px',
                    border: '1px solid var(--line)',
                    background: 'var(--bg)',
                    color: 'var(--fg)',
                    fontSize: '12px',
                  }}
                >
                  <option value="auto">Auto ({ptEffectiveTip.replace('ul', ' µL')})</option>
                  <option value="50ul">50 µL tip</option>
                  <option value="300ul">300 µL tip</option>
                  <option value="1000ul">1000 µL tip</option>
                </select>
              </div>
              {ptHas96OrDenser && ptEffectiveTip === '1000ul' && (
                <div style={{ fontSize: '11px', color: 'var(--warn)', marginTop: '6px' }}>
                  Note: 96-well openings are narrow — 50 µL or 300 µL tips are safer than 1000 µL.
                </div>
              )}
              {ptVolumeInvalid && (
                <div style={{ fontSize: '11px', color: 'var(--bad)', fontWeight: 600, marginTop: '6px' }}>
                  {ptVolumeUl > 1000
                    ? 'Single-pass plate transfers are limited to 1000 µL per well.'
                    : `Volume (${ptVolumeUl} µL) exceeds the selected ${ptTipCap} µL tip capacity — pick a larger tip or Auto.`}
                </div>
              )}
            </div>
          </div>

          {/* Flexible Mapping Mode Bar */}
          <div
            style={{
              padding: '10px 12px',
              borderRadius: '8px',
              background: 'var(--panel)',
              border: '1px solid var(--line)',
              marginBottom: '10px',
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
              fontSize: '12px',
            }}
          >
            {/* Row 1: 4 Mapping Mode Buttons + Preview Toggle */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '8px',
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                <span style={{ fontWeight: 700, marginRight: '2px' }}>Layout Mapping:</span>
                {(
                  [
                    {
                      id: 'layout',
                      label: 'Keep Grid Layout',
                      tip: 'Preserve exact 2D row/col positions (e.g. 54-vial A1–F9 into 96-well A1–F9, leaving G–H & cols 10–12 empty)',
                    },
                    {
                      id: 'transpose',
                      label: 'Transpose (R↔C)',
                      tip: 'Rotate 90° by swapping rows & columns (e.g. 48-well 6×8 into 96-well columns 1–6)',
                    },
                    {
                      id: 'serial',
                      label: 'Pack Serial',
                      tip: 'Pack selected wells continuously without gaps across rows or down columns',
                    },
                    {
                      id: 'custom',
                      label: 'Custom Map',
                      tip: 'Click any source well, then click destination well(s) to assign exact custom pairs',
                    },
                  ] as const
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    disabled={ptActive}
                    className={`btn sm${ptMappingMode === m.id ? ' pri' : ''}`}
                    onClick={() => switchMappingMode(m.id)}
                    title={m.tip}
                    style={{ fontSize: '11px', padding: '3px 9px', whiteSpace: 'nowrap' }}
                  >
                    {m.label}
                  </button>
                ))}
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <span className="mono" style={{ fontSize: '11px', color: 'var(--mut)' }}>
                  {ptSrcFmt.rows}×{ptSrcFmt.cols} → {ptDstFmt.rows}×{ptDstFmt.cols} ·{' '}
                  <strong style={{ color: 'var(--fg)' }}>{ptPairs.length}</strong> transfer
                  {ptPairs.length === 1 ? '' : 's'}
                </span>
                {sameShape && ptMappingMode === 'layout' && ptDstStartWell === 0 && ptReplicates === 1 && !ptTrimSelectionOffset && (
                  <label
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '4px',
                      fontSize: '11px',
                      color: 'var(--fg2)',
                      cursor: 'pointer',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={ptShowDestPreview}
                      onChange={(e) => setPtShowDestPreview(e.target.checked)}
                    />
                    <span>Show dest plate</span>
                  </label>
                )}
              </div>
            </div>

            {/* Row 2: Contextual options for the active mapping mode */}
            {ptMappingMode !== 'custom' ? (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '10px',
                  flexWrap: 'wrap',
                  paddingTop: '6px',
                  borderTop: '1px solid var(--line2)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  {/* Start well picker */}
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '11.5px' }}>
                    <span style={{ color: 'var(--mut)' }}>
                      {ptMappingMode === 'serial' ? 'Start well:' : 'Anchor at:'}
                    </span>
                    <select
                      value={ptDstStartWell}
                      disabled={ptActive}
                      onChange={(e) => setPtDstStartWell(Number(e.target.value))}
                      className="mono"
                      style={{
                        height: '26px',
                        padding: '0 6px',
                        borderRadius: '5px',
                        border: '1px solid var(--line)',
                        background: 'var(--bg)',
                        color: 'var(--fg)',
                        fontSize: '11.5px',
                      }}
                    >
                      {Array.from({ length: dstTotalWells }, (_, idx) => (
                        <option key={idx} value={idx}>
                          {formatWellCode(idx, ptDstFmt.cols)}
                        </option>
                      ))}
                    </select>
                  </label>

                  {/* Quick 1-click placement anchors (Q1-Q4, Top-Left/Center/Bottom-Right, Left/Right) */}
                  {placementAnchors.length > 0 && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' }}>
                      {placementAnchors.map((a) => (
                        <button
                          key={a.dstIdx}
                          type="button"
                          disabled={ptActive}
                          className={`btn sm${ptDstStartWell === a.dstIdx ? ' pri' : ''}`}
                          onClick={() => setPtDstStartWell(a.dstIdx)}
                          style={{ fontSize: '10.5px', padding: '2px 7px', whiteSpace: 'nowrap' }}
                        >
                          {a.label}
                        </button>
                      ))}
                    </div>
                  )}

                  {/* Serial fill order */}
                  {ptMappingMode === 'serial' && (
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '11.5px' }}>
                      <span style={{ color: 'var(--mut)' }}>Order:</span>
                      <select
                        value={ptFillOrder}
                        disabled={ptActive}
                        onChange={(e) => setPtFillOrder(e.target.value as 'row' | 'col')}
                        style={{
                          height: '26px',
                          padding: '0 6px',
                          borderRadius: '5px',
                          border: '1px solid var(--line)',
                          background: 'var(--bg)',
                          color: 'var(--fg)',
                          fontSize: '11.5px',
                        }}
                      >
                        <option value="row">Across rows (A1 → A2…)</option>
                        <option value="col">Down columns (A1 → B1…)</option>
                      </select>
                    </label>
                  )}

                  {/* Trim leading offset toggle for layout/transpose */}
                  {(ptMappingMode === 'layout' || ptMappingMode === 'transpose') && (
                    <label
                      title="If checked, shifts your selected sub-block's top-left well onto the anchor instead of keeping empty leading rows/cols"
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                        fontSize: '11.5px',
                        color: 'var(--fg2)',
                        cursor: 'pointer',
                      }}
                    >
                      <input
                        type="checkbox"
                        disabled={ptActive}
                        checked={ptTrimSelectionOffset}
                        onChange={(e) => setPtTrimSelectionOffset(e.target.checked)}
                      />
                      <span>Align selection to anchor</span>
                    </label>
                  )}
                </div>

                {/* Replicates control */}
                <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '11.5px', color: 'var(--mut)' }}>Replicates:</span>
                  {([1, 2, 3, 4] as const).map((rep) => (
                    <button
                      key={rep}
                      type="button"
                      disabled={ptActive}
                      className={`btn sm${ptReplicates === rep ? ' pri' : ''}`}
                      onClick={() => setPtReplicates(rep)}
                      style={{ fontSize: '10.5px', padding: '2px 7px', minWidth: '28px' }}
                    >
                      {rep}×
                    </button>
                  ))}
                  {ptReplicates > 1 && ptMappingMode !== 'serial' && (
                    <select
                      value={ptReplicateLayout}
                      disabled={ptActive}
                      onChange={(e) => setPtReplicateLayout(e.target.value as ReplicateLayout)}
                      aria-label="Replicate arrangement"
                      style={{
                        height: '25px',
                        padding: '0 6px',
                        borderRadius: '5px',
                        border: '1px solid var(--line)',
                        background: 'var(--bg)',
                        color: 'var(--fg)',
                        fontSize: '11px',
                      }}
                    >
                      <option value="row">Adjacent across row</option>
                      <option value="col">Adjacent down col</option>
                      <option value="stamp">Stamp block copies</option>
                    </select>
                  )}
                </div>
              </div>
            ) : (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '8px',
                  flexWrap: 'wrap',
                  paddingTop: '6px',
                  borderTop: '1px solid var(--line2)',
                  fontSize: '11.5px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <span>
                    Active source:{' '}
                    <strong className="mono" style={{ color: 'var(--acc)' }}>
                      plate{ptSrcPlate} {formatWellCode(ptCustomActiveSrc, ptSrcFmt.cols)}
                    </strong>
                  </span>
                  <span style={{ color: 'var(--mut)' }}>
                    — click a source well on the left, then click destination well(s) on the right to add or remove pairs.
                  </span>
                </div>
                <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={ptActive || ptCustomPairs.length === 0}
                    onClick={() => setPtCustomPairs((prev) => prev.slice(0, -1))}
                    style={{ fontSize: '11px', padding: '2px 8px', whiteSpace: 'nowrap' }}
                  >
                    Undo Last
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={ptActive || ptCustomPairs.length === 0}
                    onClick={() => setPtCustomPairs([])}
                    style={{ fontSize: '11px', padding: '2px 8px', whiteSpace: 'nowrap' }}
                  >
                    Clear All Pairs
                  </button>
                </div>
              </div>
            )}
          </div>

          {ptOverflowCount > 0 && (
            <div
              style={{
                padding: '7px 10px',
                borderRadius: '7px',
                marginBottom: '10px',
                background: 'color-mix(in srgb, var(--warn) 14%, var(--panel))',
                border: '1px solid var(--warn)',
                fontSize: '11.5px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '8px',
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
                <AlertTriangle size={14} style={{ color: 'var(--warn)', flexShrink: 0 }} />
                <span>
                  <strong>{ptOverflowCount} transfer(s)</strong> fall outside the{' '}
                  {ptDstFmt.rows}×{ptDstFmt.cols} destination plate from anchor{' '}
                  <strong className="mono">{formatWellCode(ptDstStartWell, ptDstFmt.cols)}</strong> (only{' '}
                  <strong>{ptPairs.length}</strong> in-bounds will run).
                </span>
              </div>
              <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap' }}>
                {(ptMappingMode === 'layout' || ptMappingMode === 'transpose') && !ptTrimSelectionOffset && (
                  <button
                    type="button"
                    className="btn sm"
                    disabled={ptActive}
                    onClick={() => {
                      setPtTrimSelectionOffset(true);
                      setPtDstStartWell(0);
                    }}
                    style={{ fontSize: '11px', padding: '2px 8px', whiteSpace: 'nowrap' }}
                  >
                    Align Selection to A1
                  </button>
                )}
                {ptMappingMode !== 'serial' && (
                  <button
                    type="button"
                    className="btn sm"
                    disabled={ptActive}
                    onClick={() => {
                      setPtMappingMode('serial');
                      setPtDstStartWell(0);
                    }}
                    style={{ fontSize: '11px', padding: '2px 8px', whiteSpace: 'nowrap' }}
                  >
                    Switch to Pack Serial
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Interactive Well Grid(s): single grid when exact 1-to-1, side-by-side when mixed/shifted/custom */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: showDestGrid
                ? 'repeat(auto-fit, minmax(min(100%, 320px), 1fr))'
                : '1fr',
              gap: '10px',
              marginBottom: '10px',
            }}
          >
            {/* Source Plate Interactive Grid */}
            <div
              style={{
                padding: '10px 12px',
                borderRadius: '8px',
                background: 'var(--panel)',
                border: '1px solid var(--line)',
                userSelect: 'none',
              }}
              onMouseLeave={() => setPtHoveredSrc(null)}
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
                <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '12px', fontWeight: 700 }}>
                    {showDestGrid
                      ? `Source: plate${ptSrcPlate} (${ptSrcFmt.rows}×${ptSrcFmt.cols})`
                      : `4. Source Wells (${ptSelectedWells.length}/${srcTotalWells})`}
                  </span>
                  <span style={{ fontSize: '11px', color: 'var(--mut)' }}>
                    {ptMappingMode === 'custom'
                      ? 'Click a well to make it active source'
                      : showDestGrid
                      ? `${ptSelectedWells.length}/${srcTotalWells} · drag to paint, click row/col`
                      : 'Drag to paint, or click any row / column header'}
                  </span>
                </div>

                {ptMappingMode !== 'custom' && (
                  <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap', alignItems: 'center' }}>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={ptActive}
                      onClick={() =>
                        setPtSelectedWells(Array.from({ length: srcTotalWells }, (_, i) => i))
                      }
                      style={{ fontSize: '11px', padding: '2px 7px', whiteSpace: 'nowrap' }}
                    >
                      All
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={ptActive}
                      onClick={() => selectHalfCols('left')}
                      style={{ fontSize: '11px', padding: '2px 7px', whiteSpace: 'nowrap' }}
                    >
                      Left ½
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={ptActive}
                      onClick={() => selectHalfCols('right')}
                      style={{ fontSize: '11px', padding: '2px 7px', whiteSpace: 'nowrap' }}
                    >
                      Right ½
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={ptActive}
                      onClick={invertSelection}
                      style={{ fontSize: '11px', padding: '2px 7px', whiteSpace: 'nowrap' }}
                    >
                      Invert
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={ptActive}
                      onClick={() => setPtSelectedWells([])}
                      style={{ fontSize: '11px', padding: '2px 7px', whiteSpace: 'nowrap' }}
                    >
                      Clear
                    </button>
                    <span style={{ fontSize: '11px', color: 'var(--mut)', marginLeft: '3px' }}>Block:</span>
                    <input
                      type="text"
                      disabled={ptActive}
                      value={ptRangeFrom}
                      onChange={(e) => {
                        setPtRangeFrom(e.target.value.toUpperCase());
                        setPtRangeError('');
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') applyWellBlockRange();
                      }}
                      placeholder="A1"
                      className="mono"
                      aria-label="Block start well code"
                      style={{
                        width: '44px',
                        height: '25px',
                        padding: '0 5px',
                        borderRadius: '5px',
                        border: '1px solid var(--line)',
                        background: 'var(--bg)',
                        color: 'var(--fg)',
                        fontSize: '11px',
                        textAlign: 'center',
                      }}
                    />
                    <span style={{ fontSize: '11px', color: 'var(--mut)' }}>–</span>
                    <input
                      type="text"
                      disabled={ptActive}
                      value={ptRangeTo}
                      onChange={(e) => {
                        setPtRangeTo(e.target.value.toUpperCase());
                        setPtRangeError('');
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') applyWellBlockRange();
                      }}
                      placeholder={formatWellCode(srcTotalWells - 1, ptSrcFmt.cols)}
                      className="mono"
                      aria-label="Block end well code"
                      style={{
                        width: '44px',
                        height: '25px',
                        padding: '0 5px',
                        borderRadius: '5px',
                        border: '1px solid var(--line)',
                        background: 'var(--bg)',
                        color: 'var(--fg)',
                        fontSize: '11px',
                        textAlign: 'center',
                      }}
                    />
                    <button
                      type="button"
                      className="btn sm"
                      disabled={ptActive}
                      onClick={applyWellBlockRange}
                      style={{ fontSize: '11px', padding: '2px 7px', whiteSpace: 'nowrap' }}
                    >
                      Select
                    </button>
                  </div>
                )}
              </div>

              {ptRangeError && ptMappingMode !== 'custom' && (
                <div style={{ fontSize: '11px', color: 'var(--bad)', marginBottom: '6px' }}>
                  {ptRangeError}
                </div>
              )}

              <div style={{ overflowX: 'auto', paddingBottom: '2px' }}>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: `28px repeat(${ptSrcFmt.cols}, minmax(${ptSrcFmt.cols >= 12 ? '26px' : '32px'}, 1fr))`,
                    gap: '3px',
                    minWidth: `${28 + ptSrcFmt.cols * (ptSrcFmt.cols >= 12 ? 29 : 36)}px`,
                  }}
                >
                  {/* Top-left Select-All / Clear toggle + clickable Column Headers */}
                  {ptMappingMode !== 'custom' ? (
                    <button
                      type="button"
                      disabled={ptActive}
                      onClick={() =>
                        setPtSelectedWells(
                          ptSelectedWells.length === srcTotalWells
                            ? []
                            : Array.from({ length: srcTotalWells }, (_, i) => i)
                        )
                      }
                      title={ptSelectedWells.length === srcTotalWells ? 'Clear all wells' : 'Select all wells'}
                      style={{
                        height: '22px',
                        borderRadius: '4px',
                        border: '1px solid var(--line2)',
                        background: 'var(--soft)',
                        color: 'var(--mut)',
                        fontSize: '9.5px',
                        fontWeight: 700,
                        cursor: ptActive ? 'not-allowed' : 'pointer',
                        padding: 0,
                      }}
                    >
                      {ptSelectedWells.length === srcTotalWells ? '✓' : 'All'}
                    </button>
                  ) : (
                    <div style={{ height: '22px' }} />
                  )}
                  {Array.from({ length: ptSrcFmt.cols }, (_, cIdx) => {
                    const colAllSelected =
                      ptMappingMode !== 'custom' &&
                      Array.from({ length: ptSrcFmt.rows }, (_, r) => r * ptSrcFmt.cols + cIdx).every((w) =>
                        selectedSet.has(w)
                      );
                    return (
                      <button
                        key={`col-${cIdx}`}
                        type="button"
                        disabled={ptActive || ptMappingMode === 'custom'}
                        onClick={() => toggleCol(cIdx)}
                        title={ptMappingMode === 'custom' ? `Column ${cIdx + 1}` : `Toggle column ${cIdx + 1}`}
                        className="mono"
                        style={{
                          height: '22px',
                          borderRadius: '4px',
                          border: '1px solid var(--line2)',
                          background: colAllSelected ? 'var(--acc)' : 'var(--bg)',
                          color: colAllSelected ? '#ffffff' : 'var(--mut)',
                          fontSize: '10px',
                          fontWeight: 700,
                          cursor: ptActive || ptMappingMode === 'custom' ? 'default' : 'pointer',
                          padding: 0,
                        }}
                      >
                        {cIdx + 1}
                      </button>
                    );
                  })}

                  {/* Rows A..H */}
                  {Array.from({ length: ptSrcFmt.rows }, (_, rIdx) => {
                    const rLbl = rowLetter(rIdx);
                    const rowWells = Array.from({ length: ptSrcFmt.cols }, (_, c) => rIdx * ptSrcFmt.cols + c);
                    const rowAllSelected =
                      ptMappingMode !== 'custom' && rowWells.every((w) => selectedSet.has(w));
                    return (
                      <React.Fragment key={rIdx}>
                        <button
                          type="button"
                          disabled={ptActive || ptMappingMode === 'custom'}
                          onClick={() => toggleRow(rIdx)}
                          title={ptMappingMode === 'custom' ? `Row ${rLbl}` : `Toggle entire row ${rLbl}`}
                          style={{
                            height: '26px',
                            borderRadius: '4px',
                            border: '1px solid var(--line)',
                            background: rowAllSelected ? 'var(--acc)' : 'var(--bg)',
                            color: rowAllSelected ? '#ffffff' : 'var(--fg2)',
                            fontWeight: 700,
                            fontSize: '10.5px',
                            cursor: ptActive || ptMappingMode === 'custom' ? 'default' : 'pointer',
                          }}
                        >
                          {rLbl}
                        </button>
                        {rowWells.map((wellId) => {
                          const mappedDsts = srcToDstsMap.get(wellId) || [];
                          const isCustomMode = ptMappingMode === 'custom';
                          const isCustomActive = isCustomMode && ptCustomActiveSrc === wellId;
                          const isSel = isCustomMode ? mappedDsts.length > 0 : selectedSet.has(wellId);
                          const isDroppedOverflow =
                            !isCustomMode && selectedSet.has(wellId) && overflowSrcSet.has(wellId);
                          const isLinkedHover = linkedHoverSrcSet.has(wellId);
                          const isDone =
                            ptJob != null &&
                            ptJob.srcPlate === ptSrcPlate &&
                            completedSrcSet.has(wellId);
                          const isCurr =
                            ptActive &&
                            ptJob?.srcPlate === ptSrcPlate &&
                            ptJob?.currentWell === wellId;
                          const isFail =
                            ptJob?.state === 'error' &&
                            ptJob?.srcPlate === ptSrcPlate &&
                            ptJob?.failedWell === wellId;

                          let bg = 'var(--bg)';
                          let border = 'var(--line)';
                          let color = 'var(--mut)';
                          if (isFail) {
                            bg = 'color-mix(in srgb, var(--bad) 24%, var(--bg))';
                            border = 'var(--bad)';
                            color = 'var(--fg)';
                          } else if (isCurr) {
                            bg = 'var(--acc)';
                            border = 'var(--acc)';
                            color = '#ffffff';
                          } else if (isDone) {
                            bg = 'color-mix(in srgb, var(--ok) 22%, var(--bg))';
                            border = 'var(--ok)';
                            color = 'var(--fg)';
                          } else if (isCustomActive) {
                            bg = 'var(--acc)';
                            border = 'var(--fg)';
                            color = '#ffffff';
                          } else if (isDroppedOverflow) {
                            bg = 'color-mix(in srgb, var(--warn) 18%, var(--bg))';
                            border = 'var(--warn)';
                            color = 'var(--fg)';
                          } else if (isSel) {
                            bg = isLinkedHover
                              ? 'var(--acc)'
                              : 'color-mix(in srgb, var(--acc) 18%, var(--bg))';
                            border = 'var(--acc)';
                            color = isLinkedHover ? '#ffffff' : 'var(--fg)';
                          }

                          const code = formatWellCode(wellId, ptSrcFmt.cols);
                          const dstListLabel =
                            mappedDsts.length > 0
                              ? mappedDsts.map((dw) => formatWellCode(dw, ptDstFmt.cols)).join(', ')
                              : 'out of bounds';

                          return (
                            <button
                              key={wellId}
                              type="button"
                              disabled={ptActive}
                              onMouseDown={(e) => {
                                if (ptActive || e.button !== 0) return;
                                e.preventDefault();
                                if (isCustomMode) {
                                  setPtCustomActiveSrc(wellId);
                                  return;
                                }
                                const nextMode = isSel ? 'deselect' : 'select';
                                setPtDragMode(nextMode);
                                setWellSelection(wellId, nextMode === 'select');
                              }}
                              onMouseEnter={() => {
                                setPtHoveredSrc(wellId);
                                if (!isCustomMode && ptDragMode && !ptActive) {
                                  setWellSelection(wellId, ptDragMode === 'select');
                                }
                              }}
                              onKeyDown={(e) => {
                                if (e.key === ' ' || e.key === 'Enter') {
                                  e.preventDefault();
                                  if (isCustomMode) setPtCustomActiveSrc(wellId);
                                  else setWellSelection(wellId, !isSel);
                                }
                              }}
                              className="mono"
                              title={
                                isCustomMode
                                  ? mappedDsts.length > 0
                                    ? `${code} → plate${ptDstPlate} ${dstListLabel} (click to edit targets)`
                                    : `Click to select ${code} as active source`
                                  : isSel
                                  ? `${code} → plate${ptDstPlate} ${dstListLabel} (drag to paint)`
                                  : `Click or drag to select ${code}`
                              }
                              style={{
                                height: '26px',
                                borderRadius: '4px',
                                border: `${isLinkedHover || isCustomActive ? '1.5px' : '1px'} solid ${
                                  isLinkedHover || isCustomActive ? 'var(--fg)' : border
                                }`,
                                background: bg,
                                color,
                                fontSize: ptSrcFmt.cols >= 12 ? '9.5px' : '10.5px',
                                fontWeight: isSel || isCurr || isDone || isLinkedHover || isCustomActive ? 700 : 500,
                                cursor: ptActive ? 'not-allowed' : 'pointer',
                                padding: 0,
                              }}
                            >
                              {code}
                            </button>
                          );
                        })}
                      </React.Fragment>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Destination Preview Grid */}
            {showDestGrid && (
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: '8px',
                  background: 'var(--panel)',
                  border: '1px solid var(--line)',
                  userSelect: 'none',
                }}
                onMouseLeave={() => setPtHoveredDst(null)}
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
                  <div style={{ fontSize: '12px', fontWeight: 700 }}>
                    Destination: plate{ptDstPlate} ({ptDstFmt.rows}×{ptDstFmt.cols})
                  </div>
                  <span style={{ fontSize: '11px', color: 'var(--mut)' }}>
                    {linkedHoverSrcSet.size > 0 && linkedHoverDstSet.size > 0 ? (
                      <span className="mono" style={{ color: 'var(--acc)', fontWeight: 700 }}>
                        plate{ptSrcPlate}{' '}
                        {Array.from(linkedHoverSrcSet)
                          .slice(0, 4)
                          .map((sw) => formatWellCode(sw, ptSrcFmt.cols))
                          .join(', ')}{' '}
                        → plate{ptDstPlate}{' '}
                        {Array.from(linkedHoverDstSet)
                          .slice(0, 4)
                          .map((dw) => formatWellCode(dw, ptDstFmt.cols))
                          .join(', ')}
                        {linkedHoverDstSet.size > 4 ? '…' : ''}
                      </span>
                    ) : ptMappingMode === 'custom' ? (
                      <>
                        Click well to pair with{' '}
                        <strong className="mono" style={{ color: 'var(--acc)' }}>
                          {formatWellCode(ptCustomActiveSrc, ptSrcFmt.cols)}
                        </strong>
                      </>
                    ) : (
                      <>
                        Click any well to anchor (
                        <strong className="mono">{formatWellCode(ptDstStartWell, ptDstFmt.cols)}</strong>)
                      </>
                    )}
                  </span>
                </div>

                <div style={{ overflowX: 'auto', paddingBottom: '2px' }}>
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: `24px repeat(${ptDstFmt.cols}, minmax(${ptDstFmt.cols >= 12 ? '26px' : '32px'}, 1fr))`,
                      gap: '3px',
                      minWidth: `${24 + ptDstFmt.cols * (ptDstFmt.cols >= 12 ? 29 : 36)}px`,
                    }}
                  >
                    {/* Column headers for destination */}
                    <div style={{ height: '22px' }} />
                    {Array.from({ length: ptDstFmt.cols }, (_, cIdx) => (
                      <div
                        key={`dcol-${cIdx}`}
                        className="mono"
                        style={{
                          height: '22px',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          fontSize: '10px',
                          fontWeight: 700,
                          color: 'var(--mut)',
                        }}
                      >
                        {cIdx + 1}
                      </div>
                    ))}

                    {Array.from({ length: ptDstFmt.rows }, (_, rIdx) => {
                      const rLbl = rowLetter(rIdx);
                      return (
                        <React.Fragment key={rIdx}>
                          <div
                            style={{
                              height: '26px',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              fontSize: '10.5px',
                              fontWeight: 700,
                              color: 'var(--mut)',
                            }}
                          >
                            {rLbl}
                          </div>
                          {Array.from({ length: ptDstFmt.cols }, (_, cIdx) => {
                            const dstId = rIdx * ptDstFmt.cols + cIdx;
                            const mappedSrcs = dstToSrcsMap.get(dstId) || [];
                            const isMapped = mappedSrcs.length > 0;
                            const isCustomMode = ptMappingMode === 'custom';
                            const isPairedToActiveSrc =
                              isCustomMode && mappedSrcs.includes(ptCustomActiveSrc);
                            const isStart = !isCustomMode && dstId === ptDstStartWell;
                            const isLinkedHover = linkedHoverDstSet.has(dstId);
                            const isDone =
                              ptJob != null &&
                              ptJob.dstPlate === ptDstPlate &&
                              completedDstSet.has(dstId);
                            const isCurr =
                              ptActive &&
                              ptJob?.dstPlate === ptDstPlate &&
                              ptJob?.currentPair?.[1] === dstId;
                            const isFail =
                              ptJob?.state === 'error' &&
                              ptJob?.dstPlate === ptDstPlate &&
                              ptJob?.failedPair?.[1] === dstId;

                            let bg = 'var(--bg)';
                            let border = 'var(--line2)';
                            let color = 'var(--mut)';
                            if (isFail) {
                              bg = 'color-mix(in srgb, var(--bad) 24%, var(--bg))';
                              border = 'var(--bad)';
                              color = 'var(--fg)';
                            } else if (isCurr) {
                              bg = 'var(--acc)';
                              border = 'var(--acc)';
                              color = '#ffffff';
                            } else if (isDone) {
                              bg = 'color-mix(in srgb, var(--ok) 22%, var(--bg))';
                              border = 'var(--ok)';
                              color = 'var(--fg)';
                            } else if (isPairedToActiveSrc) {
                              bg = 'var(--acc)';
                              border = 'var(--fg)';
                              color = '#ffffff';
                            } else if (isMapped) {
                              bg = isLinkedHover
                                ? 'var(--acc)'
                                : 'color-mix(in srgb, var(--acc) 18%, var(--bg))';
                              border = isLinkedHover || isStart ? 'var(--fg)' : 'var(--acc)';
                              color = isLinkedHover ? '#ffffff' : 'var(--fg)';
                            } else if (isStart) {
                              border = 'var(--acc)';
                            }

                            const dstCode = formatWellCode(dstId, ptDstFmt.cols);
                            const srcListLabel = mappedSrcs
                              .map((sw) => formatWellCode(sw, ptSrcFmt.cols))
                              .join(', ');

                            return (
                              <button
                                key={dstId}
                                type="button"
                                disabled={ptActive}
                                onClick={() => {
                                  if (isCustomMode) {
                                    toggleCustomPair(ptCustomActiveSrc, dstId);
                                  } else {
                                    setPtDstStartWell(dstId);
                                  }
                                }}
                                onMouseEnter={() => setPtHoveredDst(dstId)}
                                className="mono"
                                title={
                                  isCustomMode
                                    ? isPairedToActiveSrc
                                      ? `${dstCode} paired with ${formatWellCode(ptCustomActiveSrc, ptSrcFmt.cols)} (click to remove)`
                                      : isMapped
                                      ? `${dstCode} receives ${srcListLabel} (click to also pair with ${formatWellCode(ptCustomActiveSrc, ptSrcFmt.cols)})`
                                      : `Click to pair ${formatWellCode(ptCustomActiveSrc, ptSrcFmt.cols)} → ${dstCode}`
                                    : isMapped
                                    ? `${dstCode} receives plate${ptSrcPlate} ${srcListLabel} (click to anchor here)`
                                    : `Empty well · click to anchor destination at ${dstCode}`
                                }
                                style={{
                                  height: '26px',
                                  borderRadius: '4px',
                                  border: `${isStart || isLinkedHover || isPairedToActiveSrc ? '1.5px' : '1px'} solid ${border}`,
                                  background: bg,
                                  color,
                                  fontSize: ptDstFmt.cols >= 12 ? '9.5px' : '10.5px',
                                  fontWeight:
                                    isMapped || isStart || isLinkedHover || isPairedToActiveSrc ? 700 : 400,
                                  cursor: ptActive ? 'not-allowed' : 'pointer',
                                  padding: 0,
                                }}
                              >
                                {dstCode}
                              </button>
                            );
                          })}
                        </React.Fragment>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Tip rack shortage notice — explains automatic pause & refill prompt + 1-click refill */}
          {ptTipShortage && ptMatchingRack && (
            <div
              style={{
                padding: '8px 10px',
                borderRadius: '7px',
                marginBottom: '10px',
                background: 'color-mix(in srgb, var(--warn) 14%, var(--panel))',
                border: '1px solid var(--warn)',
                fontSize: '12px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 260px' }}>
                <AlertTriangle size={15} style={{ color: 'var(--warn)', flexShrink: 0 }} />
                <span>
                  You selected <strong>{ptPairs.length} wells</strong> with fresh tips (needs{' '}
                  <strong>{ptTipsNeeded}</strong> {ptEffectiveTip.replace('ul', ' µL')} tips), and your rack has{' '}
                  <strong>{ptMatchingRack.remaining}</strong> left. You can refill now — or start anyway and the robot will{' '}
                  <strong>automatically pause at safe height</strong> when the rack runs empty and prompt you to refill &amp; resume.
                </span>
              </div>
              {!ptActive && (
                <button
                  type="button"
                  className="btn sm"
                  disabled={cmdBusy}
                  onClick={() => onRunCommand('reload_tip_rack', { tip_type: ptEffectiveTip })}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px',
                    fontWeight: 600,
                    whiteSpace: 'nowrap',
                  }}
                >
                  <RotateCcw size={12} />
                  <span>Refill {ptEffectiveTip.replace('ul', ' µL')} Rack Now (96/96)</span>
                </button>
              )}
            </div>
          )}

          {/* Dry aspiration risk confirmation gate before starting Plate-to-Plate Transfer */}
          {ptHighSrcZRisk && !ptActive && (
            <div
              style={{
                padding: '9px 11px',
                borderRadius: '7px',
                marginBottom: '10px',
                background: 'color-mix(in srgb, var(--bad) 10%, var(--panel))',
                border: '1px solid var(--bad)',
                fontSize: '12px',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '8px',
                  flexWrap: 'wrap',
                  marginBottom: '6px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '7px', fontWeight: 700, color: 'var(--bad)' }}>
                  <AlertTriangle size={15} style={{ flexShrink: 0 }} />
                  <span>{ptHighSrcZRisk.headline}</span>
                </div>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => setPtSrcZ(ptHighSrcZRisk.recommendedZ)}
                  style={{ fontWeight: 600, whiteSpace: 'nowrap' }}
                >
                  Lower Aspirate Z to {ptHighSrcZRisk.recommendedZ}
                </button>
              </div>
              <div style={{ color: 'var(--fg2)', marginBottom: '6px' }}>{ptHighSrcZRisk.detail}</div>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontWeight: 600 }}>
                <input
                  type="checkbox"
                  checked={ptHighZConfirmed}
                  onChange={(e) => setPtHighZConfirmed(e.target.checked)}
                />
                <span>{ptHighSrcZRisk.confirmLabel}</span>
              </label>
            </div>
          )}

          {/* Options + 2-step safe Start button */}
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '10px',
              flexWrap: 'wrap',
              paddingTop: '8px',
              borderTop: '1px solid var(--line2)',
            }}
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px', fontSize: '12px' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  disabled={ptActive}
                  checked={ptChangeTipEach}
                  onChange={(e) => setPtChangeTipEach(e.target.checked)}
                />
                <span>
                  <strong>Fresh tip every well</strong> (no cross-contamination)
                </span>
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  disabled={ptActive}
                  checked={ptPrewet}
                  onChange={(e) => setPtPrewet(e.target.checked)}
                />
                <span>Pre-wet tips</span>
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  disabled={ptActive}
                  checked={ptMixAfter}
                  onChange={(e) => setPtMixAfter(e.target.checked)}
                />
                <span>Mix 3× in dest</span>
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  disabled={ptActive}
                  checked={ptDropAtEnd}
                  onChange={(e) => setPtDropAtEnd(e.target.checked)}
                />
                <span>Drop tip at end</span>
              </label>
            </div>

            {ptActive ? (
              ptJob?.state === 'paused' ? (
                <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() =>
                      onRunCommand(
                        'plate_transfer_resume',
                        ptJob.pauseReason === 'tip_rack_empty'
                          ? { reload_tip_type: ptJob.waitingTipType || ptJob.tipType }
                          : {}
                      )
                    }
                    style={{
                      background: 'var(--ok)',
                      color: '#ffffff',
                      borderColor: 'var(--ok)',
                      fontWeight: 700,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                    }}
                  >
                    <Play size={13} />
                    <span>
                      {ptJob.pauseReason === 'tip_rack_empty'
                        ? `Refill ${(ptJob.waitingTipType || ptJob.tipType).replace('ul', ' µL')} Rack & Resume`
                        : 'Resume Transfer'}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => onRunCommand('plate_transfer_stop')}
                    style={{
                      background: 'var(--bad)',
                      color: '#ffffff',
                      borderColor: 'var(--bad)',
                      fontWeight: 700,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                    }}
                  >
                    <Square size={13} />
                    <span>Stop</span>
                  </button>
                </div>
              ) : (
                <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => onRunCommand('plate_transfer_pause')}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontWeight: 600 }}
                  >
                    <Pause size={13} />
                    <span>Pause</span>
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => onRunCommand('plate_transfer_stop')}
                    style={{
                      background: 'var(--bad)',
                      color: '#ffffff',
                      borderColor: 'var(--bad)',
                      fontWeight: 700,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                    }}
                  >
                    <Square size={13} />
                    <span>Stop After Current Well</span>
                  </button>
                </div>
              )
            ) : !ptConfirmStart ? (
              <button
                type="button"
                className="btn sm pri"
                disabled={cmdBusy || ptPairs.length === 0 || ptVolumeInvalid || Boolean(ptHighSrcZRisk && !ptHighZConfirmed)}
                onClick={() => setPtConfirmStart(true)}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
              >
                <Play size={13} />
                <span>Start Transfer ({ptPairs.length} Wells)</span>
              </button>
            ) : (
              <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => setPtConfirmStart(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={cmdBusy || ptPairs.length === 0 || ptVolumeInvalid || Boolean(ptHighSrcZRisk && !ptHighZConfirmed)}
                  onClick={handleStartPlateTransfer}
                  style={{
                    background: 'var(--ok)',
                    color: '#ffffff',
                    borderColor: 'var(--ok)',
                    fontWeight: 700,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                  }}
                >
                  <Play size={13} />
                  <span>Confirm: Move {ptPairs.length} Wells Now</span>
                </button>
              </div>
            )}
          </div>

          <div
            style={{
              marginTop: '8px',
              fontSize: '11.5px',
              color: 'var(--fg2)',
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              flexWrap: 'wrap',
            }}
          >
            <Grid3X3 size={12} style={{ color: 'var(--acc)', flexShrink: 0 }} />
            <span>
              Plan: copy <strong className="mono">{ptPairs.length}</strong> wells (<strong className="mono">{ptVolumeUl} µL</strong> {ptSolvent}) from{' '}
              <strong className="mono">plate{ptSrcPlate} ({ptSrcFmt.rows}×{ptSrcFmt.cols})</strong> →{' '}
              <strong className="mono">plate{ptDstPlate} ({ptDstFmt.rows}×{ptDstFmt.cols})</strong>
              {ptPairs.length > 0 && (
                <>
                  {' '}
                  (<span className="mono">
                    {formatWellCode(ptPairs[0][0], ptSrcFmt.cols)}→{formatWellCode(ptPairs[0][1], ptDstFmt.cols)}
                  </span>
                  {ptPairs.length > 1 && (
                    <>
                      {' … '}
                      <span className="mono">
                        {formatWellCode(ptPairs[ptPairs.length - 1][0], ptSrcFmt.cols)}→
                        {formatWellCode(ptPairs[ptPairs.length - 1][1], ptDstFmt.cols)}
                      </span>
                    </>
                  )}
                  )
                </>
              )}
              {' · '}Uses <strong>{ptTipsNeeded}</strong> {ptEffectiveTip.replace('ul', ' µL')} tip{ptTipsNeeded === 1 ? '' : 's'} · Est.{' '}
              <strong>{ptEstLabel}</strong>.
            </span>
          </div>
        </div>
      )}

      {/* ==================== MODE C: PLATE FORMATS & 3-CORNER CALIBRATION ==================== */}
      {mode === 'calibrate' && (
        <PlateCalibrationPanel
          hw={hw}
          cmdBusy={cmdBusy}
          ptActive={ptActive}
          initialSlot={calibrateSlotHint}
          onRunCommand={onRunCommand}
          onPresetSaved={(presetId, slot, savedZ) => {
            if (slot === ptSrcPlate) {
              setPtSrcPresetId(presetId);
              setPtSrcZ(savedZ);
            }
            if (slot === ptDstPlate) {
              setPtDstPresetId(presetId);
              setPtDstZ(savedZ);
            }
          }}
          onUseInTransfer={(presetId, slot, savedZ) => {
            if (slot === ptSrcPlate) {
              setPtSrcPresetId(presetId);
              setPtSrcZ(savedZ);
            } else {
              setPtDstPlate(slot);
              setPtDstPresetId(presetId);
              setPtDstZ(savedZ);
            }
            setMode('plate');
          }}
        />
      )}
    </div>
  );
};
