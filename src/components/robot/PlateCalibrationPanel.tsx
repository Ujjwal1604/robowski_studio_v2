import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  CheckCircle2,
  Compass,
  Crosshair,
  Edit3,
  Keyboard,
  Navigation,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  RobotHardwareState,
  RobotPlatePreset,
} from '../../engine/predictor/backendClient';
import {
  analyzeThreeCorners,
  rowLetter,
} from '../../utils/plateFormats';
import {
  parseHamiltonRck,
  type HamiltonRckData,
} from '../../utils/hamiltonRck';
import { NumericInput } from './NumericInput';

interface PlateCalibrationPanelProps {
  hw: RobotHardwareState | null;
  cmdBusy: boolean;
  ptActive: boolean;
  initialSlot?: 0 | 1 | 2;
  onRunCommand: (command: string, params?: Record<string, any>) => Promise<any>;
  onPresetSaved?: (presetId: string, slot: 0 | 1 | 2, defaultZ: number) => void;
  onUseInTransfer?: (presetId: string, slot: 0 | 1 | 2, defaultZ: number) => void;
}

type CornerKey = 'a1' | 'tr' | 'bl';

const TEMPLATES = [
  { id: '96', label: '96-well', sub: '8×12', name: '96-well microplate', rows: 8, cols: 12, defaultZ: 1850, pitch: 9.0 },
  { id: '24', label: '24-well', sub: '4×6', name: '24-well plate', rows: 4, cols: 6, defaultZ: 1950, pitch: 19.3 },
  { id: '48', label: '48-well', sub: '6×8', name: '48-well plate', rows: 6, cols: 8, defaultZ: 1900, pitch: 13.08 },
] as const;

const XY_STEPS_MM = [0.2, 0.5, 1, 2, 5, 10] as const;
const Z_STEPS = [
  { dz: 5, label: '0.5 mm' },
  { dz: 10, label: '1 mm' },
  { dz: 20, label: '2 mm' },
  { dz: 50, label: '5 mm' },
  { dz: 100, label: '10 mm' },
  { dz: 200, label: '20 mm' },
  { dz: 300, label: '30 mm' },
] as const;

const Z_QUICK_PRESETS = [
  { z: 880, label: 'Safe 880', title: 'Lift tip to safe travel height (Z = 880 / 88 mm)' },
  { z: 1500, label: '1500', title: 'Lower tip to Z = 1500 (150 mm) — high hover above plate' },
  { z: 1850, label: '1850', title: 'Lower tip to Z = 1850 (185 mm) — mid hover' },
  { z: 2050, label: '2050', title: 'Lower tip to Z = 2050 (205 mm) — near plate rim' },
  { z: 2150, label: '2150', title: 'Lower tip to Z = 2150 (215 mm) — near plate bottom' },
] as const;

const PLATE_SETUP_DRAFT_KEY = 'robowski_plate_setup_draft_v1';

interface PlateSetupDraft {
  editingId: string;
  name: string;
  plateSlot: 0 | 1 | 2;
  rows: number;
  cols: number;
  defaultZ: number;
  a1X: number;
  a1Y: number;
  trX: number;
  trY: number;
  blX: number;
  blY: number;
  capturedFlags: { a1: boolean; tr: boolean; bl: boolean };
  activeCorner: CornerKey;
  jogStepMm: number;
  jogStepZ: number;
  targetZInput: number;
  flipDeckAxes: boolean;
  showManualCoords: boolean;
  importedRck: HamiltonRckData | null;
  swapRckPitch: boolean;
}

function loadPlateSetupDraft(): Partial<PlateSetupDraft> | null {
  try {
    const raw = window.localStorage.getItem(PLATE_SETUP_DRAFT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Partial<PlateSetupDraft>) : null;
  } catch {
    return null;
  }
}

