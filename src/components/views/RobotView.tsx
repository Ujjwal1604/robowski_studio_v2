import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertOctagon,
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Bell,
  BellOff,
  Check,
  CheckCircle2,
  ChevronDown,
  ClipboardCopy,
  Clock,
  Compass,
  Droplets,
  FlaskConical,
  Home,
  Keyboard,
  Loader2,
  Lock,
  Move,
  PauseCircle,
  RefreshCw,
  RotateCcw,
  Ruler,
  Scale,
  Server,
  ShieldAlert,
  Smartphone,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  Unlock,
  Volume2,
  VolumeX,
  Waves,
  Wrench,
  X,
} from 'lucide-react';
import { useApp } from '../../context/AppContext';
import {
  robotProfileForHood,
  surfaceHeight,
  volumeFromSurfaceHeight,
  type DiluterPlanInput,
} from '../../engine';
import {
  EXPECTED_ROBOT_AGENT_VERSION,
  cancelQueuedRobotCommand,
  fetchRobotLiveStatus,
  sendRobotCommand,
  startSimulatedRobotAgent,
  stopSimulatedRobotAgent,
  updateRobotWatchFolder,
  type RobotCommandResult,
  type RobotLiveStatus,
} from '../../engine/predictor/backendClient';
import { BenchsidePhoneRemote } from '../robot/BenchsidePhoneRemote';
import { ClickableDeckMap } from '../robot/ClickableDeckMap';
import { NanoDropPanel } from '../robot/NanoDropPanel';
import { NativeDiluterPanel } from '../robot/NativeDiluterPanel';
import { NativeReactionPanel } from '../robot/NativeReactionPanel';
import { NumericInput } from '../robot/NumericInput';
import { PreRunChecklist } from '../robot/PreRunChecklist';
import { QuickTransferCard } from '../robot/QuickTransferCard';
import { RobotSimulatorStage } from '../robot/RobotSimulatorStage';
import { ScriptRunnerPanel } from '../robot/ScriptRunnerPanel';
import {
  RobotSimulator,
  buildPlannedReactionSteps,
  formatSimWellName,
  type SimMotionHooks,
  type SimPlannedStep,
  type SimSnapshot,
  type SimSpeed,
} from '../../engine/robotSimulator';

function buildDemoSimReactionSteps(
  sequence: 'by_solvent' | 'by_vial' = 'by_solvent',
  changeTipEveryDispense = false,
  prewetTips = true
): SimPlannedStep[] {
  const vials = [0, 1, 2, 3, 4, 5];
  const reagents = [
    { name: 'Solvent (Ethanol)', srcPlate: 6, srcSlot: 0, volumeUl: 250, solvent: 'ethanol', tipType: '300ul' as const, srcZ: 1820 },
    { name: 'Reagent A', srcPlate: 3, srcSlot: 0, volumeUl: 100, solvent: 'ethanol', tipType: '300ul' as const, srcZ: 1850 },
    { name: 'Catalyst B', srcPlate: 3, srcSlot: 1, volumeUl: 35, solvent: 'ethanol', tipType: '50ul' as const, srcZ: 1880 },
  ];
  const raw: SimPlannedStep[] = [];
  if (sequence === 'by_vial') {
    for (const v of vials) {
      for (const r of reagents) {
        raw.push({
          label: `${r.name} → plate0 #${v}`,
          srcPlate: r.srcPlate,
          srcSlot: r.srcSlot,
          dstPlate: 0,
          dstSlot: v,
          volumeUl: r.volumeUl,
          solvent: r.solvent,
          tipType: r.tipType,
          srcZ: r.srcZ,
          dstZ: 2050,
          substance: r.name,
          pickTip: true,
          dropTip: true,
          prewet: prewetTips,
        });
      }
    }
  } else {
    for (const r of reagents) {
      vials.forEach((v, i) => {
        raw.push({
          label: `${r.name} → plate0 #${v}`,
          srcPlate: r.srcPlate,
          srcSlot: r.srcSlot,
          dstPlate: 0,
          dstSlot: v,
          volumeUl: r.volumeUl,
          solvent: r.solvent,
          tipType: r.tipType,
          srcZ: r.srcZ,
          dstZ: 2050,
          substance: r.name,
          pickTip: changeTipEveryDispense || i === 0,
          dropTip: changeTipEveryDispense || i === vials.length - 1,
          prewet: prewetTips && (changeTipEveryDispense || i === 0),
        });
      });
    }
  }
  return raw;
}

function parseSimWellList(startId: number, endId: number, onlyIdsRaw: string): number[] {
  const only = String(onlyIdsRaw || '')
    .split(/[,\s]+/)
    .map((s) => Number.parseInt(s.trim(), 10))
    .filter((n) => Number.isFinite(n) && n >= 0 && n <= 53);
  if (only.length > 0) return [...new Set(only)];
  const lo = Math.max(0, Math.min(53, Math.round(startId)));
  const hi = Math.max(lo, Math.min(53, Math.round(endId)));
  const out: number[] = [];
  for (let i = lo; i <= hi; i += 1) out.push(i);
  return out;
}
import {
  getMaxSlotForDeckPlate,
  resolveActiveDeckLayout,
} from '../../engine/robotDeckLayout';

function formatTimeAgo(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return 'just now';
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${Math.round(seconds)}s ago`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m ago`;
}

function formatCountdown(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '';
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
}

function formatCommandLabel(cmd: string): string {
  const map: Record<string, string> = {
    init_hardware: 'Connecting hardware',
    disconnect_hardware: 'Releasing USB ports',
    home_xy: 'Homing XY gantry',
    recover_and_home: 'Recovering & re-homing gantry',
    move_idle: 'Parking arm at idle',
    move_to_plate: 'Moving to plate slot',
    move_to_plate_well: 'Moving to plate well',
    move_xy_rel: 'Jogging XY',
    move_z: 'Moving Z height',
    move_z_rel: 'Jogging Z height',
    move_z_traverse: 'Raising to safe Z height',
    read_xy_position: 'Reading live position',
    pick_tip: 'Picking up pipette tip',
    discard_tip: 'Ejecting tip to trash',
    change_tip: 'Changing pipette tip',
    move_to_trash: 'Moving to trash bin',
    move_to_balance: 'Moving to balance',
    move_to_nanodrop: 'Moving to NanoDrop',
    aspirate: 'Aspirating liquid',
    dispense: 'Dispensing liquid',
    transfer_liquid: 'Transferring liquid',
    plate_transfer_start: 'Starting plate transfer',
    plate_transfer_pause: 'Pausing plate transfer',
    plate_transfer_resume: 'Resuming plate transfer',
    plate_transfer_stop: 'Stopping plate transfer',
    native_dilute_start: 'Starting native dilution',
    native_dilute_stop: 'Stopping native dilution',
    inspect_reaction_xlsx: 'Running pre-flight workbook check',
    native_reaction_start: 'Starting native reaction',
    native_reaction_pause: 'Pausing native reaction',
    native_reaction_resume: 'Resuming native reaction',
    native_reaction_stop: 'Stopping native reaction',
    native_reaction_skip_failed: 'Skipping failed dispense',
    native_reaction_retry_failed: 'Retrying failed dispense',
    native_reaction_skip_delay: 'Skipping reagent delay',
    resume_checkpoint: 'Resuming interrupted run',
    discard_checkpoint: 'Discarding saved checkpoint',
    run_robowski_script: 'Starting Robowski script',
    stop_robowski_script: 'Stopping Robowski script',
    save_plate_preset: 'Saving plate preset',
    delete_plate_preset: 'Deleting plate preset',
    emergency_stop: 'Sending Software Stop',
  };
  return map[cmd] || cmd.replace(/_/g, ' ');
}

function formatEtaShort(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return '< 1 min left';
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `~${mins} min left`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `~${hrs}h ${remMins}m left` : `~${hrs}h left`;
}

function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da < db ? -1 : 1;
  }
  return 0;
}

const ALERTS_STORAGE_KEY = 'robowski.robotAlerts.v1';
const PIN_SESSION_KEY = 'robowski_control_pin_session';
const RECENT_WATCH_PATHS_KEY = 'robowski.recentWatchPaths.v1';

function loadSessionPin(): string {
  try {
    return window.sessionStorage.getItem(PIN_SESSION_KEY) || '';
  } catch {
    return '';
  }
}

function loadRecentWatchPaths(): string[] {
  try {
    const raw = window.localStorage.getItem(RECENT_WATCH_PATHS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 6) : [];
  } catch {
    return [];
  }
}

interface AlertPrefs {
  enabled: boolean;
  sound: boolean;
}

function loadAlertPrefs(): AlertPrefs {
  try {
    const raw = window.localStorage.getItem(ALERTS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return { enabled: Boolean(parsed?.enabled), sound: parsed?.sound !== false };
    }
  } catch {}
  return { enabled: false, sound: true };
}

function playAlertChime(kind: 'done' | 'warn'): void {
  try {
    const AudioCtx =
      window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const notes = kind === 'done' ? [587.33, 880.0] : [440.0, 349.23];
    const now = ctx.currentTime;
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.16);
      gain.gain.setValueAtTime(0.001, now + idx * 0.16);
      gain.gain.exponentialRampToValueAtTime(0.14, now + idx * 0.16 + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.16 + 0.28);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.16);
      osc.stop(now + idx * 0.16 + 0.3);
    });
    window.setTimeout(() => {
      ctx.close().catch(() => {});
    }, 900);
  } catch {}
}

interface CalibrationBottle {
  key: string;
  label: string;
  solvent: string;
  plateId: number;
  containerId: number;
  kind: 'bottle' | 'jar';
  prepMl: number;
  expectedZ: number;
  savedZ: number | null;
}

