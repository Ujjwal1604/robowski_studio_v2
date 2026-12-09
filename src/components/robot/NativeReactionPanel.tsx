import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  FileSpreadsheet,
  FastForward,
  FlaskConical,
  FolderOpen,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  SkipForward,
  Sliders,
  Square,
  Terminal,
  Upload,
} from 'lucide-react';
import type { RunResult, RunState } from '../../types';
import { workbookBytes } from '../../engine';
import type {
  RobotCommandResult,
  RobotHardwareState,
  RobotNativeReactionState,
  RobotPlatePreset,
  RobotReactionPreflightReport,
  RobotTipRackSummary,
} from '../../engine/predictor/backendClient';
import { CheckpointRecoveryBanner } from './CheckpointRecoveryBanner';
import { NumericInput } from './NumericInput';

interface NativeReactionPanelProps {
  state: RunState;
  run: RunResult | null;
  measuredSurfaceZ?: Record<string, number>;
  hw: RobotHardwareState | null;
  tipRacks: RobotTipRackSummary[];
  availableRuns: Array<{ fileName: string; relativePath: string; fullPath?: string; updatedIso: string }>;
  activeRunRelPath?: string;
  simMode: boolean;
  isConnected: boolean;
  cmdBusy: boolean;
  onRunCommand: (command: string, params?: Record<string, any>) => Promise<RobotCommandResult>;
  onDryRunInSimulator?: (opts: {
    sequence: 'by_solvent' | 'by_vial';
    prewetTips: boolean;
    changeTipEveryDispense: boolean;
    dropTipAtEnd?: boolean;
    selectedWells?: number[] | null;
  }) => void;
  onToast: (msg: string) => void;
}

const SAVE_DIR_STORAGE_KEY = 'robowski.nativeReaction.saveDir.v1';