function savePlateSetupDraft(draft: PlateSetupDraft): void {
  try {
    window.localStorage.setItem(PLATE_SETUP_DRAFT_KEY, JSON.stringify(draft));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function clearPlateSetupDraft(): void {
  try {
    window.localStorage.removeItem(PLATE_SETUP_DRAFT_KEY);
  } catch {
    // Ignore storage errors
  }
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

function defaultPitchForGrid(rows: number, cols: number): number {
  if (rows === 8 && cols === 12) return 9.0;
  if (rows === 4 && cols === 6) return 19.3;
  if (rows === 6 && cols === 8) return 13.08;
  if (cols >= 10) return 9.0;
  if (cols >= 7) return 13.0;
  return 18.0;
}

export const PlateCalibrationPanel: React.FC<PlateCalibrationPanelProps> = ({
  hw,
  cmdBusy,
  ptActive,
  initialSlot = 1,
  onRunCommand,
  onPresetSaved,
  onUseInTransfer,
}) => {
  const presets = hw?.platePresets || [];
  const liveXY = hw?.currentXY || null;
  const liveZ = hw?.currentZ ?? null;
  const isConnected = Boolean(hw?.connected);
  const isHomed = Boolean(hw?.homed);
  const hardwareReady = isConnected && isHomed;

  const initialDraft = useMemo(() => loadPlateSetupDraft(), []);

  const [editingId, setEditingId] = useState<string>(() =>
    typeof initialDraft?.editingId === 'string' ? initialDraft.editingId : ''
  );
  const [lastSaved, setLastSaved] = useState<{ id: string; name: string; slot: 0 | 1 | 2; defaultZ: number } | null>(null);
  const [name, setName] = useState<string>(() =>
    typeof initialDraft?.name === 'string' && initialDraft.name ? initialDraft.name : '96-well microplate'
  );
  const [plateSlot, setPlateSlot] = useState<0 | 1 | 2>(() => {
    const s = initialDraft?.plateSlot;
    return s === 0 || s === 1 || s === 2 ? s : initialSlot;
  });
  const [rows, setRows] = useState<number>(() =>
    typeof initialDraft?.rows === 'number' && initialDraft.rows >= 1 ? clamp(Math.round(initialDraft.rows), 1, 16) : 8
  );
  const [cols, setCols] = useState<number>(() =>
    typeof initialDraft?.cols === 'number' && initialDraft.cols >= 1 ? clamp(Math.round(initialDraft.cols), 1, 24) : 12
  );
  const [defaultZ, setDefaultZ] = useState<number>(() =>
    typeof initialDraft?.defaultZ === 'number' ? clamp(Math.round(initialDraft.defaultZ), 880, 2200) : 1850
  );

  const [a1X, setA1X] = useState<number>(() => (typeof initialDraft?.a1X === 'number' ? initialDraft.a1X : 0));
  const [a1Y, setA1Y] = useState<number>(() => (typeof initialDraft?.a1Y === 'number' ? initialDraft.a1Y : 0));
  const [trX, setTrX] = useState<number>(() => (typeof initialDraft?.trX === 'number' ? initialDraft.trX : 0));
  const [trY, setTrY] = useState<number>(() => (typeof initialDraft?.trY === 'number' ? initialDraft.trY : 0));
  const [blX, setBlX] = useState<number>(() => (typeof initialDraft?.blX === 'number' ? initialDraft.blX : 0));
  const [blY, setBlY] = useState<number>(() => (typeof initialDraft?.blY === 'number' ? initialDraft.blY : 0));
  const [capturedFlags, setCapturedFlags] = useState<{ a1: boolean; tr: boolean; bl: boolean }>(() => ({
    a1: Boolean(initialDraft?.capturedFlags?.a1),
    tr: Boolean(initialDraft?.capturedFlags?.tr),
    bl: Boolean(initialDraft?.capturedFlags?.bl),
  }));

  const [activeCorner, setActiveCorner] = useState<CornerKey>(() =>
    initialDraft?.activeCorner === 'tr' || initialDraft?.activeCorner === 'bl' ? initialDraft.activeCorner : 'a1'
  );
  const [jogStepMm, setJogStepMm] = useState<number>(() =>
    typeof initialDraft?.jogStepMm === 'number' ? initialDraft.jogStepMm : 2
  );
  const [jogStepZ, setJogStepZ] = useState<number>(() =>
    typeof initialDraft?.jogStepZ === 'number' ? initialDraft.jogStepZ : 50
  );
  const [targetZInput, setTargetZInput] = useState<number>(() =>
    typeof initialDraft?.targetZInput === 'number' ? clamp(Math.round(initialDraft.targetZInput), 500, 2200) : 2050
  );
  const [flipDeckAxes, setFlipDeckAxes] = useState<boolean>(() => Boolean(initialDraft?.flipDeckAxes));
  const [keyboardNudge, setKeyboardNudge] = useState<boolean>(false);
  const [localHint, setLocalHint] = useState<string>('');
  const [showManualCoords, setShowManualCoords] = useState<boolean>(() => Boolean(initialDraft?.showManualCoords));
  const [importedRck, setImportedRck] = useState<HamiltonRckData | null>(() => initialDraft?.importedRck || null);
  const [swapRckPitch, setSwapRckPitch] = useState<boolean>(() => Boolean(initialDraft?.swapRckPitch));
  const [rckError, setRckError] = useState<string>('');
  const rckFileInputRef = useRef<HTMLInputElement | null>(null);
  const prevInitialSlotRef = useRef<0 | 1 | 2>(initialSlot);

  // Only override plateSlot when caller explicitly changes initialSlot after mount
  useEffect(() => {
    if (prevInitialSlotRef.current !== initialSlot) {
      prevInitialSlotRef.current = initialSlot;
      setPlateSlot(initialSlot);
    }
  }, [initialSlot]);

  // Persist working calibration draft across tab switches (e.g., Jog & Controls <-> Plate Setup)
  useEffect(() => {
    savePlateSetupDraft({
      editingId,
      name,
      plateSlot,
      rows,
      cols,
      defaultZ,
      a1X,
      a1Y,
      trX,
      trY,
      blX,
      blY,
      capturedFlags,
      activeCorner,
      jogStepMm,
      jogStepZ,
      targetZInput,
      flipDeckAxes,
      showManualCoords,
      importedRck,
      swapRckPitch,
    });
  }, [
    editingId,
    name,
    plateSlot,
    rows,
    cols,
    defaultZ,
    a1X,
    a1Y,
    trX,
    trY,
    blX,
    blY,
    capturedFlags,
    activeCorner,
    jogStepMm,
    jogStepZ,
    targetZInput,
    flipDeckAxes,
    showManualCoords,
    importedRck,
    swapRckPitch,
  ]);

  const topRightLabel = `A${cols}`;
  const bottomLeftLabel = `${rowLetter(rows - 1)}1`;
  const oppositeLabel = `${rowLetter(rows - 1)}${cols}`;
  const oppositeWellIdx = rows * cols - 1;
  const estPitch = defaultPitchForGrid(rows, cols);
  const colPitchEst = importedRck
    ? swapRckPitch
      ? importedRck.rowPitchMm
      : importedRck.colPitchMm
    : estPitch;
  const rowPitchEst = importedRck
    ? swapRckPitch
      ? importedRck.colPitchMm
      : importedRck.rowPitchMm
    : estPitch;

  const capturedCount =
    (capturedFlags.a1 ? 1 : 0) + (capturedFlags.tr ? 1 : 0) + (capturedFlags.bl ? 1 : 0);
  const allCornersCaptured = capturedFlags.a1 && capturedFlags.tr && capturedFlags.bl;

  const geometry = useMemo(
    () => analyzeThreeCorners(rows, cols, [a1X, a1Y], [trX, trY], [blX, blY]),
    [rows, cols, a1X, a1Y, trX, trY, blX, blY]
  );

  // Predicted TR and BL from A1 using Robowski deck orientation (-X right, -Y front by default)
  const dirSign = flipDeckAxes ? 1 : -1;
  const estimatedTrXY = useMemo<[number, number]>(() => {
    const colSpan = Math.max(0, cols - 1) * colPitchEst;
    return [
      Number(clamp(a1X + dirSign * colSpan, -435, 5).toFixed(2)),
      Number(clamp(a1Y, -415, 5).toFixed(2)),
    ];
  }, [a1X, a1Y, cols, colPitchEst, dirSign]);

  const estimatedBlXY = useMemo<[number, number]>(() => {
    const rowSpan = Math.max(0, rows - 1) * rowPitchEst;
    return [
      Number(clamp(a1X, -435, 5).toFixed(2)),
      Number(clamp(a1Y + dirSign * rowSpan, -415, 5).toFixed(2)),
    ];
  }, [a1X, a1Y, rows, rowPitchEst, dirSign]);

  const disabled = cmdBusy || ptActive;
  const motionDisabled = disabled || !hardwareReady;
  const isLowZ = liveZ !== null && liveZ > 950;

  const resetForNewPlate = () => {
    clearPlateSetupDraft();
    setEditingId('');
    setLastSaved(null);
    setImportedRck(null);
    setSwapRckPitch(false);
    setRckError('');
    setCapturedFlags({ a1: false, tr: false, bl: false });
    setActiveCorner('a1');
    setA1X(0);
    setA1Y(0);
    setTrX(0);
    setTrY(0);
    setBlX(0);
    setBlY(0);
    setLocalHint('Ready for a new plate. Jump over A1, align the tip, and capture the 3 corners.');
  };

  const applyTemplate = (tpl: (typeof TEMPLATES)[number]) => {
    setEditingId('');
    setLastSaved(null);
    setImportedRck(null);
    setSwapRckPitch(false);
    setRckError('');
    setName(tpl.name);
    setRows(tpl.rows);
    setCols(tpl.cols);
    setDefaultZ(tpl.defaultZ);
    setCapturedFlags((prev) => ({ a1: prev.a1, tr: false, bl: false }));
    setActiveCorner(capturedFlags.a1 ? 'tr' : 'a1');
    setLocalHint(`Selected ${tpl.label} (${tpl.sub}, ~${tpl.pitch} mm pitch).`);
  };

  const handleImportRckFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // Reset input value so selecting the same file again still triggers onChange
    e.target.value = '';
    if (!file) return;
    try {
      const rawText = await file.text();
      const parsed = parseHamiltonRck(rawText, file.name);
      if ('error' in parsed) {
        setRckError(parsed.error);
        setImportedRck(null);
        return;
      }
      const d = parsed.data;
      setRckError('');
      setImportedRck(d);
      setSwapRckPitch(false);
      setEditingId('');
      setLastSaved(null);
      setName(d.plateName);
      setRows(d.rows);
      setCols(d.cols);
      setCapturedFlags((prev) => ({ a1: prev.a1, tr: false, bl: false }));
      setActiveCorner(capturedFlags.a1 ? 'tr' : 'a1');
      setLocalHint(
        `Loaded Hamilton .rck "${d.fileName}" (${d.rows}×${d.cols}, ${d.colPitchMm}×${d.rowPitchMm} mm spacing). ` +
          (capturedFlags.a1
            ? `Click "Jump near A${d.cols}" or "Fill from A1" to place the other two corners, then verify the far corner & Z.`
            : 'Capture A1 on Robowski first — the app will predict the exact positions of the other two corners.')
      );
    } catch (err) {
      setRckError(err instanceof Error ? err.message : 'Could not read the selected .rck file.');
      setImportedRck(null);
    }
  };

  const handleApplyRckCornersFromA1 = () => {
    if (!importedRck || !capturedFlags.a1) return;
    setTrX(estimatedTrXY[0]);
    setTrY(estimatedTrXY[1]);
    setBlX(estimatedBlXY[0]);
    setBlY(estimatedBlXY[1]);
    setCapturedFlags({ a1: true, tr: true, bl: true });
    setLocalHint(
      `Filled ${topRightLabel} and ${bottomLeftLabel} using ${importedRck.fileName} spacing (${colPitchEst}×${rowPitchEst} mm). ` +
        `Click "Verify ${oppositeLabel}" over the far corner before saving to confirm there is no tilt, and check Z height.`
    );
  };

  const loadPresetForEdit = (p: RobotPlatePreset) => {
    setEditingId(p.id);
    setLastSaved(null);
    setImportedRck(null);
    setSwapRckPitch(false);
    setRckError('');
    setName(p.name);
    setPlateSlot(p.plateSlot);
    setRows(p.rows);
    setCols(p.cols);
    setDefaultZ(p.defaultZ);
    setA1X(p.cornerA1[0]);
    setA1Y(p.cornerA1[1]);
    setTrX(p.cornerTopRight[0]);
    setTrY(p.cornerTopRight[1]);
    setBlX(p.cornerBottomLeft[0]);
    setBlY(p.cornerBottomLeft[1]);
    setCapturedFlags({ a1: true, tr: true, bl: true });
    setActiveCorner('a1');
    setLocalHint(`Loaded "${p.name}" on plate${p.plateSlot} for editing.`);
  };

  const readAndCapture = useCallback(
    async (corner: CornerKey) => {
      const res = await onRunCommand('read_xy_position');
      const xy: [number, number] | null =
        Array.isArray(res?.data?.xy) && res.data.xy.length === 2
          ? [Number(res.data.xy[0]), Number(res.data.xy[1])]
          : Array.isArray(res?.hardware?.currentXY) && res.hardware.currentXY.length === 2
          ? [Number(res.hardware.currentXY[0]), Number(res.hardware.currentXY[1])]
          : liveXY;

      if (!xy) {
        setLocalHint('Connect & home the robot first so it can report live X, Y coordinates.');
        return;
      }

      const cx = Number(xy[0].toFixed(2));
      const cy = Number(xy[1].toFixed(2));

      if (corner === 'a1') {
        setA1X(cx);
        setA1Y(cy);
        setCapturedFlags((prev) => ({ ...prev, a1: true }));
        setActiveCorner('tr');
        setLocalHint(
          `Captured A1 (${cx.toFixed(2)}, ${cy.toFixed(2)} mm). Next: click "Jump near ${topRightLabel}" to move across the top row.`
        );
      } else if (corner === 'tr') {
        setTrX(cx);
        setTrY(cy);
        setCapturedFlags((prev) => ({ ...prev, tr: true }));
        setActiveCorner('bl');
        setLocalHint(
          `Captured ${topRightLabel} (${cx.toFixed(2)}, ${cy.toFixed(2)} mm). Next: click "Jump near ${bottomLeftLabel}" to finish the 3rd corner.`
        );
      } else {
        setBlX(cx);
        setBlY(cy);
        setCapturedFlags((prev) => ({ ...prev, bl: true }));
        setLocalHint(
          `Captured ${bottomLeftLabel} (${cx.toFixed(2)}, ${cy.toFixed(2)} mm). All 3 corners set — verify ${oppositeLabel} or save!`
        );
      }
    },
    [onRunCommand, liveXY, topRightLabel, bottomLeftLabel, oppositeLabel]
  );

  const jogXY = useCallback(
    (dx: number, dy: number) => {
      if (motionDisabled) return;
      onRunCommand('move_xy_rel', {
        dx,
        dy,
        allow_low_z: Math.max(Math.abs(dx), Math.abs(dy)) <= 10,
      });
    },
    [motionDisabled, onRunCommand]
  );

  const jogZ = useCallback(
    (dz: number) => {
      if (motionDisabled) return;
      const baseZ = liveZ ?? 880;
      const targetZ = clamp(Math.round(baseZ + dz), 500, 2200);
      setTargetZInput(targetZ);
      onRunCommand('move_z', { z: targetZ });
    },
    [motionDisabled, liveZ, onRunCommand]
  );

  const jumpToZ = useCallback(
    (zVal: number) => {
      if (motionDisabled) return;
      const safeZ = clamp(Math.round(zVal), 500, 2200);
      setTargetZInput(safeZ);
      if (safeZ === 880) {
        onRunCommand('move_z_traverse');
      } else {
        onRunCommand('move_z', { z: safeZ });
      }
    },
    [motionDisabled, onRunCommand]
  );

  // Deck-aligned D-pad vectors:
  // Standing in front of Robowski (matching RobotSimulatorStage):
  // Left = +X, Right = -X, Back/Up = +Y, Front/Down = -Y
  const dpadUp = useCallback(() => jogXY(0, flipDeckAxes ? -jogStepMm : jogStepMm), [jogXY, flipDeckAxes, jogStepMm]);
  const dpadDown = useCallback(() => jogXY(0, flipDeckAxes ? jogStepMm : -jogStepMm), [jogXY, flipDeckAxes, jogStepMm]);
  const dpadLeft = useCallback(() => jogXY(flipDeckAxes ? -jogStepMm : jogStepMm, 0), [jogXY, flipDeckAxes, jogStepMm]);
  const dpadRight = useCallback(() => jogXY(flipDeckAxes ? jogStepMm : -jogStepMm, 0), [jogXY, flipDeckAxes, jogStepMm]);

  // Opt-in keyboard nudge mode for hands-on benchside alignment
  useEffect(() => {
    if (!keyboardNudge) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === 'Escape') {
        setKeyboardNudge(false);
        return;
      }
      if (motionDisabled) return;
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        dpadUp();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        dpadDown();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        dpadLeft();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        dpadRight();
      } else if (e.key === 'PageUp' || e.key === 'w' || e.key === 'W') {
        e.preventDefault();
        jogZ(-jogStepZ);
      } else if (e.key === 'PageDown' || e.key === 's' || e.key === 'S') {
        e.preventDefault();
        jogZ(jogStepZ);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        readAndCapture(activeCorner);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [keyboardNudge, motionDisabled, dpadUp, dpadDown, dpadLeft, dpadRight, jogZ, jogStepZ, readAndCapture, activeCorner]);

  // Smart safe traverse jump to any corner (captured or estimated from A1)
  const jumpToCorner = async (corner: CornerKey | 'opp') => {
    setActiveCorner(corner === 'opp' ? activeCorner : corner);
    if (corner === 'a1') {
      if (capturedFlags.a1) {
        const safeTr = capturedFlags.tr ? [trX, trY] : estimatedTrXY;
        const safeBl = capturedFlags.bl ? [blX, blY] : estimatedBlXY;
        await onRunCommand('move_to_plate_well', {
          plate_id: plateSlot,
          well_index: 0,
          rows,
          cols,
          corner_a1: [a1X, a1Y],
          corner_top_right: safeTr,
          corner_bottom_left: safeBl,
          default_z: defaultZ,
        });
      } else {
        await onRunCommand('move_to_container', { plate_id: plateSlot, container_id: 0 });
        setLocalHint(`Moved over plate${plateSlot} A1. Lower Z, fine-nudge over well center, and click Capture A1.`);
      }
      return;
    }

    if (!capturedFlags.a1) {
      setLocalHint('Capture A1 first so the robot knows where your plate starts.');
      return;
    }

    const useTr: [number, number] = capturedFlags.tr ? [trX, trY] : estimatedTrXY;
    const useBl: [number, number] = capturedFlags.bl ? [blX, blY] : estimatedBlXY;

    const wellIndex =
      corner === 'tr' ? cols - 1 : corner === 'bl' ? (rows - 1) * cols : oppositeWellIdx;

    await onRunCommand('move_to_plate_well', {
      plate_id: plateSlot,
      well_index: wellIndex,
      rows,
      cols,
      corner_a1: [a1X, a1Y],
      corner_top_right: useTr,
      corner_bottom_left: useBl,
      default_z: defaultZ,
    });

    if (corner === 'tr' && !capturedFlags.tr) {
      setLocalHint(`Moved near estimated ${topRightLabel}. Lower Z, fine-nudge over well center, and click Capture ${topRightLabel}.`);
    } else if (corner === 'bl' && !capturedFlags.bl) {
      setLocalHint(`Moved near estimated ${bottomLeftLabel}. Lower Z, fine-nudge over well center, and click Capture ${bottomLeftLabel}.`);
    } else if (corner === 'opp') {
      setLocalHint(`Dry-run positioned over calculated ${oppositeLabel}. Lower Z to confirm the tip is dead-center.`);
    }
  };

  const handleUseCurrentZ = async () => {
    const res = await onRunCommand('read_xy_position');
    const zVal =
      typeof res?.data?.zPosition === 'number'
        ? res.data.zPosition
        : typeof res?.hardware?.currentZ === 'number'
        ? res.hardware.currentZ
        : liveZ;
    if (typeof zVal === 'number' && zVal >= 880 && zVal <= 2200) {
      setDefaultZ(Math.round(zVal));
      setLocalHint(`Set Safe Bottom Z to ${Math.round(zVal)} (${(zVal / 10).toFixed(1)} mm).`);
    } else {
      setLocalHint('Could not read live Z position — ensure the robot is connected.');
    }
  };

  const handleSavePreset = async () => {
    const cleanName = name.trim();
    if (!cleanName || !allCornersCaptured || !geometry.valid) return;
    const clampedZ = clamp(Math.round(defaultZ), 880, 2200);
    const res = await onRunCommand('save_plate_preset', {
      ...(editingId ? { id: editingId } : {}),
      name: cleanName,
      plate_slot: plateSlot,
      rows,
      cols,
      corner_a1: [a1X, a1Y],
      corner_top_right: [trX, trY],
      corner_bottom_left: [blX, blY],
      default_z: clampedZ,
    });
    if (res?.ok && res?.data?.preset?.id) {
      const savedId = res.data.preset.id as string;
      setEditingId(savedId);
      setLastSaved({ id: savedId, name: cleanName, slot: plateSlot, defaultZ: clampedZ });
      setLocalHint(`Saved "${cleanName}" on plate${plateSlot} permanently in custom_plates.json.`);
      onPresetSaved?.(savedId, plateSlot, clampedZ);
    }
  };

  const handleDeletePreset = async (p: RobotPlatePreset) => {
    const res = await onRunCommand('delete_plate_preset', { id: p.id });
    if (res?.ok && editingId === p.id) {
      resetForNewPlate();
    }
  };

  // Z gauge percentage (880 top -> 2200 bottom)
  const zGaugePct = (z: number) => clamp(((z - 880) / (2200 - 880)) * 100, 0, 100);

  const cornerRows: Array<{
    key: CornerKey;
    stepNum: number;
    label: string;
    role: string;
    x: number;
    y: number;
    captured: boolean;
    estXY: [number, number] | null;
    setX: (v: number) => void;
    setY: (v: number) => void;
  }> = [
    {
      key: 'a1',
      stepNum: 1,
      label: 'A1',
      role: 'Top-Left origin',
      x: a1X,
      y: a1Y,
      captured: capturedFlags.a1,
      estXY: null,
      setX: (v) => {
        setA1X(v);
        setCapturedFlags((p) => ({ ...p, a1: true }));
      },
      setY: (v) => {
        setA1Y(v);
        setCapturedFlags((p) => ({ ...p, a1: true }));
      },
    },
    {
      key: 'tr',
      stepNum: 2,
      label: topRightLabel,
      role: 'Top-Right (row A end)',
      x: trX,
      y: trY,
      captured: capturedFlags.tr,
      estXY: capturedFlags.a1 ? estimatedTrXY : null,
      setX: (v) => {
        setTrX(v);
        setCapturedFlags((p) => ({ ...p, tr: true }));
      },
      setY: (v) => {
        setTrY(v);
        setCapturedFlags((p) => ({ ...p, tr: true }));
      },
    },
    {
      key: 'bl',
      stepNum: 3,
      label: bottomLeftLabel,
      role: 'Bottom-Left (col 1 end)',
      x: blX,
      y: blY,
      captured: capturedFlags.bl,
      estXY: capturedFlags.a1 ? estimatedBlXY : null,
      setX: (v) => {
        setBlX(v);
        setCapturedFlags((p) => ({ ...p, bl: true }));
      },
      setY: (v) => {
        setBlY(v);
        setCapturedFlags((p) => ({ ...p, bl: true }));
      },
    },
  ];

  // Visual schematic dots (cap visual density neatly)
  const previewRows = Math.min(rows, 8);
  const previewCols = Math.min(cols, 12);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
      {/* Hardware readiness banner (only shown when disconnected or not homed) */}
      {!hardwareReady && (
        <div
          style={{
            padding: '10px 12px',
            borderRadius: '8px',
            background: 'color-mix(in srgb, var(--warn) 10%, var(--panel))',
            border: '1px solid color-mix(in srgb, var(--warn) 45%, var(--line))',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '10px',
            flexWrap: 'wrap',
            fontSize: '12px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <AlertTriangle size={15} style={{ color: 'var(--warn)', flexShrink: 0 }} />
            <span>
              {!isConnected
                ? 'Robot is disconnected — connect and home XY to jog and capture live plate corners.'
                : 'Robot is not homed yet — home XY once before moving over a plate.'}
            </span>
          </div>
          <div style={{ display: 'flex', gap: '6px' }}>
            {!isConnected && (
              <button
                type="button"
                className="btn sm pri"
                disabled={disabled}
                onClick={() => onRunCommand('init_hardware')}
                style={{ whiteSpace: 'nowrap' }}
              >
                Connect Hardware
              </button>
            )}
            {isConnected && !isHomed && (
              <button
                type="button"
                className="btn sm pri"
                disabled={disabled}
                onClick={() => onRunCommand('home_xy')}
                style={{ whiteSpace: 'nowrap' }}
              >
                Home XY Now
              </button>
            )}
          </div>
        </div>
      )}

      {/* Saved Plate Presets Strip */}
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
            gap: '8px',
            flexWrap: 'wrap',
            marginBottom: presets.length > 0 ? '8px' : '4px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px', flexWrap: 'wrap' }}>
            <span style={{ fontSize: '12px', fontWeight: 700 }}>
              Saved Plates ({presets.length})
            </span>
            <span style={{ fontSize: '11px', color: 'var(--mut)' }}>
              54-vial (6×9) is built into plate0–2 automatically
            </span>
          </div>
          {editingId && (
            <button
              type="button"
              className="btn sm"
              onClick={resetForNewPlate}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
                fontSize: '11px',
                padding: '3px 8px',
                whiteSpace: 'nowrap',
              }}
            >
              <Plus size={12} /> New Plate
            </button>
          )}
        </div>

        {presets.length === 0 ? (
          <div style={{ fontSize: '11.5px', color: 'var(--mut)' }}>
            No custom plates saved yet. Follow the 3 steps below once — the robot remembers well spacing, tilt, and safe depth for that slot.
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {presets.map((p) => {
              const farIdx = p.rows * p.cols - 1;
              const farLabel = `${rowLetter(p.rows - 1)}${p.cols}`;
              const isEditingThis = editingId === p.id;
              return (
                <div
                  key={p.id}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '8px',
                    flexWrap: 'wrap',
                    padding: '7px 10px',
                    borderRadius: '6px',
                    background: isEditingThis
                      ? 'color-mix(in srgb, var(--acc) 8%, var(--bg))'
                      : 'var(--bg)',
                    border: `1px solid ${isEditingThis ? 'var(--acc)' : 'var(--line2)'}`,
                    fontSize: '12px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                    <span className="mono" style={{ fontWeight: 700, color: 'var(--acc)', fontSize: '11.5px' }}>
                      plate{p.plateSlot}
                    </span>
                    <span style={{ fontWeight: 600 }}>{p.name}</span>
                    <span className="mono" style={{ fontSize: '11px', color: 'var(--mut)' }}>
                      {p.rows}×{p.cols} · {p.colPitchMm.toFixed(1)}×{p.rowPitchMm.toFixed(1)} mm · Z {p.defaultZ} ({(p.defaultZ / 10).toFixed(1)} mm)
                    </span>
                  </div>
                  <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={motionDisabled}
                      onClick={() =>
                        onRunCommand('move_to_plate_well', {
                          plate_id: p.plateSlot,
                          well_index: 0,
                          preset_id: p.id,
                        })
                      }
                      style={{ fontSize: '11px', padding: '3px 8px', whiteSpace: 'nowrap' }}
                    >
                      Go A1
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={motionDisabled}
                      onClick={() =>
                        onRunCommand('move_to_plate_well', {
                          plate_id: p.plateSlot,
                          well_index: farIdx,
                          preset_id: p.id,
                        })
                      }
                      style={{ fontSize: '11px', padding: '3px 8px', whiteSpace: 'nowrap' }}
                    >
                      Go {farLabel}
                    </button>
                    {onUseInTransfer && (
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => onUseInTransfer(p.id, p.plateSlot, p.defaultZ)}
                        style={{
                          fontSize: '11px',
                          padding: '3px 8px',
                          whiteSpace: 'nowrap',
                          color: 'var(--acc)',
                          borderColor: 'color-mix(in srgb, var(--acc) 45%, var(--line))',
                        }}
                      >
                        Use →
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn sm"
                      disabled={disabled}
                      onClick={() => loadPresetForEdit(p)}
                      title="Edit coordinates"
                      style={{ fontSize: '11px', padding: '3px 7px' }}
                    >
                      <Edit3 size={12} />
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={disabled}
                      onClick={() => handleDeletePreset(p)}
                      title="Delete plate preset"
                      style={{ fontSize: '11px', padding: '3px 7px', color: 'var(--bad)' }}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Main Guided 3-Corner Calibration Card */}
      <div
        style={{
          padding: '14px',
          borderRadius: '8px',
          background: 'var(--panel)',
          border: '1px solid var(--line)',
          display: 'flex',
          flexDirection: 'column',
          gap: '14px',
        }}
      >
        {/* Top Row: Step 1 — Format & Deck Slot */}
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '8px',
            flexWrap: 'wrap',
            paddingBottom: '10px',
            borderBottom: '1px solid var(--line2)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Compass size={15} style={{ color: 'var(--acc)' }} />
            <span style={{ fontSize: '13px', fontWeight: 700 }}>
              {editingId ? `Editing: ${name || 'Plate'}` : 'Calibrate Plate (3 Corners)'}
            </span>
            <span
              className="mono"
              style={{
                fontSize: '11px',
                color: allCornersCaptured ? 'var(--ok)' : 'var(--mut)',
                fontWeight: 600,
              }}
            >
              · {capturedCount}/3 corners
            </span>
          </div>

          <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap', alignItems: 'center' }}>
            {TEMPLATES.map((tpl) => {
              const active = !importedRck && rows === tpl.rows && cols === tpl.cols;
              return (
                <button
                  key={tpl.id}
                  type="button"
                  className={`btn sm${active ? ' pri' : ''}`}
                  onClick={() => applyTemplate(tpl)}
                  style={{ fontSize: '11px', padding: '3px 9px', whiteSpace: 'nowrap' }}
                >
                  {tpl.label} <span style={{ opacity: 0.75 }}>{tpl.sub}</span>
                </button>
              );
            })}
            <input
              ref={rckFileInputRef}
              type="file"
              accept=".rck,.rckx,.xml,.txt"
              onChange={handleImportRckFile}
              style={{ display: 'none' }}
              aria-label="Import Hamilton .rck labware file"
            />
            <button
              type="button"
              className={`btn sm${importedRck ? ' pri' : ''}`}
              onClick={() => rckFileInputRef.current?.click()}
              title="Import a Hamilton Vantage / VENUS .rck file to pre-fill rows, columns, and exact well spacing"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                fontSize: '11px',
                padding: '3px 9px',
                whiteSpace: 'nowrap',
              }}
            >
              <Upload size={12} />
              <span>Import .rck</span>
            </button>
          </div>
        </div>

        {/* Imported Hamilton .rck geometry summary / error */}
        {rckError && (
          <div
            style={{
              padding: '8px 10px',
              borderRadius: '6px',
              background: 'color-mix(in srgb, var(--bad) 8%, var(--bg))',
              border: '1px solid color-mix(in srgb, var(--bad) 40%, var(--line))',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '8px',
              fontSize: '11.5px',
              color: 'var(--bad)',
            }}
          >
            <span>{rckError}</span>
            <button
              type="button"
              className="btn sm"
              onClick={() => setRckError('')}
              aria-label="Dismiss .rck error"
              style={{ padding: '2px 5px' }}
            >
              <X size={12} />
            </button>
          </div>
        )}

        {importedRck && (
          <div
            style={{
              padding: '9px 11px',
              borderRadius: '6px',
              background: 'color-mix(in srgb, var(--acc) 7%, var(--bg))',
              border: '1px solid color-mix(in srgb, var(--acc) 35%, var(--line))',
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
              fontSize: '11.5px',
            }}
          >
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '8px',
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px', flexWrap: 'wrap' }}>
                <strong style={{ color: 'var(--fg)' }}>Hamilton .rck loaded</strong>
                <span className="mono" style={{ color: 'var(--acc)', fontWeight: 600 }}>
                  {importedRck.fileName}
                </span>
                <span className="mono" style={{ color: 'var(--fg2)' }}>
                  · {importedRck.rows}×{importedRck.cols} · Spacing {colPitchEst.toFixed(2)}×{rowPitchEst.toFixed(2)} mm
                  {importedRck.dimDxMm && importedRck.dimDyMm
                    ? ` · Plate ${importedRck.dimDxMm}×${importedRck.dimDyMm}${importedRck.dimDzMm ? `×${importedRck.dimDzMm}` : ''} mm`
                    : ''}
                </span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' }}>
                {Math.abs(importedRck.colPitchMm - importedRck.rowPitchMm) > 0.05 && (
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => setSwapRckPitch((s) => !s)}
                    title="Use if your plate sits rotated 90° on Robowski compared to Hamilton"
                    style={{ fontSize: '11px', padding: '3px 8px', whiteSpace: 'nowrap' }}
                  >
                    Swap X/Y pitch
                  </button>
                )}
                <button
                  type="button"
                  className="btn sm pri"
                  disabled={!capturedFlags.a1}
                  onClick={handleApplyRckCornersFromA1}
                  title={
                    capturedFlags.a1
                      ? `Fill ${topRightLabel} and ${bottomLeftLabel} from A1 using exact .rck spacing (verify ${oppositeLabel} afterwards)`
                      : 'Capture A1 on Robowski first'
                  }
                  style={{ fontSize: '11px', padding: '3px 9px', whiteSpace: 'nowrap' }}
                >
                  Fill {topRightLabel} &amp; {bottomLeftLabel} from A1
                </button>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    setImportedRck(null);
                    setSwapRckPitch(false);
                  }}
                  title="Clear imported .rck spacing"
                  aria-label="Clear imported .rck spacing"
                  style={{ padding: '2px 5px' }}
                >
                  <X size={12} />
                </button>
              </div>
            </div>
            <div style={{ color: 'var(--mut)', lineHeight: 1.4 }}>
              Exact well spacing is now used for “Jump near {topRightLabel}” and “Jump near {bottomLeftLabel}”. Still teach <strong>A1</strong> on Robowski, verify the far corner <strong>{oppositeLabel}</strong> to check for holder tilt, and confirm safe <strong>Z</strong> height.
              {importedRck.warnings.length > 0 && ` Note: ${importedRck.warnings.join(' ')}`}
            </div>
          </div>
        )}

        {/* Plate metadata compact row */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'minmax(160px, 1.8fr) minmax(145px, 1.3fr) 76px 76px',
            gap: '8px',
          }}
        >
          <label style={{ fontSize: '11px', color: 'var(--mut)' }}>
            Plate Name
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. 96-well UV plate"
              style={{
                width: '100%',
                marginTop: '3px',
                padding: '6px 8px',
                borderRadius: '6px',
                border: '1px solid var(--line)',
                background: 'var(--bg)',
                color: 'var(--fg)',
                fontSize: '12px',
              }}
            />
          </label>
          <label style={{ fontSize: '11px', color: 'var(--mut)' }}>
            Deck Slot
            <select
              value={plateSlot}
              onChange={(e) => setPlateSlot(Number(e.target.value) as 0 | 1 | 2)}
              style={{
                width: '100%',
                marginTop: '3px',
                padding: '6px 8px',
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
          </label>
          <label style={{ fontSize: '11px', color: 'var(--mut)' }}>
            Rows (A–{rowLetter(rows - 1)})
            <NumericInput
              min={1}
              max={16}
              value={rows}
              onChange={(v) => setRows(v)}
              className="mono"
              style={{
                width: '100%',
                marginTop: '3px',
                padding: '6px 8px',
                borderRadius: '6px',
                border: '1px solid var(--line)',
                background: 'var(--bg)',
                color: 'var(--fg)',
                fontSize: '12px',
              }}
            />
          </label>
          <label style={{ fontSize: '11px', color: 'var(--mut)' }}>
            Cols (1–{cols})
            <NumericInput
              min={1}
              max={24}
              value={cols}
              onChange={(v) => setCols(v)}
              className="mono"
              style={{
                width: '100%',
                marginTop: '3px',
                padding: '6px 8px',
                borderRadius: '6px',
                border: '1px solid var(--line)',
                background: 'var(--bg)',
                color: 'var(--fg)',
                fontSize: '12px',
              }}
            />
          </label>
        </div>

        {/* Benchside Two-Column Calibration Cockpit: Left = Corner Stepper + Schematic, Right = D-Pad + Z Rail */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(290px, 1fr))',
            gap: '12px',
            alignItems: 'start',
          }}
        >
          {/* LEFT: Visual Schematic + 3 Guided Corner Rows */}
          <div
            style={{
              padding: '11px',
              borderRadius: '8px',
              background: 'var(--bg)',
              border: '1px solid var(--line2)',
              display: 'flex',
              flexDirection: 'column',
              gap: '10px',
            }}
          >
            {/* Interactive Mini Plate Schematic */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
              <svg
                viewBox="0 0 184 116"
                width="172"
                height="108"
                style={{
                  flexShrink: 0,
                  borderRadius: '6px',
                  background: 'var(--soft)',
                  border: '1px solid var(--line)',
                }}
              >
                {/* Plate outline */}
                <rect
                  x="16"
                  y="14"
                  width="152"
                  height="88"
                  rx="6"
                  fill="var(--panel)"
                  stroke="var(--line)"
                  strokeWidth="1.2"
                />
                {/* Guide vectors A1 -> TR and A1 -> BL */}
                <line
                  x1="30"
                  y1="28"
                  x2="154"
                  y2="28"
                  stroke={capturedFlags.a1 && capturedFlags.tr ? 'var(--ok)' : 'var(--line)'}
                  strokeWidth="1.4"
                  strokeDasharray={capturedFlags.a1 && capturedFlags.tr ? undefined : '3 3'}
                />
                <line
                  x1="30"
                  y1="28"
                  x2="30"
                  y2="88"
                  stroke={capturedFlags.a1 && capturedFlags.bl ? 'var(--ok)' : 'var(--line)'}
                  strokeWidth="1.4"
                  strokeDasharray={capturedFlags.a1 && capturedFlags.bl ? undefined : '3 3'}
                />
                {/* Subtle well grid */}
                {Array.from({ length: previewRows }, (_, r) =>
                  Array.from({ length: previewCols }, (_, c) => {
                    const cx = previewCols > 1 ? 30 + (c / (previewCols - 1)) * 124 : 92;
                    const cy = previewRows > 1 ? 28 + (r / (previewRows - 1)) * 60 : 58;
                    const isCorner =
                      (r === 0 && c === 0) ||
                      (r === 0 && c === previewCols - 1) ||
                      (r === previewRows - 1 && c === 0) ||
                      (r === previewRows - 1 && c === previewCols - 1);
                    if (isCorner) return null;
                    return (
                      <circle
                        key={`${r}-${c}`}
                        cx={cx}
                        cy={cy}
                        r={previewCols >= 10 ? 2.1 : 3}
                        fill="var(--line)"
                        opacity={0.55}
                      />
                    );
                  })
                )}

                {/* Corner 1: A1 */}
                <g
                  style={{ cursor: 'pointer' }}
                  onClick={() => setActiveCorner('a1')}
                >
                  {activeCorner === 'a1' && (
                    <circle cx="30" cy="28" r="10.5" fill="none" stroke="var(--acc)" strokeWidth="1.5" />
                  )}
                  <circle
                    cx="30"
                    cy="28"
                    r="6.5"
                    fill={capturedFlags.a1 ? 'var(--ok)' : activeCorner === 'a1' ? 'var(--acc)' : 'var(--bg)'}
                    stroke={capturedFlags.a1 ? 'var(--ok)' : 'var(--acc)'}
                    strokeWidth="1.5"
                  />
                  <text
                    x="30"
                    y="31"
                    textAnchor="middle"
                    fontSize="8"
                    fontWeight="700"
                    fill={capturedFlags.a1 || activeCorner === 'a1' ? '#ffffff' : 'var(--fg)'}
                  >
                    1
                  </text>
                  <text x="30" y="10.5" textAnchor="middle" fontSize="8.5" fontWeight="700" fill="var(--fg2)">
                    A1
                  </text>
                </g>

                {/* Corner 2: Top-Right */}
                <g
                  style={{ cursor: 'pointer' }}
                  onClick={() => setActiveCorner('tr')}
                >
                  {activeCorner === 'tr' && (
                    <circle cx="154" cy="28" r="10.5" fill="none" stroke="var(--acc)" strokeWidth="1.5" />
                  )}
                  <circle
                    cx="154"
                    cy="28"
                    r="6.5"
                    fill={capturedFlags.tr ? 'var(--ok)' : activeCorner === 'tr' ? 'var(--acc)' : 'var(--bg)'}
                    stroke={capturedFlags.tr ? 'var(--ok)' : 'var(--acc)'}
                    strokeWidth="1.5"
                  />
                  <text
                    x="154"
                    y="31"
                    textAnchor="middle"
                    fontSize="8"
                    fontWeight="700"
                    fill={capturedFlags.tr || activeCorner === 'tr' ? '#ffffff' : 'var(--fg)'}
                  >
                    2
                  </text>
                  <text x="154" y="10.5" textAnchor="middle" fontSize="8.5" fontWeight="700" fill="var(--fg2)">
                    {topRightLabel}
                  </text>
                </g>

                {/* Corner 3: Bottom-Left */}
                <g
                  style={{ cursor: 'pointer' }}
                  onClick={() => setActiveCorner('bl')}
                >
                  {activeCorner === 'bl' && (
                    <circle cx="30" cy="88" r="10.5" fill="none" stroke="var(--acc)" strokeWidth="1.5" />
                  )}
                  <circle
                    cx="30"
                    cy="88"
                    r="6.5"
                    fill={capturedFlags.bl ? 'var(--ok)' : activeCorner === 'bl' ? 'var(--acc)' : 'var(--bg)'}
                    stroke={capturedFlags.bl ? 'var(--ok)' : 'var(--acc)'}
                    strokeWidth="1.5"
                  />
                  <text
                    x="30"
                    y="91"
                    textAnchor="middle"
                    fontSize="8"
                    fontWeight="700"
                    fill={capturedFlags.bl || activeCorner === 'bl' ? '#ffffff' : 'var(--fg)'}
                  >
                    3
                  </text>
                  <text x="30" y="112" textAnchor="middle" fontSize="8.5" fontWeight="700" fill="var(--fg2)">
                    {bottomLeftLabel}
                  </text>
                </g>

                {/* Calculated Opposite Corner Check */}
                <g>
                  <circle
                    cx="154"
                    cy="88"
                    r="6"
                    fill={allCornersCaptured && geometry.valid ? 'color-mix(in srgb, var(--ok) 22%, var(--panel))' : 'var(--bg)'}
                    stroke={allCornersCaptured && geometry.valid ? 'var(--ok)' : 'var(--mut)'}
                    strokeWidth="1.2"
                    strokeDasharray="2 2"
                  />
                  <text
                    x="154"
                    y="91"
                    textAnchor="middle"
                    fontSize="8"
                    fontWeight="700"
                    fill={allCornersCaptured && geometry.valid ? 'var(--ok)' : 'var(--mut)'}
                  >
                    ✓
                  </text>
                  <text x="154" y="112" textAnchor="middle" fontSize="8.5" fontWeight="600" fill="var(--mut)">
                    {oppositeLabel}
                  </text>
                </g>
              </svg>

              <div style={{ flex: 1, minWidth: '140px', display: 'flex', flexDirection: 'column', gap: '5px' }}>
                <div style={{ fontSize: '12px', fontWeight: 700 }}>
                  {!capturedFlags.a1
                    ? 'Step 1: Center tip over A1'
                    : !capturedFlags.tr
                    ? `Step 2: Center tip over ${topRightLabel}`
                    : !capturedFlags.bl
                    ? `Step 3: Center tip over ${bottomLeftLabel}`
                    : `All 3 corners captured`}
                </div>
                <div style={{ fontSize: '11.5px', color: 'var(--mut)', lineHeight: 1.45 }}>
                  {!capturedFlags.a1
                    ? `Jump to plate${plateSlot} A1, lower Z to rim height, fine-nudge until centered, then Capture.`
                    : !capturedFlags.tr
                    ? `Use "Jump near ${topRightLabel}" to zip across at safe height, then fine-align and Capture.`
                    : !capturedFlags.bl
                    ? `Use "Jump near ${bottomLeftLabel}" to move down column 1, then fine-align and Capture.`
                    : `Dry-run ${oppositeLabel} to confirm alignment, set Safe Bottom Z, and Save.`}
                </div>
                {/* Live readout strip */}
                <div
                  className="mono"
                  style={{
                    fontSize: '11px',
                    color: 'var(--fg2)',
                    paddingTop: '4px',
                    borderTop: '1px solid var(--line2)',
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: '8px',
                  }}
                >
                  <span>
                    XY:{' '}
                    <strong>
                      {liveXY ? `${liveXY[0].toFixed(2)}, ${liveXY[1].toFixed(2)}` : '—'}
                    </strong>
                  </span>
                  <span>
                    Z:{' '}
                    <strong>
                      {liveZ !== null ? `${liveZ} (${(liveZ / 10).toFixed(1)} mm)` : '—'}
                    </strong>
                  </span>
                </div>
              </div>
            </div>

            {/* 3 Corner Capture Rows */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              {cornerRows.map((c) => {
                const isActive = activeCorner === c.key;
                const canJump =
                  c.key === 'a1' || capturedFlags.a1;
                const jumpLabel =
                  c.key === 'a1'
                    ? c.captured
                      ? 'Go A1'
                      : `Jump plate${plateSlot}`
                    : c.captured
                    ? `Go ${c.label}`
                    : `Jump near ${c.label}`;

                return (
                  <div
                    key={c.key}
                    onClick={() => setActiveCorner(c.key)}
                    style={{
                      padding: '8px 10px',
                      borderRadius: '7px',
                      background: isActive
                        ? 'color-mix(in srgb, var(--acc) 7%, var(--panel))'
                        : 'var(--panel)',
                      border: `1px solid ${
                        isActive
                          ? 'var(--acc)'
                          : c.captured
                          ? 'color-mix(in srgb, var(--ok) 45%, var(--line))'
                          : 'var(--line2)'
                      }`,
                      cursor: 'pointer',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '6px',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '6px',
                        flexWrap: 'wrap',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <span
                          className="mono"
                          style={{
                            width: '18px',
                            height: '18px',
                            borderRadius: '50%',
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            fontSize: '10.5px',
                            fontWeight: 700,
                            background: c.captured
                              ? 'var(--ok)'
                              : isActive
                              ? 'var(--acc)'
                              : 'var(--soft)',
                            color: c.captured || isActive ? '#ffffff' : 'var(--mut)',
                          }}
                        >
                          {c.captured ? '✓' : c.stepNum}
                        </span>
                        <span style={{ fontSize: '12px', fontWeight: 700 }}>{c.label}</span>
                        <span style={{ fontSize: '11px', color: 'var(--mut)' }}>{c.role}</span>
                      </div>

                      <div
                        style={{ display: 'flex', gap: '5px', alignItems: 'center' }}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          className="btn sm"
                          disabled={motionDisabled || !canJump}
                          onClick={() => jumpToCorner(c.key)}
                          title={
                            c.estXY && !c.captured
                              ? `Safe traverse jump to estimated (${c.estXY[0]}, ${c.estXY[1]} mm)`
                              : `Move safely at travel height over ${c.label}`
                          }
                          style={{
                            fontSize: '11px',
                            padding: '3px 8px',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '4px',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          <Navigation size={11} />
                          <span>{jumpLabel}</span>
                        </button>
                        <button
                          type="button"
                          className={`btn sm${isActive && !c.captured ? ' pri' : ''}`}
                          disabled={motionDisabled}
                          onClick={() => readAndCapture(c.key)}
                          style={{
                            fontSize: '11px',
                            padding: '3px 9px',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '4px',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          <Crosshair size={11} />
                          <span>{c.captured ? 'Recapture' : `Capture ${c.label}`}</span>
                        </button>
                      </div>
                    </div>

                    {/* Coordinates line (clean tabular readout, or editable inputs when toggled) */}
                    {showManualCoords ? (
                      <div
                        style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px' }}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <label style={{ fontSize: '10.5px', color: 'var(--mut)', display: 'flex', alignItems: 'center', gap: '5px' }}>
                          X
                          <NumericInput
                            step={0.1}
                            integer={false}
                            value={c.x}
                            onChange={(v) => c.setX(v)}
                            className="mono"
                            style={{
                              width: '100%',
                              padding: '3px 6px',
                              borderRadius: '4px',
                              border: '1px solid var(--line)',
                              background: 'var(--bg)',
                              color: 'var(--fg)',
                              fontSize: '11.5px',
                            }}
                          />
                        </label>
                        <label style={{ fontSize: '10.5px', color: 'var(--mut)', display: 'flex', alignItems: 'center', gap: '5px' }}>
                          Y
                          <NumericInput
                            step={0.1}
                            integer={false}
                            value={c.y}
                            onChange={(v) => c.setY(v)}
                            className="mono"
                            style={{
                              width: '100%',
                              padding: '3px 6px',
                              borderRadius: '4px',
                              border: '1px solid var(--line)',
                              background: 'var(--bg)',
                              color: 'var(--fg)',
                              fontSize: '11.5px',
                            }}
                          />
                        </label>
                      </div>
                    ) : (
                      <div
                        className="mono"
                        style={{
                          fontSize: '11px',
                          color: c.captured ? 'var(--fg2)' : 'var(--mut)',
                          paddingLeft: '24px',
                        }}
                      >
                        {c.captured
                          ? `X ${c.x.toFixed(2)} mm · Y ${c.y.toFixed(2)} mm`
                          : c.estXY
                          ? `Not captured yet (est. jump ≈ ${c.estXY[0].toFixed(1)}, ${c.estXY[1].toFixed(1)} mm)`
                          : 'Not captured yet'}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <button
                type="button"
                className="btn sm"
                onClick={() => setShowManualCoords((s) => !s)}
                style={{ fontSize: '11px', padding: '2px 8px', color: 'var(--mut)' }}
              >
                {showManualCoords ? 'Hide numeric inputs' : 'Edit X, Y manually'}
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={motionDisabled}
                onClick={() => onRunCommand('read_xy_position')}
                style={{
                  fontSize: '11px',
                  padding: '2px 8px',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '4px',
                }}
              >
                <RefreshCw size={11} /> Sync Pos
              </button>
            </div>
          </div>

          {/* RIGHT: Tactile 2D Compass D-Pad + Vertical Z Control Rail */}
          <div
            style={{
              padding: '11px',
              borderRadius: '8px',
              background: 'var(--bg)',
              border: '1px solid var(--line2)',
              display: 'flex',
              flexDirection: 'column',
              gap: '10px',
            }}
          >
            {/* Header with Keyboard Nudge toggle & Flip Axes */}
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '6px',
                flexWrap: 'wrap',
              }}
            >
              <span style={{ fontSize: '12px', fontWeight: 700 }}>Jog Tip to Center</span>
              <div style={{ display: 'flex', gap: '5px', alignItems: 'center' }}>
                <button
                  type="button"
                  className={`btn sm${keyboardNudge ? ' pri' : ''}`}
                  onClick={() => setKeyboardNudge((k) => !k)}
                  title="Arrow keys move XY, W/S or PgUp/PgDn move Z, Enter captures active corner"
                  style={{
                    fontSize: '11px',
                    padding: '3px 8px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                    whiteSpace: 'nowrap',
                  }}
                >
                  <Keyboard size={12} />
                  <span>{keyboardNudge ? 'Keys On' : 'Keys Off'}</span>
                </button>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => setFlipDeckAxes((f) => !f)}
                  title="Reverse XY arrow directions if your machine orientation is mirrored"
                  style={{
                    fontSize: '10.5px',
                    padding: '3px 7px',
                    color: flipDeckAxes ? 'var(--acc)' : 'var(--mut)',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {flipDeckAxes ? 'Axes: Flipped' : 'Flip XY'}
                </button>
              </div>
            </div>

            {keyboardNudge && (
              <div
                style={{
                  fontSize: '11px',
                  color: 'var(--acc)',
                  background: 'color-mix(in srgb, var(--acc) 10%, var(--panel))',
                  padding: '5px 8px',
                  borderRadius: '5px',
                  border: '1px solid color-mix(in srgb, var(--acc) 35%, var(--line))',
                }}
              >
                Keyboard active: <strong>Arrows</strong> = XY ({jogStepMm} mm) · <strong>W / S</strong> = Z ({(jogStepZ / 10).toFixed(1)} mm) · <strong>Enter</strong> = Capture {activeCorner === 'a1' ? 'A1' : activeCorner === 'tr' ? topRightLabel : bottomLeftLabel} · <strong>Esc</strong> = Exit
              </div>
            )}

            {/* Side-by-side: 2D D-Pad (Left) + Vertical Z Rail (Right) */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: '1fr 1fr',
                gap: '10px',
                alignItems: 'stretch',
              }}
            >
              {/* XY 2D Compass D-Pad */}
              <div
                style={{
                  padding: '9px',
                  borderRadius: '7px',
                  background: 'var(--panel)',
                  border: '1px solid var(--line2)',
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'space-between',
                  gap: '8px',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: '11px', fontWeight: 700, color: 'var(--fg2)' }}>XY Fine Align</span>
                  <span
                    className="mono"
                    style={{
                      fontSize: '10px',
                      color: isLowZ ? 'var(--ok)' : 'var(--mut)',
                      fontWeight: 600,
                    }}
                  >
                    {isLowZ ? 'Low-Z direct' : 'Traverse'}
                  </span>
                </div>

                {/* 3×3 Compass Grid */}
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(3, 1fr)',
                    gap: '4px',
                    maxWidth: '176px',
                    margin: '0 auto',
                    width: '100%',
                  }}
                >
                  <div />
                  <button
                    type="button"
                    className="btn sm"
                    disabled={motionDisabled}
                    onClick={dpadUp}
                    title={`Move toward back of deck (${flipDeckAxes ? 'Y-' : 'Y+'} ${jogStepMm} mm)`}
                    style={{
                      height: '38px',
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '1px',
                      padding: '2px',
                    }}
                  >
                    <ArrowUp size={13} />
                    <span className="mono" style={{ fontSize: '9.5px', opacity: 0.8 }}>
                      {flipDeckAxes ? 'Y-' : 'Y+'}
                    </span>
                  </button>
                  <div />

                  <button
                    type="button"
                    className="btn sm"
                    disabled={motionDisabled}
                    onClick={dpadLeft}
                    title={`Move left (${flipDeckAxes ? 'X-' : 'X+'} ${jogStepMm} mm)`}
                    style={{
                      height: '38px',
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '1px',
                      padding: '2px',
                    }}
                  >
                    <ArrowLeft size={13} />
                    <span className="mono" style={{ fontSize: '9.5px', opacity: 0.8 }}>
                      {flipDeckAxes ? 'X-' : 'X+'}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={motionDisabled}
                    onClick={() => readAndCapture(activeCorner)}
                    title={`Capture ${activeCorner === 'a1' ? 'A1' : activeCorner === 'tr' ? topRightLabel : bottomLeftLabel} at current position`}
                    style={{
                      height: '38px',
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '1px',
                      padding: '2px',
                      borderColor: 'var(--acc)',
                      color: 'var(--acc)',
                    }}
                  >
                    <Crosshair size={13} />
                    <span style={{ fontSize: '9px', fontWeight: 700 }}>SET</span>
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={motionDisabled}
                    onClick={dpadRight}
                    title={`Move right (${flipDeckAxes ? 'X+' : 'X-'} ${jogStepMm} mm)`}
                    style={{
                      height: '38px',
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '1px',
                      padding: '2px',
                    }}
                  >
                    <ArrowRight size={13} />
                    <span className="mono" style={{ fontSize: '9.5px', opacity: 0.8 }}>
                      {flipDeckAxes ? 'X+' : 'X-'}
                    </span>
                  </button>

                  <div />
                  <button
                    type="button"
                    className="btn sm"
                    disabled={motionDisabled}
                    onClick={dpadDown}
                    title={`Move toward front of deck (${flipDeckAxes ? 'Y+' : 'Y-'} ${jogStepMm} mm)`}
                    style={{
                      height: '38px',
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '1px',
                      padding: '2px',
                    }}
                  >
                    <ArrowDown size={13} />
                    <span className="mono" style={{ fontSize: '9.5px', opacity: 0.8 }}>
                      {flipDeckAxes ? 'Y+' : 'Y-'}
                    </span>
                  </button>
                  <div />
                </div>

                {/* XY Step Size Selector */}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '3px', justifyContent: 'center' }}>
                  {XY_STEPS_MM.map((s) => (
                    <button
                      key={s}
                      type="button"
                      className={`btn sm${jogStepMm === s ? ' pri' : ''}`}
                      onClick={() => setJogStepMm(s)}
                      style={{ fontSize: '10.5px', padding: '2px 6px', minWidth: '30px' }}
                    >
                      {s}
                    </button>
                  ))}
                  <span style={{ fontSize: '10px', color: 'var(--mut)', alignSelf: 'center', marginLeft: '2px' }}>
                    mm
                  </span>
                </div>
              </div>

              {/* Z Vertical Height Rail */}
              <div
                style={{
                  padding: '9px',
                  borderRadius: '7px',
                  background: 'var(--panel)',
                  border: '1px solid var(--line2)',
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'space-between',
                  gap: '8px',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: '11px', fontWeight: 700, color: 'var(--fg2)' }}>Z Tip Height</span>
                  <span className="mono" style={{ fontSize: '10.5px', color: 'var(--fg)' }}>
                    {liveZ !== null ? `${liveZ}` : '—'}
                  </span>
                </div>

                {/* Quick Z Jump Presets */}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
                  {Z_QUICK_PRESETS.map((qp) => (
                    <button
                      key={qp.z}
                      type="button"
                      className="btn sm"
                      disabled={motionDisabled}
                      onClick={() => jumpToZ(qp.z)}
                      title={qp.title}
                      style={{
                        flex: '1 1 auto',
                        fontSize: '10.5px',
                        padding: '4px 6px',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {qp.label}
                    </button>
                  ))}
                </div>

                {/* Direct Go-to-Z Input (jump directly to any Z up to 2200 without leaving Plate Setup) */}
                <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
                  <NumericInput
                    aria-label="Go directly to Z height"
                    min={500}
                    max={2200}
                    step={10}
                    value={targetZInput}
                    onChange={(v) => setTargetZInput(v)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !motionDisabled) {
                        e.preventDefault();
                        const typed = Number((e.target as HTMLInputElement).value);
                        jumpToZ(Number.isFinite(typed) ? typed : targetZInput);
                      }
                    }}
                    className="mono"
                    title="Type any target Z (880 = safe travel, 2200 = max bottom) and click Go"
                    style={{
                      flex: 1,
                      minWidth: '64px',
                      height: '28px',
                      padding: '2px 7px',
                      borderRadius: '6px',
                      border: '1px solid var(--line)',
                      background: 'var(--bg)',
                      color: 'var(--fg)',
                      fontSize: '11.5px',
                      fontWeight: 600,
                    }}
                  />
                  <button
                    type="button"
                    className="btn sm pri"
                    disabled={motionDisabled}
                    onClick={() => jumpToZ(targetZInput)}
                    title={`Move tip directly to Z = ${clamp(Math.round(targetZInput), 500, 2200)}`}
                    style={{ height: '28px', fontSize: '11px', padding: '0 9px', whiteSpace: 'nowrap' }}
                  >
                    Go Z
                  </button>
                </div>

                {/* Up/Down Z Buttons + Live Depth Gauge */}
                <div style={{ display: 'flex', gap: '8px', alignItems: 'stretch' }}>
                  {/* Vertical visual Z gauge */}
                  <div
                    title={liveZ !== null ? `Current Z=${liveZ} (${(liveZ / 10).toFixed(1)} mm) · Bottom Z=${defaultZ}` : 'Z height gauge'}
                    style={{
                      width: '10px',
                      borderRadius: '5px',
                      background: 'var(--soft)',
                      border: '1px solid var(--line)',
                      position: 'relative',
                      flexShrink: 0,
                    }}
                  >
                    {/* Safe bottom Z marker */}
                    <div
                      style={{
                        position: 'absolute',
                        left: '-2px',
                        right: '-2px',
                        top: `${zGaugePct(defaultZ)}%`,
                        height: '2px',
                        background: 'var(--warn)',
                      }}
                    />
                    {/* Live Z marker */}
                    {liveZ !== null && (
                      <div
                        style={{
                          position: 'absolute',
                          left: '-3px',
                          right: '-3px',
                          top: `calc(${zGaugePct(liveZ)}% - 4px)`,
                          height: '8px',
                          borderRadius: '3px',
                          background: liveZ <= 950 ? 'var(--ok)' : 'var(--acc)',
                        }}
                      />
                    )}
                  </div>

                  <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '5px' }}>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={motionDisabled}
                      onClick={() => jogZ(-jogStepZ)}
                      style={{
                        flex: 1,
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '4px',
                        fontSize: '11.5px',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      <ArrowUp size={13} /> Raise ({(jogStepZ / 10).toFixed(1)} mm)
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={motionDisabled}
                      onClick={() => jogZ(jogStepZ)}
                      style={{
                        flex: 1,
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '4px',
                        fontSize: '11.5px',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      <ArrowDown size={13} /> Lower ({(jogStepZ / 10).toFixed(1)} mm)
                    </button>
                  </div>
                </div>

                {/* Z Step Size Selector */}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '3px', justifyContent: 'center' }}>
                  {Z_STEPS.map((z) => (
                    <button
                      key={z.dz}
                      type="button"
                      className={`btn sm${jogStepZ === z.dz ? ' pri' : ''}`}
                      onClick={() => setJogStepZ(z.dz)}
                      style={{ fontSize: '10px', padding: '2px 5px', whiteSpace: 'nowrap' }}
                    >
                      {z.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div style={{ fontSize: '11px', color: 'var(--mut)', lineHeight: 1.4 }}>
              Fine XY steps (≤ 10 mm) nudge directly at low Z without lifting so you can eyeball well center easily. Larger jumps lift to safe traverse height automatically.
            </div>
          </div>
        </div>

        {/* Step 3: Safe Bottom Z + Geometry Verification + Save Footer */}
        <div
          style={{
            padding: '10px 12px',
            borderRadius: '7px',
            background: 'var(--bg)',
            border: '1px solid var(--line2)',
            display: 'flex',
            flexDirection: 'column',
            gap: '10px',
          }}
        >
          {/* Safe Bottom Z row */}
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '10px',
              flexWrap: 'wrap',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '12px', fontWeight: 700 }}>Safe Bottom Z</span>
              <NumericInput
                min={880}
                max={2200}
                step={5}
                value={defaultZ}
                onChange={(v) => setDefaultZ(v)}
                className="mono"
                style={{
                  width: '82px',
                  padding: '5px 8px',
                  borderRadius: '6px',
                  border: '1px solid var(--line)',
                  background: 'var(--panel)',
                  color: 'var(--fg)',
                  fontSize: '12px',
                  fontWeight: 600,
                }}
              />
              <span className="mono" style={{ fontSize: '11.5px', color: 'var(--mut)' }}>
                {(defaultZ / 10).toFixed(1)} mm
              </span>
              <button
                type="button"
                className="btn sm"
                disabled={motionDisabled}
                onClick={handleUseCurrentZ}
                title="Lower tip just above the well floor, then click to save that exact depth"
                style={{ fontSize: '11px', padding: '4px 9px', whiteSpace: 'nowrap' }}
              >
                Use Current Z{liveZ !== null ? ` (${liveZ})` : ''}
              </button>
            </div>
            <span style={{ fontSize: '11px', color: 'var(--mut)' }}>
              Lower tip ~1 mm above well bottom, then click "Use Current Z"
            </span>
          </div>

          {/* Auto-calculated spacing & tilt check */}
          <div
            style={{
              padding: '8px 10px',
              borderRadius: '6px',
              fontSize: '11.5px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '8px',
              flexWrap: 'wrap',
              background: !allCornersCaptured
                ? 'var(--panel)'
                : geometry.pitchStatus === 'ok'
                ? 'color-mix(in srgb, var(--ok) 11%, var(--panel))'
                : geometry.pitchStatus === 'warn'
                ? 'color-mix(in srgb, var(--warn) 12%, var(--panel))'
                : 'color-mix(in srgb, var(--bad) 12%, var(--panel))',
              border: `1px solid ${
                !allCornersCaptured
                  ? 'var(--line2)'
                  : geometry.pitchStatus === 'ok'
                  ? 'color-mix(in srgb, var(--ok) 45%, var(--line))'
                  : geometry.pitchStatus === 'warn'
                  ? 'color-mix(in srgb, var(--warn) 50%, var(--line))'
                  : 'var(--bad)'
              }`,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
              {allCornersCaptured && geometry.pitchStatus === 'ok' ? (
                <CheckCircle2 size={14} style={{ color: 'var(--ok)', flexShrink: 0 }} />
              ) : (
                <AlertTriangle
                  size={14}
                  style={{
                    color: !allCornersCaptured
                      ? 'var(--mut)'
                      : geometry.pitchStatus === 'warn'
                      ? 'var(--warn)'
                      : 'var(--bad)',
                    flexShrink: 0,
                  }}
                />
              )}
              <span>
                {!allCornersCaptured
                  ? `Capture ${3 - capturedCount} more corner${3 - capturedCount === 1 ? '' : 's'} to calculate well spacing & verify ${oppositeLabel}.`
                  : geometry.pitchNote}
              </span>
            </div>
            {allCornersCaptured && geometry.valid && (
              <span className="mono" style={{ fontSize: '11px', color: 'var(--fg2)', whiteSpace: 'nowrap' }}>
                Tilt: {geometry.angleDeg >= 0 ? '+' : ''}
                {geometry.angleDeg.toFixed(2)}° · {oppositeLabel} ({geometry.oppositeCornerXY[0]},{' '}
                {geometry.oppositeCornerXY[1]})
              </span>
            )}
          </div>

          {/* Local feedback hint */}
          {localHint && (
            <div style={{ fontSize: '11.5px', color: 'var(--fg2)' }}>
              {localHint}
            </div>
          )}

          {/* Action Row: Dry-Run Opposite Corner + Save */}
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '8px',
              flexWrap: 'wrap',
              paddingTop: '6px',
              borderTop: '1px solid var(--line2)',
            }}
          >
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn sm"
                disabled={motionDisabled || !allCornersCaptured || !geometry.valid}
                onClick={() => jumpToCorner('opp')}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                  whiteSpace: 'nowrap',
                }}
              >
                <Navigation size={12} />
                <span>Dry-Run Check {oppositeLabel}</span>
              </button>
              {lastSaved && onUseInTransfer && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => onUseInTransfer(lastSaved.id, lastSaved.slot, lastSaved.defaultZ)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px',
                    whiteSpace: 'nowrap',
                    color: 'var(--ok)',
                    borderColor: 'var(--ok)',
                    fontWeight: 600,
                  }}
                >
                  <CheckCircle2 size={12} />
                  <span>Use "{lastSaved.name}" in Plate-to-Plate →</span>
                </button>
              )}
            </div>

            <button
              type="button"
              className="btn sm pri"
              disabled={disabled || !name.trim() || !allCornersCaptured || !geometry.valid}
              onClick={handleSavePreset}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                whiteSpace: 'nowrap',
              }}
            >
              <Save size={12} />
              <span>{editingId ? 'Update Plate Preset' : 'Save Plate Preset'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