export const RobotView: React.FC = () => {
  const {
    state,
    setState,
    run,
    backendUrl,
    backendStatus,
    setBackendPanelOpen,
    setView,
    setVisited,
    toast,
  } = useApp();

  const isConnected = Boolean(backendStatus?.connected && backendUrl);
  const profile = robotProfileForHood(state.hood);

  // 4-tab coherent robot workflow: Reaction -> Dilution -> Spectrum -> Manual & Tools
  const [robotSubTab, setRobotSubTab] = useState<'reaction' | 'dilution' | 'spectrum' | 'manual'>('reaction');

  // Live monitor state
  const [liveStatus, setLiveStatus] = useState<RobotLiveStatus | null>(null);
  const [loadingStatus, setLoadingStatus] = useState<boolean>(false);
  const [autoRefresh, setAutoRefresh] = useState<boolean>(true);
  const [selectedRunPath, setSelectedRunPath] = useState<string>('');
  const selectedRunPathRef = useRef<string>('');
  const watchPathBusyRef = useRef<boolean>(false);
  const statusReqSeqRef = useRef<number>(0);
  useEffect(() => {
    selectedRunPathRef.current = selectedRunPath;
  }, [selectedRunPath]);
  const [watchPathOpen, setWatchPathOpen] = useState<boolean>(false);
  const [watchPathInput, setWatchPathInput] = useState<string>('');
  const [watchPathBusy, setWatchPathBusy] = useState<boolean>(false);
  const [recentWatchPaths, setRecentWatchPaths] = useState<string[]>(loadRecentWatchPaths);
  const [selectedVialIdx, setSelectedVialIdx] = useState<number | null>(null);

  // Desktop & audio alert preferences
  const [alertPrefs, setAlertPrefs] = useState<AlertPrefs>(loadAlertPrefs);
  const prevAlertSnapshotRef = useRef<{
    seeded: boolean;
    state: RobotLiveStatus['state'] | null;
    percentComplete: number;
    runFile: string;
    lowRacks: Record<string, boolean>;
  }>({ seeded: false, state: null, percentComplete: 0, runFile: '', lowRacks: {} });

  // Hardware command controls state
  const [controlPin, setControlPin] = useState<string>(loadSessionPin);
  const pinInputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    try {
      if (controlPin.trim()) {
        window.sessionStorage.setItem(PIN_SESSION_KEY, controlPin);
      } else {
        window.sessionStorage.removeItem(PIN_SESSION_KEY);
      }
    } catch {}
  }, [controlPin]);

  const [cmdBusy, setCmdBusy] = useState<boolean>(false);
  const [activeCmdLabel, setActiveCmdLabel] = useState<string>('');
  const [cmdStartedAtMs, setCmdStartedAtMs] = useState<number | null>(null);
  const [cmdElapsedSec, setCmdElapsedSec] = useState<number>(0);
  const [simAgentBusy, setSimAgentBusy] = useState<boolean>(false);
  const [lastCmdResult, setLastCmdResult] = useState<RobotCommandResult | null>(null);
  const [targetPlate, setTargetPlate] = useState<number>(3);
  const [targetSlot, setTargetSlot] = useState<number>(0);
  const [jogStepMm, setJogStepMm] = useState<0.5 | 1 | 2 | 5 | 10 | 20>(5);
  const [flipJogAxes, setFlipJogAxes] = useState<boolean>(false);
  const [zStepUnits, setZStepUnits] = useState<10 | 50 | 100>(50); // 1 mm, 5 mm, 10 mm
  const [targetZInput, setTargetZInput] = useState<number>(1700);
  const [skipTipType, setSkipTipType] = useState<'50ul' | '300ul' | '1000ul'>('300ul');
  const [skipTipCount, setSkipTipCount] = useState<number>(1);

  // Tab 4 Segmented Tool Switcher, Cross-Tab Tip Popover, and Two-Tap Confirmations
  const [manualToolTab, setManualToolTab] = useState<'jog' | 'transfer' | 'calibrate' | 'wizard'>('jog');
  const [tipPopoverOpen, setTipPopoverOpen] = useState<boolean>(false);
  const tipPopoverRef = useRef<HTMLDivElement | null>(null);
  const [pendingConfirmKey, setPendingConfirmKey] = useState<string | null>(null);
  const confirmTimerRef = useRef<number | null>(null);

  const armConfirm = useCallback((key: string) => {
    if (confirmTimerRef.current) window.clearTimeout(confirmTimerRef.current);
    setPendingConfirmKey(key);
    confirmTimerRef.current = window.setTimeout(() => {
      setPendingConfirmKey((cur) => (cur === key ? null : cur));
    }, 6000);
  }, []);

  const clearConfirm = useCallback(() => {
    if (confirmTimerRef.current) window.clearTimeout(confirmTimerRef.current);
    setPendingConfirmKey(null);
  }, []);

  useEffect(() => {
    return () => {
      if (confirmTimerRef.current) window.clearTimeout(confirmTimerRef.current);
    };
  }, []);

  // Close Tip Rack Popover on outside click or Escape
  useEffect(() => {
    if (!tipPopoverOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (tipPopoverRef.current && !tipPopoverRef.current.contains(e.target as Node)) {
        setTipPopoverOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setTipPopoverOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [tipPopoverOpen]);

  // Guided Manual Liquid-Height Wizard + Keyboard Nudge Mode + Phone Remote
  const [wizardOpen, setWizardOpen] = useState<boolean>(true);
  const [wizardIdx, setWizardIdx] = useState<number>(0);
  const [wizardManualZ, setWizardManualZ] = useState<string>('');
  const [keyboardMode, setKeyboardMode] = useState<boolean>(false);
  const [remoteOpen, setRemoteOpen] = useState<boolean>(false);

  // 1-to-1 Interactive Robot Simulation Mode (works offline with zero hardware contact)
  const [simMode, setSimMode] = useState<boolean>(false);
  const simModeRef = useRef<boolean>(false);
  useEffect(() => {
    simModeRef.current = simMode;
  }, [simMode]);
  const [simSpeed, setSimSpeed] = useState<SimSpeed>(1);
  const simSpeedRef = useRef<SimSpeed>(1);
  useEffect(() => {
    simSpeedRef.current = simSpeed;
  }, [simSpeed]);
  const simRef = useRef<RobotSimulator | null>(null);
  if (!simRef.current) {
    simRef.current = new RobotSimulator(run, state.hood);
  }
  const [simSnapshot, setSimSnapshot] = useState<SimSnapshot>(() => simRef.current!.getSnapshot());
  const [replayingPlan, setReplayingPlan] = useState<boolean>(false);
  const [replayProgress, setReplayProgress] = useState<{ done: number; total: number; label: string } | null>(null);
  const replayAbortRef = useRef<boolean>(false);

  const syncSimState = useCallback(() => {
    if (simRef.current) {
      setSimSnapshot(simRef.current.getSnapshot());
    }
  }, []);

  const makeSimMotionHooks = useCallback(
    (abortCheck?: () => boolean): SimMotionHooks => ({
      getSpeed: () => simSpeedRef.current,
      isAborted: () => !simModeRef.current || Boolean(abortCheck?.()),
      onFrame: syncSimState,
    }),
    [syncSimState]
  );

  // Copy saved custom plate presets & R1 calibrated physical deck coords from live robot status into the simulator
  useEffect(() => {
    if (!simRef.current) return;
    let changed = false;
    if (liveStatus?.hardware?.platePresets) {
      simRef.current.syncPresetsFromExternal(liveStatus.hardware.platePresets);
      changed = true;
    }
    if (liveStatus?.hardware?.calibratedDeckCoords) {
      simRef.current.syncCalibratedDeckCoords(liveStatus.hardware.calibratedDeckCoords);
      changed = true;
    }
    if (changed && simMode) syncSimState();
  }, [liveStatus?.hardware?.platePresets, liveStatus?.hardware?.calibratedDeckCoords, simMode, syncSimState]);

  const handleToggleSimMode = useCallback(() => {
    const next = !simMode;
    simModeRef.current = next;
    setSimMode(next);
    if (next && simRef.current) {
      simRef.current.reset(run, state.hood, true);
      if (liveStatus?.hardware?.platePresets) {
        simRef.current.syncPresetsFromExternal(liveStatus.hardware.platePresets);
      }
      if (liveStatus?.hardware?.calibratedDeckCoords) {
        simRef.current.syncCalibratedDeckCoords(liveStatus.hardware.calibratedDeckCoords);
      }
      // Auto-connect & home virtual robot so every program tab works in 1 click
      simRef.current.executeCommand('init_hardware', {});
      setSimSnapshot(simRef.current.getSnapshot());
      setReplayProgress(null);
      setReplayingPlan(false);
      replayAbortRef.current = false;
      toast('Simulation Mode ON — virtual deck is connected, homed, and active across all tabs.');
    } else {
      replayAbortRef.current = true;
      setReplayingPlan(false);
      setReplayProgress(null);
      toast('Exited Simulation Mode.');
    }
  }, [simMode, run, state.hood, liveStatus?.hardware?.platePresets, liveStatus?.hardware?.calibratedDeckCoords, toast]);

  const handleResetSimDeck = useCallback(() => {
    replayAbortRef.current = true;
    setReplayingPlan(false);
    setReplayProgress(null);
    if (simRef.current) {
      simRef.current.reset(run, state.hood, true);
      if (liveStatus?.hardware?.calibratedDeckCoords) {
        simRef.current.syncCalibratedDeckCoords(liveStatus.hardware.calibratedDeckCoords);
      }
      setSimSnapshot(simRef.current.getSnapshot());
      toast('Virtual deck reset from your current plan.');
    }
  }, [run, state.hood, liveStatus?.hardware?.calibratedDeckCoords, toast]);

  const handleClearSimLog = useCallback(() => {
    if (simRef.current) {
      simRef.current.clearLogAndAccidents();
      setSimSnapshot(simRef.current.getSnapshot());
    }
  }, []);

  const handleStartPlanReplay = useCallback(async () => {
    if (!run || !simRef.current) {
      toast('Create a reaction plan first to replay it on the virtual deck.');
      return;
    }
    const steps = buildPlannedReactionSteps(run, state.measuredSurfaceZ);
    if (steps.length === 0) {
      toast('No liquid transfer steps found in the current plan.');
      return;
    }
    replayAbortRef.current = false;
    setReplayingPlan(true);
    const sim = simRef.current;
    const hooks = makeSimMotionHooks(() => replayAbortRef.current || sim.isPlateTransferStopRequested());

    // Auto-connect & home if disconnected and no tip is stuck
    const curHw = sim.getHardwareSnapshot();
    if (!curHw.connected || !curHw.homed) {
      setReplayProgress({ done: 0, total: steps.length, label: 'Homing virtual gantry to (0, 0)…' });
      const homeRes = await sim.executeCommandAsync('init_hardware', {}, hooks);
      syncSimState();
      if (!homeRes.ok) {
        setReplayingPlan(false);
        toast(homeRes.humanMessage);
        return;
      }
    }

    for (let i = 0; i < steps.length; i += 1) {
      if (replayAbortRef.current || sim.isPlateTransferStopRequested() || !simModeRef.current) {
        setReplayProgress({ done: i, total: steps.length, label: `Replay stopped at step ${i}/${steps.length}.` });
        setReplayingPlan(false);
        syncSimState();
        return;
      }
      const st = steps[i];
      setReplayProgress({ done: i + 1, total: steps.length, label: st.label });
      const res = await sim.executeSingleTransferStepAsync(
        {
          src_plate: st.srcPlate,
          src_slot: st.srcSlot,
          dst_plate: st.dstPlate,
          dst_slot: st.dstSlot,
          volume_ul: st.volumeUl,
          solvent: st.solvent,
          tip_type: st.tipType,
          src_z: st.srcZ,
          dst_z: st.dstZ,
          pick_tip: st.pickTip,
          drop_tip: st.dropTip,
        },
        'plan_replay',
        hooks
      );
      syncSimState();
      if (replayAbortRef.current || sim.isPlateTransferStopRequested() || !simModeRef.current) {
        setReplayProgress({ done: i, total: steps.length, label: `Replay stopped at step ${i}/${steps.length}.` });
        setReplayingPlan(false);
        syncSimState();
        return;
      }
      if (!res.ok) {
        setReplayProgress({
          done: i + 1,
          total: steps.length,
          label: `Halted at step ${i + 1}: ${res.error || res.message}`,
        });
        setReplayingPlan(false);
        toast(`Simulation halted at step ${i + 1} — check the Accident Log.`);
        return;
      }
    }

    setReplayProgress({
      done: steps.length,
      total: steps.length,
      label: `Planned run complete (${steps.length} transfers simulated).`,
    });
    setReplayingPlan(false);
    syncSimState();
    toast(`Simulated all ${steps.length} planned transfers — check the Accident Log for any hazards.`);
  }, [run, state.measuredSurfaceZ, makeSimMotionHooks, syncSimState, toast]);

  const handleStopPlanReplay = useCallback(() => {
    replayAbortRef.current = true;
    setReplayingPlan(false);
    toast('Stopped planned run replay.');
  }, [toast]);

  // diluter.py planner state (synced strictly with zeus-pipetter/diluter.py)
  const [diluterInput, setDiluterInput] = useState<DiluterPlanInput>(() => ({
    vialCount: Math.min(54, run?.reactions || 54),
    crudeVolumeUl: Math.max(50, Math.round(Number(state.vialVolume) || 500)),
    solvent0: 'ethanol',
    solvent0JarPlate: 6,
    solvent0JarPos: 0,
    volSolventToA: 0,
    volAToB: 50,
    volSolventToB: 950,
    enableSecondStage: false,
    solvent1: 'ethanol',
    solvent1JarPlate: 6,
    solvent1JarPos: 1,
    volSolventToBExtra: 0,
    volBToC: 50,
    volSolventToC: 950,
  }));

  const refreshStatus = useCallback(
    async (silent = false, overrideRunPath?: string) => {
      if (!isConnected || !backendUrl) {
        setLiveStatus(null);
        return;
      }
      const targetRunPath = overrideRunPath !== undefined ? overrideRunPath : selectedRunPathRef.current;
      const reqSeq = ++statusReqSeqRef.current;
      if (!silent) setLoadingStatus(true);
      const data = await fetchRobotLiveStatus(targetRunPath || '__auto__', backendUrl);
      if (reqSeq === statusReqSeqRef.current && data) {
        setLiveStatus(data);
      }
      if (!silent && reqSeq === statusReqSeqRef.current) setLoadingStatus(false);
    },
    [isConnected, backendUrl]
  );

  const rememberWatchPath = useCallback((rawPath: string) => {
    const clean = rawPath.trim();
    if (!clean) return;
    setRecentWatchPaths((prev) => {
      const next = [clean, ...prev.filter((p) => p.toLowerCase() !== clean.toLowerCase())].slice(0, 6);
      try {
        window.localStorage.setItem(RECENT_WATCH_PATHS_KEY, JSON.stringify(next));
      } catch {}
      return next;
    });
  }, []);

  const forgetRecentWatchPath = useCallback((rawPath: string) => {
    setRecentWatchPaths((prev) => {
      const next = prev.filter((p) => p.toLowerCase() !== rawPath.toLowerCase());
      try {
        window.localStorage.setItem(RECENT_WATCH_PATHS_KEY, JSON.stringify(next));
      } catch {}
      return next;
    });
  }, []);

  const handleAddWatchPath = useCallback(
    async (explicitPath?: string) => {
      const cleaned = (explicitPath ?? watchPathInput).trim().replace(/^["']|["']$/g, '');
      if (!cleaned || !isConnected || !backendUrl || watchPathBusyRef.current) return;
      watchPathBusyRef.current = true;
      setWatchPathBusy(true);
      // Invalidate any earlier in-flight status poll so it cannot revert the newly chosen path
      statusReqSeqRef.current += 1;
      try {
        const res = await updateRobotWatchFolder(cleaned, 'add', backendUrl, controlPin || undefined);
        toast(res.humanMessage);
        if (res.ok) {
          rememberWatchPath(cleaned);
          setWatchPathInput('');
          const nextPath = cleaned.toLowerCase().endsWith('.xlsx') ? cleaned : '';
          selectedRunPathRef.current = nextPath;
          setSelectedRunPath(nextPath);
          statusReqSeqRef.current += 1;
          // Wait briefly for the Robot PC helper to complete its instant wakeup rescan, then fetch with the NEW path
          await new Promise((r) => setTimeout(r, 900));
          await refreshStatus(false, nextPath);
        }
      } finally {
        watchPathBusyRef.current = false;
        setWatchPathBusy(false);
      }
    },
    [watchPathInput, isConnected, backendUrl, controlPin, toast, refreshStatus, rememberWatchPath]
  );

  const handleRemoveWatchFolder = useCallback(
    async (folderPath: string) => {
      if (!isConnected || !backendUrl || watchPathBusyRef.current) return;
      watchPathBusyRef.current = true;
      setWatchPathBusy(true);
      statusReqSeqRef.current += 1;
      try {
        const res = await updateRobotWatchFolder(folderPath, 'remove', backendUrl, controlPin || undefined);
        toast(res.humanMessage);
        if (res.ok) {
          const normRemoved = folderPath.trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
          const normCur = selectedRunPathRef.current.trim().replace(/\//g, '\\').toLowerCase();
          let nextPath = selectedRunPathRef.current;
          if (normCur && (normCur === normRemoved || normCur.startsWith(`${normRemoved}\\`))) {
            nextPath = '';
            selectedRunPathRef.current = '';
            setSelectedRunPath('');
          }
          statusReqSeqRef.current += 1;
          await new Promise((r) => setTimeout(r, 700));
          await refreshStatus(false, nextPath);
        }
      } finally {
        watchPathBusyRef.current = false;
        setWatchPathBusy(false);
      }
    },
    [isConnected, backendUrl, controlPin, toast, refreshStatus]
  );

  useEffect(() => {
    if (watchPathBusyRef.current) return;
    refreshStatus(false, selectedRunPath);
  }, [refreshStatus, selectedRunPath]);

  const backendSimRunning = Boolean(
    liveStatus?.simAgentManaged || (liveStatus?.agentOnline && liveStatus?.hardware?.simulated)
  );
  const realRobotOnline = Boolean(liveStatus?.agentOnline && !liveStatus?.hardware?.simulated);

  const handleToggleBackendSimAgent = useCallback(async () => {
    if (!isConnected || !backendUrl || simAgentBusy) return;
    setSimAgentBusy(true);
    try {
      const res = backendSimRunning
        ? await stopSimulatedRobotAgent(backendUrl, controlPin || undefined)
        : await startSimulatedRobotAgent(state.hood, backendUrl, controlPin || undefined);
      toast(res.humanMessage);
      await refreshStatus(false);
    } finally {
      setSimAgentBusy(false);
    }
  }, [isConnected, backendUrl, simAgentBusy, backendSimRunning, controlPin, state.hood, toast, refreshStatus]);

  const fastPolling = Boolean(
    cmdBusy ||
      liveStatus?.hardware?.busy ||
      liveStatus?.state === 'running' ||
      liveStatus?.activeCommand?.state === 'running' ||
      liveStatus?.activeCommand?.state === 'queued' ||
      liveStatus?.hardware?.scriptRun?.active ||
      liveStatus?.hardware?.plateTransfer?.active ||
      liveStatus?.hardware?.nativeDilution?.active
  );

  useEffect(() => {
    if (!isConnected || !autoRefresh) return;
    const id = window.setInterval(() => {
      if (watchPathBusyRef.current) return;
      refreshStatus(true);
    }, fastPolling ? 1000 : 3000);
    return () => window.clearInterval(id);
  }, [isConnected, autoRefresh, fastPolling, refreshStatus]);

  // Live elapsed timer while a robot command is actively executing
  useEffect(() => {
    if (!cmdBusy || cmdStartedAtMs === null) {
      setCmdElapsedSec(0);
      return;
    }
    const tick = () => {
      setCmdElapsedSec(Math.max(0, (Date.now() - cmdStartedAtMs) / 1000));
    };
    tick();
    const id = window.setInterval(tick, 200);
    return () => window.clearInterval(id);
  }, [cmdBusy, cmdStartedAtMs]);

  const runCommand = useCallback(
    async (command: string, params: Record<string, any> = {}): Promise<RobotCommandResult> => {
      // Simulation Mode: route EVERY command through the 1-to-1 virtual robot (zero hardware contact)
      if (simMode && simRef.current) {
        const sim = simRef.current;

        const ensureSimReady = () => {
          const snapHw = sim.getHardwareSnapshot();
          if (!snapHw.connected || !snapHw.homed) {
            sim.executeCommand('init_hardware', {});
          }
        };

        if (command === 'plate_transfer_start') {
          ensureSimReady();
          const started = sim.initPlateTransferJob(params);
          syncSimState();
          if (!started.ok || !started.pairs) {
            const failRes: RobotCommandResult = {
              ok: false,
              executed: false,
              command,
              humanMessage: `[SIM] ${started.error || 'Could not start virtual plate transfer.'}`,
              pythonSnippet: '# Virtual simulation — command blocked',
              error: started.error,
              hardware: sim.getHardwareSnapshot(),
            };
            setLastCmdResult(failRes);
            toast(failRes.humanMessage);
            return failRes;
          }
          sim.setPlateTransferResumeParams(params, started.pairs);
          const startRes: RobotCommandResult = {
            ok: true,
            executed: true,
            command,
            humanMessage: `[SIM] Started virtual plate transfer (${started.pairs.length} wells).`,
            pythonSnippet: '# Virtual simulation — plate transfer',
            hardware: sim.getHardwareSnapshot(),
          };
          setLastCmdResult(startRes);
          toast(startRes.humanMessage);

          // Real-time physically animated gantry loop across well pairs (supports auto-pause on empty tip rack)
          const plateHooks = makeSimMotionHooks(() => sim.isPlateTransferStopRequested());
          void (async () => {
            const pairs = started.pairs!;
            let idx = 0;
            while (idx < pairs.length) {
              while (sim.isPlateTransferPaused() && !sim.isPlateTransferStopRequested() && !plateHooks.isAborted()) {
                await new Promise((r) => window.setTimeout(r, 140));
              }
              if (sim.isPlateTransferStopRequested() || plateHooks.isAborted()) {
                sim.finishPlateTransfer(
                  'stopped',
                  `[SIM] Stopped cleanly after ${sim.getHardwareSnapshot().plateTransfer?.completedWells ?? idx}/${pairs.length} wells.`
                );
                syncSimState();
                return;
              }
              const { continueJob, pausedForTipRefill } = await sim.advancePlateTransferPairAsync(
                pairs[idx],
                idx,
                pairs.length,
                started.config,
                plateHooks
              );
              syncSimState();
              if (!continueJob) return;
              if (pausedForTipRefill) {
                // Stay on the exact same well index until user refills & clicks Resume (or stops)
                continue;
              }
              idx += 1;
            }
            sim.finishPlateTransfer(
              'completed',
              `[SIM] Completed all ${pairs.length} wells (plate${started.config.srcPlate} → plate${started.config.dstPlate}).`
            );
            syncSimState();
          })();

          return startRes;
        }

        if (command === 'native_dilute_start') {
          ensureSimReady();
          const started = sim.initNativeDilutionJob(params);
          syncSimState();
          if (!started.ok || !started.ops) {
            const failRes: RobotCommandResult = {
              ok: false,
              executed: false,
              command,
              humanMessage: `[SIM] ${started.error || 'Could not start virtual native dilution.'}`,
              pythonSnippet: '# Virtual simulation — native dilution blocked',
              error: started.error,
              hardware: sim.getHardwareSnapshot(),
            };
            setLastCmdResult(failRes);
            toast(failRes.humanMessage);
            return failRes;
          }
          const startRes: RobotCommandResult = {
            ok: true,
            executed: true,
            command,
            humanMessage: `[SIM] Started virtual ${Array.isArray(params.stages) ? params.stages.length : 1}-stage dilution (${started.ops.length} ops).`,
            pythonSnippet: '# Virtual simulation — native multi-stage dilution',
            hardware: sim.getHardwareSnapshot(),
          };
          setLastCmdResult(startRes);
          toast(startRes.humanMessage);

          const diluteHooks = makeSimMotionHooks(() => sim.isNativeDilutionStopRequested());
          void (async () => {
            const ops = started.ops!;
            for (let idx = 0; idx < ops.length; idx += 1) {
              while (sim.isNativeDilutionPaused() && !sim.isNativeDilutionStopRequested() && simModeRef.current) {
                await new Promise((resolve) => window.setTimeout(resolve, 150));
              }
              const { continueJob } = await sim.advanceNativeDilutionStepAsync(ops[idx], diluteHooks);
              syncSimState();
              if (!continueJob) return;
            }
            sim.finishNativeDilution(
              'completed',
              `[SIM] Completed all ${ops.length} dilution operations cleanly.`
            );
            syncSimState();
          })();

          return startRes;
        }

        if (command === 'resume_checkpoint') {
          ensureSimReady();
          const jobType = String(params.job_type || 'reaction');
          if (jobType === 'native_dilution') {
            const saved = sim.getDilutionResumePayload();
            if (!saved) {
              const res: RobotCommandResult = {
                ok: false,
                executed: false,
                command,
                humanMessage: '[SIM] No interrupted dilution checkpoint available to resume.',
                pythonSnippet: '# Virtual simulation',
                hardware: sim.getHardwareSnapshot(),
              };
              toast(res.humanMessage);
              return res;
            }
            return runCommand('native_dilute_start', { ...saved.params, resume_from: saved.resumePoint });
          }
          if (jobType === 'plate_transfer') {
            const saved = sim.getPlateTransferResumePayload();
            if (!saved || saved.remainingPairs.length === 0) {
              const res: RobotCommandResult = {
                ok: false,
                executed: false,
                command,
                humanMessage: '[SIM] No remaining plate transfer pairs to resume.',
                pythonSnippet: '# Virtual simulation',
                hardware: sim.getHardwareSnapshot(),
              };
              toast(res.humanMessage);
              return res;
            }
            return runCommand('plate_transfer_start', { ...saved.params, pairs: saved.remainingPairs });
          }
          const savedRxn = sim.getReactionResumePayload();
          if (!savedRxn || savedRxn.nextIndex >= savedRxn.steps.length) {
            const res: RobotCommandResult = {
              ok: false,
              executed: false,
              command,
              humanMessage: '[SIM] No remaining reaction dispenses to resume.',
              pythonSnippet: '# Virtual simulation',
              hardware: sim.getHardwareSnapshot(),
            };
            toast(res.humanMessage);
            return res;
          }
          const started = sim.initNativeReactionRun(savedRxn.steps, {
            fileName: savedRxn.fileName,
            sequence: savedRxn.sequence,
            totalVials: savedRxn.totalVials,
            startIndex: savedRxn.nextIndex,
          });
          syncSimState();
          if (!started.ok) {
            const failRes: RobotCommandResult = {
              ok: false,
              executed: false,
              command,
              humanMessage: `[SIM] ${started.error || 'Could not resume reaction.'}`,
              pythonSnippet: '# Virtual simulation',
              hardware: sim.getHardwareSnapshot(),
            };
            toast(failRes.humanMessage);
            return failRes;
          }
          const rxnHooks = makeSimMotionHooks(() => sim.isNativeReactionStopRequested());
          void (async () => {
            for (let idx = savedRxn.nextIndex; idx < savedRxn.steps.length; idx += 1) {
              while (sim.isNativeReactionPaused() && !sim.isNativeReactionStopRequested() && simModeRef.current) {
                await new Promise((resolve) => window.setTimeout(resolve, 150));
              }
              const { continueJob, error } = await sim.executeNativeReactionStepAsync(
                savedRxn.steps[idx],
                idx,
                savedRxn.steps.length,
                rxnHooks
              );
              syncSimState();
              if (!continueJob) {
                sim.finishNativeReaction(
                  error ? 'error' : 'stopped',
                  error
                    ? `[SIM] Stopped on error: ${error}`
                    : `[SIM] Stopped after ${idx}/${savedRxn.steps.length} dispenses.`
                );
                syncSimState();
                return;
              }
            }
            sim.finishNativeReaction(
              'completed',
              `[SIM] Resumed and completed all ${savedRxn.steps.length} simulated reaction dispenses.`
            );
            syncSimState();
          })();
          const okRes: RobotCommandResult = {
            ok: true,
            executed: true,
            command,
            humanMessage: `[SIM] Resuming reaction from dispense ${savedRxn.nextIndex + 1}/${savedRxn.steps.length}.`,
            pythonSnippet: '# Virtual simulation — resume checkpoint',
            hardware: sim.getHardwareSnapshot(),
          };
          setLastCmdResult(okRes);
          toast(okRes.humanMessage);
          return okRes;
        }

        if (command === 'run_robowski_script') {
          ensureSimReady();
          const scriptKey = String(params.script || 'main') as
            | 'main_auto_liquid_height'
            | 'main'
            | 'diluter'
            | 'measure_spectrum';
          const excelName =
            String(
              params.excel_filename ||
                (params.excel_rel_path ? String(params.excel_rel_path).split('/').pop() : '') ||
                (params.excel_full_path ? String(params.excel_full_path).split(/[\\/]/).pop() : '') ||
                'simulated_run.xlsx'
            ) || 'simulated_run.xlsx';

          sim.startScriptRun(
            scriptKey,
            excelName,
            `[SIM] Running ${scriptKey}.py on the 1-to-1 virtual deck…`,
            [
              `[SIM ${scriptKey}.py] Connected to virtual Robowski deck (${excelName})`,
              `[SIM ${scriptKey}.py] Watch the Virtual Deck on the left for live gantry, Z, and liquid motion.`,
            ]
          );
          syncSimState();

          const scriptHooks = makeSimMotionHooks(() => sim.isScriptStopRequested());

          void (async () => {
            try {
              if (scriptKey === 'main' || scriptKey === 'main_auto_liquid_height') {
                const seq: 'by_solvent' | 'by_vial' =
                  params.pipetting_method === 'by_vial' ? 'by_vial' : 'by_solvent';
                const planned =
                  run && run.rows.length > 0
                    ? buildPlannedReactionSteps(run, state.measuredSurfaceZ)
                    : buildDemoSimReactionSteps(seq, false, true);
                const steps =
                  seq === 'by_vial'
                    ? [...planned].sort((a, b) => a.dstPlate - b.dstPlate || a.dstSlot - b.dstSlot)
                    : planned;

                if (scriptKey === 'main_auto_liquid_height') {
                  sim.appendScriptLog(
                    `[SIM main_auto_liquid_height.py] Computing initial bottle liquid heights (${params.initial_level_source || 'liquid_surface_height'})…`
                  );
                  const seenBottles = new Set<string>();
                  for (const st of steps) {
                    const bk = `${st.srcPlate}:${st.srcSlot}`;
                    if (seenBottles.has(bk)) continue;
                    seenBottles.add(bk);
                    if (sim.isScriptStopRequested() || !simModeRef.current) break;
                    const chk = sim.executeCommand('check_liquid_level', {
                      plate_id: st.srcPlate,
                      container_id: st.srcSlot,
                    });
                    sim.appendScriptLog(`  • ${st.substance} (plate${st.srcPlate}[${st.srcSlot}]): ${chk.humanMessage}`);
                    syncSimState();
                  }
                }

                for (let idx = 0; idx < steps.length; idx += 1) {
                  if (sim.isScriptStopRequested() || !simModeRef.current) {
                    sim.finishScriptRun('stopped', `Stopped cleanly at dispense ${idx}/${steps.length}.`);
                    syncSimState();
                    return;
                  }
                  const st = steps[idx];
                  if (st.pickTip) {
                    const tipRes = await sim.executeCommandAsync(
                      sim.getHardwareSnapshot().currentTip ? 'change_tip' : 'pick_tip',
                      { tip_type: st.tipType },
                      scriptHooks
                    );
                    if (!tipRes.ok) {
                      sim.finishScriptRun('error', `Halted on tip pickup: ${tipRes.error || tipRes.humanMessage}`, tipRes.error);
                      syncSimState();
                      return;
                    }
                  }
                  const trRes = await sim.executeCommandAsync(
                    'single_transfer',
                    {
                      src_plate: st.srcPlate,
                      src_slot: st.srcSlot,
                      dst_plate: st.dstPlate,
                      dst_slot: st.dstSlot,
                      volume_ul: st.volumeUl,
                      solvent: st.solvent,
                      tip_type: st.tipType,
                      src_z: st.srcZ,
                      dst_z: st.dstZ,
                      pick_tip: false,
                      prewet: Boolean(st.prewet),
                      drop_tip: false,
                    },
                    scriptHooks
                  );
                  if (!trRes.ok) {
                    sim.finishScriptRun('error', `Halted at step ${idx + 1}: ${trRes.error || trRes.humanMessage}`, trRes.error);
                    syncSimState();
                    return;
                  }
                  if (st.dropTip) {
                    await sim.executeCommandAsync('discard_tip', {}, scriptHooks);
                  }
                  sim.appendScriptLog(
                    `  ✓ [${idx + 1}/${steps.length}] ${st.volumeUl.toFixed(1)} µL ${st.substance} → plate${st.dstPlate} ${formatSimWellName(st.dstSlot, 9)}`,
                    `[SIM ${scriptKey}.py] Dispensed ${idx + 1}/${steps.length}…`
                  );
                  syncSimState();
                }
                if (sim.getHardwareSnapshot().currentTip) {
                  await sim.executeCommandAsync('discard_tip', {}, scriptHooks);
                }
                sim.finishScriptRun('completed', `Completed all ${steps.length} simulated dispenses in ${scriptKey}.py.`);
                syncSimState();
                return;
              }

              if (scriptKey === 'diluter') {
                const vols: number[] = Array.isArray(params.dilution_volumes)
                  ? params.dilution_volumes.map((v: any) => Math.max(0, Number(v) || 0))
                  : [0, 50, 950, 0, 0, 0];
                const ev = (params.event_ids && typeof params.event_ids === 'object' ? params.event_ids : {}) as Record<string, any>;
                const aStart = Math.max(0, Math.min(53, Number(ev.A_start_alpha ?? 0)));
                const aEnd = Math.max(aStart, Math.min(53, Number(ev.A_end_alpha ?? 5)));
                const wells: number[] = [];
                for (let w = aStart; w <= aEnd; w += 1) wells.push(w);
                const stages: any[] = [
                  {
                    label: 'Stage 1 (A → B)',
                    src_plate: 0,
                    dst_plate: 1,
                    source_plate: 6,
                    source_pos: 0,
                    solvent: run?.reactionSolvent || diluterInput.solvent0 || 'ethanol',
                    aliquot_ul: vols[1] || 50,
                    solvent_ul: vols[2] || 950,
                    pre_dilute_source_ul: vols[0] || 0,
                    dispense_order: 'solvent_first',
                    fresh_tip_per_vial: true,
                    mix_after: true,
                  },
                ];
                if (Number(params.dest_barcode_1 || 0) > 0 && (vols[4] > 0 || vols[5] > 0)) {
                  stages.push({
                    label: 'Stage 2 (B → C)',
                    src_plate: 1,
                    dst_plate: 2,
                    source_plate: 6,
                    source_pos: 1,
                    solvent: run?.reactionSolvent || diluterInput.solvent1 || 'ethanol',
                    aliquot_ul: vols[4] || 50,
                    solvent_ul: vols[5] || 950,
                    pre_dilute_source_ul: vols[3] || 0,
                    dispense_order: 'solvent_first',
                    fresh_tip_per_vial: true,
                    mix_after: true,
                  });
                }
                const initDil = sim.initNativeDilutionJob({
                  crude_volume_ul: Number(params.crude_volume_ul || 500),
                  wells,
                  stages,
                  drop_tip_at_end: true,
                });
                if (!initDil.ok || !initDil.ops) {
                  sim.finishScriptRun('error', initDil.error || 'Could not start simulated dilution.', initDil.error);
                  syncSimState();
                  return;
                }
                sim.appendScriptLog(
                  `[SIM diluter.py] Executing ${stages.length}-stage dilution across ${wells.length} vials (${initDil.ops.length} operations)…`
                );
                syncSimState();
                for (let i = 0; i < initDil.ops.length; i += 1) {
                  if (sim.isScriptStopRequested() || !simModeRef.current) {
                    sim.finishNativeDilution('stopped', '[SIM diluter.py] Stopped cleanly.');
                    sim.finishScriptRun('stopped', `Stopped cleanly at operation ${i}/${initDil.ops.length}.`);
                    syncSimState();
                    return;
                  }
                  const op = initDil.ops[i];
                  const { continueJob } = await sim.advanceNativeDilutionStepAsync(op, scriptHooks);
                  sim.appendScriptLog(
                    `  ✓ Stage ${op.stageIndex + 1} (${op.phase}) well #${op.well}: ${op.volumeUl} µL ${op.solvent}`,
                    `[SIM diluter.py] Operation ${i + 1}/${initDil.ops.length}…`
                  );
                  syncSimState();
                  if (!continueJob) {
                    sim.finishScriptRun('error', 'Simulated diluter halted on safety guard.');
                    syncSimState();
                    return;
                  }
                }
                sim.finishNativeDilution('completed', `[SIM diluter.py] Completed ${initDil.ops.length} operations.`);
                sim.finishScriptRun('completed', `Completed all ${initDil.ops.length} simulated diluter.py operations.`);
                syncSimState();
                return;
              }

              // measure_spectrum.py simulation
              const specWells = parseSimWellList(
                Number(params.start_id ?? 0),
                Number(params.end_id ?? 5),
                String(params.only_do_ids || '')
              );
              const washPedestal = params.wash_pedestal !== false;
              const plateId = 0;
              sim.appendScriptLog(
                `[SIM measure_spectrum.py] Measuring ${specWells.length} well(s) on virtual NanoDrop 2000c (wash=${washPedestal ? 'Yes' : 'No'})…`
              );
              syncSimState();
              for (let i = 0; i < specWells.length; i += 1) {
                const wellId = specWells[i];
                if (sim.isScriptStopRequested() || !simModeRef.current) {
                  sim.finishScriptRun('stopped', `Stopped cleanly after ${i}/${specWells.length} spectra.`);
                  syncSimState();
                  return;
                }
                sim.appendScriptLog(
                  `  → Sampling plate${plateId} well #${wellId} (${i + 1}/${specWells.length})…`,
                  `[SIM measure_spectrum.py] Measuring well #${wellId} (${i + 1}/${specWells.length})…`
                );
                syncSimState();
                const spRes = await sim.runSimulatedSpectrumWellAsync(plateId, wellId, { washPedestal }, scriptHooks);
                if (!spRes.ok) {
                  sim.finishScriptRun(
                    sim.isScriptStopRequested() ? 'stopped' : 'error',
                    spRes.error === 'Stopped'
                      ? `Stopped cleanly after ${i}/${specWells.length} spectra.`
                      : `Halted at well #${wellId}: ${spRes.error || 'Unknown error'}`,
                    spRes.error === 'Stopped' ? null : spRes.error
                  );
                  syncSimState();
                  return;
                }
                sim.appendScriptLog(
                  `  ✓ Well #${wellId}: UV-Vis recorded (λ_max = ${spRes.peakNm} nm, Abs = ${spRes.peakAbs})${washPedestal ? ' · pedestal washed' : ''}`
                );
                syncSimState();
              }
              sim.finishScriptRun('completed', `Measured all ${specWells.length} simulated UV-Vis spectra on virtual NanoDrop.`);
              syncSimState();
            } catch (err: any) {
              sim.finishScriptRun('error', err?.message || 'Simulated script error.', err?.message);
              syncSimState();
            }
          })();

          const startRes: RobotCommandResult = {
            ok: true,
            executed: true,
            command,
            humanMessage: `[SIM] Started live simulation of ${scriptKey}.py on the virtual deck.`,
            pythonSnippet: `# Virtual simulation — ${scriptKey}.py`,
            hardware: sim.getHardwareSnapshot(),
          };
          setLastCmdResult(startRes);
          toast(startRes.humanMessage);
          return startRes;
        }

        const simInstantCmds = new Set([
          'emergency_stop',
          'plate_transfer_pause',
          'plate_transfer_resume',
          'plate_transfer_stop',
          'native_dilute_pause',
          'native_dilute_resume',
          'native_dilute_stop',
          'native_reaction_pause',
          'native_reaction_resume',
          'native_reaction_stop',
          'native_reaction_skip_delay',
          'native_reaction_retry_failed',
          'native_reaction_skip_failed',
          'discard_checkpoint',
          'stop_robowski_script',
          'kill_alarm',
          'disconnect_hardware',
          'reload_tip_rack',
          'mark_tips_used',
          'save_plate_preset',
          'delete_plate_preset',
          'check_tip_status',
          'read_xy_position',
          'read_instrument_status',
          'check_liquid_level',
          'balance_tare',
          'balance_read',
          'balance_door_open',
          'balance_door_close',
        ]);
        if (simInstantCmds.has(command) || command.startsWith('nanodrop_')) {
          const res = sim.executeCommand(command, params);
          setLastCmdResult(res);
          syncSimState();
          toast(res.humanMessage);
          return res;
        }

        setCmdBusy(true);
        setActiveCmdLabel(formatCommandLabel(command));
        setCmdStartedAtMs(Date.now());
        try {
          const res = await sim.executeCommandAsync(command, params, makeSimMotionHooks());
          setLastCmdResult(res);
          syncSimState();
          toast(res.humanMessage);
          return res;
        } finally {
          setCmdBusy(false);
          setActiveCmdLabel('');
          setCmdStartedAtMs(null);
        }
      }

      setCmdBusy(true);
      setActiveCmdLabel(formatCommandLabel(command));
      setCmdStartedAtMs(Date.now());
      const res = await sendRobotCommand(command, params, backendUrl || undefined, controlPin || undefined);
      setLastCmdResult(res);
      setCmdBusy(false);
      setActiveCmdLabel('');
      setCmdStartedAtMs(null);
      if (res.ok) {
        if (res.hardware) {
          setLiveStatus((prev) => {
            if (!prev) return prev;
            const hwNext = res.hardware!;
            const bgActive = Boolean(
              hwNext.plateTransfer?.active || hwNext.nativeDilution?.active || hwNext.scriptRun?.active
            );
            const isNowIdle = !res.pending && !hwNext.busy && !bgActive;
            const nextTipRacks = Array.isArray(res.data?.tipRacks) ? res.data!.tipRacks : prev.tipRacks;
            return {
              ...prev,
              hardware: hwNext,
              tipRacks: nextTipRacks,
              activeCommand: res.pending ? prev.activeCommand : null,
              state: isNowIdle ? 'idle' : prev.state,
              headline: isNowIdle ? `${prev.robotName} is idle and ready` : prev.headline,
              detail: isNowIdle && res.humanMessage ? res.humanMessage : prev.detail,
            };
          });
        }
        if (res.pending) {
          toast(res.humanMessage || 'Command is still running on the Robot PC.');
          refreshStatus(true);
        } else {
          toast(res.executed ? res.humanMessage : 'Preview snippet ready (read-only monitor mode).');
          if (res.executed && !res.hardware) {
            refreshStatus(true);
          }
        }
      } else {
        if (res.hardware) {
          setLiveStatus((prev) =>
            prev
              ? {
                  ...prev,
                  hardware: res.hardware!,
                  activeCommand: null,
                  state: res.hardware!.busy ? prev.state : 'error',
                  detail: res.humanMessage || prev.detail,
                }
              : prev
          );
        }
        toast(res.humanMessage || 'Robot command failed.');
      }
      return res;
    },
    [simMode, run, state.measuredSurfaceZ, diluterInput.solvent0, diluterInput.solvent1, makeSimMotionHooks, syncSimState, backendUrl, controlPin, refreshStatus, toast]
  );

  // Pre-emptive 1-tap Software Stop: never blocked by cmdBusy so it can interrupt an active move immediately.
  const sendSoftwareStop = useCallback(async (): Promise<RobotCommandResult> => {
    if (simMode && simRef.current) {
      replayAbortRef.current = true;
      setReplayingPlan(false);
      const res = simRef.current.requestEmergencyStop();
      setLastCmdResult(res);
      syncSimState();
      toast(res.humanMessage);
      return res;
    }
    const res = await sendRobotCommand('emergency_stop', {}, backendUrl || undefined, controlPin || undefined);
    setLastCmdResult(res);
    if (res.hardware) {
      setLiveStatus((prev) => (prev ? { ...prev, hardware: res.hardware! } : prev));
    }
    toast(res.humanMessage || (res.ok ? 'Software Stop sent to the robot.' : 'Software Stop failed — use the physical E-stop switch!'));
    refreshStatus(true);
    return res;
  }, [simMode, syncSimState, backendUrl, controlPin, refreshStatus, toast]);

  const handleCancelQueuedCommand = useCallback(
    async (commandId: string) => {
      const res = await cancelQueuedRobotCommand(commandId, backendUrl || undefined, controlPin || undefined);
      toast(res.humanMessage);
      refreshStatus(true);
    },
    [backendUrl, controlPin, refreshStatus, toast]
  );

  // Persist alert preferences
  useEffect(() => {
    try {
      window.localStorage.setItem(ALERTS_STORAGE_KEY, JSON.stringify(alertPrefs));
    } catch {}
  }, [alertPrefs]);

  const fireRobotAlert = useCallback(
    (title: string, body: string, kind: 'done' | 'warn') => {
      if (alertPrefs.sound) {
        playAlertChime(kind);
      }
      toast(`${title}: ${body}`);
      try {
        if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
          new Notification(title, { body });
        }
      } catch {}
    },
    [alertPrefs.sound, toast]
  );

  const toggleAlerts = async () => {
    if (alertPrefs.enabled) {
      setAlertPrefs((p) => ({ ...p, enabled: false }));
      toast('Robot alerts turned off.');
      return;
    }
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      try {
        await Notification.requestPermission();
      } catch {}
    }
    setAlertPrefs((p) => ({ ...p, enabled: true }));
    toast('Robot alerts ON — you will be notified when runs finish, pause, or tips run low.');
  };

  // Watch liveStatus transitions to fire one-shot alerts (never spamming)
  useEffect(() => {
    if (!liveStatus) return;
    const prev = prevAlertSnapshotRef.current;
    const curRunFile = liveStatus.activeRun?.relativePath || '';
    const curPct = liveStatus.activeRun?.percentComplete ?? 0;
    const curLowRacks: Record<string, boolean> = {};
    for (const r of liveStatus.tipRacks || []) {
      curLowRacks[r.tipType] = r.remaining <= 10;
    }

    if (!prev.seeded) {
      prevAlertSnapshotRef.current = {
        seeded: true,
        state: liveStatus.state,
        percentComplete: curPct,
        runFile: curRunFile,
        lowRacks: curLowRacks,
      };
      return;
    }

    if (alertPrefs.enabled) {
      if (
        curRunFile &&
        curRunFile === prev.runFile &&
        curPct >= 100 &&
        prev.percentComplete < 100
      ) {
        fireRobotAlert(
          'Robowski finished!',
          `All ${liveStatus.activeRun?.totalVials ?? ''} vials in ${liveStatus.activeRun?.fileName || 'your run'} are done.`,
          'done'
        );
      } else if (liveStatus.state === 'error' && prev.state !== 'error') {
        fireRobotAlert('Robowski needs attention', liveStatus.headline, 'warn');
      } else if (liveStatus.state === 'waiting_user' && prev.state !== 'waiting_user') {
        fireRobotAlert('Robowski is waiting for you', liveStatus.headline, 'warn');
      }

      for (const r of liveStatus.tipRacks || []) {
        if (curLowRacks[r.tipType] && !prev.lowRacks[r.tipType]) {
          fireRobotAlert(
            'Tip rack running low',
            `${r.tipType.replace('ul', ' µL')} rack has only ${r.remaining} tips left.`,
            'warn'
          );
        }
      }
    }

    prevAlertSnapshotRef.current = {
      seeded: true,
      state: liveStatus.state,
      percentComplete: curPct,
      runFile: curRunFile,
      lowRacks: curLowRacks,
    };
  }, [liveStatus, alertPrefs.enabled, fireRobotAlert]);

  // Build ordered list of bottles/jars in the current designed run for the Guided Manual Liquid-Height Wizard
  const calibrationBottles = useMemo<CalibrationBottle[]>(() => {
    if (!run) return [];
    const savedMap = state.measuredSurfaceZ || {};
    const list: CalibrationBottle[] = [];
    if (run.deck) {
      const sKind: 'bottle' | 'jar' = run.deck.solvent_kind === 'jar' ? 'jar' : 'bottle';
      const sMl = Number(run.solventRecommendedMl) || 0;
      list.push({
        key: 'solvent',
        label: `Solvent (${run.reactionSolvent || 'reaction solvent'})`,
        solvent: run.reactionSolvent || '',
        plateId: run.deck.solvent_plate,
        containerId: run.deck.solvent_container,
        kind: sKind,
        prepMl: sMl,
        expectedZ: surfaceHeight(sKind, sMl * 1000),
        savedZ: typeof savedMap.solvent === 'number' ? savedMap.solvent : null,
      });
    }
    for (const [k, s] of Object.entries(run.stocks || {})) {
      if (s.source_only) continue;
      const ml = Number(s.prep_volume_ml) || 0;
      list.push({
        key: k,
        label: s.substance || k,
        solvent: s.solvent || '',
        plateId: s.breadboard_plate_id,
        containerId: s.container_id,
        kind: 'bottle',
        prepMl: ml,
        expectedZ: surfaceHeight('bottle', ml * 1000),
        savedZ: typeof savedMap[k] === 'number' ? savedMap[k] : null,
      });
    }
    return list;
  }, [run, state.measuredSurfaceZ]);

  const safeWizardIdx =
    calibrationBottles.length > 0 ? Math.min(wizardIdx, calibrationBottles.length - 1) : 0;
  const currentWizardBottle = calibrationBottles[safeWizardIdx] || null;
  const measuredBottleCount = calibrationBottles.filter((b) => b.savedZ !== null).length;

  const saveBottleZ = useCallback(
    async (bottle: CalibrationBottle, zValue: number, autoAdvance: boolean) => {
      const clamped = Math.max(500, Math.min(2200, Math.round(zValue)));
      setState((prev) => ({
        ...prev,
        measuredSurfaceZ: {
          ...(prev.measuredSurfaceZ || {}),
          [bottle.key]: clamped,
        },
      }));
      setWizardManualZ('');
      toast(`Saved ${bottle.label}: Z = ${clamped} (will export into Excel).`);

      if (!autoAdvance) return;

      // Find next unmeasured bottle (or next in list)
      const nextIdx = calibrationBottles.findIndex(
        (b, i) => i > safeWizardIdx && b.savedZ === null
      );
      const fallbackNext = safeWizardIdx + 1 < calibrationBottles.length ? safeWizardIdx + 1 : -1;
      const targetIdx = nextIdx !== -1 ? nextIdx : fallbackNext;

      if (targetIdx !== -1) {
        const nextBottle = calibrationBottles[targetIdx];
        setWizardIdx(targetIdx);
        if (isConnected && liveStatus?.hardware?.controlEnabled && liveStatus.hardware.connected) {
          // move_to_container automatically lifts arm to safe traverse height before moving XY
          await runCommand('move_to_container', {
            plate_id: nextBottle.plateId,
            container_id: nextBottle.containerId,
          });
        }
      } else {
        if (isConnected && liveStatus?.hardware?.controlEnabled && liveStatus.hardware.connected) {
          await runCommand('move_z_traverse');
        }
        toast('All bottle heights saved! Ready to export your Excel workbook.');
      }
    },
    [
      calibrationBottles,
      isConnected,
      liveStatus?.hardware?.connected,
      liveStatus?.hardware?.controlEnabled,
      runCommand,
      safeWizardIdx,
      setState,
      toast,
    ]
  );

  const clearSavedBottleZ = (key?: string) => {
    setState((prev) => {
      if (!key) {
        const next = { ...prev };
        delete next.measuredSurfaceZ;
        return next;
      }
      const nextMap = { ...(prev.measuredSurfaceZ || {}) };
      delete nextMap[key];
      return { ...prev, measuredSurfaceZ: nextMap };
    });
    toast(key ? 'Cleared saved height.' : 'Cleared all saved liquid heights.');
  };

  // Keyboard Nudge Mode listener (ArrowUp / ArrowDown / 1-2-3 / Space / Enter / Esc)
  useEffect(() => {
    if (!keyboardMode) return;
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
        e.preventDefault();
        setKeyboardMode(false);
        toast('Keyboard Mode turned off.');
        return;
      }
      if (e.key === '1') {
        e.preventDefault();
        setZStepUnits(10);
        return;
      }
      if (e.key === '2') {
        e.preventDefault();
        setZStepUnits(50);
        return;
      }
      if (e.key === '3') {
        e.preventDefault();
        setZStepUnits(100);
        return;
      }
      if (e.repeat || cmdBusy) {
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === ' ') {
          e.preventDefault();
        }
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        runCommand('move_z_rel', { dz: -zStepUnits });
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        runCommand('move_z_rel', { dz: zStepUnits });
      } else if (e.key === ' ') {
        e.preventDefault();
        runCommand('move_z_traverse');
      } else if (
        e.key === 'Enter' &&
        wizardOpen &&
        currentWizardBottle
      ) {
        const activeZ = simMode ? simSnapshot.hardware.currentZ : liveStatus?.hardware?.currentZ;
        if (activeZ != null) {
          e.preventDefault();
          saveBottleZ(currentWizardBottle, activeZ, true);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    keyboardMode,
    cmdBusy,
    zStepUnits,
    runCommand,
    wizardOpen,
    currentWizardBottle,
    simMode,
    simSnapshot.hardware.currentZ,
    liveStatus?.hardware?.currentZ,
    saveBottleZ,
    toast,
  ]);

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast(`Copied ${label}.`);
    } catch {
      toast('Could not copy automatically.');
    }
  };

  const effectiveStatus: RobotLiveStatus | null = useMemo(() => {
    if (simMode && simRef.current) {
      return simRef.current.toLiveStatus();
    }
    return liveStatus;
  }, [simMode, simSnapshot, liveStatus]);

  const stateKey: RobotLiveStatus['state'] | 'disconnected' = simMode
    ? effectiveStatus?.state || 'idle'
    : !isConnected
    ? 'disconnected'
    : effectiveStatus?.state || 'idle';

  const headline = simMode
    ? effectiveStatus?.headline || 'Simulation Mode active (virtual deck)'
    : !isConnected
    ? 'Connect your Lab PC to watch the robot live'
    : effectiveStatus?.headline || 'Checking robot status…';

  const detail = simMode
    ? 'Every button, transfer, and calibration move runs on the 1-to-1 virtual deck below — zero real hardware contact.'
    : !isConnected
    ? 'Try Simulation Mode to test runs offline, or click "Connect Lab PC" to see live progress, remaining tips, and send commands.'
    : effectiveStatus?.detail || 'Reading the latest run spreadsheet, tip racks, and activity log from your Lab PC.';

  const activeRun = effectiveStatus?.activeRun || null;
  const hw = effectiveStatus?.hardware;
  const tipRacks = effectiveStatus?.tipRacks || [
    { tipType: '50ul' as const, remaining: 96, total: 96, used: 0 },
    { tipType: '300ul' as const, remaining: 96, total: 96, used: 0 },
    { tipType: '1000ul' as const, remaining: 96, total: 96, used: 0 },
  ];

  const activeDeckLayout = useMemo(
    () => resolveActiveDeckLayout(hw, state.hood),
    [hw, state.hood]
  );
  const maxSlotForPlate = getMaxSlotForDeckPlate(activeDeckLayout, targetPlate);

  useEffect(() => {
    const cur = activeDeckLayout.find((p) => p.plateId === targetPlate);
    if (activeDeckLayout.length > 0 && (!cur || cur.slotCount <= 0)) {
      const firstActive =
        activeDeckLayout.find((p) => p.slotCount > 0 && p.kind === 'bottle') ||
        activeDeckLayout.find((p) => p.slotCount > 0);
      if (firstActive) setTargetPlate(firstActive.plateId);
    }
  }, [activeDeckLayout, targetPlate]);

  useEffect(() => {
    if (targetSlot > maxSlotForPlate) {
      setTargetSlot(0);
    }
  }, [maxSlotForPlate, targetSlot]);

  const activeScript = hw?.scriptRun?.active ? hw.scriptRun : null;
  const activeScriptTab: 'reaction' | 'dilution' | 'spectrum' =
    activeScript?.script === 'diluter'
      ? 'dilution'
      : activeScript?.script === 'measure_spectrum'
      ? 'spectrum'
      : 'reaction';

  const isHardwareMoving = Boolean(
    cmdBusy ||
      hw?.busy ||
      effectiveStatus?.activeCommand?.state === 'running' ||
      effectiveStatus?.activeCommand?.state === 'queued'
  );
  const isBgJobRunning = Boolean(
    activeScript || hw?.plateTransfer?.active || hw?.nativeDilution?.active
  );
  const effectiveDockTone: 'moving' | 'working' | 'ready' | 'waiting' | 'error' | 'offline' =
    stateKey === 'error' || (lastCmdResult && !lastCmdResult.ok && !isHardwareMoving && !isBgJobRunning && stateKey !== 'disconnected')
      ? 'error'
      : stateKey === 'disconnected' || stateKey === 'not_configured'
      ? 'offline'
      : stateKey === 'waiting_user'
      ? 'waiting'
      : isHardwareMoving
      ? 'moving'
      : stateKey === 'running' || isBgJobRunning
      ? 'working'
      : 'ready';

  const dockPalette = {
    moving: {
      label: 'ROBOT MOVING',
      color: 'var(--warn)',
      bg: 'color-mix(in srgb, var(--warn) 14%, var(--panel))',
      border: 'color-mix(in srgb, var(--warn) 65%, var(--line))',
    },
    working: {
      label: 'RUNNING',
      color: 'var(--ok)',
      bg: 'color-mix(in srgb, var(--ok) 13%, var(--panel))',
      border: 'color-mix(in srgb, var(--ok) 60%, var(--line))',
    },
    ready: {
      label: 'READY',
      color: 'var(--ok)',
      bg: 'color-mix(in srgb, var(--ok) 8%, var(--panel))',
      border: 'color-mix(in srgb, var(--ok) 45%, var(--line))',
    },
    waiting: {
      label: 'WAITING FOR YOU',
      color: 'var(--warn)',
      bg: 'color-mix(in srgb, var(--warn) 14%, var(--panel))',
      border: 'color-mix(in srgb, var(--warn) 60%, var(--line))',
    },
    error: {
      label: 'NEEDS ATTENTION',
      color: 'var(--bad)',
      bg: 'color-mix(in srgb, var(--bad) 12%, var(--panel))',
      border: 'color-mix(in srgb, var(--bad) 60%, var(--line))',
    },
    offline: {
      label: stateKey === 'not_configured' ? 'WAITING FOR ROBOT PC' : 'LAB PC OFFLINE',
      color: 'var(--mut)',
      bg: 'color-mix(in srgb, var(--panel) 94%, var(--soft))',
      border: 'var(--line)',
    },
  }[effectiveDockTone];

  const liveXY = hw?.currentXY || null;
  const liveZ = hw?.currentZ ?? null;
  const isLowZ = liveZ !== null && liveZ > 950;
  const activePlateTransfer = hw?.plateTransfer?.active ? hw.plateTransfer : null;
  const activeDilution = hw?.nativeDilution?.active ? hw.nativeDilution : null;
  const activeReaction = hw?.nativeReaction?.active ? hw.nativeReaction : null;

  const handleDryRunNativeReactionInSim = useCallback(
    (opts: {
      sequence: 'by_solvent' | 'by_vial';
      prewetTips: boolean;
      changeTipEveryDispense: boolean;
      dropTipAtEnd?: boolean;
      selectedWells?: number[] | null;
    }) => {
      if (!simMode) {
        // Set ref synchronously BEFORE starting async animation loop so isAborted() never triggers false-abort on frame 1!
        simModeRef.current = true;
        setSimMode(true);
      }
      const sim = simRef.current;
      if (!sim.getHardwareSnapshot().connected || !sim.getHardwareSnapshot().homed) {
        sim.executeCommand('init_hardware', {});
      }
      const hasStudioRun = Boolean(run && run.rows.length > 0);
      let planned: SimPlannedStep[] = hasStudioRun
        ? buildPlannedReactionSteps(run!, state.measuredSurfaceZ)
        : buildDemoSimReactionSteps(opts.sequence, opts.changeTipEveryDispense, opts.prewetTips);

      if (opts.selectedWells && opts.selectedWells.length > 0) {
        const allow = new Set(opts.selectedWells);
        const filtered = planned.filter((s) => allow.has(s.dstSlot));
        if (filtered.length > 0) planned = filtered;
      }

      const ordered =
        opts.sequence === 'by_vial'
          ? [...planned].sort((a, b) => a.dstPlate - b.dstPlate || a.dstSlot - b.dstSlot)
          : planned;

      const steps: SimPlannedStep[] = ordered.map((s, idx, arr) => {
        const prev = idx > 0 ? arr[idx - 1] : null;
        const next = idx + 1 < arr.length ? arr[idx + 1] : null;
        const needNewTip =
          opts.changeTipEveryDispense ||
          idx === 0 ||
          !prev ||
          prev.substance !== s.substance ||
          prev.tipType !== s.tipType;
        const needDropTip =
          opts.changeTipEveryDispense ||
          (idx === arr.length - 1 ? opts.dropTipAtEnd !== false : !next || next.substance !== s.substance || next.tipType !== s.tipType);
        return {
          ...s,
          pickTip: needNewTip,
          dropTip: needDropTip,
          prewet: opts.prewetTips && needNewTip,
        };
      });

      const totalVials = hasStudioRun
        ? run!.rows.length
        : new Set(steps.map((s) => `${s.dstPlate}:${s.dstSlot}`)).size;
      const started = sim.initNativeReactionRun(steps, {
        fileName: hasStudioRun
          ? `${(state.name || 'studio_reaction').trim() || 'studio_reaction'}.xlsx`
          : 'demo_6vial_reaction.xlsx',
        sequence: opts.sequence,
        totalVials,
      });
      syncSimState();
      if (!started.ok) {
        toast(started.error || 'Could not start simulated native reaction.');
        return;
      }
      toast(
        hasStudioRun
          ? `[SIM] Started Native Reaction dry-run (${steps.length} dispenses).`
          : `[SIM] No Studio recipe loaded — running 6-vial demo reaction (${steps.length} dispenses).`
      );
      const rxnHooks = makeSimMotionHooks(() => sim.isNativeReactionStopRequested());
      void (async () => {
        for (let idx = 0; idx < steps.length; idx += 1) {
          while (sim.isNativeReactionPaused() && !sim.isNativeReactionStopRequested() && simModeRef.current) {
            await new Promise((resolve) => window.setTimeout(resolve, 150));
          }
          const { continueJob, error } = await sim.executeNativeReactionStepAsync(steps[idx], idx, steps.length, rxnHooks);
          syncSimState();
          if (!continueJob) {
            sim.finishNativeReaction(
              error ? 'error' : 'stopped',
              error ? `[SIM] Stopped on error: ${error}` : `[SIM] Stopped after ${idx}/${steps.length} dispenses.`
            );
            syncSimState();
            return;
          }
        }
        sim.finishNativeReaction('completed', `[SIM] Completed all ${steps.length} simulated reaction dispenses.`);
        syncSimState();
      })();
    },
    [run, simMode, state.measuredSurfaceZ, state.name, syncSimState, makeSimMotionHooks, toast]
  );

  const dockProgressPct: number | null = activeReaction
    ? activeReaction.totalEvents > 0
      ? Math.min(100, Math.round((activeReaction.completedEvents / activeReaction.totalEvents) * 100))
      : 0
    : activePlateTransfer
    ? activePlateTransfer.totalWells > 0
      ? Math.min(100, Math.round((activePlateTransfer.completedWells / activePlateTransfer.totalWells) * 100))
      : 0
    : activeDilution
    ? activeDilution.totalOps > 0
      ? Math.min(100, Math.round((activeDilution.completedOps / activeDilution.totalOps) * 100))
      : 0
    : activeRun && activeRun.totalVials > 0 && stateKey === 'running'
    ? Math.min(100, activeRun.percentComplete)
    : null;

  const primaryStatusLine = cmdBusy
    ? `${activeCmdLabel || 'Executing robot command'}…`
    : effectiveStatus?.activeCommand?.state === 'running'
    ? `${formatCommandLabel(effectiveStatus.activeCommand.command)}…`
    : activeReaction
    ? `Native reaction: ${activeReaction.completedEvents}/${activeReaction.totalEvents} dispenses · ${activeReaction.message}`
    : activePlateTransfer
    ? `Plate transfer: ${activePlateTransfer.completedWells}/${activePlateTransfer.totalWells} wells · ${activePlateTransfer.message}`
    : activeDilution
    ? `Native dilution: ${activeDilution.completedOps}/${activeDilution.totalOps} ops · ${activeDilution.message}`
    : activeScript
    ? `${activeScript.scriptFile}: ${activeScript.message}`
    : lastCmdResult && !lastCmdResult.ok && stateKey !== 'disconnected'
    ? lastCmdResult.humanMessage || headline
    : lastCmdResult?.executed && lastCmdResult.humanMessage && effectiveDockTone === 'ready'
    ? lastCmdResult.humanMessage
    : headline;

  // Rolling browser-side ETA tracker (falls back to R5 runStartedIso when present)
  const etaTrackerRef = useRef<{ runKey: string; samples: Array<{ t: number; done: number }> }>({
    runKey: '',
    samples: [],
  });
  const activeRunKey = activeRun ? `${activeRun.relativePath || activeRun.fileName}|${activeRun.totalVials}` : '';
  useEffect(() => {
    if (etaTrackerRef.current.runKey !== activeRunKey) {
      etaTrackerRef.current = { runKey: activeRunKey, samples: [] };
      setSelectedVialIdx(null);
    }
    if (!activeRun || activeRun.totalVials <= 0) return;
    if (activeRun.completedVials >= activeRun.totalVials) return;
    const samples = etaTrackerRef.current.samples;
    const last = samples[samples.length - 1];
    if (!last || last.done !== activeRun.completedVials) {
      samples.push({ t: Date.now(), done: activeRun.completedVials });
      if (samples.length > 20) samples.shift();
    }
  }, [activeRunKey, activeRun?.completedVials, activeRun?.totalVials]);

  const runEtaInfo = useMemo(() => {
    if (!activeRun || activeRun.totalVials <= 0 || activeRun.completedVials >= activeRun.totalVials) {
      return null;
    }
    const remaining = activeRun.totalVials - activeRun.completedVials;
    let vialsPerSec = 0;

    // 1. Prefer observed rolling progress in this browser session
    const samples = etaTrackerRef.current.samples;
    if (samples.length >= 2) {
      const first = samples[0];
      const last = samples[samples.length - 1];
      const deltaVials = last.done - first.done;
      const deltaSec = (last.t - first.t) / 1000;
      if (deltaVials >= 1 && deltaSec >= 10) {
        vialsPerSec = deltaVials / deltaSec;
      }
    }

    // 2. Fallback to R5 runStartedIso from workbook/log when available
    if (vialsPerSec <= 0 && activeRun.runStartedIso && activeRun.completedVials >= 1) {
      const startedMs = new Date(activeRun.runStartedIso).getTime();
      if (Number.isFinite(startedMs)) {
        const elapsedSec = (Date.now() - startedMs) / 1000;
        if (elapsedSec >= 15 && elapsedSec <= 86400) {
          vialsPerSec = activeRun.completedVials / elapsedSec;
        }
      }
    }

    if (vialsPerSec <= 0) return null;
    const etaText = formatEtaShort(remaining / vialsPerSec);
    if (!etaText) return null;
    const pacePerMin = vialsPerSec * 60;
    const paceText =
      pacePerMin >= 1
        ? `${pacePerMin.toFixed(1)} vials/min`
        : `${Math.round(60 / pacePerMin)} s/vial`;
    return { etaText, paceText };
  }, [activeRun?.completedVials, activeRun?.totalVials, activeRun?.runStartedIso, activeRunKey]);

  // R3: Helper script version indicator
  const agentVer = liveStatus?.agentVersion || null;
  const expectedVer = liveStatus?.expectedAgentVersion || EXPECTED_ROBOT_AGENT_VERSION;
  const showHelperMeta = !simMode && liveStatus?.relaySource === 'robot_pc_agent' && liveStatus.agentOnline;
  const helperNeedsUpdate = Boolean(
    showHelperMeta && (!agentVer || compareSemver(agentVer, expectedVer) < 0)
  );

  // A2: Unified hardware readiness gating flags
  const needsPin = !simMode && Boolean(hw?.pinProtected) && !controlPin.trim();
  const needsConnect = Boolean(hw?.controlEnabled) && !hw?.connected;
  const needsHome = Boolean(hw?.connected && hw?.homed === false);
  const motionGated = cmdBusy || needsPin || needsConnect || needsHome;
  const lowTipRacks = tipRacks.filter((r) => r.remaining <= 15);

  const focusPinInput = useCallback(() => {
    if (pinInputRef.current) {
      pinInputRef.current.focus();
      pinInputRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, []);

  return (
    <div className="wrap robot-page">
      {/* 1. PROMINENT ALWAYS-VISIBLE STICKY LIVE ROBOT STATUS DOCK */}
      <div
        className="robot-live-dock"
        role="status"
        aria-live="polite"
        style={{
          background: dockPalette.bg,
          borderColor: dockPalette.border,
        }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '10px 16px',
            flexWrap: 'wrap',
          }}
        >
          {/* Left: High-visibility live state + primary headline */}
          <div style={{ flex: '1 1 320px', minWidth: 0 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                flexWrap: 'wrap',
              }}
            >
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  fontSize: '12px',
                  fontWeight: 800,
                  letterSpacing: '0.04em',
                  color: dockPalette.color,
                  whiteSpace: 'nowrap',
                }}
              >
                {effectiveDockTone === 'moving' ? (
                  <Loader2 size={16} className="robot-spin" />
                ) : effectiveDockTone === 'working' ? (
                  <Activity size={16} />
                ) : effectiveDockTone === 'waiting' ? (
                  <PauseCircle size={16} />
                ) : effectiveDockTone === 'error' ? (
                  <AlertOctagon size={16} />
                ) : effectiveDockTone === 'ready' ? (
                  <CheckCircle2 size={16} />
                ) : (
                  <Server size={16} />
                )}
                <span>{dockPalette.label}</span>
              </span>

              {cmdBusy && cmdElapsedSec > 0 && (
                <span
                  className="mono"
                  style={{
                    fontSize: '12px',
                    fontWeight: 700,
                    color: dockPalette.color,
                  }}
                >
                  · {cmdElapsedSec.toFixed(1)}s
                </span>
              )}

              <span style={{ fontSize: '12px', color: 'var(--mut)', fontWeight: 500 }}>
                · {liveStatus?.robotName || profile.pipetterName}
                {simMode
                  ? ' · Virtual Deck (Simulation)'
                  : backendSimRunning
                  ? ' · Virtual Robot PC (dry run)'
                  : liveStatus?.relaySource === 'robot_pc_agent'
                  ? liveStatus.agentOnline
                    ? ' · Robot PC online'
                    : ' · Robot PC offline'
                  : ''}
              </span>

              {showHelperMeta && helperNeedsUpdate && (
                <button
                  type="button"
                  onClick={() =>
                    toast(
                      `Optional helper update v${expectedVer}: copy python_backend/robot_pc_agent.py to the Robot PC and restart it for 1:1 deck sync, faster motion updates, and vial recipes.`
                    )
                  }
                  style={{
                    background: 'none',
                    border: 'none',
                    padding: 0,
                    cursor: 'pointer',
                    fontSize: '11.5px',
                    fontWeight: 600,
                    color: 'var(--warn)',
                    textDecoration: 'underline',
                    textUnderlineOffset: '2px',
                  }}
                  title={`Current helper: ${agentVer || 'legacy'}. Latest: v${expectedVer}. Older helpers still work normally.`}
                >
                  · Update helper (v{expectedVer})
                </button>
              )}

              {showHelperMeta && !helperNeedsUpdate && agentVer && (
                <span className="robot-live-secondary-hide mono" style={{ fontSize: '11px', color: 'var(--mut)' }}>
                  · v{agentVer}
                </span>
              )}

              {liveStatus?.lastUpdatedIso && !simMode && (
                <span className="robot-live-secondary-hide" style={{ fontSize: '11.5px', color: 'var(--mut)' }}>
                  · updated {formatTimeAgo(liveStatus.secondsAgo)}
                </span>
              )}
            </div>

            <div
              style={{
                fontSize: '16px',
                fontWeight: 700,
                color: 'var(--fg)',
                marginTop: '3px',
                lineHeight: 1.3,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {primaryStatusLine}
            </div>
          </div>

          {/* Right: Always-reachable PIN (persisted per session) + Refresh + Software Stop */}
          <div
            className="robot-banner-actions"
            style={{ display: 'flex', alignItems: 'center', gap: '7px', flexWrap: 'wrap' }}
          >
            {isConnected && !simMode && (
              <div
                style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}
                title="Control PIN is remembered for this browser tab session. Click Lock to clear it."
              >
                {controlPin.trim() ? (
                  <Unlock size={13} style={{ color: 'var(--ok)', flexShrink: 0 }} />
                ) : (
                  <Lock
                    size={13}
                    style={{ color: hw?.pinProtected ? 'var(--warn)' : 'var(--mut)', flexShrink: 0 }}
                  />
                )}
                <input
                  ref={pinInputRef}
                  type="password"
                  value={controlPin}
                  onChange={(e) => setControlPin(e.target.value)}
                  placeholder={hw?.pinProtected ? 'PIN needed' : 'Control PIN'}
                  autoComplete="off"
                  aria-label="Robot Control PIN"
                  style={{
                    width: '108px',
                    height: '32px',
                    padding: '0 8px',
                    borderRadius: '6px',
                    border: `1px solid ${
                      controlPin.trim()
                        ? 'color-mix(in srgb, var(--ok) 55%, var(--line))'
                        : hw?.pinProtected
                        ? 'color-mix(in srgb, var(--warn) 65%, var(--line))'
                        : 'var(--line)'
                    }`,
                    background: 'var(--panel)',
                    color: 'var(--fg)',
                    fontSize: '12px',
                  }}
                />
                {controlPin.trim() ? (
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => {
                      setControlPin('');
                      toast('Control PIN cleared for this session.');
                    }}
                    title="Clear Control PIN from this browser session"
                    style={{
                      height: '32px',
                      padding: '0 7px',
                      fontSize: '11.5px',
                      color: 'var(--ok)',
                      borderColor: 'color-mix(in srgb, var(--ok) 45%, var(--line))',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    Unlocked · Lock
                  </button>
                ) : hw?.pinProtected ? (
                  <span
                    className="robot-live-secondary-hide"
                    style={{ fontSize: '11.5px', fontWeight: 600, color: 'var(--warn)', whiteSpace: 'nowrap' }}
                  >
                    PIN needed
                  </span>
                ) : null}
              </div>
            )}

            {isConnected && !simMode && (
              <button
                type="button"
                className="btn sm"
                disabled={loadingStatus}
                onClick={() => refreshStatus(false)}
                title={autoRefresh ? 'Auto-refreshing live (click to refresh now)' : 'Refresh status now'}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap' }}
              >
                <RefreshCw size={13} className={loadingStatus ? 'robot-spin' : undefined} />
                <span className="robot-live-secondary-hide">{loadingStatus ? 'Checking…' : 'Refresh'}</span>
              </button>
            )}

            {!isConnected && !simMode && (
              <button
                type="button"
                className="btn sm pri"
                onClick={() => setBackendPanelOpen(true)}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', whiteSpace: 'nowrap' }}
              >
                <Server size={13} />
                <span>Connect Lab PC</span>
              </button>
            )}

            <button
              type="button"
              className="btn sm"
              onClick={() => sendSoftwareStop()}
              title="Immediately send a pre-emptive software stop to the robot and terminate any active script"
              style={{
                background: 'var(--bad)',
                color: '#ffffff',
                borderColor: 'var(--bad)',
                fontWeight: 700,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                whiteSpace: 'nowrap',
              }}
            >
              <ShieldAlert size={14} />
              <span>Software Stop</span>
            </button>
          </div>
        </div>

        {/* Always-visible live coordinates, hardware telemetry & cross-tab Tip Rack Popover */}
        <div className="robot-live-telemetry">
          <span className="robot-live-metric">
            <span className="robot-live-metric-label">XY</span>
            <strong className="mono" style={{ color: 'var(--fg)', fontVariantNumeric: 'tabular-nums' }}>
              {liveXY
                ? `${liveXY[0].toFixed(1)}, ${liveXY[1].toFixed(1)} mm`
                : hw?.connected
                ? hw.homed
                  ? 'Homed'
                  : 'Not homed'
                : '—'}
            </strong>
          </span>
          <span aria-hidden="true" style={{ color: 'var(--line)' }}>·</span>
          <span className="robot-live-metric">
            <span className="robot-live-metric-label">Z</span>
            <strong
              className="mono"
              style={{ color: isLowZ ? 'var(--warn)' : 'var(--fg)', fontVariantNumeric: 'tabular-nums' }}
              title={isLowZ ? 'Pipette Z is currently lowered below traverse height (880)' : 'Zeus Z height (880 = safe top)'}
            >
              {liveZ !== null ? `${liveZ} (${(liveZ / 10).toFixed(1)} mm)${isLowZ ? ' LOW' : ''}` : '—'}
            </strong>
          </span>
          <span aria-hidden="true" style={{ color: 'var(--line)' }}>·</span>
          <span className="robot-live-metric">
            <span className="robot-live-metric-label">Arm</span>
            <strong style={{ color: 'var(--fg)' }}>{hw?.currentPosition || 'Parked / idle'}</strong>
          </span>
          <span aria-hidden="true" style={{ color: 'var(--line)' }}>·</span>

          {/* Cross-Tab Tip Rack Readout & Anchored Refill Popover */}
          <div className="robot-tip-popover-wrap" ref={tipPopoverRef}>
            <button
              type="button"
              className="robot-tip-trigger"
              aria-expanded={tipPopoverOpen}
              aria-haspopup="dialog"
              onClick={() => setTipPopoverOpen((v) => !v)}
              title="Click to inspect or refill tip racks from any tab"
            >
              <span className="robot-live-metric-label">Tips</span>
              {hw?.currentTip && (
                <strong className="mono" style={{ color: 'var(--acc)' }}>
                  {hw.currentTip.replace('ul', 'µL')} on ·
                </strong>
              )}
              <span
                className="mono"
                style={{
                  color: 'var(--fg)',
                  fontWeight: 600,
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {tipRacks.map((r, i) => (
                  <React.Fragment key={r.tipType}>
                    {i > 0 ? ' · ' : ''}
                    <span style={{ color: r.remaining <= 15 ? 'var(--bad)' : undefined }}>
                      {r.tipType.replace('ul', '')}:{r.remaining}
                    </span>
                  </React.Fragment>
                ))}
              </span>
              {lowTipRacks.length > 0 && (
                <strong style={{ color: 'var(--bad)', fontSize: '11px', fontWeight: 800 }}>LOW</strong>
              )}
              <ChevronDown
                size={12}
                style={{
                  color: 'var(--mut)',
                  transform: tipPopoverOpen ? 'rotate(180deg)' : undefined,
                  transition: 'transform 0.15s ease',
                }}
              />
            </button>

            {tipPopoverOpen && (
              <div className="robot-tip-popover" role="dialog" aria-label="Quick Tip Rack Refill">
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    marginBottom: '10px',
                    gap: '8px',
                  }}
                >
                  <div>
                    <div style={{ fontSize: '13px', fontWeight: 700, color: 'var(--fg)' }}>
                      Tip Racks on Deck
                    </div>
                    <div style={{ fontSize: '11.5px', color: 'var(--mut)' }}>
                      Mounted tip:{' '}
                      <strong className="mono" style={{ color: hw?.currentTip ? 'var(--acc)' : 'var(--fg)' }}>
                        {hw?.currentTip ? hw.currentTip.replace('ul', ' µL') : 'None'}
                      </strong>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => setTipPopoverOpen(false)}
                    aria-label="Close tip rack panel"
                    style={{ padding: '4px 6px' }}
                  >
                    <X size={13} />
                  </button>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  {tipRacks.map((rack) => {
                    const pct = rack.total > 0 ? Math.round((100 * rack.remaining) / rack.total) : 0;
                    const barColor =
                      rack.remaining <= 10
                        ? 'var(--bad)'
                        : rack.remaining <= 25
                        ? 'var(--warn)'
                        : 'var(--ok)';
                    const confirmKey = `reload_pop_${rack.tipType}`;
                    const confirming = pendingConfirmKey === confirmKey;
                    return (
                      <div
                        key={rack.tipType}
                        style={{
                          padding: '8px 10px',
                          borderRadius: '7px',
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
                            marginBottom: '5px',
                          }}
                        >
                          <div style={{ fontSize: '12.5px' }}>
                            <strong>{rack.tipType.replace('ul', ' µL')}</strong>
                            <span
                              className="mono"
                              style={{
                                marginLeft: '7px',
                                color: rack.remaining <= 15 ? 'var(--bad)' : 'var(--fg2)',
                                fontWeight: rack.remaining <= 15 ? 700 : 500,
                                fontVariantNumeric: 'tabular-nums',
                              }}
                            >
                              {rack.remaining}/{rack.total}
                              {rack.remaining <= 15 ? ' LOW' : ''}
                            </span>
                          </div>
                          {confirming ? (
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '11.5px' }}>
                              <span style={{ color: 'var(--warn)', fontWeight: 600 }}>Refill?</span>
                              <button
                                type="button"
                                className="btn sm pri"
                                disabled={cmdBusy || needsPin}
                                onClick={() => {
                                  clearConfirm();
                                  runCommand('reload_tip_rack', { tip_type: rack.tipType });
                                }}
                                style={{ padding: '2px 7px', fontSize: '11px' }}
                              >
                                Yes
                              </button>
                              <button
                                type="button"
                                className="btn sm"
                                onClick={clearConfirm}
                                style={{ padding: '2px 6px', fontSize: '11px' }}
                              >
                                Cancel
                              </button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="btn sm"
                              disabled={cmdBusy || needsPin}
                              onClick={() => armConfirm(confirmKey)}
                              style={{ padding: '3px 8px', fontSize: '11.5px', whiteSpace: 'nowrap' }}
                            >
                              Mark Full (96)
                            </button>
                          )}
                        </div>
                        <div
                          style={{
                            height: '6px',
                            borderRadius: '999px',
                            background: 'var(--panel)',
                            overflow: 'hidden',
                            border: '1px solid var(--line2)',
                          }}
                        >
                          <div
                            style={{
                              width: `${pct}%`,
                              height: '100%',
                              background: barColor,
                              transition: 'width 0.25s ease',
                            }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Partial rack skip controls */}
                <div
                  style={{
                    marginTop: '10px',
                    paddingTop: '10px',
                    borderTop: '1px solid var(--line2)',
                  }}
                >
                  <div style={{ fontSize: '11.5px', fontWeight: 600, color: 'var(--fg2)', marginBottom: '6px' }}>
                    Skip missing tips on partial rack
                  </div>
                  <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                    <select
                      aria-label="Popover tip rack type"
                      value={skipTipType}
                      onChange={(e) => setSkipTipType(e.target.value as '50ul' | '300ul' | '1000ul')}
                      style={{
                        height: '28px',
                        padding: '0 6px',
                        borderRadius: '6px',
                        border: '1px solid var(--line)',
                        background: 'var(--bg)',
                        color: 'var(--fg)',
                        fontSize: '12px',
                      }}
                    >
                      <option value="50ul">50 µL</option>
                      <option value="300ul">300 µL</option>
                      <option value="1000ul">1000 µL</option>
                    </select>
                    <NumericInput
                      min={1}
                      max={96}
                      value={skipTipCount}
                      onChange={(v) => setSkipTipCount(v)}
                      className="mono"
                      style={{
                        width: '60px',
                        height: '28px',
                        padding: '0 6px',
                        borderRadius: '6px',
                        border: '1px solid var(--line)',
                        background: 'var(--bg)',
                        color: 'var(--fg)',
                        fontSize: '12px',
                      }}
                    />
                    <button
                      type="button"
                      className="btn sm"
                      disabled={cmdBusy || needsPin}
                      onClick={() =>
                        runCommand('mark_tips_used', { tip_type: skipTipType, count: skipTipCount })
                      }
                      style={{ height: '28px', fontSize: '11.5px', whiteSpace: 'nowrap' }}
                    >
                      Skip {skipTipCount}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          {activeRun && (
            <>
              <span aria-hidden="true" style={{ color: 'var(--line)' }}>·</span>
              <span className="robot-live-metric">
                <span className="robot-live-metric-label">Vials</span>
                <strong className="mono" style={{ color: 'var(--fg)', fontVariantNumeric: 'tabular-nums' }}>
                  {activeRun.completedVials}/{activeRun.totalVials} ({activeRun.percentComplete}%)
                </strong>
                {runEtaInfo && (
                  <span className="mono" style={{ color: 'var(--acc)', fontWeight: 600 }}>
                    · {runEtaInfo.etaText}
                  </span>
                )}
              </span>
            </>
          )}
          {!isConnected && !simMode && (
            <>
              <span aria-hidden="true" style={{ color: 'var(--line)' }}>·</span>
              <span style={{ color: 'var(--mut)' }}>{detail}</span>
            </>
          )}
        </div>

        {/* Live running script notice bar (pinned inside sticky dock so Stop Script is always visible) */}
        {activeScript && (
          <div
            style={{
              marginTop: '7px',
              paddingTop: '7px',
              borderTop: '1px solid var(--line2)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '8px',
              flexWrap: 'wrap',
              fontSize: '12px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '7px', flexWrap: 'wrap' }}>
              <Terminal size={13} style={{ color: 'var(--ok)' }} />
              <strong className="mono">{activeScript.scriptFile}</strong>
              <span style={{ color: 'var(--ok)', fontWeight: 600 }}>Running</span>
              <span style={{ color: 'var(--fg2)' }}>· {activeScript.message}</span>
            </div>
            <div style={{ display: 'inline-flex', gap: '6px' }}>
              {robotSubTab !== activeScriptTab && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => setRobotSubTab(activeScriptTab)}
                >
                  View Output
                </button>
              )}
              <button
                type="button"
                className="btn sm"
                onClick={() => runCommand('stop_robowski_script', {})}
                style={{
                  background: 'var(--bad)',
                  color: '#fff',
                  borderColor: 'var(--bad)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '4px',
                }}
              >
                <Square size={11} />
                <span>Stop Script</span>
              </button>
            </div>
          </div>
        )}

        {/* Live running Native Reaction notice bar */}
        {activeReaction && (
          <div
            style={{
              marginTop: '7px',
              paddingTop: '7px',
              borderTop: '1px solid var(--line2)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '8px',
              flexWrap: 'wrap',
              fontSize: '12px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '7px', flexWrap: 'wrap' }}>
              <FlaskConical size={13} style={{ color: 'var(--acc)' }} />
              <strong>Native Reaction</strong>
              <span
                style={{
                  color:
                    activeReaction.state === 'error_paused'
                      ? 'var(--bad)'
                      : activeReaction.state === 'paused'
                      ? 'var(--warn)'
                      : 'var(--ok)',
                  fontWeight: 600,
                }}
              >
                {activeReaction.state === 'error_paused'
                  ? 'Paused on Error'
                  : activeReaction.state === 'paused'
                  ? 'Paused'
                  : 'Running'}
              </span>
              <span style={{ color: 'var(--fg2)', fontVariantNumeric: 'tabular-nums' }}>
                · {activeReaction.completedEvents}/{activeReaction.totalEvents} · {activeReaction.message}
              </span>
            </div>
            <div style={{ display: 'inline-flex', gap: '6px' }}>
              {robotSubTab !== 'reaction' && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => setRobotSubTab('reaction')}
                >
                  View Reaction
                </button>
              )}
              {activeReaction.state === 'paused' ? (
                <button
                  type="button"
                  className="btn sm primary"
                  onClick={() => runCommand('native_reaction_resume', {})}
                >
                  Resume
                </button>
              ) : activeReaction.state === 'running' ? (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => runCommand('native_reaction_pause', {})}
                >
                  Pause
                </button>
              ) : null}
              <button
                type="button"
                className="btn sm"
                onClick={() => runCommand('native_reaction_stop', {})}
                style={{
                  background: 'var(--bad)',
                  color: '#fff',
                  borderColor: 'var(--bad)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '4px',
                }}
              >
                <Square size={11} />
                <span>Stop After Dispense</span>
              </button>
            </div>
          </div>
        )}

        {/* Live running Native Dilution notice bar */}
        {activeDilution && (
          <div
            style={{
              marginTop: '7px',
              paddingTop: '7px',
              borderTop: '1px solid var(--line2)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '8px',
              flexWrap: 'wrap',
              fontSize: '12px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '7px', flexWrap: 'wrap' }}>
              <Droplets size={13} style={{ color: 'var(--acc)' }} />
              <strong>Native Dilution</strong>
              <span style={{ color: activeDilution.state === 'paused' ? 'var(--warn)' : 'var(--ok)', fontWeight: 600 }}>
                {activeDilution.state === 'paused' ? 'Paused' : 'Running'}
              </span>
              <span style={{ color: 'var(--fg2)' }}>· {activeDilution.message}</span>
            </div>
            <div style={{ display: 'inline-flex', gap: '6px' }}>
              {robotSubTab !== 'dilution' && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => setRobotSubTab('dilution')}
                >
                  View Dilution
                </button>
              )}
              <button
                type="button"
                className="btn sm"
                onClick={() => runCommand('native_dilute_stop', {})}
                style={{
                  background: 'var(--bad)',
                  color: '#fff',
                  borderColor: 'var(--bad)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '4px',
                }}
              >
                <Square size={11} />
                <span>Stop After Well</span>
              </button>
            </div>
          </div>
        )}

        {/* Bottom edge live progress / moving bar */}
        {(isHardwareMoving || dockProgressPct !== null) && (
          <div className="robot-live-progress-clip" aria-hidden="true">
            {dockProgressPct !== null && !cmdBusy ? (
              <div
                style={{
                  width: `${dockProgressPct}%`,
                  height: '100%',
                  background: dockPalette.color,
                  transition: 'width 0.3s ease',
                }}
              />
            ) : (
              <div
                className="robot-live-bar-indeterminate"
                style={{ background: dockPalette.color }}
              />
            )}
          </div>
        )}
      </div>

      {/* 1B. COMPACT UTILITY BAR (Simulation, Virtual Robot PC, Alerts, Auto-refresh) */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          flexWrap: 'wrap',
          marginBottom: '12px',
          padding: '0 2px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '7px', flexWrap: 'wrap' }}>
          <button
            type="button"
            className={simMode ? 'btn sm pri' : 'btn sm'}
            onClick={handleToggleSimMode}
            title="Practice commands and full runs on a 1-to-1 offline virtual deck in your browser"
            style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', whiteSpace: 'nowrap' }}
          >
            <FlaskConical size={13} />
            <span>{simMode ? 'Exit Simulation' : 'Simulation'}</span>
          </button>

          {isConnected && !simMode && !realRobotOnline && (
            <button
              type="button"
              className={backendSimRunning ? 'btn sm pri' : 'btn sm'}
              disabled={simAgentBusy}
              onClick={handleToggleBackendSimAgent}
              title={
                backendSimRunning
                  ? 'Stop the simulated Robot PC helper running on your Personal PC'
                  : 'Start a simulated Robot PC helper right from the app to test the real Personal PC relay with zero hardware'
              }
              style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', whiteSpace: 'nowrap' }}
            >
              <Server size={13} />
              <span>
                {simAgentBusy
                  ? backendSimRunning
                    ? 'Stopping…'
                    : 'Starting…'
                  : backendSimRunning
                    ? 'Stop Virtual Robot'
                    : 'Start Virtual Robot'}
              </span>
            </button>
          )}

          {isConnected && (
            <>
              <button
                type="button"
                className="btn sm"
                onClick={toggleAlerts}
                title="Desktop & sound alerts when runs finish, pause, or tips run low"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '4px',
                  whiteSpace: 'nowrap',
                  borderColor: alertPrefs.enabled
                    ? 'color-mix(in srgb, var(--ok) 55%, var(--line))'
                    : undefined,
                  color: alertPrefs.enabled ? 'var(--ok)' : undefined,
                }}
              >
                {alertPrefs.enabled ? <Bell size={13} /> : <BellOff size={13} />}
                <span>{alertPrefs.enabled ? 'Alerts On' : 'Alerts'}</span>
              </button>

              {alertPrefs.enabled && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => setAlertPrefs((p) => ({ ...p, sound: !p.sound }))}
                  title={alertPrefs.sound ? 'Mute chime' : 'Enable chime'}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                >
                  {alertPrefs.sound ? <Volume2 size={13} /> : <VolumeX size={13} />}
                </button>
              )}
            </>
          )}

        </div>

        {isConnected && (
          <label
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              fontSize: '12px',
              color: 'var(--mut)',
              cursor: 'pointer',
              whiteSpace: 'nowrap',
            }}
          >
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
            />
            <span>Auto-refresh</span>
          </label>
        )}
      </div>

      {/* 2. CLEAN 4-TAB WORKFLOW NAVIGATION */}
      <div
        role="tablist"
        aria-label="Robot workflow sections"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '10px',
          flexWrap: 'wrap',
          marginBottom: '16px',
          padding: '5px',
          borderRadius: '10px',
          background: 'var(--soft)',
          border: '1px solid var(--line)',
        }}
      >
        <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap', flex: '1 1 auto' }}>
          {(
            [
              { id: 'reaction', label: '1. Reaction', icon: <FlaskConical size={14} /> },
              { id: 'dilution', label: '2. Dilution', icon: <Droplets size={14} /> },
              { id: 'spectrum', label: '3. Spectrum', icon: <Waves size={14} /> },
              { id: 'manual', label: '4. Manual & Tools', icon: <Wrench size={14} /> },
            ] as const
          ).map((t) => {
            const active = robotSubTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setRobotSubTab(t.id)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '8px 14px',
                  borderRadius: '7px',
                  border: active ? '1px solid var(--line)' : '1px solid transparent',
                  background: active ? 'var(--panel)' : 'transparent',
                  color: active ? 'var(--fg)' : 'var(--mut)',
                  fontWeight: active ? 700 : 500,
                  fontSize: '13px',
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                  boxShadow: active ? '0 1px 2px rgba(0,0,0,0.06)' : 'none',
                  transition: 'background 0.15s ease, color 0.15s ease',
                }}
              >
                <span style={{ color: active ? 'var(--acc)' : 'var(--mut)', display: 'inline-flex' }}>
                  {t.icon}
                </span>
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Keep the live 1-to-1 Virtual Deck visible side-by-side on EVERY workflow tab when Simulation Mode is ON */}
      <div className={simMode ? 'robot-sim-split' : undefined}>
        {simMode && (
          <div className="robot-sim-stage-sticky">
            <RobotSimulatorStage
              snapshot={simSnapshot}
              speed={simSpeed}
              onChangeSpeed={setSimSpeed}
              hasPlannedRun={Boolean(run && run.rows && run.rows.length > 0)}
              replayingPlan={replayingPlan}
              replayProgress={replayProgress}
              onStartPlanReplay={handleStartPlanReplay}
              onStopPlanReplay={handleStopPlanReplay}
              onResetDeck={handleResetSimDeck}
              onClearLog={handleClearSimLog}
              onSelectDeckSlot={(pl, sl) => {
                setTargetPlate(pl);
                setTargetSlot(sl);
              }}
            />
          </div>
        )}
        <div className={simMode ? 'robot-sim-tools-col' : undefined}>
      {/* =================================================================== */}
      {/* TAB 1: REACTION (Checklist + main.py Runner + Live Progress + Tips) */}
      {/* =================================================================== */}
      {robotSubTab === 'reaction' && (
        <>
          <PreRunChecklist
            isConnected={isConnected}
            liveStatus={liveStatus}
            hw={hw}
            tipRacks={tipRacks}
            run={run}
            measuredBottleCount={measuredBottleCount}
            totalCalibrationBottles={calibrationBottles.length}
            cmdBusy={cmdBusy}
            onReleaseUsb={() => runCommand('disconnect_hardware')}
            onDropTip={() => runCommand('discard_tip')}
            onOpenHeightWizard={() => {
              setManualToolTab('wizard');
              setWizardOpen(true);
              setRobotSubTab('manual');
            }}
          />

          <div style={{ marginBottom: '16px' }}>
            <NativeReactionPanel
              state={state}
              run={run}
              measuredSurfaceZ={state.measuredSurfaceZ}
              hw={hw}
              tipRacks={tipRacks}
              availableRuns={liveStatus?.availableRuns || []}
              activeRunRelPath={activeRun?.relativePath}
              simMode={simMode}
              isConnected={isConnected}
              cmdBusy={cmdBusy}
              onRunCommand={runCommand}
              onDryRunInSimulator={handleDryRunNativeReactionInSim}
              onToast={toast}
            />
          </div>

          <details
            style={{
              marginBottom: '20px',
              border: '1px solid var(--line)',
              borderRadius: '10px',
              background: 'var(--panel)',
              padding: '10px 14px',
            }}
          >
            <summary
              style={{
                cursor: 'pointer',
                fontSize: '12.5px',
                fontWeight: 600,
                color: 'var(--ink-2)',
                userSelect: 'none',
              }}
            >
              Legacy main.py / main_auto_liquid_height.py script runner (optional fallback)
            </summary>
            <div style={{ marginTop: '12px' }}>
              <ScriptRunnerPanel
                mode="reaction"
                state={state}
                run={run}
                hw={hw}
                availableRuns={liveStatus?.availableRuns || []}
                activeRunRelPath={activeRun?.relativePath}
                diluterInput={diluterInput}
                onChangeDiluterInput={setDiluterInput}
                cmdBusy={cmdBusy}
                simMode={simMode}
                onRunCommand={async (command, params) => {
                  await runCommand(command, params);
                }}
                onToast={toast}
              />
            </div>
          </details>

          {/* LIVE EXPERIMENT PROGRESS & TIP RACKS */}
          <div className="grid eq" style={{ marginBottom: '20px' }}>
        {/* Left: Live Plate & Stock Progress */}
        <div className="card" style={{ minWidth: 0 }}>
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
            <h2 style={{ display: 'flex', alignItems: 'center', gap: '8px', margin: 0 }}>
              <Activity size={18} />
              Live experiment progress
            </h2>
            {isConnected && liveStatus && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                <select
                  id="robot-run-picker"
                  aria-label="Watching experiment file"
                  value={selectedRunPath}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    selectedRunPathRef.current = nextVal;
                    setSelectedRunPath(nextVal);
                  }}
                  className="mono"
                  style={{
                    maxWidth: '280px',
                    height: '28px',
                    fontSize: '11.5px',
                    padding: '0 8px',
                    borderRadius: '6px',
                    border: '1px solid var(--line)',
                    background: 'var(--soft)',
                    color: 'var(--fg)',
                  }}
                >
                  <option value="">Auto — follow live run (latest)</option>
                  {selectedRunPath &&
                    !liveStatus.availableRuns.some((r) => {
                      const normSel = selectedRunPath.trim().replace(/\//g, '\\').toLowerCase();
                      const normFull = (r.fullPath || '').trim().replace(/\//g, '\\').toLowerCase();
                      const normRel = (r.relativePath || '').trim().replace(/\//g, '\\').toLowerCase();
                      return normSel === normFull || normSel === normRel;
                    }) && (
                      <option value={selectedRunPath}>{selectedRunPath}</option>
                    )}
                  {liveStatus.availableRuns.map((r) => {
                    const val = r.fullPath || r.relativePath;
                    const dt = r.updatedIso ? new Date(r.updatedIso) : null;
                    const dateTag =
                      dt && !Number.isNaN(dt.getTime())
                        ? ` · ${dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${dt.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`
                        : '';
                    return (
                      <option key={val} value={val}>
                        {r.relativePath}
                        {dateTag}
                      </option>
                    );
                  })}
                </select>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => setWatchPathOpen((v) => !v)}
                  style={{ whiteSpace: 'nowrap', height: '28px', fontSize: '11.5px', padding: '0 8px' }}
                  title="Add a Robot PC folder or paste an .xlsx workbook path"
                >
                  {watchPathOpen ? 'Hide path' : '+ Folder / .xlsx'}
                </button>
              </div>
            )}
          </div>
          {isConnected && watchPathOpen && (
            <div
              style={{
                marginBottom: '12px',
                padding: '10px 12px',
                borderRadius: '8px',
                border: '1px solid var(--line)',
                background: 'var(--soft)',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
              }}
            >
              <div style={{ fontSize: '11.5px', color: 'var(--muted)' }}>
                Paste a <strong>folder path</strong> on the Robot PC (to list its runs in the dropdown) or a direct{' '}
                <strong>.xlsx workbook path</strong> to watch immediately:
              </div>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                <input
                  type="text"
                  value={watchPathInput}
                  onChange={(e) => setWatchPathInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleAddWatchPath();
                  }}
                  placeholder="e.g. D:\Experiments\Ujjwal  or  C:\Users\Lab\Desktop\my_run.xlsx"
                  className="mono"
                  style={{
                    flex: '1 1 240px',
                    height: '30px',
                    fontSize: '11.5px',
                    padding: '0 8px',
                    borderRadius: '6px',
                    border: '1px solid var(--line)',
                    background: 'var(--panel)',
                    color: 'var(--fg)',
                  }}
                />
                <button
                  type="button"
                  className="btn sm pri"
                  disabled={watchPathBusy || !watchPathInput.trim()}
                  onClick={() => handleAddWatchPath()}
                  style={{ whiteSpace: 'nowrap', height: '30px' }}
                >
                  {watchPathBusy ? 'Updating…' : 'Watch path'}
                </button>
              </div>
              {recentWatchPaths.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' }}>
                  <span style={{ fontSize: '11px', color: 'var(--mut)', fontWeight: 600 }}>Recent paths:</span>
                  {recentWatchPaths.map((rp) => {
                    const shortLabel = rp.length > 44 ? `…${rp.slice(-42)}` : rp;
                    return (
                      <span
                        key={rp}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '4px',
                          borderRadius: '5px',
                          border: '1px solid var(--line)',
                          background: 'var(--panel)',
                          padding: '2px 6px',
                        }}
                      >
                        <button
                          type="button"
                          className="mono"
                          disabled={watchPathBusy}
                          onClick={() => handleAddWatchPath(rp)}
                          title={`Re-watch ${rp}`}
                          style={{
                            background: 'none',
                            border: 'none',
                            padding: 0,
                            cursor: 'pointer',
                            color: 'var(--fg)',
                            fontSize: '11px',
                          }}
                        >
                          {shortLabel}
                        </button>
                        <button
                          type="button"
                          onClick={() => forgetRecentWatchPath(rp)}
                          aria-label={`Forget ${rp}`}
                          style={{
                            background: 'none',
                            border: 'none',
                            color: 'var(--mut)',
                            cursor: 'pointer',
                            padding: 0,
                            lineHeight: 1,
                            fontSize: '13px',
                          }}
                        >
                          ×
                        </button>
                      </span>
                    );
                  })}
                </div>
              )}
              {liveStatus?.watchedFolders && liveStatus.watchedFolders.length > 0 && (
                <div style={{ fontSize: '11px', color: 'var(--muted)' }}>
                  Scanning on Robot PC:{' '}
                  <span className="mono">{liveStatus.watchedFolders.join('  |  ')}</span>
                </div>
              )}
              {liveStatus?.customWatchFolders && liveStatus.customWatchFolders.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' }}>
                  <span style={{ fontSize: '11px', color: 'var(--muted)' }}>Added folders:</span>
                  {liveStatus.customWatchFolders.map((fp) => (
                    <span
                      key={fp}
                      className="mono"
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '5px',
                        fontSize: '11px',
                        padding: '2px 7px',
                        borderRadius: '5px',
                        border: '1px solid var(--line)',
                        background: 'var(--panel)',
                      }}
                    >
                      {fp}
                      <button
                        type="button"
                        onClick={() => handleRemoveWatchFolder(fp)}
                        disabled={watchPathBusy}
                        aria-label={`Remove ${fp}`}
                        style={{
                          background: 'none',
                          border: 'none',
                          color: 'var(--muted)',
                          cursor: 'pointer',
                          padding: 0,
                          lineHeight: 1,
                          fontSize: '13px',
                        }}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
          {activeRun ? (
            <>
              {(() => {
                const updatedDate = activeRun.updatedIso ? new Date(activeRun.updatedIso) : null;
                const ageMins =
                  updatedDate && !Number.isNaN(updatedDate.getTime())
                    ? Math.max(0, Math.round((Date.now() - updatedDate.getTime()) / 60000))
                    : null;
                const ageText =
                  ageMins === null
                    ? ''
                    : ageMins < 2
                      ? 'updated just now'
                      : ageMins < 60
                        ? `updated ${ageMins}m ago`
                        : ageMins < 60 * 24
                          ? `updated ${Math.round(ageMins / 60)}h ago`
                          : `last modified ${Math.round(ageMins / (60 * 24))}d ago (previous run)`;
                const isOldRun = ageMins !== null && ageMins >= 60 * 12;
                return (
                  <p className="sub" style={{ marginBottom: '12px' }}>
                    Reading <span className="mono">{activeRun.fileName}</span>
                    {activeRun.plateBarcode ? ` · Barcode ${activeRun.plateBarcode}` : ''}
                    {ageText ? (
                      <span
                        style={{
                          marginLeft: '8px',
                          color: isOldRun ? 'var(--warn)' : 'var(--muted)',
                          fontWeight: isOldRun ? 600 : 400,
                        }}
                      >
                        · {ageText}
                      </span>
                    ) : null}
                  </p>
                );
              })()}

              {/* Overall progress bar */}
              <div style={{ marginBottom: '14px' }}>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    fontSize: '12.5px',
                    marginBottom: '5px',
                    gap: '8px',
                    flexWrap: 'wrap',
                  }}
                >
                  <span>
                    <strong>{activeRun.completedVials}</strong> finished ·{' '}
                    <strong>{activeRun.inProgressVials}</strong> in progress ·{' '}
                    <strong>{activeRun.notStartedVials}</strong> waiting
                    {activeRun.reagentStepsTotal && activeRun.reagentStepsTotal > 0 ? (
                      <span style={{ color: 'var(--mut)', marginLeft: '6px' }}>
                        ({activeRun.reagentStepsDone ?? 0}/{activeRun.reagentStepsTotal} dispenses)
                      </span>
                    ) : null}
                  </span>
                  <span
                    className="mono"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '8px',
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    {runEtaInfo && (
                      <span style={{ color: 'var(--acc)', fontWeight: 600, fontSize: '12px' }}>
                        {runEtaInfo.etaText} · {runEtaInfo.paceText}
                      </span>
                    )}
                    <strong style={{ fontWeight: 700 }}>{activeRun.percentComplete}%</strong>
                  </span>
                </div>
                <div
                  style={{
                    height: '10px',
                    borderRadius: '999px',
                    background: 'var(--soft)',
                    overflow: 'hidden',
                    border: '1px solid var(--line2)',
                  }}
                >
                  <div
                    style={{
                      width: `${Math.min(100, activeRun.percentComplete)}%`,
                      height: '100%',
                      background: 'var(--ok)',
                      transition: 'width 0.3s ease',
                    }}
                  />
                </div>
                {activeRun.hasStatusColumn === false && activeRun.hasFullStatusColumn === false && (
                  <div
                    style={{
                      marginTop: '8px',
                      padding: '7px 10px',
                      borderRadius: '6px',
                      border: '1px solid color-mix(in srgb, var(--warn) 45%, var(--line))',
                      background: 'color-mix(in srgb, var(--warn) 10%, var(--panel))',
                      fontSize: '11.5px',
                      color: 'var(--fg2)',
                    }}
                  >
                    This workbook has no <span className="mono">status</span> or <span className="mono">full_status</span>{' '}
                    column yet — either Robowski hasn&apos;t saved its first dispense yet, or it is writing live progress to a
                    different <span className="mono">.xlsx</span> copy in the run folder.
                  </div>
                )}
              </div>

              {/* Live clickable vial map + inline Vial Inspector Strip */}
              {activeRun.wellStates.length > 0 && (() => {
                const vialCols =
                  activeRun.wellStates.length === 96 || activeRun.wellStates.length === 48 ? 12 : 9;
                const inspectedIdx =
                  selectedVialIdx !== null && selectedVialIdx < activeRun.wellStates.length
                    ? selectedVialIdx
                    : null;
                const inspectedState = inspectedIdx !== null ? activeRun.wellStates[inspectedIdx] : null;
                const inspectedDetail =
                  inspectedIdx !== null
                    ? activeRun.wellDetails?.[inspectedIdx] ||
                      (inspectedState === 'completed'
                        ? 'Finished'
                        : inspectedState === 'in_progress'
                        ? 'Currently being pipetted'
                        : 'Waiting')
                    : '';
                const inspectedRecipe =
                  inspectedIdx !== null && activeRun.wellRecipes
                    ? activeRun.wellRecipes[inspectedIdx] || []
                    : [];
                const inspectedPlateId =
                  inspectedIdx !== null
                    ? vialCols === 12
                      ? 0
                      : Math.min(2, Math.floor(inspectedIdx / 54))
                    : 0;
                const inspectedSlotId =
                  inspectedIdx !== null
                    ? vialCols === 12
                      ? inspectedIdx
                      : inspectedIdx % 54
                    : 0;
                const inspectedLabel =
                  inspectedIdx !== null
                    ? vialCols === 9 && activeRun.wellStates.length > 54
                      ? `Plate ${inspectedPlateId} · ${formatSimWellName(inspectedSlotId, 9)}`
                      : formatSimWellName(inspectedIdx, vialCols)
                    : '';
                return (
                  <div style={{ marginBottom: '14px' }}>
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        fontSize: '11.5px',
                        color: 'var(--mut)',
                        marginBottom: '6px',
                        flexWrap: 'wrap',
                        gap: '6px',
                      }}
                    >
                      <span>Plate vials ({activeRun.wellStates.length} shown · click any vial to inspect)</span>
                      <span>Green = done · Amber = filling · Grey = waiting</span>
                    </div>
                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: `repeat(${vialCols}, minmax(0, 1fr))`,
                        gap: '4px',
                      }}
                    >
                      {activeRun.wellStates.map((ws, idx) => {
                        const bg =
                          ws === 'completed'
                            ? 'var(--ok)'
                            : ws === 'in_progress'
                            ? 'var(--warn)'
                            : 'var(--soft)';
                        const fg =
                          ws === 'completed' || ws === 'in_progress' ? '#ffffff' : 'var(--mut)';
                        const detailLabel =
                          activeRun.wellDetails && activeRun.wellDetails[idx]
                            ? activeRun.wellDetails[idx]
                            : ws === 'completed'
                            ? 'Finished'
                            : ws === 'in_progress'
                            ? 'Currently being pipetted'
                            : 'Waiting';
                        const wellName =
                          vialCols === 9 && activeRun.wellStates.length > 54
                            ? `P${Math.floor(idx / 54)} ${formatSimWellName(idx % 54, 9)}`
                            : formatSimWellName(idx, vialCols);
                        const isSelected = inspectedIdx === idx;
                        return (
                          <button
                            key={idx}
                            type="button"
                            title={`${wellName} (#${idx}): ${detailLabel}`}
                            className="mono robot-vial-btn"
                            data-selected={isSelected ? 'true' : undefined}
                            aria-pressed={isSelected}
                            onClick={() => setSelectedVialIdx((cur) => (cur === idx ? null : idx))}
                            style={{
                              height: '22px',
                              borderRadius: '4px',
                              background: bg,
                              color: fg,
                              border: '1px solid var(--line2)',
                              fontSize: '10px',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              fontWeight: 600,
                            }}
                          >
                            {idx}
                          </button>
                        );
                      })}
                    </div>

                    {inspectedIdx !== null && (
                      <div className="robot-vial-inspector" role="region" aria-label={`Vial ${inspectedIdx} details`}>
                        <div style={{ minWidth: 0, flex: '1 1 200px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                            <strong className="mono" style={{ fontSize: '13px', color: 'var(--fg)' }}>
                              {inspectedLabel} · #{inspectedIdx}
                            </strong>
                            <span
                              style={{
                                fontSize: '11.5px',
                                fontWeight: 700,
                                color:
                                  inspectedState === 'completed'
                                    ? 'var(--ok)'
                                    : inspectedState === 'in_progress'
                                    ? 'var(--warn)'
                                    : 'var(--mut)',
                              }}
                            >
                              {inspectedState === 'completed'
                                ? 'Finished'
                                : inspectedState === 'in_progress'
                                ? 'Filling now'
                                : 'Waiting'}
                            </span>
                          </div>
                          <div style={{ fontSize: '12px', color: 'var(--fg2)', marginTop: '3px' }}>
                            {inspectedDetail}
                          </div>
                          {inspectedRecipe.length > 0 && (
                            <div
                              className="mono"
                              style={{
                                fontSize: '11.5px',
                                color: 'var(--mut)',
                                marginTop: '4px',
                                lineHeight: 1.45,
                              }}
                            >
                              {inspectedRecipe
                                .map((item) => `${item.substance}: ${item.volumeUl} µL`)
                                .join(' · ')}
                            </div>
                          )}
                        </div>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                          <button
                            type="button"
                            className="btn sm pri"
                            disabled={motionGated}
                            title={
                              needsPin
                                ? 'Enter Control PIN in top bar first'
                                : needsConnect || needsHome
                                ? 'Connect & Home robot before moving arm'
                                : `Move gantry over ${inspectedLabel}`
                            }
                            onClick={() => {
                              if (vialCols === 12) {
                                runCommand('move_to_plate_well', {
                                  plate_id: 0,
                                  well_index: inspectedIdx,
                                });
                              } else {
                                runCommand('move_to_container', {
                                  plate_id: inspectedPlateId,
                                  container_id: inspectedSlotId,
                                });
                              }
                            }}
                            style={{ whiteSpace: 'nowrap' }}
                          >
                            Move Over Vial
                          </button>
                          <button
                            type="button"
                            className="btn sm"
                            onClick={() => setSelectedVialIdx(null)}
                            aria-label="Close vial inspector"
                            style={{ padding: '4px 6px' }}
                          >
                            <X size={13} />
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* Per-reagent bars */}
              {activeRun.substances.length > 0 && (
                <div style={{ marginBottom: '14px' }}>
                  <div style={{ fontSize: '12px', fontWeight: 600, marginBottom: '6px' }}>
                    Reagent dispensing progress
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    {activeRun.substances.map((sub) => (
                      <div key={sub.substance} style={{ fontSize: '12px' }}>
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            marginBottom: '2px',
                          }}
                        >
                          <span>{sub.substance}</span>
                          <span className="mono" style={{ color: 'var(--mut)' }}>
                            {sub.completed}/{sub.total} ({sub.percent}%)
                          </span>
                        </div>
                        <div
                          style={{
                            height: '6px',
                            borderRadius: '999px',
                            background: 'var(--soft)',
                            overflow: 'hidden',
                          }}
                        >
                          <div
                            style={{
                              width: `${Math.min(100, sub.percent)}%`,
                              height: '100%',
                              background: sub.percent >= 100 ? 'var(--ok)' : 'var(--acc)',
                            }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Live bottle remaining volumes */}
              {activeRun.stocks.length > 0 && (
                <div>
                  <div style={{ fontSize: '12px', fontWeight: 600, marginBottom: '6px' }}>
                    Live liquid left in deck bottles
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    {activeRun.stocks.map((st) => (
                      <div
                        key={`${st.substance}-${st.plate}-${st.containerId}`}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: '8px',
                          fontSize: '12px',
                          padding: '5px 0',
                          borderTop: '1px solid var(--line2)',
                        }}
                      >
                        <span style={{ fontWeight: 600 }}>{st.substance}</span>
                        <span className="mono" style={{ color: 'var(--mut)' }}>
                          plate{st.plate} · pos {st.containerId}
                        </span>
                        <span
                          className="mono"
                          style={{
                            fontWeight: 600,
                            color: st.percentRemaining < 15 ? 'var(--bad)' : 'var(--fg)',
                          }}
                        >
                          {(st.remainingVolumeUl / 1000).toFixed(1)} /{' '}
                          {(st.initialVolumeUl / 1000).toFixed(1)} mL
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          ) : (
            <div style={{ fontSize: '13px', color: 'var(--fg2)', lineHeight: 1.5 }}>
              <p style={{ margin: '0 0 8px 0' }}>
                No live robot update received yet. Copy <span className="mono">robot_pc_agent.py</span>{' '}
                and <span className="mono">start_robot_helper_windows.bat</span> onto the Robot PC and
                double-click the <span className="mono">.bat</span> file — it reads your robot folder
                automatically and streams every finished vial, remaining bottle volume, and tip count
                straight here.
              </p>
              <div className="hint" style={{ margin: 0 }}>
                You do not need to install Tailscale or type any folder paths on the Robot PC.
              </div>
            </div>
          )}

          {/* Plain-English Recent Activity Feed */}
          {liveStatus && liveStatus.recentActivity.length > 0 && (
            <div style={{ marginTop: '16px', paddingTop: '12px', borderTop: '1px solid var(--line2)' }}>
              <div style={{ fontSize: '12.5px', fontWeight: 600, marginBottom: '8px' }}>
                What the robot just did
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                {liveStatus.recentActivity.slice(0, 8).map((ev, i) => (
                  <div
                    key={`${ev.timestamp}-${i}`}
                    style={{
                      display: 'flex',
                      gap: '10px',
                      alignItems: 'baseline',
                      fontSize: '12.5px',
                      color:
                        ev.level === 'error'
                          ? 'var(--bad)'
                          : ev.level === 'warning'
                          ? 'var(--warn)'
                          : 'var(--fg2)',
                    }}
                  >
                    <span className="mono" style={{ fontSize: '11px', color: 'var(--mut)', minWidth: '62px' }}>
                      {ev.timestamp || 'recent'}
                    </span>
                    <span>{ev.summary}</span>
                  </div>
                ))}
              </div>

              {liveStatus.rawLogTail.length > 0 && (
                <details style={{ marginTop: '10px' }}>
                  <summary
                    style={{
                      cursor: 'pointer',
                      fontSize: '11.5px',
                      color: 'var(--mut)',
                    }}
                  >
                    Show technical robot log ({liveStatus.rawLogTail.length} lines)
                  </summary>
                  <pre
                    className="mono"
                    style={{
                      marginTop: '6px',
                      padding: '8px 10px',
                      borderRadius: '6px',
                      background: 'var(--soft)',
                      border: '1px solid var(--line)',
                      fontSize: '11px',
                      overflowX: 'auto',
                      maxHeight: '180px',
                    }}
                  >
                    {liveStatus.rawLogTail.join('\n')}
                  </pre>
                </details>
              )}
            </div>
          )}
        </div>

        {/* Right: Tip Racks Live Counter & Quick Refill */}
        <div className="card" style={{ minWidth: 0 }}>
          <h2 style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Sparkles size={18} />
            Tip racks on the deck
          </h2>
          <p className="sub">
            Live count from <span className="mono">tip_rack.json</span>. Click{' '}
            <strong>Mark Full</strong> right after snapping in a fresh rack of 96 tips.
          </p>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginTop: '10px' }}>
            {tipRacks.map((rack) => {
              const pct = rack.total > 0 ? Math.round((100 * rack.remaining) / rack.total) : 0;
              const barColor =
                rack.remaining <= 10
                  ? 'var(--bad)'
                  : rack.remaining <= 25
                  ? 'var(--warn)'
                  : 'var(--ok)';
              return (
                <div
                  key={rack.tipType}
                  style={{
                    padding: '10px 12px',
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
                      gap: '10px',
                      marginBottom: '6px',
                    }}
                  >
                    <div>
                      <span style={{ fontWeight: 700, fontSize: '14px' }}>
                        {rack.tipType.replace('ul', ' µL')} rack
                      </span>
                      <span
                        className="mono"
                        style={{ marginLeft: '10px', fontSize: '13px', color: 'var(--fg2)' }}
                      >
                        <strong>{rack.remaining}</strong> / {rack.total} tips left
                      </span>
                    </div>
                    {pendingConfirmKey === `reload_card_${rack.tipType}` ? (
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px' }}>
                        <span style={{ color: 'var(--warn)', fontWeight: 600 }}>Reset to 96?</span>
                        <button
                          type="button"
                          className="btn sm pri"
                          disabled={cmdBusy || needsPin}
                          onClick={() => {
                            clearConfirm();
                            runCommand('reload_tip_rack', { tip_type: rack.tipType });
                          }}
                        >
                          Yes
                        </button>
                        <button type="button" className="btn sm" onClick={clearConfirm}>
                          Cancel
                        </button>
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="btn sm"
                        disabled={cmdBusy || needsPin}
                        onClick={() => armConfirm(`reload_card_${rack.tipType}`)}
                        title={`Reset ${rack.tipType} rack to 96/96 full`}
                      >
                        Mark Full (96)
                      </button>
                    )}
                  </div>

                  <div
                    style={{
                      height: '8px',
                      borderRadius: '999px',
                      background: 'var(--panel)',
                      overflow: 'hidden',
                      border: '1px solid var(--line2)',
                    }}
                  >
                    <div
                      style={{
                        width: `${pct}%`,
                        height: '100%',
                        background: barColor,
                        transition: 'width 0.25s ease',
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>

          {/* Mark partial rack used */}
          <div
            style={{
              marginTop: '14px',
              paddingTop: '12px',
              borderTop: '1px solid var(--line2)',
            }}
          >
            <div style={{ fontSize: '12.5px', fontWeight: 600, marginBottom: '6px' }}>
              Loaded a partially used rack? Skip missing tips
            </div>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              <select
                value={skipTipType}
                onChange={(e) => setSkipTipType(e.target.value as '50ul' | '300ul' | '1000ul')}
                style={{
                  height: '32px',
                  padding: '0 8px',
                  borderRadius: '6px',
                  border: '1px solid var(--line)',
                  background: 'var(--bg)',
                  color: 'var(--fg)',
                  fontSize: '12.5px',
                }}
              >
                <option value="50ul">50 µL rack</option>
                <option value="300ul">300 µL rack</option>
                <option value="1000ul">1000 µL rack</option>
              </select>
              <NumericInput
                min={1}
                max={96}
                value={skipTipCount}
                onChange={(v) => setSkipTipCount(v)}
                className="mono"
                style={{
                  width: '72px',
                  height: '32px',
                  padding: '0 8px',
                  borderRadius: '6px',
                  border: '1px solid var(--line)',
                  background: 'var(--bg)',
                  color: 'var(--fg)',
                  fontSize: '12.5px',
                }}
              />
              <button
                type="button"
                className="btn sm"
                disabled={cmdBusy}
                onClick={() =>
                  runCommand('mark_tips_used', { tip_type: skipTipType, count: skipTipCount })
                }
              >
                Mark {skipTipCount} tip{skipTipCount === 1 ? '' : 's'} used
              </button>
            </div>
          </div>
        </div>
      </div>
        </>
      )}

      {/* =================================================================== */}
      {/* TAB 2: DILUTION (Native Multi-Stage Diluter + Legacy fallback)      */}
      {/* =================================================================== */}
      {robotSubTab === 'dilution' && (
        <div style={{ marginBottom: '20px' }}>
          <NativeDiluterPanel
            liveStatus={liveStatus}
            hw={hw}
            deckLayout={activeDeckLayout}
            defaultSolvent={run?.reactionSolvent || diluterInput.solvent0 || 'ethanol'}
            defaultCrudeVolumeUl={diluterInput.crudeVolumeUl || 500}
            defaultVialCount={run?.rows?.length || 54}
            simMode={simMode}
            isConnected={isConnected}
            cmdBusy={cmdBusy}
            onRunCommand={runCommand}
          />

          <details
            style={{
              marginTop: '14px',
              border: '1px solid var(--line)',
              borderRadius: '10px',
              background: 'var(--panel)',
              padding: '10px 14px',
            }}
          >
            <summary
              style={{
                cursor: 'pointer',
                fontSize: '12.5px',
                fontWeight: 600,
                color: 'var(--fg2)',
                listStyle: 'none',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
              }}
            >
              <span>Legacy diluter.py script runner (optional fallback)</span>
              <span style={{ fontSize: '11.5px', color: 'var(--mut)' }}>Expand if you want the original Excel-based script</span>
            </summary>
            <div style={{ marginTop: '12px' }}>
              <ScriptRunnerPanel
                mode="diluter"
                state={state}
                run={run}
                hw={hw}
                availableRuns={liveStatus?.availableRuns || []}
                activeRunRelPath={activeRun?.relativePath}
                diluterInput={diluterInput}
                onChangeDiluterInput={setDiluterInput}
                cmdBusy={cmdBusy}
                simMode={simMode}
                onRunCommand={async (command, params) => {
                  await runCommand(command, params);
                }}
                onToast={toast}
              />
            </div>
          </details>
        </div>
      )}

      {/* =================================================================== */}
      {/* TAB 3: SPECTRUM (measure_spectrum.py + NanoDrop Hardware & Viewer)  */}
      {/* =================================================================== */}
      {robotSubTab === 'spectrum' && (
        <>
          <div style={{ marginBottom: '20px' }}>
            <ScriptRunnerPanel
              mode="spectrum"
              state={state}
              run={run}
              hw={hw}
              availableRuns={liveStatus?.availableRuns || []}
              activeRunRelPath={activeRun?.relativePath}
              diluterInput={diluterInput}
              onChangeDiluterInput={setDiluterInput}
              cmdBusy={cmdBusy}
              simMode={simMode}
              onRunCommand={async (command, params) => {
                await runCommand(command, params);
              }}
              onToast={toast}
            />
          </div>

          <NanoDropPanel
            section="controls"
            hw={hw}
            cmdBusy={cmdBusy}
            onRunCommand={runCommand}
            onToast={toast}
            onOpenViewerTab={() => {
              setVisited((v) => ({ ...v, uv: true }));
              setView('uv');
              window.scrollTo(0, 0);
            }}
          />
        </>
      )}

      {/* =================================================================== */}
      {/* TAB 4: MANUAL & TOOLS (Simulator + Jog + Wizard + Deck + Transfer)  */}
      {/* =================================================================== */}
      {robotSubTab === 'manual' && (() => {
        const jogSign = flipJogAxes ? -1 : 1;
        const lowZJogBlocked = isLowZ && jogStepMm > 10;

        const manualWorkspaceCard = (
          <div className="card" style={{ marginBottom: '20px', minWidth: 0 }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'flex-start',
                gap: '12px',
                flexWrap: 'wrap',
                marginBottom: '12px',
              }}
            >
              <div>
                <h2 style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <Wrench size={18} />
                  Robot Commands &amp; Bench Tools
                </h2>
                <p className="sub" style={{ margin: '2px 0 0 0' }}>
                  Everyday controls replicated from <span className="mono">pipetter.py</span>,{' '}
                  <span className="mono">zeus.py</span>, and <span className="mono">breadboard.py</span>.
                </p>
              </div>

              {/* Right side: Phone Remote launcher + subtle PIN status (no duplicate input) */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                {!simMode && hw?.pinProtected && (
                  controlPin.trim() ? (
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                        fontSize: '12px',
                        fontWeight: 600,
                        color: 'var(--ok)',
                      }}
                    >
                      <Unlock size={13} />
                      <span>PIN unlocked</span>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="btn sm"
                      onClick={focusPinInput}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '5px',
                        color: 'var(--warn)',
                        borderColor: 'color-mix(in srgb, var(--warn) 60%, var(--line))',
                      }}
                    >
                      <Lock size={13} />
                      <span>Enter PIN</span>
                    </button>
                  )
                )}
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => setRemoteOpen(true)}
                  title="Open large thumb-friendly remote for holding a phone at the fume hood"
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', whiteSpace: 'nowrap' }}
                >
                  <Smartphone size={13} />
                  <span>Phone Remote</span>
                </button>
              </div>
            </div>

            {/* 4-Way Segmented Tool Switcher */}
            <div className="robot-manual-tabs" role="tablist" aria-label="Manual robot tools">
              {(
                [
                  { id: 'jog', label: 'Jog & Controls' },
                  { id: 'transfer', label: 'Transfers' },
                  { id: 'calibrate', label: 'Plate Setup' },
                  {
                    id: 'wizard',
                    label:
                      calibrationBottles.length > 0
                        ? `Bottle Z Wizard (${measuredBottleCount}/${calibrationBottles.length})`
                        : 'Bottle Z Wizard',
                  },
                ] as const
              ).map((tab) => {
                const active = manualToolTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={`robot-manual-tab-btn${active ? ' active' : ''}`}
                    onClick={() => {
                      setManualToolTab(tab.id);
                      if (tab.id === 'wizard') setWizardOpen(true);
                    }}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>

            {/* Live Queued / Running Command State Banner */}
            {liveStatus?.activeCommand &&
              (liveStatus.activeCommand.state === 'queued' || liveStatus.activeCommand.state === 'running') && (
                <div
                  style={{
                    marginBottom: '12px',
                    padding: '9px 12px',
                    borderRadius: '8px',
                    background: 'color-mix(in srgb, var(--acc) 10%, var(--panel))',
                    border: '1px solid color-mix(in srgb, var(--acc) 45%, var(--line))',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '10px',
                    flexWrap: 'wrap',
                    fontSize: '12.5px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <strong
                      style={{
                        fontSize: '11.5px',
                        textTransform: 'uppercase',
                        color: liveStatus.activeCommand.state === 'running' ? 'var(--ok)' : 'var(--warn)',
                      }}
                    >
                      {liveStatus.activeCommand.state === 'running' ? 'Running on Robot' : 'Queued'}
                    </strong>
                    <span>· {liveStatus.activeCommand.description || liveStatus.activeCommand.command}</span>
                  </div>
                  {liveStatus.activeCommand.state === 'queued' && (
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => handleCancelQueuedCommand(liveStatus.activeCommand!.id)}
                      style={{
                        color: 'var(--bad)',
                        borderColor: 'color-mix(in srgb, var(--bad) 55%, var(--line))',
                      }}
                    >
                      Cancel Queued
                    </button>
                  )}
                </div>
              )}

            {/* Unified Readiness & 1-Click Recovery Strip */}
            {(needsPin || needsConnect || needsHome) && (
              <div
                style={{
                  marginBottom: '12px',
                  padding: '9px 12px',
                  borderRadius: '8px',
                  background: 'color-mix(in srgb, var(--warn) 10%, var(--panel))',
                  border: '1px solid color-mix(in srgb, var(--warn) 50%, var(--line))',
                  fontSize: '12px',
                  color: 'var(--fg)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '10px',
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 240px' }}>
                  <AlertTriangle size={14} style={{ color: 'var(--warn)', flexShrink: 0 }} />
                  <span>
                    {needsPin
                      ? 'Motion controls are locked until you enter your Control PIN in the top status bar.'
                      : needsConnect
                      ? 'Robot USB is disconnected. Confirm no tip is attached, then connect and home before moving.'
                      : 'Robot is connected but not homed yet. Confirm no tip is attached, then home X/Y to unlock motion.'}
                  </span>
                </div>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                  {needsPin && (
                    <button type="button" className="btn sm pri" onClick={focusPinInput}>
                      Enter PIN
                    </button>
                  )}
                  {!needsPin && (needsConnect || needsHome) && (
                    <button
                      type="button"
                      className="btn sm pri"
                      disabled={cmdBusy}
                      onClick={() => runCommand('init_hardware')}
                    >
                      Connect &amp; Home
                    </button>
                  )}
                  {!needsPin && needsHome && (
                    <button
                      type="button"
                      className="btn sm"
                      disabled={cmdBusy}
                      onClick={() => runCommand('recover_and_home')}
                    >
                      Recover &amp; Re-Home
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* TOOL TAB 1: JOG & CONTROLS */}
            {manualToolTab === 'jog' && (
              <>
                <div
                  className="robot-cmd-grid"
                  style={{
                    display: 'grid',
                    gridTemplateColumns: simMode
                      ? 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))'
                      : 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))',
                    gap: '14px',
                  }}
                >
                  {/* Group A: Safety & Homing (no duplicate Software Stop) */}
                  <div
                    style={{
                      padding: '12px 14px',
                      borderRadius: '8px',
                      background: 'var(--soft)',
                      border: '1px solid var(--line)',
                    }}
                  >
                    <div
                      style={{
                        fontWeight: 700,
                        fontSize: '13px',
                        marginBottom: '8px',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '6px',
                      }}
                    >
                      <Home size={14} />
                      <span>Safety, Homing &amp; Parking</span>
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' }}>
                      <button
                        type="button"
                        className="btn sm pri"
                        disabled={cmdBusy || needsPin}
                        onClick={() => runCommand('init_hardware')}
                      >
                        Connect &amp; Home
                      </button>

                      {/* Two-tap confirmed Release USB */}
                      {pendingConfirmKey === 'confirm_release_usb' ? (
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '4px',
                            fontSize: '11.5px',
                            padding: '2px 6px',
                            borderRadius: '6px',
                            background: 'var(--panel)',
                            border: '1px solid color-mix(in srgb, var(--warn) 55%, var(--line))',
                          }}
                        >
                          <span style={{ color: 'var(--warn)', fontWeight: 600 }}>Release USB?</span>
                          <button
                            type="button"
                            className="btn sm pri"
                            disabled={cmdBusy || needsPin}
                            onClick={() => {
                              clearConfirm();
                              runCommand('disconnect_hardware');
                            }}
                            style={{ padding: '2px 7px', fontSize: '11px' }}
                          >
                            Yes
                          </button>
                          <button
                            type="button"
                            className="btn sm"
                            onClick={clearConfirm}
                            style={{ padding: '2px 6px', fontSize: '11px' }}
                          >
                            Cancel
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="btn sm"
                          disabled={cmdBusy || needsPin}
                          onClick={() => armConfirm('confirm_release_usb')}
                          title="Close the helper's USB & CAN connection so main.py or diluter.py can use the robot without a COM port busy error"
                          style={
                            hw?.connected
                              ? {
                                  borderColor: 'color-mix(in srgb, var(--warn) 60%, var(--line))',
                                  color: 'var(--warn)',
                                  fontWeight: 600,
                                }
                              : undefined
                          }
                        >
                          Release USB (for main.py)
                        </button>
                      )}

                      {hw?.connected && hw.idleSecondsRemaining != null && (
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '4px',
                            fontSize: '11.5px',
                            color: 'var(--mut)',
                            padding: '0 4px',
                          }}
                          title="If no robot button is clicked before this timer reaches zero, USB ports are released automatically so main.py never hits a port-busy error."
                        >
                          <Clock size={12} />
                          <span>Auto-free in {formatCountdown(hw.idleSecondsRemaining)}</span>
                        </span>
                      )}

                      {/* Two-tap Home X/Y guard when a tip is currently mounted */}
                      {pendingConfirmKey === 'confirm_home_xy_tip' ? (
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '4px',
                            fontSize: '11.5px',
                            padding: '2px 6px',
                            borderRadius: '6px',
                            background: 'var(--panel)',
                            border: '1px solid color-mix(in srgb, var(--warn) 55%, var(--line))',
                          }}
                        >
                          <span style={{ color: 'var(--warn)', fontWeight: 600 }}>Tip on — Home?</span>
                          <button
                            type="button"
                            className="btn sm pri"
                            disabled={cmdBusy || needsPin}
                            onClick={() => {
                              clearConfirm();
                              runCommand('home_xy');
                            }}
                            style={{ padding: '2px 7px', fontSize: '11px' }}
                          >
                            Yes
                          </button>
                          <button
                            type="button"
                            className="btn sm"
                            onClick={clearConfirm}
                            style={{ padding: '2px 6px', fontSize: '11px' }}
                          >
                            Cancel
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="btn sm"
                          disabled={cmdBusy || needsPin || needsConnect}
                          onClick={() => {
                            if (hw?.currentTip) {
                              armConfirm('confirm_home_xy_tip');
                            } else {
                              runCommand('home_xy');
                            }
                          }}
                        >
                          Home X/Y
                        </button>
                      )}

                      <button
                        type="button"
                        className="btn sm"
                        disabled={cmdBusy || needsPin}
                        onClick={() => runCommand('recover_and_home')}
                        title="Safe 1-click recovery after a stop or alarm: clears GRBL alarm, lifts Z to safe traverse height, and re-homes X/Y"
                        style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                      >
                        <RotateCcw size={12} />
                        <span>Recover &amp; Re-Home</span>
                      </button>

                      <button
                        type="button"
                        className="btn sm"
                        disabled={cmdBusy || needsPin || needsConnect}
                        onClick={() => runCommand('move_z_traverse')}
                      >
                        Lift Arm Safe
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        disabled={motionGated}
                        onClick={() => runCommand('move_idle')}
                      >
                        Park Arm
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        disabled={cmdBusy || needsPin || needsConnect}
                        onClick={() => runCommand('kill_alarm')}
                      >
                        Clear Alarm
                      </button>
                    </div>
                    <div style={{ marginTop: '6px', fontSize: '11px', color: 'var(--mut)' }}>
                      Use <strong>Software Stop</strong> in the top sticky bar anytime to halt active moves within ~0.5 s.
                    </div>
                  </div>

                  {/* Group B: Tips */}
                  <div
                    style={{
                      padding: '12px 14px',
                      borderRadius: '8px',
                      background: 'var(--soft)',
                      border: '1px solid var(--line)',
                    }}
                  >
                    <div
                      style={{
                        fontWeight: 700,
                        fontSize: '13px',
                        marginBottom: '8px',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '6px',
                      }}
                    >
                      <FlaskConical size={14} />
                      <span>Pipette Tips</span>
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                      {(['50ul', '300ul', '1000ul'] as const).map((tt) => (
                        <button
                          key={tt}
                          type="button"
                          className="btn sm"
                          disabled={motionGated}
                          onClick={() => runCommand('pick_tip', { tip_type: tt })}
                        >
                          Pick {tt.replace('ul', ' µL')}
                        </button>
                      ))}
                      <button
                        type="button"
                        className="btn sm"
                        disabled={cmdBusy || needsPin || needsConnect}
                        onClick={() => runCommand('discard_tip')}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                      >
                        <Trash2 size={13} />
                        <span>Drop Tip</span>
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        disabled={cmdBusy || needsPin || needsConnect}
                        onClick={() => runCommand('check_tip_status')}
                      >
                        Check Tip Sensor
                      </button>
                    </div>
                  </div>

                  {/* Group C: Move to Deck Position + Deck-True XY Jog */}
                  <div
                    style={{
                      padding: '12px 14px',
                      borderRadius: '8px',
                      background: 'var(--soft)',
                      border: '1px solid var(--line)',
                    }}
                  >
                    <div
                      style={{
                        fontWeight: 700,
                        fontSize: '13px',
                        marginBottom: '8px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '6px',
                        flexWrap: 'wrap',
                      }}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                        <Move size={14} />
                        <span>Move Arm to Deck &amp; Jog</span>
                      </span>
                      <span style={{ fontSize: '11px', fontWeight: 500, color: 'var(--mut)' }}>
                        {hw?.deckLayoutLive
                          ? 'Live from breadboard.py'
                          : `${profile.pipetterName} layout`}
                      </span>
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center', marginBottom: '8px' }}>
                      <select
                        value={targetPlate}
                        onChange={(e) => setTargetPlate(Number(e.target.value))}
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
                        {activeDeckLayout.map((pl) => (
                          <option key={pl.plateId} value={pl.plateId} disabled={pl.slotCount <= 0}>
                            {pl.label}
                          </option>
                        ))}
                      </select>
                      <NumericInput
                        min={0}
                        max={maxSlotForPlate}
                        value={targetSlot}
                        onChange={(v) => setTargetSlot(v)}
                        className="mono"
                        title={`Slot 0 to ${maxSlotForPlate}`}
                        style={{
                          width: '62px',
                          height: '30px',
                          padding: '0 8px',
                          borderRadius: '6px',
                          border: '1px solid var(--line)',
                          background: 'var(--panel)',
                          color: 'var(--fg)',
                          fontSize: '12px',
                        }}
                      />
                      <button
                        type="button"
                        className="btn sm pri"
                        disabled={motionGated}
                        onClick={() =>
                          runCommand('move_to_container', { plate_id: targetPlate, container_id: targetSlot })
                        }
                      >
                        Move Here
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        disabled={motionGated}
                        onClick={() => runCommand('move_to_trash')}
                      >
                        Trash
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        disabled={motionGated}
                        onClick={() => runCommand('move_to_balance')}
                      >
                        Balance
                      </button>
                    </div>

                    {/* Deck-True Relative XY Jog (matches front-facing Robowski gantry) */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                      <span style={{ fontSize: '11.5px', color: 'var(--mut)' }}>Nudge:</span>
                      <button
                        type="button"
                        className="btn sm"
                        disabled={motionGated || lowZJogBlocked}
                        onClick={() =>
                          runCommand('move_xy_rel', {
                            dx: jogStepMm * jogSign,
                            dy: 0,
                            allow_low_z: jogStepMm <= 10,
                          })
                        }
                        title={`Move Left (X ${jogSign > 0 ? '+' : '-'}${jogStepMm} mm)`}
                      >
                        <ArrowLeft size={12} /> Left
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        disabled={motionGated || lowZJogBlocked}
                        onClick={() =>
                          runCommand('move_xy_rel', {
                            dx: -jogStepMm * jogSign,
                            dy: 0,
                            allow_low_z: jogStepMm <= 10,
                          })
                        }
                        title={`Move Right (X ${jogSign > 0 ? '-' : '+'}${jogStepMm} mm)`}
                      >
                        Right <ArrowRight size={12} />
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        disabled={motionGated || lowZJogBlocked}
                        onClick={() =>
                          runCommand('move_xy_rel', {
                            dx: 0,
                            dy: jogStepMm * jogSign,
                            allow_low_z: jogStepMm <= 10,
                          })
                        }
                        title={`Move Back (Y ${jogSign > 0 ? '+' : '-'}${jogStepMm} mm)`}
                      >
                        <ArrowUp size={12} /> Back
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        disabled={motionGated || lowZJogBlocked}
                        onClick={() =>
                          runCommand('move_xy_rel', {
                            dx: 0,
                            dy: -jogStepMm * jogSign,
                            allow_low_z: jogStepMm <= 10,
                          })
                        }
                        title={`Move Front (Y ${jogSign > 0 ? '-' : '+'}${jogStepMm} mm)`}
                      >
                        <ArrowDown size={12} /> Front
                      </button>
                      <select
                        aria-label="XY jog step size"
                        value={jogStepMm}
                        onChange={(e) =>
                          setJogStepMm(Number(e.target.value) as 0.5 | 1 | 2 | 5 | 10 | 20)
                        }
                        style={{
                          height: '28px',
                          padding: '0 6px',
                          borderRadius: '6px',
                          border: '1px solid var(--line)',
                          background: 'var(--panel)',
                          color: 'var(--fg)',
                          fontSize: '11.5px',
                        }}
                      >
                        <option value={0.5}>0.5 mm</option>
                        <option value={1}>1 mm</option>
                        <option value={2}>2 mm</option>
                        <option value={5}>5 mm</option>
                        <option value={10}>10 mm</option>
                        <option value={20}>20 mm</option>
                      </select>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => setFlipJogAxes((v) => !v)}
                        title="Invert XY jog directions if you stand behind the robot"
                        style={{
                          fontSize: '11px',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '4px',
                          borderColor: flipJogAxes ? 'var(--acc)' : undefined,
                          color: flipJogAxes ? 'var(--acc)' : undefined,
                        }}
                      >
                        <Compass size={12} />
                        <span>{flipJogAxes ? 'Flipped' : 'Flip Axes'}</span>
                      </button>
                    </div>
                    {isLowZ && (
                      <div
                        style={{
                          marginTop: '6px',
                          fontSize: '11.5px',
                          color: 'var(--warn)',
                          fontWeight: 600,
                        }}
                      >
                        LOW Z ({liveZ}) — max 10 mm nudge allowed
                        {lowZJogBlocked ? '. Choose ≤ 10 mm or click Lift Arm Safe first.' : '.'}
                      </div>
                    )}
                  </div>

                  {/* Group D: Manual Z Height & Balance */}
                  <div
                    style={{
                      padding: '12px 14px',
                      borderRadius: '8px',
                      background: 'var(--soft)',
                      border: '1px solid var(--line)',
                    }}
                  >
                    <div
                      style={{
                        fontWeight: 700,
                        fontSize: '13px',
                        marginBottom: '8px',
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '8px',
                      }}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                        <Scale size={14} />
                        <span>Manual Z Height &amp; Balance</span>
                      </span>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => setKeyboardMode((v) => !v)}
                          title="Use keyboard ↑ / ↓ arrow keys to nudge tip height while watching the vial"
                          style={{
                            fontSize: '11px',
                            padding: '2px 7px',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '4px',
                            borderColor: keyboardMode ? 'var(--acc)' : undefined,
                            color: keyboardMode ? 'var(--acc)' : undefined,
                            background: keyboardMode
                              ? 'color-mix(in srgb, var(--acc) 10%, var(--panel))'
                              : undefined,
                          }}
                        >
                          <Keyboard size={12} />
                          <span>{keyboardMode ? 'Keys ON' : 'Keyboard'}</span>
                        </button>
                        {hw?.currentZ != null && (
                          <button
                            type="button"
                            className="btn sm"
                            onClick={() => copyText(String(hw.currentZ), `Z = ${hw.currentZ}`)}
                            title="Click to copy current Z height for Excel"
                            style={{ fontSize: '11px', padding: '2px 7px' }}
                          >
                            Z = <span className="mono">{hw.currentZ}</span> · Copy
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Gradual Z Up / Down buttons for touching liquid surface manually */}
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center', marginBottom: '8px' }}>
                      <button
                        type="button"
                        className="btn sm"
                        disabled={motionGated}
                        onClick={() => runCommand('move_z_rel', { dz: -zStepUnits })}
                        title={`Raise tip up by ${zStepUnits / 10} mm`}
                      >
                        <ArrowUp size={12} /> Raise
                      </button>
                      <button
                        type="button"
                        className="btn sm pri"
                        disabled={motionGated}
                        onClick={() => runCommand('move_z_rel', { dz: zStepUnits })}
                        title={`Lower tip down toward liquid by ${zStepUnits / 10} mm`}
                      >
                        <ArrowDown size={12} /> Lower
                      </button>
                      <select
                        aria-label="Z step size"
                        value={zStepUnits}
                        onChange={(e) => setZStepUnits(Number(e.target.value) as 10 | 50 | 100)}
                        style={{
                          height: '30px',
                          padding: '0 6px',
                          borderRadius: '6px',
                          border: '1px solid var(--line)',
                          background: 'var(--panel)',
                          color: 'var(--fg)',
                          fontSize: '12px',
                        }}
                      >
                        <option value={10}>Step: 1 mm (10)</option>
                        <option value={50}>Step: 5 mm (50)</option>
                        <option value={100}>Step: 10 mm (100)</option>
                      </select>
                      <NumericInput
                        aria-label="Go to Z height"
                        min={500}
                        max={2200}
                        step={10}
                        value={targetZInput}
                        onChange={(v) => setTargetZInput(v)}
                        className="mono"
                        title="Target Z height (880 = safe travel, 2180 = bottle bottom)"
                        style={{
                          width: '70px',
                          height: '30px',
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
                        disabled={motionGated}
                        onClick={() => runCommand('move_z', { z: targetZInput })}
                      >
                        Go Z
                      </button>
                    </div>

                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                      <button
                        type="button"
                        className="btn sm"
                        disabled={cmdBusy || needsPin || needsConnect}
                        onClick={() => runCommand('read_instrument_status')}
                      >
                        Read Z &amp; Status
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        disabled={motionGated}
                        onClick={() => runCommand('balance_door_open')}
                      >
                        Open Door
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        disabled={motionGated}
                        onClick={() => runCommand('balance_door_close')}
                      >
                        Close Door
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        disabled={motionGated}
                        onClick={() => runCommand('balance_tare')}
                      >
                        Tare
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        disabled={motionGated}
                        onClick={() => runCommand('balance_read')}
                      >
                        Read Weight
                      </button>
                    </div>
                  </div>
                </div>

                {/* Active Keyboard Mode Banner */}
                {keyboardMode && (
                  <div
                    style={{
                      marginTop: '12px',
                      padding: '9px 12px',
                      borderRadius: '8px',
                      background: 'color-mix(in srgb, var(--acc) 10%, var(--panel))',
                      border: '1px solid color-mix(in srgb, var(--acc) 55%, var(--line))',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '10px',
                      flexWrap: 'wrap',
                      fontSize: '12px',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <Keyboard size={15} style={{ color: 'var(--acc)' }} />
                      <strong>Keyboard Mode ON</strong>
                      <span style={{ color: 'var(--fg2)' }}>
                        <kbd style={{ padding: '1px 5px', border: '1px solid var(--line)', borderRadius: '4px', background: 'var(--panel)' }}>↑</kbd>{' '}
                        Raise ·{' '}
                        <kbd style={{ padding: '1px 5px', border: '1px solid var(--line)', borderRadius: '4px', background: 'var(--panel)' }}>↓</kbd>{' '}
                        Lower ({zStepUnits / 10} mm) ·{' '}
                        <kbd style={{ padding: '1px 5px', border: '1px solid var(--line)', borderRadius: '4px', background: 'var(--panel)' }}>1</kbd>/
                        <kbd style={{ padding: '1px 5px', border: '1px solid var(--line)', borderRadius: '4px', background: 'var(--panel)' }}>2</kbd>/
                        <kbd style={{ padding: '1px 5px', border: '1px solid var(--line)', borderRadius: '4px', background: 'var(--panel)' }}>3</kbd>{' '}
                        Step 1/5/10 mm ·{' '}
                        <kbd style={{ padding: '1px 5px', border: '1px solid var(--line)', borderRadius: '4px', background: 'var(--panel)' }}>Space</kbd>{' '}
                        Lift Safe
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => setKeyboardMode(false)}
                      style={{ fontSize: '11.5px' }}
                    >
                      Turn Off (Esc)
                    </button>
                  </div>
                )}

                {/* Clickable Breadboard Deck Map — hidden in Simulation Mode since the pinned Virtual Deck is already visible */}
                {!simMode && (
                  <ClickableDeckMap
                    run={run}
                    deckLayout={activeDeckLayout}
                    measuredSurfaceZ={state.measuredSurfaceZ}
                    selectedPlate={targetPlate}
                    selectedSlot={targetSlot}
                    cmdBusy={motionGated}
                    onSelectSlot={(plateId, slotId, moveImmediately) => {
                      setTargetPlate(plateId);
                      setTargetSlot(slotId);
                      if (moveImmediately) {
                        runCommand('move_to_container', { plate_id: plateId, container_id: slotId });
                      }
                    }}
                    onMoveSelected={() =>
                      runCommand('move_to_container', { plate_id: targetPlate, container_id: targetSlot })
                    }
                  />
                )}
              </>
            )}

            {/* TOOL TAB 2: TRANSFERS */}
            {manualToolTab === 'transfer' && (
              <QuickTransferCard
                run={run}
                measuredSurfaceZ={state.measuredSurfaceZ}
                hw={hw}
                deckLayout={activeDeckLayout}
                tipRacks={tipRacks}
                cmdBusy={cmdBusy}
                selectedPlate={targetPlate}
                selectedSlot={targetSlot}
                onRunCommand={runCommand}
                sectionMode="transfers"
                onRequestCalibrateTab={() => setManualToolTab('calibrate')}
              />
            )}

            {/* TOOL TAB 3: PLATE SETUP / CALIBRATION */}
            {manualToolTab === 'calibrate' && (
              <QuickTransferCard
                run={run}
                measuredSurfaceZ={state.measuredSurfaceZ}
                hw={hw}
                deckLayout={activeDeckLayout}
                tipRacks={tipRacks}
                cmdBusy={cmdBusy}
                selectedPlate={targetPlate}
                selectedSlot={targetSlot}
                onRunCommand={runCommand}
                sectionMode="calibrate"
              />
            )}

            {/* TOOL TAB 4: BOTTLE Z WIZARD */}
            {manualToolTab === 'wizard' && (
              <div
                style={{
                  borderRadius: '8px',
                  border: '1px solid var(--line)',
                  background: 'var(--soft)',
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    padding: '10px 14px',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '10px',
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <Ruler size={15} style={{ color: 'var(--acc)' }} />
                    <strong style={{ fontSize: '13px' }}>Guided Bottle Height Check</strong>
                    <span style={{ fontSize: '12px', color: 'var(--mut)' }}>
                      {calibrationBottles.length > 0
                        ? `${measuredBottleCount} of ${calibrationBottles.length} bottles measured · auto-fills Excel liquid_surface_height`
                        : 'Design a run in Reagents / Deck first to step through its bottles here'}
                    </span>
                  </div>
                  {measuredBottleCount > 0 && (
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => clearSavedBottleZ()}
                      style={{ fontSize: '11.5px', color: 'var(--mut)' }}
                    >
                      Clear Saved
                    </button>
                  )}
                </div>

                {currentWizardBottle && (
                  <div
                    style={{
                      padding: '12px 14px 14px',
                      borderTop: '1px solid var(--line)',
                      background: 'var(--panel)',
                    }}
                  >
                    {/* Bottle Selector Strip */}
                    <div
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        gap: '6px',
                        marginBottom: '12px',
                      }}
                    >
                      {calibrationBottles.map((b, idx) => {
                        const isActive = idx === safeWizardIdx;
                        const isDone = b.savedZ !== null;
                        return (
                          <button
                            key={b.key}
                            type="button"
                            onClick={() => {
                              setWizardIdx(idx);
                              setWizardManualZ('');
                            }}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '5px',
                              padding: '5px 9px',
                              borderRadius: '6px',
                              fontSize: '12px',
                              cursor: 'pointer',
                              border: isActive
                                ? '1.5px solid var(--acc)'
                                : isDone
                                ? '1px solid color-mix(in srgb, var(--ok) 50%, var(--line))'
                                : '1px solid var(--line)',
                              background: isActive
                                ? 'color-mix(in srgb, var(--acc) 10%, var(--panel))'
                                : isDone
                                ? 'color-mix(in srgb, var(--ok) 8%, var(--panel))'
                                : 'var(--soft)',
                              color: 'var(--fg)',
                              fontWeight: isActive ? 700 : 500,
                            }}
                          >
                            {isDone && <Check size={12} style={{ color: 'var(--ok)' }} />}
                            <span>{b.label}</span>
                            <span className="mono" style={{ fontSize: '11px', color: 'var(--mut)' }}>
                              P{b.plateId}:{b.containerId}
                            </span>
                            {isDone && (
                              <span className="mono" style={{ fontSize: '11px', color: 'var(--ok)' }}>
                                Z={b.savedZ}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>

                    {/* Active Bottle Step Controls */}
                    <div
                      style={{
                        padding: '12px',
                        borderRadius: '8px',
                        border: '1px solid var(--line)',
                        background: 'var(--soft)',
                      }}
                    >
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
                          <div style={{ fontSize: '13.5px', fontWeight: 700 }}>
                            Bottle {safeWizardIdx + 1} of {calibrationBottles.length}:{' '}
                            {currentWizardBottle.label}
                          </div>
                          <div style={{ fontSize: '12px', color: 'var(--fg2)', marginTop: '2px' }}>
                            Deck slot{' '}
                            <span className="mono" style={{ fontWeight: 600 }}>
                              plate{currentWizardBottle.plateId}, pos {currentWizardBottle.containerId}
                            </span>{' '}
                            · Planned fill{' '}
                            <span className="mono">{currentWizardBottle.prepMl.toFixed(1)} mL</span> ·
                            Expected Z ≈ <span className="mono">{currentWizardBottle.expectedZ}</span>
                            {currentWizardBottle.savedZ !== null && (
                              <>
                                {' '}·{' '}
                                <strong style={{ color: 'var(--ok)' }}>
                                  Saved Z = {currentWizardBottle.savedZ}
                                </strong>
                              </>
                            )}
                          </div>
                        </div>

                        <div style={{ textAlign: 'right', fontSize: '12px' }}>
                          <div>
                            Current Tip Z:{' '}
                            <strong className="mono" style={{ fontSize: '14px' }}>
                              {hw?.currentZ != null ? hw.currentZ : '—'}
                            </strong>
                          </div>
                          {hw?.currentZ != null && (
                            <div style={{ color: 'var(--mut)', fontSize: '11.5px' }}>
                              ≈{' '}
                              {Math.max(
                                0,
                                volumeFromSurfaceHeight(currentWizardBottle.kind, hw.currentZ) / 1000
                              ).toFixed(1)}{' '}
                              mL in {currentWizardBottle.kind}
                            </div>
                          )}
                        </div>
                      </div>

                      {/* Guided Action Row */}
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' }}>
                        {!hw?.currentTip && (
                          <button
                            type="button"
                            className="btn sm"
                            disabled={motionGated}
                            onClick={() => runCommand('pick_tip', { tip_type: '300ul' })}
                          >
                            1. Pick 300 µL Tip
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn sm pri"
                          disabled={motionGated}
                          onClick={() =>
                            runCommand('move_to_container', {
                              plate_id: currentWizardBottle.plateId,
                              container_id: currentWizardBottle.containerId,
                            })
                          }
                        >
                          Move Over Bottle
                        </button>
                        <button
                          type="button"
                          className="btn sm"
                          disabled={motionGated}
                          onClick={() => {
                            const approachZ = Math.max(
                              900,
                              Math.min(2100, currentWizardBottle.expectedZ - 150)
                            );
                            runCommand('move_z', { z: approachZ });
                          }}
                          title="Move tip 15 mm above expected liquid level so you can step down gently"
                        >
                          Approach (Z={Math.max(900, Math.min(2100, currentWizardBottle.expectedZ - 150))})
                        </button>
                        <button
                          type="button"
                          className="btn sm"
                          disabled={motionGated}
                          onClick={() => runCommand('move_z_rel', { dz: -zStepUnits })}
                        >
                          <ArrowUp size={12} /> Raise
                        </button>
                        <button
                          type="button"
                          className="btn sm"
                          disabled={motionGated}
                          onClick={() => runCommand('move_z_rel', { dz: zStepUnits })}
                        >
                          <ArrowDown size={12} /> Lower
                        </button>
                        <select
                          aria-label="Wizard Z step size"
                          value={zStepUnits}
                          onChange={(e) => setZStepUnits(Number(e.target.value) as 10 | 50 | 100)}
                          style={{
                            height: '30px',
                            padding: '0 6px',
                            borderRadius: '6px',
                            border: '1px solid var(--line)',
                            background: 'var(--panel)',
                            color: 'var(--fg)',
                            fontSize: '12px',
                          }}
                        >
                          <option value={10}>1 mm</option>
                          <option value={50}>5 mm</option>
                          <option value={100}>10 mm</option>
                        </select>
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => setKeyboardMode((v) => !v)}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '4px',
                            borderColor: keyboardMode ? 'var(--acc)' : undefined,
                            color: keyboardMode ? 'var(--acc)' : undefined,
                          }}
                        >
                          <Keyboard size={12} />
                          <span>{keyboardMode ? 'Keys ON' : 'Keyboard Mode'}</span>
                        </button>
                      </div>

                      {keyboardMode && (
                        <div style={{ marginTop: '8px', fontSize: '11.5px', color: 'var(--acc)' }}>
                          Keyboard ON: ↑/↓ adjust Z ({zStepUnits / 10} mm) · 1/2/3 step size · Space lift safe · Enter save Z &amp; next · Esc off
                        </div>
                      )}

                      {/* Save Height Row */}
                      <div
                        style={{
                          display: 'flex',
                          flexWrap: 'wrap',
                          gap: '8px',
                          alignItems: 'center',
                          marginTop: '10px',
                          paddingTop: '10px',
                          borderTop: '1px solid var(--line2)',
                        }}
                      >
                        <button
                          type="button"
                          className="btn sm pri"
                          disabled={cmdBusy || hw?.currentZ == null}
                          onClick={() => {
                            if (hw?.currentZ != null) {
                              saveBottleZ(currentWizardBottle, hw.currentZ, true);
                            }
                          }}
                          style={{
                            background: 'var(--ok)',
                            borderColor: 'var(--ok)',
                            color: '#ffffff',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '5px',
                          }}
                        >
                          <Check size={13} />
                          <span>
                            Save Z={hw?.currentZ ?? '—'} &amp;{' '}
                            {safeWizardIdx + 1 < calibrationBottles.length ? 'Move Next' : 'Finish'}
                          </span>
                        </button>

                        <span style={{ fontSize: '11.5px', color: 'var(--mut)' }}>or type Z:</span>
                        <input
                          type="number"
                          min={500}
                          max={2200}
                          placeholder={String(currentWizardBottle.savedZ ?? currentWizardBottle.expectedZ)}
                          value={wizardManualZ}
                          onChange={(e) => setWizardManualZ(e.target.value)}
                          className="mono"
                          style={{
                            width: '78px',
                            height: '30px',
                            padding: '0 8px',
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
                          disabled={!wizardManualZ.trim()}
                          onClick={() => {
                            const val = Number(wizardManualZ);
                            if (Number.isFinite(val) && val >= 500 && val <= 2200) {
                              saveBottleZ(currentWizardBottle, val, false);
                            } else {
                              toast('Enter a Z height between 500 and 2200.');
                            }
                          }}
                        >
                          Save Typed Z
                        </button>
                        {currentWizardBottle.savedZ !== null && (
                          <button
                            type="button"
                            className="btn sm"
                            onClick={() => clearSavedBottleZ(currentWizardBottle.key)}
                            style={{ fontSize: '11.5px', color: 'var(--mut)' }}
                          >
                            Clear Bottle
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Latest Command Feedback Box */}
            {lastCmdResult && (
              <div
                style={{
                  marginTop: '14px',
                  padding: '10px 12px',
                  borderRadius: '8px',
                  background: lastCmdResult.ok
                    ? 'color-mix(in srgb, var(--acc) 7%, var(--panel))'
                    : 'color-mix(in srgb, var(--bad) 10%, var(--panel))',
                  border: `1px solid ${lastCmdResult.ok ? 'var(--line)' : 'var(--bad)'}`,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '10px',
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ fontSize: '13px', fontWeight: 600 }}>
                    {lastCmdResult.humanMessage}
                  </div>
                  {lastCmdResult.pythonSnippet && (
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => copyText(lastCmdResult.pythonSnippet, 'Python command')}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}
                    >
                      <ClipboardCopy size={12} />
                      <span>Copy Python</span>
                    </button>
                  )}
                </div>
                {lastCmdResult.pythonSnippet && (
                  <pre
                    className="mono"
                    style={{
                      margin: '8px 0 0 0',
                      padding: '8px 10px',
                      borderRadius: '6px',
                      background: 'var(--bg)',
                      border: '1px solid var(--line2)',
                      fontSize: '11.5px',
                      overflowX: 'auto',
                    }}
                  >
                    {lastCmdResult.pythonSnippet}
                  </pre>
                )}
              </div>
            )}
          </div>
        );

        return simMode ? (
          manualWorkspaceCard
        ) : (
          <>
            <div
              className="card"
              style={{
                marginBottom: '16px',
                padding: '12px 16px',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '12px',
                flexWrap: 'wrap',
              }}
            >
              <div>
                <div style={{ fontWeight: 700, fontSize: '13.5px' }}>
                  Virtual 1-to-1 Robot Simulator
                </div>
                <div style={{ fontSize: '12px', color: 'var(--mut)', marginTop: '2px' }}>
                  Dry-run your planned protocol, test jog/transfers, and catch collisions or overflows offline without touching hardware.
                </div>
              </div>
              <button
                type="button"
                className="btn sm pri"
                onClick={handleToggleSimMode}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}
              >
                <FlaskConical size={13} />
                <span>Launch Virtual Simulator</span>
              </button>
            </div>
            {manualWorkspaceCard}
          </>
        );
      })()}
        </div>
      </div>

      {/* Mobile-only sticky benchside quick-dock (hidden on desktop PC) */}
      <div className="robot-mobile-dock" aria-label="Quick benchside mobile controls">
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: '10.5px', color: 'var(--mut)', lineHeight: 1.1 }}>Tip Height</div>
          <div className="mono" style={{ fontSize: '14px', fontWeight: 800 }}>
            {hw?.currentZ != null ? `Z=${hw.currentZ}` : 'Z=—'}
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'nowrap' }}>
          <button
            type="button"
            className="btn pri"
            onClick={() => setRemoteOpen(true)}
            style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}
          >
            <Smartphone size={14} />
            <span>Remote</span>
          </button>
          <button
            type="button"
            className="btn"
            disabled={cmdBusy}
            onClick={() => runCommand('move_z_traverse')}
          >
            Lift Safe
          </button>
          {hw?.connected && (
            <button
              type="button"
              className="btn"
              disabled={cmdBusy}
              onClick={() => runCommand('disconnect_hardware')}
              style={{
                color: 'var(--warn)',
                borderColor: 'color-mix(in srgb, var(--warn) 60%, var(--line))',
              }}
            >
              Free USB
            </button>
          )}
        </div>
      </div>

      {/* Full-screen Phone-Friendly Benchside Remote */}
      <BenchsidePhoneRemote
        open={remoteOpen}
        onClose={() => setRemoteOpen(false)}
        hw={hw}
        controlPin={controlPin}
        onControlPinChange={setControlPin}
        cmdBusy={cmdBusy}
        zStepUnits={zStepUnits}
        onChangeZStep={setZStepUnits}
        bottles={calibrationBottles}
        bottleIdx={safeWizardIdx}
        onChangeBottleIdx={setWizardIdx}
        onRunCommand={runCommand}
        onSoftwareStop={sendSoftwareStop}
        onSaveBottleZ={(bottle, zVal, autoAdv) => {
          const full = calibrationBottles.find((b) => b.key === bottle.key);
          return full ? saveBottleZ(full, zVal, autoAdv) : Promise.resolve();
        }}
        onCopyZ={(z) => copyText(String(z), `Z = ${z}`)}
        lastFeedback={lastCmdResult?.humanMessage}
      />
    </div>
  );
};