const INPUT_STYLE: React.CSSProperties = {
  padding: '6px 9px',
  borderRadius: '6px',
  border: '1px solid var(--line)',
  background: 'var(--panel)',
  color: 'var(--ink)',
  fontSize: '12.5px',
  width: '100%',
  boxSizing: 'border-box',
};

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function sanitizeXlsxFilename(rawName: string): string {
  const base = (rawName || 'studio_reaction')
    .trim()
    .replace(/\.xlsx$/i, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  return `${base || 'studio_reaction'}.xlsx`;
}

function parseWellFilterText(raw: string): number[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const out = new Set<number>();
  for (const tok of trimmed.split(/[,\s]+/).filter(Boolean)) {
    if (tok.includes('-')) {
      const [aRaw, bRaw] = tok.split('-');
      const a = Number.parseInt(aRaw, 10);
      const b = Number.parseInt(bRaw, 10);
      if (Number.isFinite(a) && Number.isFinite(b)) {
        const lo = Math.max(0, Math.min(a, b));
        const hi = Math.min(383, Math.max(a, b));
        for (let i = lo; i <= hi; i += 1) out.add(i);
      }
    } else {
      const n = Number.parseInt(tok, 10);
      if (Number.isFinite(n) && n >= 0 && n <= 383) out.add(n);
    }
  }
  return out.size > 0 ? Array.from(out).sort((a, b) => a - b) : undefined;
}

function buildLocalStudioPreflight(
  run: RunResult | null,
  tipRacks: RobotTipRackSummary[],
  sequence: 'by_solvent' | 'by_vial',
  changeTipEveryDispense: boolean,
  measuredSurfaceZ?: Record<string, number>,
  selectedWells?: number[]
): RobotReactionPreflightReport | null {
  if (!run || !Array.isArray(run.rows) || run.rows.length === 0) return null;

  const selectedSet = selectedWells && selectedWells.length > 0 ? new Set(selectedWells) : null;
  const volCols: string[] = [];
  if (run.rows.some((r) => Number(r['vol#solvent'] || 0) >= 0.5)) {
    volCols.push('solvent');
  }
  for (const [k, stk] of Object.entries(run.stocks || {})) {
    if (stk.source_only) continue;
    const sub = stk.substance || k;
    if (!volCols.includes(sub)) volCols.push(sub);
  }

  type Ev = { plateId: number; containerId: number; substance: string; subOrder: number; volumeUl: number; tipType: '50ul' | '300ul' | '1000ul' };
  const events: Ev[] = [];
  const reqBySub: Record<string, number> = {};
  const platesSet = new Set<number>();
  let vialCount = 0;

  run.rows.forEach((row, idx) => {
    if (row.excluded) return;
    const plateId = Math.max(0, Math.min(2, Number(row.plate_number) || Math.floor(idx / 54)));
    const containerId = Number.isFinite(row.container_id) ? row.container_id : idx % 54;
    if (selectedSet && !selectedSet.has(idx) && !selectedSet.has(containerId)) return;
    vialCount += 1;
    platesSet.add(plateId);
    volCols.forEach((sub, sOrder) => {
      const keyMatch = Object.entries(run.stocks || {}).find(([, s]) => s.substance === sub)?.[0];
      const v = Number(row[`vol#${sub}`] ?? (keyMatch ? row[`vol#${keyMatch}`] : 0) ?? 0);
      if (v >= 0.5) {
        const tipType: '50ul' | '300ul' | '1000ul' = v <= 50 ? '50ul' : v <= 300 ? '300ul' : '1000ul';
        events.push({ plateId, containerId, substance: sub, subOrder: sOrder, volumeUl: v, tipType });
        reqBySub[sub] = (reqBySub[sub] || 0) + v;
      }
    });
  });

  if (sequence === 'by_vial') {
    events.sort((a, b) => a.plateId - b.plateId || a.containerId - b.containerId || a.subOrder - b.subOrder);
  } else {
    events.sort((a, b) => a.plateId - b.plateId || a.subOrder - b.subOrder || b.volumeUl - a.volumeUl || a.containerId - b.containerId);
  }

  const tipsRequired: Record<'50ul' | '300ul' | '1000ul', number> = { '50ul': 0, '300ul': 0, '1000ul': 0 };
  let prevP: number | null = null;
  let prevS: string | null = null;
  let prevT: string | null = null;
  for (const ev of events) {
    if (changeTipEveryDispense || prevT === null || prevP !== ev.plateId || prevS !== ev.substance || prevT !== ev.tipType) {
      tipsRequired[ev.tipType] += 1;
    }
    prevP = ev.plateId;
    prevS = ev.substance;
    prevT = ev.tipType;
  }

  const tipsAvailable: Record<'50ul' | '300ul' | '1000ul', number> = { '50ul': 0, '300ul': 0, '1000ul': 0 };
  for (const rk of tipRacks) {
    tipsAvailable[rk.tipType] = (tipsAvailable[rk.tipType] || 0) + rk.remaining;
  }

  const warnings: string[] = [];
  (['50ul', '300ul', '1000ul'] as const).forEach((tt) => {
    if (tipRacks.length > 0 && tipsRequired[tt] > tipsAvailable[tt]) {
      warnings.push(`Need ${tipsRequired[tt]} × ${tt.replace('ul', ' µL')} tips, only ${tipsAvailable[tt]} left in rack.`);
    }
  });

  const savedZ = measuredSurfaceZ || {};
  const bottles = volCols.map((sub) => {
    const reqUl = Math.round((reqBySub[sub] || 0) * 10) / 10;
    if (sub === 'solvent') {
      const availUl = Math.round((Number(run.solventRecommendedMl) || 20) * 1000);
      const sz = typeof savedZ.solvent === 'number' ? savedZ.solvent : null;
      const shortfall = Math.max(0, Math.round((reqUl - availUl) * 10) / 10);
      if (shortfall > 0) warnings.push(`Solvent needs ${(reqUl / 1000).toFixed(2)} mL, prepared ${(availUl / 1000).toFixed(2)} mL.`);
      return {
        substance: 'solvent',
        plateId: run.deck?.solvent_plate ?? 6,
        containerId: run.deck?.solvent_container ?? 0,
        solvent: run.reactionSolvent || 'ethanol',
        requiredUl: reqUl,
        availableUl: availUl,
        surfaceZ: sz,
        measured: sz !== null,
        shortfallUl: shortfall,
        ok: shortfall <= 0,
      };
    }
    const entry = Object.entries(run.stocks || {}).find(([k, s]) => s.substance === sub || k === sub);
    const key = entry?.[0] || sub;
    const stk = entry?.[1];
    const availUl = Math.round((Number(stk?.prep_volume_ml) || 0) * 1000);
    const sz = typeof savedZ[key] === 'number' ? savedZ[key] : null;
    const shortfall = Math.max(0, Math.round((reqUl - availUl) * 10) / 10);
    if (shortfall > 0) warnings.push(`'${sub}' needs ${(reqUl / 1000).toFixed(2)} mL, prepared ${(availUl / 1000).toFixed(2)} mL.`);
    return {
      substance: sub,
      plateId: stk?.breadboard_plate_id ?? null,
      containerId: stk?.container_id ?? null,
      solvent: stk?.solvent || run.reactionSolvent || 'ethanol',
      requiredUl: reqUl,
      availableUl: availUl,
      surfaceZ: sz,
      measured: sz !== null,
      shortfallUl: shortfall,
      ok: shortfall <= 0 && stk !== undefined,
    };
  });

  return {
    excelPath: '',
    excelFileName: 'Current Studio Recipe',
    sheetName: 'reactions_with_run_info',
    sequence,
    totalVials: vialCount,
    completedVials: 0,
    totalEvents: events.length,
    alreadyCompletedEvents: 0,
    remainingEvents: events.length,
    plates: Array.from(platesSet).sort((a, b) => a - b),
    substances: volCols,
    tipsRequired,
    tipsAvailable,
    bottles,
    hasReactionsBackup: false,
    hasStockBackup: false,
    warnings,
    ready: events.length > 0 && run.blockingIssues === 0,
  };
}

export const NativeReactionPanel: React.FC<NativeReactionPanelProps> = ({
  state,
  run,
  measuredSurfaceZ,
  hw,
  tipRacks,
  availableRuns,
  activeRunRelPath,
  simMode,
  isConnected,
  cmdBusy,
  onRunCommand,
  onDryRunInSimulator,
  onToast,
}) => {
  const hasStudioRecipe = Boolean(run && run.blockingIssues === 0 && run.rows.length > 0);
  const [sourceMode, setSourceMode] = useState<'studio' | 'existing' | 'robot_path' | 'local_file'>(
    hasStudioRecipe ? 'studio' : 'existing'
  );
  const [selectedExistingXlsx, setSelectedExistingXlsx] = useState<string>(
    activeRunRelPath || availableRuns[0]?.relativePath || ''
  );
  const [robotFullPath, setRobotFullPath] = useState<string>('');
  const [localPickedFile, setLocalPickedFile] = useState<{ name: string; base64: string; sizeKb: number } | null>(null);
  const [customSaveDir, setCustomSaveDir] = useState<string>(() => {
    try {
      return window.localStorage.getItem(SAVE_DIR_STORAGE_KEY) || '';
    } catch {
      return '';
    }
  });

  // Strategy controls
  const [sequence, setSequence] = useState<'by_solvent' | 'by_vial'>('by_solvent');
  const [prewetTips, setPrewetTips] = useState<boolean>(true);
  const [changeTipEveryDispense, setChangeTipEveryDispense] = useState<boolean>(false);
  const [dropTipAtEnd, setDropTipAtEnd] = useState<boolean>(true);
  const [rerunCompleted, setRerunCompleted] = useState<boolean>(false);
  const [createBackupFile, setCreateBackupFile] = useState<boolean>(true);
  const [createBackupSheets, setCreateBackupSheets] = useState<boolean>(true);

  // Plate presets per slot
  const [platePresetsMap, setPlatePresetsMap] = useState<Record<string, string>>({
    '0': 'default_54',
    '1': 'default_54',
    '2': 'default_54',
  });

  // Advanced options
  const [showAdvanced, setShowAdvanced] = useState<boolean>(false);
  const [showLogs, setShowLogs] = useState<boolean>(false);
  const [confirmStop, setConfirmStop] = useState<boolean>(false);
  const [temperatureC, setTemperatureC] = useState<number>(25);
  const [plateBarcodesText, setPlateBarcodesText] = useState<string>('1,2,3');
  const [wellFilterText, setWellFilterText] = useState<string>('');
  const [substanceDelaysMin, setSubstanceDelaysMin] = useState<Record<string, number>>({});

  // Pre-flight inspection report from Robot PC (for existing/robot_path/local_file)
  const [remotePreflight, setRemotePreflight] = useState<RobotReactionPreflightReport | null>(null);
  const [inspectBusy, setInspectBusy] = useState<boolean>(false);

  useEffect(() => {
    try {
      window.localStorage.setItem(SAVE_DIR_STORAGE_KEY, customSaveDir);
    } catch {}
  }, [customSaveDir]);

  useEffect(() => {
    if (!selectedExistingXlsx) {
      const next = activeRunRelPath || availableRuns[0]?.relativePath || '';
      if (next) setSelectedExistingXlsx(next);
    }
  }, [activeRunRelPath, availableRuns, selectedExistingXlsx]);

  // Clear stale remote preflight when source switches
  useEffect(() => {
    setRemotePreflight(null);
  }, [sourceMode, selectedExistingXlsx, robotFullPath, localPickedFile?.name]);

  const parsedSelectedWells = useMemo(() => parseWellFilterText(wellFilterText), [wellFilterText]);

  const localStudioPreflight = useMemo(
    () =>
      sourceMode === 'studio'
        ? buildLocalStudioPreflight(
            run,
            tipRacks,
            sequence,
            changeTipEveryDispense,
            measuredSurfaceZ,
            parsedSelectedWells
          )
        : null,
    [sourceMode, run, tipRacks, sequence, changeTipEveryDispense, measuredSurfaceZ, parsedSelectedWells]
  );

  const preflight = sourceMode === 'studio' ? localStudioPreflight : remotePreflight;
  const nrJob: RobotNativeReactionState | null = hw?.nativeReaction || null;
  const nrActive = Boolean(nrJob?.active);
  const reactionCheckpoint = useMemo(
    () => (hw?.recoverableCheckpoints || []).find((cp) => cp.jobType === 'reaction') || null,
    [hw?.recoverableCheckpoints]
  );

  const presets: RobotPlatePreset[] = hw?.platePresets || [];
  const presetsForSlot = (slot: number) => presets.filter((p) => p.plateSlot === slot);

  const handlePickLocalXlsx = async (file: File | null) => {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.xlsx')) {
      onToast('Please pick a valid .xlsx Excel workbook.');
      return;
    }
    if (file.size > 6 * 1024 * 1024) {
      onToast('Excel file exceeds the 6 MB upload limit.');
      return;
    }
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    setLocalPickedFile({
      name: sanitizeXlsxFilename(file.name),
      base64: uint8ToBase64(bytes),
      sizeKb: Math.max(1, Math.round(bytes.length / 1024)),
    });
  };

  const buildSourcePayload = (): Record<string, any> | null => {
    if (sourceMode === 'studio') {
      if (!run || run.blockingIssues > 0) {
        onToast('Fix blocking recipe issues in Recipe Setup before running from the Studio recipe.');
        return null;
      }
      const bytes = workbookBytes(state, run);
      const fname = sanitizeXlsxFilename(state.name || 'studio_reaction');
      return {
        source_mode: 'upload',
        excel_filename: fname,
        excel_base64: uint8ToBase64(bytes),
        save_dir: customSaveDir.trim(),
      };
    }
    if (sourceMode === 'local_file') {
      if (!localPickedFile) {
        onToast('Pick a local .xlsx workbook first.');
        return null;
      }
      return {
        source_mode: 'upload',
        excel_filename: localPickedFile.name,
        excel_base64: localPickedFile.base64,
        save_dir: customSaveDir.trim(),
      };
    }
    if (sourceMode === 'robot_path') {
      if (!robotFullPath.trim()) {
        onToast('Enter the full .xlsx path on the Robot PC.');
        return null;
      }
      return {
        source_mode: 'robot_path',
        excel_full_path: robotFullPath.trim(),
      };
    }
    if (!selectedExistingXlsx.trim()) {
      onToast('Select an Excel workbook from the Robot PC list first.');
      return null;
    }
    return {
      source_mode: 'existing',
      excel_rel_path: selectedExistingXlsx.trim(),
    };
  };

  const handleRunPreflightCheck = async () => {
    if (simMode) {
      if (localStudioPreflight) {
        setRemotePreflight(localStudioPreflight);
        onToast(
          `[SIM] Pre-flight check complete: ${localStudioPreflight.remainingEvents} dispenses across ${localStudioPreflight.totalVials} vials.`
        );
      } else {
        onToast('[SIM] No Studio recipe loaded — Simulation Mode will run a 6-vial demo reaction.');
      }
      return;
    }
    const src = buildSourcePayload();
    if (!src) return;
    setInspectBusy(true);
    try {
      const res = await onRunCommand('inspect_reaction_xlsx', {
        ...src,
        sequence,
        change_tip_every_dispense: changeTipEveryDispense,
        rerun_completed: rerunCompleted,
        selected_wells: parsedSelectedWells,
      });
      if (res.ok && res.data?.preflight) {
        setRemotePreflight(res.data.preflight as RobotReactionPreflightReport);
      }
    } finally {
      setInspectBusy(false);
    }
  };

  const handleStartNativeReaction = async () => {
    if (simMode) {
      if (onDryRunInSimulator) {
        onDryRunInSimulator({
          sequence,
          prewetTips,
          changeTipEveryDispense,
          dropTipAtEnd,
          selectedWells: parsedSelectedWells,
        });
      } else {
        onToast('Switch to Simulation Mode or connect to the Robot PC.');
      }
      return;
    }

    const src = buildSourcePayload();
    if (!src) return;

    const barcodes = plateBarcodesText
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const delaysClean: Record<string, number> = {};
    for (const [sub, mins] of Object.entries(substanceDelaysMin)) {
      if (Number.isFinite(mins) && mins > 0) {
        delaysClean[sub] = mins;
      }
    }

    await onRunCommand('native_reaction_start', {
      ...src,
      sequence,
      prewet_tips: prewetTips,
      change_tip_every_dispense: changeTipEveryDispense,
      drop_tip_at_end: dropTipAtEnd,
      rerun_completed: rerunCompleted,
      create_backup_file: createBackupFile,
      create_backup_sheets: createBackupSheets,
      temperature_c: temperatureC,
      plate_barcodes: barcodes,
      plate_presets: platePresetsMap,
      substance_delays_min: delaysClean,
      selected_wells: parsedSelectedWells,
    });
  };

  const isHomed = Boolean(hw?.connected && hw?.homed);
  const progressPct =
    nrJob && nrJob.totalEvents > 0
      ? Math.min(100, Math.round((nrJob.completedEvents / nrJob.totalEvents) * 100))
      : 0;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
      {/* Universal Crash-Safe Checkpoint Recovery Banner */}
      <CheckpointRecoveryBanner
        checkpoint={reactionCheckpoint}
        disabled={cmdBusy || nrActive}
        isHomed={isHomed}
        onResume={async () => {
          await onRunCommand('resume_checkpoint', { job_type: 'reaction' });
        }}
        onDiscard={async () => {
          await onRunCommand('discard_checkpoint', { job_type: 'reaction' });
        }}
      />

      {/* Live Execution / Pause / Error-Paused Card */}
      {nrJob && (
        <div
          style={{
            padding: '14px',
            borderRadius: '10px',
            border:
              nrJob.state === 'error_paused' || nrJob.state === 'error'
                ? '1px solid rgba(220, 38, 38, 0.45)'
                : nrJob.state === 'completed'
                ? '1px solid rgba(22, 163, 74, 0.4)'
                : '1px solid var(--line)',
            background:
              nrJob.state === 'error_paused' || nrJob.state === 'error'
                ? 'rgba(239, 68, 68, 0.06)'
                : nrJob.state === 'completed'
                ? 'rgba(34, 197, 94, 0.06)'
                : 'var(--panel)',
            display: 'flex',
            flexDirection: 'column',
            gap: '10px',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              {nrJob.state === 'completed' ? (
                <CheckCircle2 size={16} style={{ color: '#16a34a' }} />
              ) : nrJob.state === 'error_paused' || nrJob.state === 'error' ? (
                <AlertTriangle size={16} style={{ color: '#dc2626' }} />
              ) : (
                <FlaskConical size={16} style={{ color: 'var(--accent)' }} />
              )}
              <span style={{ fontSize: '13.5px', fontWeight: 700, color: 'var(--ink)' }}>
                {nrJob.excelFileName}
              </span>
              <span style={{ fontSize: '12px', color: 'var(--ink-3)', fontVariantNumeric: 'tabular-nums' }}>
                · {nrJob.completedEvents}/{nrJob.totalEvents} dispenses ({progressPct}%)
                {nrJob.skippedEvents > 0 ? ` · ${nrJob.skippedEvents} skipped` : ''}
              </span>
            </div>

            {nrActive && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                {nrJob.state === 'paused' ? (
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => void onRunCommand('native_reaction_resume')}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px', padding: '5px 10px', whiteSpace: 'nowrap' }}
                  >
                    <Play size={12} /> Resume
                  </button>
                ) : nrJob.state === 'running' ? (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void onRunCommand('native_reaction_pause')}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px', padding: '5px 10px', whiteSpace: 'nowrap' }}
                  >
                    <Pause size={12} /> Pause
                  </button>
                ) : null}

                {!confirmStop ? (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setConfirmStop(true)}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '5px',
                      fontSize: '12px',
                      padding: '5px 10px',
                      whiteSpace: 'nowrap',
                      color: '#dc2626',
                      borderColor: 'rgba(220, 38, 38, 0.4)',
                    }}
                  >
                    <Square size={12} /> Stop After Dispense
                  </button>
                ) : (
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        setConfirmStop(false);
                        void onRunCommand('native_reaction_stop');
                      }}
                      style={{
                        fontSize: '12px',
                        padding: '5px 10px',
                        whiteSpace: 'nowrap',
                        background: '#dc2626',
                        color: '#fff',
                        borderColor: '#dc2626',
                      }}
                    >
                      Confirm Stop
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => setConfirmStop(false)}
                      style={{ fontSize: '12px', padding: '5px 8px' }}
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          <div style={{ height: '6px', borderRadius: '999px', background: 'var(--bg-subtle, rgba(128,128,128,0.16))', overflow: 'hidden' }}>
            <div
              style={{
                height: '100%',
                width: `${progressPct}%`,
                background:
                  nrJob.state === 'error_paused' || nrJob.state === 'error'
                    ? '#dc2626'
                    : nrJob.state === 'completed'
                    ? '#16a34a'
                    : 'var(--accent)',
                transition: 'width 200ms ease',
              }}
            />
          </div>

          <div style={{ fontSize: '12.5px', color: 'var(--ink-2)', fontVariantNumeric: 'tabular-nums' }}>
            {nrJob.message}
          </div>

          {/* Active Reagent Delay Countdown */}
          {nrJob.activeDelay && nrActive && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
                padding: '8px 10px',
                borderRadius: '8px',
                border: '1px solid rgba(59, 130, 246, 0.35)',
                background: 'rgba(59, 130, 246, 0.08)',
                fontSize: '12px',
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontVariantNumeric: 'tabular-nums' }}>
                <Clock size={14} />
                Reagent delay after <strong>{nrJob.activeDelay.substance}</strong>:{' '}
                <strong>
                  {Math.floor(nrJob.activeDelay.remainingSec / 60)}m {nrJob.activeDelay.remainingSec % 60}s
                </strong>{' '}
                remaining
              </span>
              <button
                type="button"
                className="btn"
                onClick={() => void onRunCommand('native_reaction_skip_delay')}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px', padding: '4px 10px', whiteSpace: 'nowrap' }}
              >
                <FastForward size={12} /> Skip Delay Now
              </button>
            </div>
          )}

          {/* Interactive Error Recovery Controls (Retry / Skip / Stop) */}
          {nrJob.state === 'error_paused' && nrJob.failedEvent && (
            <div
              style={{
                padding: '10px 12px',
                borderRadius: '8px',
                border: '1px solid rgba(220, 38, 38, 0.4)',
                background: 'rgba(220, 38, 38, 0.08)',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
              }}
            >
              <div style={{ fontSize: '12.5px', fontWeight: 700, color: '#b91c1c' }}>
                Paused on error at plate{nrJob.failedEvent.plateId} {nrJob.failedEvent.wellLabel} ({nrJob.failedEvent.substance}, {nrJob.failedEvent.volumeUl} µL)
              </div>
              <div style={{ fontSize: '12px', color: 'var(--ink-2)' }}>{nrJob.failedEvent.error}</div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => void onRunCommand('native_reaction_retry_failed')}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px', padding: '5px 11px', whiteSpace: 'nowrap' }}
                >
                  <RotateCcw size={12} /> Retry Dispense
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => void onRunCommand('native_reaction_skip_failed')}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px', padding: '5px 11px', whiteSpace: 'nowrap' }}
                >
                  <SkipForward size={12} /> Skip This Well &amp; Continue
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => void onRunCommand('native_reaction_stop')}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px', padding: '5px 11px', whiteSpace: 'nowrap', color: '#dc2626' }}
                >
                  <Square size={12} /> Stop Run
                </button>
              </div>
            </div>
          )}

          {/* Backup Confirmation & Log Toggle */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap', fontSize: '11.5px', color: 'var(--ink-3)' }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
              <ShieldCheck size={13} style={{ color: '#16a34a' }} />
              {nrJob.backupFilePath ? `Backup saved · ` : ''}
              {nrJob.hasReactionsBackup ? 'Workbook backup sheets intact · ' : ''}
              Excel updated atomically per dispense
            </span>
            <button
              type="button"
              className="btn"
              onClick={() => setShowLogs((v) => !v)}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '11.5px', padding: '3px 8px' }}
            >
              <Terminal size={12} />
              {showLogs ? 'Hide Log' : `Show Log (${nrJob.logTail.length})`}
            </button>
          </div>

          {showLogs && nrJob.logTail.length > 0 && (
            <pre
              style={{
                margin: 0,
                padding: '8px 10px',
                borderRadius: '6px',
                background: 'var(--bg-subtle, rgba(0,0,0,0.04))',
                border: '1px solid var(--line)',
                fontSize: '11px',
                lineHeight: 1.45,
                maxHeight: '180px',
                overflowY: 'auto',
                whiteSpace: 'pre-wrap',
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              }}
            >
              {nrJob.logTail.slice(-60).join('\n')}
            </pre>
          )}
        </div>
      )}

      {/* Main Native Reaction Setup Card */}
      <div
        style={{
          padding: '16px',
          borderRadius: '10px',
          border: '1px solid var(--line)',
          background: 'var(--panel)',
          display: 'flex',
          flexDirection: 'column',
          gap: '14px',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '10px', flexWrap: 'wrap' }}>
          <div>
            <div style={{ fontSize: '14.5px', fontWeight: 700, color: 'var(--ink)', display: 'flex', alignItems: 'center', gap: '7px' }}>
              <FlaskConical size={16} style={{ color: 'var(--accent)' }} />
              Native Reaction Runner
            </div>
            <div style={{ fontSize: '12px', color: 'var(--ink-3)', marginTop: '2px' }}>
              Runs directly on the active Zeus connection — zero USB handoff, live tracking, dual backups, and crash-safe Excel + checkpoint saves after every dispense.
            </div>
          </div>
        </div>

        {/* Step 1: Recipe Source Selector */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--ink-2)' }}>1. Reaction Source</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: '6px' }}>
            {(
              [
                ['studio', 'Current Studio Recipe', FlaskConical],
                ['existing', 'Robot PC Excel', FileSpreadsheet],
                ['robot_path', 'Custom Robot Path', FolderOpen],
                ['local_file', 'Upload .xlsx File', Upload],
              ] as const
            ).map(([key, label, Icon]) => {
              const active = sourceMode === key;
              return (
                <button
                  key={key}
                  type="button"
                  className={active ? 'btn primary' : 'btn'}
                  disabled={nrActive}
                  onClick={() => setSourceMode(key)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '6px',
                    fontSize: '12px',
                    padding: '7px 10px',
                    whiteSpace: 'nowrap',
                  }}
                >
                  <Icon size={13} />
                  {label}
                </button>
              );
            })}
          </div>

          {sourceMode === 'studio' && (
            <div style={{ fontSize: '12px', color: hasStudioRecipe ? 'var(--ink-2)' : '#b45309', padding: '8px 10px', borderRadius: '7px', border: '1px solid var(--line)', background: 'var(--bg-subtle, rgba(128,128,128,0.04))' }}>
              {hasStudioRecipe && run ? (
                <span>
                  Using active Studio recipe <strong>{state.name || 'Untitled Run'}</strong> (
                  {run.activeReactions ?? run.rows.filter((r) => !r.excluded).length} active vials
                  {run.excludedCount ? `, ${run.excludedCount} skipped` : ''} across {run.plates} plate
                  {run.plates === 1 ? '' : 's'}). Will export a fresh `.xlsx` to the Robot PC and update it live.
                </span>
              ) : (
                <span>No valid Studio recipe loaded yet. Configure a recipe in Recipe Setup, or pick an Existing Robot PC Excel file.</span>
              )}
            </div>
          )}

          {sourceMode === 'existing' && (
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              <select
                value={selectedExistingXlsx}
                onChange={(e) => setSelectedExistingXlsx(e.target.value)}
                disabled={nrActive}
                style={{ ...INPUT_STYLE, flex: 1, minWidth: '220px' }}
              >
                {availableRuns.length === 0 ? (
                  <option value="">No .xlsx workbooks found in Robot PC watched folders</option>
                ) : (
                  availableRuns.map((r) => (
                    <option key={r.relativePath} value={r.relativePath}>
                      {r.fileName} — {r.relativePath}
                    </option>
                  ))
                )}
              </select>
              <button
                type="button"
                className="btn"
                disabled={nrActive || inspectBusy || cmdBusy || !selectedExistingXlsx || simMode}
                onClick={() => void handleRunPreflightCheck()}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', whiteSpace: 'nowrap', fontSize: '12px', padding: '6px 11px' }}
              >
                <RefreshCw size={12} />
                {inspectBusy ? 'Checking…' : 'Pre-Flight Check'}
              </button>
            </div>
          )}

          {sourceMode === 'robot_path' && (
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              <input
                type="text"
                value={robotFullPath}
                onChange={(e) => setRobotFullPath(e.target.value)}
                disabled={nrActive}
                placeholder="C:\Users\Lab\Desktop\my_run.xlsx"
                style={{ ...INPUT_STYLE, flex: 1, minWidth: '220px' }}
              />
              <button
                type="button"
                className="btn"
                disabled={nrActive || inspectBusy || cmdBusy || !robotFullPath.trim() || simMode}
                onClick={() => void handleRunPreflightCheck()}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', whiteSpace: 'nowrap', fontSize: '12px', padding: '6px 11px' }}
              >
                <RefreshCw size={12} />
                {inspectBusy ? 'Checking…' : 'Pre-Flight Check'}
              </button>
            </div>
          )}

          {sourceMode === 'local_file' && (
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              <label
                className="btn"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  fontSize: '12px',
                  padding: '6px 11px',
                  cursor: nrActive ? 'not-allowed' : 'pointer',
                  whiteSpace: 'nowrap',
                }}
              >
                <Upload size={13} />
                {localPickedFile ? `${localPickedFile.name} (${localPickedFile.sizeKb} KB)` : 'Choose .xlsx File'}
                <input
                  type="file"
                  accept=".xlsx"
                  disabled={nrActive}
                  onChange={(e) => void handlePickLocalXlsx(e.target.files?.[0] || null)}
                  style={{ display: 'none' }}
                />
              </label>
              {localPickedFile && !simMode && (
                <button
                  type="button"
                  className="btn"
                  disabled={nrActive || inspectBusy || cmdBusy}
                  onClick={() => void handleRunPreflightCheck()}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', whiteSpace: 'nowrap', fontSize: '12px', padding: '6px 11px' }}
                >
                  <RefreshCw size={12} />
                  {inspectBusy ? 'Checking…' : 'Pre-Flight Check'}
                </button>
              )}
            </div>
          )}
        </div>

        {/* Step 2: Pre-Flight Readiness Audit */}
        {preflight && (
          <div
            style={{
              padding: '12px',
              borderRadius: '8px',
              border: '1px solid var(--line)',
              background: 'var(--bg-subtle, rgba(128,128,128,0.035))',
              display: 'flex',
              flexDirection: 'column',
              gap: '10px',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <div style={{ fontSize: '12.5px', fontWeight: 700, color: 'var(--ink)' }}>
                Pre-Flight Readiness Audit · {preflight.excelFileName}
              </div>
              <div style={{ fontSize: '12px', color: 'var(--ink-2)', fontVariantNumeric: 'tabular-nums' }}>
                <strong>{preflight.remainingEvents}</strong> remaining dispense{preflight.remainingEvents === 1 ? '' : 's'}
                {preflight.alreadyCompletedEvents > 0 ? ` (${preflight.alreadyCompletedEvents} already done)` : ''} ·{' '}
                {preflight.totalVials} vials · Plates: {preflight.plates.map((p) => `P${p}`).join(', ')}
              </div>
            </div>

            {/* Tip Counts Row */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '8px' }}>
              {(['50ul', '300ul', '1000ul'] as const).map((tt) => {
                const req = preflight.tipsRequired[tt] || 0;
                const avail = preflight.tipsAvailable[tt] || 0;
                const short = tipRacks.length > 0 && req > avail;
                return (
                  <div
                    key={tt}
                    style={{
                      padding: '7px 9px',
                      borderRadius: '6px',
                      border: short ? '1px solid rgba(220, 38, 38, 0.45)' : '1px solid var(--line)',
                      background: 'var(--panel)',
                      fontSize: '12px',
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    <div style={{ color: 'var(--ink-3)', fontSize: '11px' }}>{tt.replace('ul', ' µL')} tips</div>
                    <div style={{ fontWeight: 700, color: short ? '#dc2626' : 'var(--ink)', marginTop: '2px' }}>
                      Need {req} / {tipRacks.length > 0 ? `${avail} avail` : '—'}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Bottle Levels Summary */}
            {preflight.bottles.length > 0 && (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11.5px', fontVariantNumeric: 'tabular-nums' }}>
                  <thead>
                    <tr style={{ borderBottom: '1px solid var(--line)', color: 'var(--ink-3)', textAlign: 'left' }}>
                      <th style={{ padding: '4px 6px', fontWeight: 600 }}>Reagent</th>
                      <th style={{ padding: '4px 6px', fontWeight: 600 }}>Slot</th>
                      <th style={{ padding: '4px 6px', fontWeight: 600 }}>Required</th>
                      <th style={{ padding: '4px 6px', fontWeight: 600 }}>Prepared</th>
                      <th style={{ padding: '4px 6px', fontWeight: 600 }}>Height Z</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preflight.bottles.map((b) => (
                      <tr key={b.substance} style={{ borderBottom: '1px solid rgba(128,128,128,0.1)' }}>
                        <td style={{ padding: '4px 6px', fontWeight: 600, color: 'var(--ink)' }}>{b.substance}</td>
                        <td style={{ padding: '4px 6px', color: 'var(--ink-2)' }}>
                          {b.plateId !== null ? `plate${b.plateId}[${b.containerId}]` : 'Missing'}
                        </td>
                        <td style={{ padding: '4px 6px' }}>{(b.requiredUl / 1000).toFixed(2)} mL</td>
                        <td style={{ padding: '4px 6px', color: b.shortfallUl > 0 ? '#dc2626' : 'var(--ink-2)', fontWeight: b.shortfallUl > 0 ? 700 : 400 }}>
                          {(b.availableUl / 1000).toFixed(2)} mL
                        </td>
                        <td style={{ padding: '4px 6px', color: b.measured ? '#16a34a' : 'var(--ink-3)' }}>
                          {b.surfaceZ !== null ? `Z=${Math.round(b.surfaceZ)}` : 'Auto-est'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {preflight.warnings.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px', color: '#b45309' }}>
                {preflight.warnings.map((w, i) => (
                  <div key={i} style={{ display: 'flex', alignItems: 'flex-start', gap: '5px' }}>
                    <AlertTriangle size={12} style={{ flexShrink: 0, marginTop: '2px' }} />
                    <span>{w}</span>
                  </div>
                ))}
              </div>
            )}

            <div style={{ fontSize: '11.5px', color: 'var(--ink-3)', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <ShieldCheck size={13} style={{ color: '#16a34a', flexShrink: 0 }} />
              <span>
                Dual backup enabled: original sheets saved to <code>reactions_backup</code> + <code>stock_solutions_backup</code> and a timestamped pre-run file copy saved to <code>backups/</code>.
              </span>
            </div>
          </div>
        )}

        {/* Step 3: Strategy & Plate Format */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--ink-2)' }}>2. Dispense Order</div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px' }}>
              <button
                type="button"
                className={sequence === 'by_solvent' ? 'btn primary' : 'btn'}
                disabled={nrActive}
                onClick={() => setSequence('by_solvent')}
                style={{ fontSize: '12px', padding: '6px 8px', whiteSpace: 'nowrap' }}
              >
                By Substance
              </button>
              <button
                type="button"
                className={sequence === 'by_vial' ? 'btn primary' : 'btn'}
                disabled={nrActive}
                onClick={() => setSequence('by_vial')}
                style={{ fontSize: '12px', padding: '6px 8px', whiteSpace: 'nowrap' }}
              >
                Vial-by-Vial
              </button>
            </div>
            <div style={{ fontSize: '11px', color: 'var(--ink-3)' }}>
              {sequence === 'by_solvent'
                ? 'One reagent across plate (high → low vol), matching main.py.'
                : 'Completes every reagent in vial #0, then #1, #2…'}
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--ink-2)' }}>3. Tip &amp; Safety Options</div>
            <label style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '12px', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={prewetTips}
                disabled={nrActive}
                onChange={(e) => setPrewetTips(e.target.checked)}
              />
              Pre-wet each new tip before aspirating
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '12px', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={changeTipEveryDispense}
                disabled={nrActive}
                onChange={(e) => setChangeTipEveryDispense(e.target.checked)}
              />
              Fresh tip on every single dispense (zero carry-over)
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '12px', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={dropTipAtEnd}
                disabled={nrActive}
                onChange={(e) => setDropTipAtEnd(e.target.checked)}
              />
              Drop tip in waste bin when finished
            </label>
          </div>
        </div>

        {/* Custom Calibrated Plate Formats (only shown if presets exist or expanded) */}
        {presets.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--ink-2)' }}>
              Calibrated Plate Format per Slot (96-well / 24-vial / custom)
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '8px' }}>
              {[0, 1, 2].map((slot) => {
                const slotPresets = presetsForSlot(slot);
                return (
                  <label key={slot} style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px', color: 'var(--ink-3)' }}>
                    <span>plate{slot}</span>
                    <select
                      value={platePresetsMap[String(slot)] || 'default_54'}
                      disabled={nrActive}
                      onChange={(e) =>
                        setPlatePresetsMap((prev) => ({ ...prev, [String(slot)]: e.target.value }))
                      }
                      style={INPUT_STYLE}
                    >
                      <option value="default_54">Standard 54-vial (6×9)</option>
                      {slotPresets.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} ({p.rows}×{p.cols})
                        </option>
                      ))}
                    </select>
                  </label>
                );
              })}
            </div>
          </div>
        )}

        {/* Collapsible Advanced Settings (Reagent delays, barcodes, well filter, backups) */}
        <div style={{ borderTop: '1px solid var(--line)', paddingTop: '10px' }}>
          <button
            type="button"
            className="btn"
            onClick={() => setShowAdvanced((v) => !v)}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              fontSize: '12px',
              padding: '5px 10px',
            }}
          >
            <Sliders size={12} />
            Reagent Delays, Partial Plate &amp; Workbook Options
            {showAdvanced ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          </button>

          {showAdvanced && (
            <div style={{ marginTop: '10px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
              {/* Per-substance delay timers */}
              {preflight && preflight.substances.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--ink-2)' }}>
                    Wait After Reagent (minutes, By-Substance mode)
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: '8px' }}>
                    {preflight.substances.map((sub) => (
                      <label key={sub} style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px', color: 'var(--ink-3)' }}>
                        <span>{sub}</span>
                        <NumericInput
                          value={substanceDelaysMin[sub] ?? 0}
                          min={0}
                          max={240}
                          step={0.5}
                          disabled={nrActive}
                          onChange={(val) =>
                            setSubstanceDelaysMin((prev) => ({ ...prev, [sub]: Math.max(0, val) }))
                          }
                          style={INPUT_STYLE}
                        />
                      </label>
                    ))}
                  </div>
                </div>
              )}

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '10px' }}>
                <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px', color: 'var(--ink-3)' }}>
                  <span>Plate Barcodes (comma-separated)</span>
                  <input
                    type="text"
                    value={plateBarcodesText}
                    disabled={nrActive}
                    onChange={(e) => setPlateBarcodesText(e.target.value)}
                    placeholder="1,2,3"
                    style={INPUT_STYLE}
                  />
                </label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px', color: 'var(--ink-3)' }}>
                  <span>Reaction Temperature (°C)</span>
                  <NumericInput
                    value={temperatureC}
                    min={-20}
                    max={150}
                    step={1}
                    disabled={nrActive}
                    onChange={setTemperatureC}
                    style={INPUT_STYLE}
                  />
                </label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px', color: 'var(--ink-3)' }}>
                  <span>Partial Well Filter (optional, e.g. 0-17)</span>
                  <input
                    type="text"
                    value={wellFilterText}
                    disabled={nrActive}
                    onChange={(e) => setWellFilterText(e.target.value)}
                    placeholder="All wells"
                    style={INPUT_STYLE}
                  />
                </label>
              </div>

              {(sourceMode === 'studio' || sourceMode === 'local_file') && (
                <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px', color: 'var(--ink-3)' }}>
                  <span>Robot PC Save Folder (optional — defaults to watched runs folder)</span>
                  <input
                    type="text"
                    value={customSaveDir}
                    disabled={nrActive}
                    onChange={(e) => setCustomSaveDir(e.target.value)}
                    placeholder={hw?.defaultSaveFolder || 'Default Robowski Studio runs folder'}
                    style={INPUT_STYLE}
                  />
                </label>
              )}

              <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', fontSize: '12px' }}>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={createBackupSheets}
                    disabled={nrActive}
                    onChange={(e) => setCreateBackupSheets(e.target.checked)}
                  />
                  Keep in-workbook backup sheets
                </label>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={createBackupFile}
                    disabled={nrActive}
                    onChange={(e) => setCreateBackupFile(e.target.checked)}
                  />
                  Save pre-run copy in <code>backups/</code>
                </label>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer', color: rerunCompleted ? '#b45309' : 'var(--ink-2)' }}>
                  <input
                    type="checkbox"
                    checked={rerunCompleted}
                    disabled={nrActive}
                    onChange={(e) => setRerunCompleted(e.target.checked)}
                  />
                  Re-run already completed dispenses
                </label>
              </div>
            </div>
          )}
        </div>

        {/* Primary Action Row */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap', paddingTop: '4px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn primary"
              disabled={
                nrActive ||
                cmdBusy ||
                (!simMode && !isHomed) ||
                (!simMode && sourceMode === 'studio' && !hasStudioRecipe)
              }
              onClick={() => void handleStartNativeReaction()}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                padding: '8px 14px',
                fontSize: '13px',
                whiteSpace: 'nowrap',
              }}
            >
              <Play size={14} />
              {preflight && preflight.alreadyCompletedEvents > 0 && !rerunCompleted
                ? `Resume Remaining ${preflight.remainingEvents} Dispenses`
                : simMode
                ? 'Run Native Reaction in Simulator'
                : 'Start Native Reaction'}
            </button>

            {!simMode && onDryRunInSimulator && (
              <button
                type="button"
                className="btn"
                disabled={nrActive}
                onClick={() =>
                  onDryRunInSimulator({
                    sequence,
                    prewetTips,
                    changeTipEveryDispense,
                    dropTipAtEnd,
                    selectedWells: parsedSelectedWells,
                  })
                }
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '8px 12px',
                  fontSize: '12.5px',
                  whiteSpace: 'nowrap',
                }}
              >
                Dry-Run in Simulator
              </button>
            )}
          </div>

          {!simMode && !isHomed && (
            <div style={{ fontSize: '11.5px', color: 'var(--ink-3)' }}>
              {isConnected
                ? 'Click Connect & Home in the status bar above before starting.'
                : 'Connect the Robot PC helper and click Connect & Home to start.'}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
