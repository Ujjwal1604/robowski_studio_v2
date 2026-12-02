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
  ClipboardCopy,
  Clock,
  Droplets,
  FlaskConical,
  Home,
  Keyboard,
  Loader2,
  Lock,
  Move,
  PauseCircle,
  RefreshCw,
  Ruler,
  Scale,
  Server,
  ShieldAlert,
  Smartphone,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  Volume2,
  VolumeX,
  Waves,
  Wrench,
} from 'lucide-react';
import { useApp } from '../../context/AppContext';
import {
  robotProfileForHood,
  surfaceHeight,
  volumeFromSurfaceHeight,
  type DiluterPlanInput,
} from '../../engine';
import {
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
import { NumericInput } from '../robot/NumericInput';
import { PreRunChecklist } from '../robot/PreRunChecklist';
import { QuickTransferCard } from '../robot/QuickTransferCard';
import { RobotSimulatorStage } from '../robot/RobotSimulatorStage';
import { ScriptRunnerPanel } from '../robot/ScriptRunnerPanel';
import {
  RobotSimulator,
  buildPlannedReactionSteps,
  type SimSnapshot,
  type SimSpeed,
} from '../../engine/robotSimulator';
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
    plate_transfer_stop: 'Stopping plate transfer',
    native_dilute_start: 'Starting native dilution',
    native_dilute_stop: 'Stopping native dilution',
    run_robowski_script: 'Starting Robowski script',
    stop_robowski_script: 'Stopping Robowski script',
    save_plate_preset: 'Saving plate preset',
    delete_plate_preset: 'Deleting plate preset',
    emergency_stop: 'Sending Software Stop',
  };
  return map[cmd] || cmd.replace(/_/g, ' ');
}

const ALERTS_STORAGE_KEY = 'robowski.robotAlerts.v1';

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
  const [watchPathOpen, setWatchPathOpen] = useState<boolean>(false);
  const [watchPathInput, setWatchPathInput] = useState<string>('');
  const [watchPathBusy, setWatchPathBusy] = useState<boolean>(false);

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
  const [controlPin, setControlPin] = useState<string>('');
  const [cmdBusy, setCmdBusy] = useState<boolean>(false);
  const [activeCmdLabel, setActiveCmdLabel] = useState<string>('');
  const [cmdStartedAtMs, setCmdStartedAtMs] = useState<number | null>(null);
  const [cmdElapsedSec, setCmdElapsedSec] = useState<number>(0);
  const [simAgentBusy, setSimAgentBusy] = useState<boolean>(false);
  const [lastCmdResult, setLastCmdResult] = useState<RobotCommandResult | null>(null);
  const [targetPlate, setTargetPlate] = useState<number>(3);
  const [targetSlot, setTargetSlot] = useState<number>(0);
  const [jogStepMm, setJogStepMm] = useState<5 | 20>(5);
  const [zStepUnits, setZStepUnits] = useState<10 | 50 | 100>(50); // 1 mm, 5 mm, 10 mm
  const [targetZInput, setTargetZInput] = useState<number>(1700);
  const [skipTipType, setSkipTipType] = useState<'50ul' | '300ul' | '1000ul'>('300ul');
  const [skipTipCount, setSkipTipCount] = useState<number>(1);

  // Guided Manual Liquid-Height Wizard + Keyboard Nudge Mode + Phone Remote
  const [wizardOpen, setWizardOpen] = useState<boolean>(false);
  const [wizardIdx, setWizardIdx] = useState<number>(0);
  const [wizardManualZ, setWizardManualZ] = useState<string>('');
  const [keyboardMode, setKeyboardMode] = useState<boolean>(false);
  const [remoteOpen, setRemoteOpen] = useState<boolean>(false);

  // 1-to-1 Interactive Robot Simulation Mode (works offline with zero hardware contact)
  const [simMode, setSimMode] = useState<boolean>(false);
  const [simSpeed, setSimSpeed] = useState<SimSpeed>(5);
  const simSpeedRef = useRef<SimSpeed>(5);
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

  // Copy any saved custom plate presets from live robot status into the simulator when available
  useEffect(() => {
    if (liveStatus?.hardware?.platePresets && simRef.current) {
      simRef.current.syncPresetsFromExternal(liveStatus.hardware.platePresets);
      if (simMode) syncSimState();
    }
  }, [liveStatus?.hardware?.platePresets, simMode, syncSimState]);

  const simDelay = useCallback(async () => {
    const s = simSpeedRef.current;
    const ms = s === 0 ? 0 : s === 20 ? 35 : s === 5 ? 130 : 420;
    if (ms > 0) {
      await new Promise((resolve) => window.setTimeout(resolve, ms));
    }
  }, []);

  const handleToggleSimMode = useCallback(() => {
    const next = !simMode;
    setSimMode(next);
    if (next && simRef.current) {
      simRef.current.reset(run, state.hood, true);
      if (liveStatus?.hardware?.platePresets) {
        simRef.current.syncPresetsFromExternal(liveStatus.hardware.platePresets);
      }
      setSimSnapshot(simRef.current.getSnapshot());
      setReplayProgress(null);
      setReplayingPlan(false);
      replayAbortRef.current = false;
      setRobotSubTab('manual');
      toast('Simulation Mode ON — all buttons now control the virtual deck only (no hardware motion).');
    } else {
      replayAbortRef.current = true;
      setReplayingPlan(false);
      setReplayProgress(null);
      toast('Exited Simulation Mode.');
    }
  }, [simMode, run, state.hood, liveStatus?.hardware?.platePresets, toast]);

  const handleResetSimDeck = useCallback(() => {
    replayAbortRef.current = true;
    setReplayingPlan(false);
    setReplayProgress(null);
    if (simRef.current) {
      simRef.current.reset(run, state.hood, true);
      setSimSnapshot(simRef.current.getSnapshot());
      toast('Virtual deck reset from your current plan.');
    }
  }, [run, state.hood, toast]);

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

    // Auto-connect & home if disconnected and no tip is stuck
    const curHw = sim.getHardwareSnapshot();
    if (!curHw.connected || !curHw.homed) {
      const homeRes = sim.executeCommand('init_hardware', {});
      syncSimState();
      if (!homeRes.ok) {
        setReplayingPlan(false);
        toast(homeRes.humanMessage);
        return;
      }
      await simDelay();
    }

    for (let i = 0; i < steps.length; i += 1) {
      if (replayAbortRef.current || sim.isPlateTransferStopRequested()) {
        setReplayProgress({ done: i, total: steps.length, label: `Replay stopped at step ${i}/${steps.length}.` });
        setReplayingPlan(false);
        syncSimState();
        return;
      }
      const st = steps[i];
      setReplayProgress({ done: i + 1, total: steps.length, label: st.label });
      const res = sim.executeSingleTransferStep(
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
        'plan_replay'
      );
      syncSimState();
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
      await simDelay();
    }

    setReplayProgress({
      done: steps.length,
      total: steps.length,
      label: `Planned run complete (${steps.length} transfers simulated).`,
    });
    setReplayingPlan(false);
    syncSimState();
    toast(`Simulated all ${steps.length} planned transfers — check the Accident Log for any hazards.`);
  }, [run, state.measuredSurfaceZ, simDelay, syncSimState, toast]);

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
    async (silent = false) => {
      if (!isConnected || !backendUrl) {
        setLiveStatus(null);
        return;
      }
      if (!silent) setLoadingStatus(true);
      const data = await fetchRobotLiveStatus(selectedRunPath || '__auto__', backendUrl);
      if (data) {
        setLiveStatus(data);
      }
      if (!silent) setLoadingStatus(false);
    },
    [isConnected, backendUrl, selectedRunPath]
  );

  const handleAddWatchPath = useCallback(async () => {
    const cleaned = watchPathInput.trim().replace(/^["']|["']$/g, '');
    if (!cleaned || !isConnected || !backendUrl || watchPathBusy) return;
    setWatchPathBusy(true);
    try {
      const res = await updateRobotWatchFolder(cleaned, 'add', backendUrl, controlPin || undefined);
      toast(res.humanMessage);
      if (res.ok) {
        setWatchPathInput('');
        if (cleaned.toLowerCase().endsWith('.xlsx')) {
          setSelectedRunPath(cleaned);
        } else {
          setSelectedRunPath('');
        }
        // Wait briefly for the Robot PC helper to complete its instant wakeup rescan
        await new Promise((r) => setTimeout(r, 900));
        await refreshStatus(false);
      }
    } finally {
      setWatchPathBusy(false);
    }
  }, [watchPathInput, isConnected, backendUrl, watchPathBusy, controlPin, toast, refreshStatus]);

  const handleRemoveWatchFolder = useCallback(
    async (folderPath: string) => {
      if (!isConnected || !backendUrl || watchPathBusy) return;
      setWatchPathBusy(true);
      try {
        const res = await updateRobotWatchFolder(folderPath, 'remove', backendUrl, controlPin || undefined);
        toast(res.humanMessage);
        if (res.ok) {
          await new Promise((r) => setTimeout(r, 600));
          await refreshStatus(false);
        }
      } finally {
        setWatchPathBusy(false);
      }
    },
    [isConnected, backendUrl, watchPathBusy, controlPin, toast, refreshStatus]
  );

  useEffect(() => {
    refreshStatus(false);
  }, [refreshStatus]);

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
        if (command === 'plate_transfer_start') {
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

          // Animated async loop across well pairs
          void (async () => {
            const pairs = started.pairs!;
            for (let idx = 0; idx < pairs.length; idx += 1) {
              await simDelay();
              const { continueJob } = sim.advancePlateTransferPair(pairs[idx], idx, pairs.length, started.config);
              syncSimState();
              if (!continueJob) return;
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

          void (async () => {
            const ops = started.ops!;
            for (let idx = 0; idx < ops.length; idx += 1) {
              while (sim.isNativeDilutionPaused()) {
                await new Promise((resolve) => window.setTimeout(resolve, 150));
              }
              await simDelay();
              const { continueJob } = sim.advanceNativeDilutionStep(ops[idx]);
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

        const res = sim.executeCommand(command, params);
        setLastCmdResult(res);
        syncSimState();
        toast(res.humanMessage);
        return res;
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
    [simMode, simDelay, syncSimState, backendUrl, controlPin, refreshStatus, toast]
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
        currentWizardBottle &&
        liveStatus?.hardware?.currentZ != null
      ) {
        e.preventDefault();
        saveBottleZ(currentWizardBottle, liveStatus.hardware.currentZ, true);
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

  const dockProgressPct: number | null = activePlateTransfer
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

          {/* Right: Always-reachable PIN + Refresh + Software Stop */}
          <div
            className="robot-banner-actions"
            style={{ display: 'flex', alignItems: 'center', gap: '7px', flexWrap: 'wrap' }}
          >
            {isConnected && !simMode && (
              <div
                style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}
                title="Control PIN required to run scripts or move the robot"
              >
                <Lock
                  size={13}
                  style={{ color: controlPin.trim() ? 'var(--ok)' : 'var(--mut)', flexShrink: 0 }}
                />
                <input
                  type="password"
                  value={controlPin}
                  onChange={(e) => setControlPin(e.target.value)}
                  placeholder="Control PIN"
                  autoComplete="off"
                  aria-label="Robot Control PIN"
                  style={{
                    width: '116px',
                    height: '32px',
                    padding: '0 8px',
                    borderRadius: '6px',
                    border: `1px solid ${controlPin.trim() ? 'color-mix(in srgb, var(--ok) 45%, var(--line))' : 'var(--line)'}`,
                    background: 'var(--panel)',
                    color: 'var(--fg)',
                    fontSize: '12px',
                  }}
                />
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

        {/* Always-visible live coordinates & hardware telemetry row */}
        <div className="robot-live-telemetry">
          <span className="robot-live-metric">
            <span className="robot-live-metric-label">XY</span>
            <strong className="mono" style={{ color: 'var(--fg)' }}>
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
              style={{ color: isLowZ ? 'var(--warn)' : 'var(--fg)' }}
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
          <span className="robot-live-metric">
            <span className="robot-live-metric-label">Tip</span>
            <strong className="mono" style={{ color: hw?.currentTip ? 'var(--acc)' : 'var(--fg)' }}>
              {hw?.currentTip ? hw.currentTip.replace('ul', ' µL') : 'None'}
            </strong>
          </span>
          {activeRun && (
            <>
              <span aria-hidden="true" style={{ color: 'var(--line)' }}>·</span>
              <span className="robot-live-metric">
                <span className="robot-live-metric-label">Vials</span>
                <strong className="mono" style={{ color: 'var(--fg)' }}>
                  {activeRun.completedVials}/{activeRun.totalVials} ({activeRun.percentComplete}%)
                </strong>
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
          <div
            aria-hidden="true"
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              bottom: 0,
              height: '3px',
              background: 'color-mix(in srgb, var(--line) 55%, transparent)',
              overflow: 'hidden',
            }}
          >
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

          {simMode && robotSubTab !== 'manual' && (
            <button
              type="button"
              className="btn sm"
              onClick={() => setRobotSubTab('manual')}
              style={{ whiteSpace: 'nowrap' }}
            >
              Open Virtual Deck
            </button>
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
              setWizardOpen(true);
              setRobotSubTab('manual');
            }}
          />

          <div style={{ marginBottom: '20px' }}>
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
                  onChange={(e) => setSelectedRunPath(e.target.value)}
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
                    !liveStatus.availableRuns.some(
                      (r) => (r.fullPath || r.relativePath) === selectedRunPath || r.relativePath === selectedRunPath
                    ) && (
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
                  className="btn sm primary"
                  disabled={watchPathBusy || !watchPathInput.trim()}
                  onClick={handleAddWatchPath}
                  style={{ whiteSpace: 'nowrap', height: '30px' }}
                >
                  {watchPathBusy ? 'Updating…' : 'Watch path'}
                </button>
              </div>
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
                  <span className="mono" style={{ fontWeight: 700 }}>
                    {activeRun.percentComplete}%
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

              {/* Live vial map */}
              {activeRun.wellStates.length > 0 && (
                <div style={{ marginBottom: '14px' }}>
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      fontSize: '11.5px',
                      color: 'var(--mut)',
                      marginBottom: '6px',
                    }}
                  >
                    <span>Plate vials ({activeRun.wellStates.length} shown)</span>
                    <span>Green = done · Amber = filling · Grey = waiting</span>
                  </div>
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns:
                        activeRun.wellStates.length === 96 || activeRun.wellStates.length === 48
                          ? 'repeat(12, minmax(0, 1fr))'
                          : 'repeat(9, minmax(0, 1fr))',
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
                      return (
                        <div
                          key={idx}
                          title={`Vial ${idx}: ${detailLabel}`}
                          className="mono"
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
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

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
                    <button
                      type="button"
                      className="btn sm"
                      disabled={cmdBusy}
                      onClick={() => runCommand('reload_tip_rack', { tip_type: rack.tipType })}
                      title={`Reset ${rack.tipType} rack to 96/96 full`}
                    >
                      Mark Full (96)
                    </button>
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
            hw={hw}
            cmdBusy={cmdBusy}
            onRunCommand={runCommand}
            onToast={toast}
          />
        </>
      )}

      {/* =================================================================== */}
      {/* TAB 4: MANUAL & TOOLS (Simulator + Jog + Wizard + Deck + Transfer)  */}
      {/* =================================================================== */}
      {robotSubTab === 'manual' && (
        <>
          {simMode ? (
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
          ) : (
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
          )}

          {/* MANUAL ROBOT COMMANDS */}
          <div className="card" style={{ marginBottom: '20px' }}>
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
              Robot Commands
            </h2>
            <p className="sub" style={{ margin: '2px 0 0 0' }}>
              Everyday controls replicated from <span className="mono">pipetter.py</span>,{' '}
              <span className="mono">zeus.py</span>, and <span className="mono">breadboard.py</span>
              .{' '}
              {hw?.controlEnabled
                ? 'Live buttons are ready — enter your PIN on the right to move the robot.'
                : 'Currently in safe monitor mode — save a shared token in relay_token.txt (both PCs) and a PIN in robot_pin.txt (Personal PC) to unlock live buttons.'}
            </p>
          </div>

          {/* Right side: Phone Remote launcher + Control PIN */}
          <div
            className="robot-pin-row"
            style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}
          >
            <button
              type="button"
              className="btn sm"
              onClick={() => setRemoteOpen(true)}
              title="Open large thumb-friendly remote for holding a phone at the fume hood"
              style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}
            >
              <Smartphone size={13} />
              <span>Phone Remote</span>
            </button>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flex: '1 1 160px' }}>
              <Lock size={14} style={{ color: 'var(--mut)', flexShrink: 0 }} />
              <input
                type="password"
                value={controlPin}
                onChange={(e) => setControlPin(e.target.value)}
                placeholder="Control PIN (6+ chars)"
                autoComplete="off"
                style={{
                  width: '165px',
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
          </div>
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
                <span
                  style={{
                    fontSize: '11px',
                    fontWeight: 700,
                    textTransform: 'uppercase',
                    padding: '2px 7px',
                    borderRadius: '4px',
                    background:
                      liveStatus.activeCommand.state === 'running' ? 'var(--ok)' : 'var(--warn)',
                    color: '#ffffff',
                  }}
                >
                  {liveStatus.activeCommand.state === 'running' ? 'Running on Robot' : 'Queued'}
                </span>
                <span>
                  {liveStatus.activeCommand.description || liveStatus.activeCommand.command}
                </span>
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

        {/* Explicit Homing Required Hint */}
        {hw?.controlEnabled && (!hw?.connected || hw?.homed === false) && (
          <div
            style={{
              marginBottom: '12px',
              padding: '8px 12px',
              borderRadius: '8px',
              background: 'color-mix(in srgb, var(--warn) 10%, var(--panel))',
              border: '1px solid color-mix(in srgb, var(--warn) 45%, var(--line))',
              fontSize: '12px',
              color: 'var(--fg)',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
            }}
          >
            <AlertTriangle size={14} style={{ color: 'var(--warn)', flexShrink: 0 }} />
            <span>
              {!hw?.connected
                ? 'Robot USB is currently disconnected. Confirm no tip is attached, then click Connect & Home before running moves.'
                : 'Robot is connected but not homed yet. Make sure no tip is attached (use Drop Tip if needed), then click Connect & Home or Home X/Y.'}
            </span>
          </div>
        )}

        {/* 4 Command Groups in a clean responsive grid */}
        <div
          className="robot-cmd-grid"
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))',
            gap: '14px',
          }}
        >
          {/* Group A: Safety & Homing */}
          <div
            style={{
              padding: '12px 14px',
              borderRadius: '8px',
              background: 'var(--soft)',
              border: '1px solid var(--line)',
            }}
          >
            <div style={{ fontWeight: 700, fontSize: '13px', marginBottom: '8px', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Home size={14} />
              <span>Safety, Homing &amp; Parking</span>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
              <button
                type="button"
                className="btn sm pri"
                disabled={cmdBusy}
                onClick={() => runCommand('init_hardware')}
              >
                Connect &amp; Home
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={cmdBusy}
                onClick={() => runCommand('disconnect_hardware')}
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
              <button
                type="button"
                className="btn sm"
                disabled={cmdBusy}
                onClick={() => runCommand('home_xy')}
              >
                Home X/Y
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={cmdBusy}
                onClick={() => runCommand('move_z_traverse')}
              >
                Lift Arm Safe
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={cmdBusy}
                onClick={() => runCommand('move_idle')}
              >
                Park Arm
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={cmdBusy}
                onClick={() => runCommand('kill_alarm')}
              >
                Clear Alarm
              </button>
              <button
                type="button"
                className="btn sm"
                onClick={() => sendSoftwareStop()}
                title="Immediately send a pre-emptive software stop to the robot (works even while another command is running). Does not replace a physical E-stop switch."
                style={{
                  background: 'var(--bad)',
                  color: '#ffffff',
                  borderColor: 'var(--bad)',
                  fontWeight: 700,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '4px',
                }}
              >
                <ShieldAlert size={13} />
                <span>Software Stop</span>
              </button>
            </div>
            <div style={{ marginTop: '6px', fontSize: '11px', color: 'var(--mut)' }}>
              1-tap Software Stop interrupts active moves within ~0.5 s — always keep a physical E-stop switch accessible.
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
            <div style={{ fontWeight: 700, fontSize: '13px', marginBottom: '8px', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <FlaskConical size={14} />
              <span>Pipette Tips</span>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
              {(['50ul', '300ul', '1000ul'] as const).map((tt) => (
                <button
                  key={tt}
                  type="button"
                  className="btn sm"
                  disabled={cmdBusy}
                  onClick={() => runCommand('pick_tip', { tip_type: tt })}
                >
                  Pick {tt.replace('ul', ' µL')}
                </button>
              ))}
              <button
                type="button"
                className="btn sm"
                disabled={cmdBusy}
                onClick={() => runCommand('discard_tip')}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
              >
                <Trash2 size={13} />
                <span>Drop Tip</span>
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={cmdBusy}
                onClick={() => runCommand('check_tip_status')}
              >
                Check Tip Sensor
              </button>
            </div>
          </div>

          {/* Group C: Move to Deck Position + Jog */}
          <div
            style={{
              padding: '12px 14px',
              borderRadius: '8px',
              background: 'var(--soft)',
              border: '1px solid var(--line)',
            }}
          >
            <div style={{ fontWeight: 700, fontSize: '13px', marginBottom: '8px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', flexWrap: 'wrap' }}>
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
                disabled={cmdBusy}
                onClick={() =>
                  runCommand('move_to_container', { plate_id: targetPlate, container_id: targetSlot })
                }
              >
                Move Here
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={cmdBusy}
                onClick={() => runCommand('move_to_trash')}
              >
                Trash
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={cmdBusy}
                onClick={() => runCommand('move_to_balance')}
              >
                Balance
              </button>
            </div>

            {/* Relative XY Jog */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '11.5px', color: 'var(--mut)' }}>Nudge:</span>
              <button
                type="button"
                className="btn sm"
                disabled={cmdBusy}
                onClick={() => runCommand('move_xy_rel', { dx: -jogStepMm, dy: 0, allow_low_z: jogStepMm <= 10 })}
                title={`Move X -${jogStepMm} mm`}
              >
                <ArrowLeft size={12} /> X-
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={cmdBusy}
                onClick={() => runCommand('move_xy_rel', { dx: jogStepMm, dy: 0, allow_low_z: jogStepMm <= 10 })}
                title={`Move X +${jogStepMm} mm`}
              >
                X+ <ArrowRight size={12} />
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={cmdBusy}
                onClick={() => runCommand('move_xy_rel', { dx: 0, dy: jogStepMm, allow_low_z: jogStepMm <= 10 })}
                title={`Move Y +${jogStepMm} mm`}
              >
                <ArrowUp size={12} /> Y+
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={cmdBusy}
                onClick={() => runCommand('move_xy_rel', { dx: 0, dy: -jogStepMm, allow_low_z: jogStepMm <= 10 })}
                title={`Move Y -${jogStepMm} mm`}
              >
                <ArrowDown size={12} /> Y-
              </button>
              <button
                type="button"
                className="btn sm"
                onClick={() => setJogStepMm((s) => (s === 5 ? 20 : 5))}
                style={{ fontSize: '11px' }}
              >
                Step: {jogStepMm} mm
              </button>
            </div>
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
                disabled={cmdBusy}
                onClick={() => runCommand('move_z_rel', { dz: -zStepUnits })}
                title={`Raise tip up by ${zStepUnits / 10} mm`}
              >
                <ArrowUp size={12} /> Raise
              </button>
              <button
                type="button"
                className="btn sm pri"
                disabled={cmdBusy}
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
                disabled={cmdBusy}
                onClick={() => runCommand('move_z', { z: targetZInput })}
              >
                Go Z
              </button>
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
              <button
                type="button"
                className="btn sm"
                disabled={cmdBusy}
                onClick={() => runCommand('read_instrument_status')}
              >
                Read Z &amp; Status
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={cmdBusy}
                onClick={() => runCommand('balance_door_open')}
              >
                Open Door
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={cmdBusy}
                onClick={() => runCommand('balance_door_close')}
              >
                Close Door
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={cmdBusy}
                onClick={() => runCommand('balance_tare')}
              >
                Tare
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={cmdBusy}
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
                {wizardOpen ? (
                  <>
                    {' '}·{' '}
                    <kbd style={{ padding: '1px 5px', border: '1px solid var(--line)', borderRadius: '4px', background: 'var(--panel)' }}>Enter</kbd>{' '}
                    Save Z &amp; Next
                  </>
                ) : null}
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

        {/* Guided Manual Liquid-Height Wizard */}
        <div
          style={{
            marginTop: '14px',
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
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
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
              <button
                type="button"
                className={wizardOpen ? 'btn sm' : 'btn sm pri'}
                disabled={calibrationBottles.length === 0}
                onClick={() => setWizardOpen((v) => !v)}
              >
                {wizardOpen ? 'Hide Wizard' : 'Start Height Check'}
              </button>
            </div>
          </div>

          {wizardOpen && currentWizardBottle && (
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

                  {/* Live Z + implied mL readout */}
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
                      disabled={cmdBusy}
                      onClick={() => runCommand('pick_tip', { tip_type: '300ul' })}
                    >
                      1. Pick 300 µL Tip
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn sm pri"
                    disabled={cmdBusy}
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
                    disabled={cmdBusy}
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
                    disabled={cmdBusy}
                    onClick={() => runCommand('move_z_rel', { dz: -zStepUnits })}
                  >
                    <ArrowUp size={12} /> Raise
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={cmdBusy}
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

        {/* Clickable Breadboard Deck Map */}
        <ClickableDeckMap
          run={run}
          deckLayout={activeDeckLayout}
          measuredSurfaceZ={state.measuredSurfaceZ}
          selectedPlate={targetPlate}
          selectedSlot={targetSlot}
          cmdBusy={cmdBusy}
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

        {/* Quick One-Off & Plate-to-Plate Liquid Transfer */}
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
        />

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
        </>
      )}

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
