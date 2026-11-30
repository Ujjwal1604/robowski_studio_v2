import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardCopy,
  Clock,
  Droplets,
  FileSpreadsheet,
  FlaskConical,
  FolderOpen,
  Play,
  Sliders,
  Square,
  Terminal,
  Upload,
  Waves,
} from 'lucide-react';
import type { RunResult, RunState } from '../../types';
import {
  DILUTER_SOLVENTS,
  SOLVENT_DENSITIES,
  calculateDiluterPlan,
  surfaceHeight,
  workbookBytes,
  type DiluterPlanInput,
} from '../../engine';
import type {
  RobotHardwareState,
  RobotScriptRunState,
} from '../../engine/predictor/backendClient';

type ScriptTab = 'reaction' | 'diluter' | 'spectrum';

interface DilutionSheetRow {
  substance: 'reaction_crude' | 'diluting_solvent_0' | 'diluting_solvent_1';
  breadboard_plate_id: number;
  container_id: number;
  solvent: string;
  density: number;
  volume: number;
  liquid_surface_height: number;
  pipetting_mode: 'empty';
}

interface ScriptRunnerPanelProps {
  /** Lock panel to one workflow tab so RobotView can place each runner cleanly inside its own tab. */
  mode?: ScriptTab | 'all';
  state: RunState;
  run: RunResult | null;
  hw?: RobotHardwareState;
  availableRuns: Array<{ fileName: string; relativePath: string; updatedIso: string }>;
  activeRunRelPath?: string;
  diluterInput: DiluterPlanInput;
  onChangeDiluterInput?: React.Dispatch<React.SetStateAction<DiluterPlanInput>>;
  cmdBusy: boolean;
  simMode: boolean;
  onRunCommand: (command: string, params?: Record<string, any>) => Promise<void>;
  onToast: (msg: string) => void;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function sanitizeXlsxFilename(rawName: string): string {
  const base = (rawName || 'robowski_run')
    .trim()
    .replace(/\.xlsx$/i, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  return `${base || 'robowski_run'}.xlsx`;
}

const DEFAULT_EVENT_IDS: Record<string, number> = {
  A_start_alpha: 0,
  A_end_alpha: 53,
  A_start_beta: 0,
  A_end_beta: 53,
  A_start_gamma: 0,
  A_end_gamma: 53,
  B_start_alpha: 0,
  B_end_alpha: 53,
  B_start_beta: 0,
  B_end_beta: 53,
  B_start_gamma: 0,
  B_end_gamma: 53,
};

const SAVE_DIR_STORAGE_KEY = 'robowski.scriptRunner.saveDir.v1';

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

function matchesScriptMode(mode: ScriptTab | 'all', script?: string): boolean {
  if (mode === 'all' || !script) return true;
  if (mode === 'reaction') return script === 'main_auto_liquid_height' || script === 'main';
  if (mode === 'diluter') return script === 'diluter';
  if (mode === 'spectrum') return script === 'measure_spectrum';
  return true;
}

export const ScriptRunnerPanel: React.FC<ScriptRunnerPanelProps> = ({
  mode = 'all',
  state,
  run,
  hw,
  availableRuns,
  activeRunRelPath,
  diluterInput,
  onChangeDiluterInput,
  cmdBusy,
  simMode,
  onRunCommand,
  onToast,
}) => {
  const [internalTab, setInternalTab] = useState<ScriptTab>('reaction');
  const tab: ScriptTab = mode === 'all' ? internalTab : mode;
  const [localSimRun, setLocalSimRun] = useState<RobotScriptRunState | null>(null);

  // Shared Excel source:
  // 'upload'     -> Current App Recipe (exports current plan & saves to Robot PC)
  // 'local_file' -> Browse any .xlsx file from this computer & run it
  // 'existing'   -> Pick from Robot PC discovered list
  // 'robot_path' -> Paste any .xlsx path anywhere on the Robot PC
  const hasCurrentRecipe = Boolean(run && run.blockingIssues === 0);
  const [excelSource, setExcelSource] = useState<'upload' | 'local_file' | 'existing' | 'robot_path'>(
    hasCurrentRecipe ? 'upload' : 'existing'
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

  const handlePickLocalXlsx = async (file: File | null) => {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.xlsx')) {
      onToast('Please pick a valid .xlsx Excel workbook.');
      return;
    }
    if (file.size > 6 * 1024 * 1024) {
      onToast('Excel file is larger than the 6 MB upload limit.');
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

  // Reaction script fields (main_auto_liquid_height.py / main.py)
  const [reactionScript, setReactionScript] = useState<'main_auto_liquid_height' | 'main'>(
    'main_auto_liquid_height'
  );
  const defaultBarcodes = useMemo(() => {
    const count = Math.max(1, Math.min(6, run?.plates || 1));
    return Array.from({ length: count }, (_, i) => String(i + 1)).join(',');
  }, [run?.plates]);
  const defaultDilBarcodes = useMemo(() => {
    const count = Math.max(1, Math.min(6, run?.plates || 1));
    return Array.from({ length: count }, () => '0').join(',');
  }, [run?.plates]);
  const [plateBarcodes, setPlateBarcodes] = useState<string>(defaultBarcodes);
  const [plateDilution, setPlateDilution] = useState<string>(defaultDilBarcodes);
  const [reactionTemp, setReactionTemp] = useState<number>(
    state.temperatureC !== undefined && state.temperatureC !== '' && Number.isFinite(Number(state.temperatureC))
      ? Number(state.temperatureC)
      : 26
  );
  const hasMeasuredZ = Object.keys(state.measuredSurfaceZ || {}).length > 0;
  const [initialLevelSource, setInitialLevelSource] = useState<'volume' | 'liquid_surface_height'>(
    hasMeasuredZ ? 'liquid_surface_height' : 'volume'
  );
  const [abortOnVolWarn, setAbortOnVolWarn] = useState<boolean>(false);
  const [continuePrevious, setContinuePrevious] = useState<boolean>(false);
  const [rerunCompleted, setRerunCompleted] = useState<boolean>(false);
  const [checkLiquidHeight, setCheckLiquidHeight] = useState<boolean>(false);
  const [pipettingMethod, setPipettingMethod] = useState<'by_solvent' | 'by_vial'>('by_solvent');
  const [enableTimeDelay, setEnableTimeDelay] = useState<boolean>(false);
  const [substanceDelays, setSubstanceDelays] = useState<Record<string, number>>({});

  const substanceKeys = useMemo(() => {
    if (!run) return [];
    const keys = Object.keys(run.stocks || {});
    return ['solvent', ...keys];
  }, [run]);

  // Unified Diluter state (planner + diluter.py runner share ONE set of inputs)
  const [localDiluterInput, setLocalDiluterInput] = useState<DiluterPlanInput>(diluterInput);
  const activeDiluter = onChangeDiluterInput ? diluterInput : localDiluterInput;
  const updateDiluter = (updater: (prev: DiluterPlanInput) => DiluterPlanInput) => {
    if (onChangeDiluterInput) {
      onChangeDiluterInput(updater);
    } else {
      setLocalDiluterInput(updater);
    }
  };

  const diluterPlan = useMemo(() => calculateDiluterPlan(activeDiluter), [activeDiluter]);

  const [dilSourceBarcode, setDilSourceBarcode] = useState<string>('1');
  const [dilDest0, setDilDest0] = useState<string>('2');
  const [dilDest1, setDilDest1] = useState<string>('0');
  const [jar0FillMl, setJar0FillMl] = useState<number>(80);
  const [jar1FillMl, setJar1FillMl] = useState<number>(80);
  const [autoSyncDilutionSheet, setAutoSyncDilutionSheet] = useState<boolean>(true);
  const [showDilSheetPreview, setShowDilSheetPreview] = useState<boolean>(false);
  const [showDilStepDetails, setShowDilStepDetails] = useState<boolean>(false);
  const [dilCheckHeight, setDilCheckHeight] = useState<boolean>(false);
  const [showDilEventIds, setShowDilEventIds] = useState<boolean>(false);
  const [dilEventIds, setDilEventIds] = useState<Record<string, number>>(DEFAULT_EVENT_IDS);

  // Build exact 3-row `stock_solutions_dilution` payload matching planner.py / diluter.py
  const dilutionSheetRows = useMemo<DilutionSheetRow[]>(() => {
    const rxnSolvent = run?.reactionSolvent || state.reactionSolvent || activeDiluter.solvent0 || 'ethanol';
    const crudeUl = Math.max(1, Math.round(activeDiluter.crudeVolumeUl || 500));
    const j0Ml = Math.max(10, Math.min(100, Number(jar0FillMl) || 80));
    const j1Ml = Math.max(10, Math.min(100, Number(jar1FillMl) || 80));
    const s0 = activeDiluter.solvent0 || 'ethanol';
    const s1 = activeDiluter.enableSecondStage ? activeDiluter.solvent1 || s0 : s0;
    const j1Plate = activeDiluter.enableSecondStage
      ? activeDiluter.solvent1JarPlate
      : activeDiluter.solvent1JarPlate;
    const j1Pos = activeDiluter.enableSecondStage
      ? activeDiluter.solvent1JarPos
      : activeDiluter.solvent1JarPos;

    return [
      {
        substance: 'reaction_crude',
        breadboard_plate_id: 0,
        container_id: 0,
        solvent: rxnSolvent,
        density: SOLVENT_DENSITIES[rxnSolvent] || 1,
        volume: crudeUl,
        liquid_surface_height: surfaceHeight('vial', crudeUl),
        pipetting_mode: 'empty',
      },
      {
        substance: 'diluting_solvent_0',
        breadboard_plate_id: activeDiluter.solvent0JarPlate,
        container_id: activeDiluter.solvent0JarPos,
        solvent: s0,
        density: SOLVENT_DENSITIES[s0] || 1,
        volume: Math.round(j0Ml * 1000),
        liquid_surface_height: surfaceHeight('jar', j0Ml * 1000),
        pipetting_mode: 'empty',
      },
      {
        substance: 'diluting_solvent_1',
        breadboard_plate_id: j1Plate,
        container_id: j1Pos,
        solvent: s1,
        density: SOLVENT_DENSITIES[s1] || 1,
        volume: Math.round(j1Ml * 1000),
        liquid_surface_height: surfaceHeight('jar', j1Ml * 1000),
        pipetting_mode: 'empty',
      },
    ];
  }, [activeDiluter, jar0FillMl, jar1FillMl, run?.reactionSolvent, state.reactionSolvent]);

  const diluterWarnings = useMemo(() => {
    const list = [...diluterPlan.warnings];
    if (jar0FillMl < diluterPlan.solvent0WithDeadMl) {
      list.push(
        `Stage 1 jar fill (${jar0FillMl} mL) is below the ${diluterPlan.solvent0WithDeadMl} mL needed (including 7.4 mL dead volume).`
      );
    }
    if (activeDiluter.enableSecondStage) {
      if (jar1FillMl < diluterPlan.solvent1WithDeadMl && diluterPlan.solvent1TotalMl > 0) {
        list.push(
          `Stage 2 jar fill (${jar1FillMl} mL) is below the ${diluterPlan.solvent1WithDeadMl} mL needed (including 7.4 mL dead volume).`
        );
      }
      if (
        activeDiluter.solvent0JarPlate === activeDiluter.solvent1JarPlate &&
        activeDiluter.solvent0JarPos === activeDiluter.solvent1JarPos &&
        activeDiluter.solvent0 !== activeDiluter.solvent1
      ) {
        list.push(
          `Stage 1 (${activeDiluter.solvent0}) and Stage 2 (${activeDiluter.solvent1}) point to the same jar slot (plate${activeDiluter.solvent0JarPlate} pos ${activeDiluter.solvent0JarPos}). Move Stage 2 to another jar slot.`
        );
      }
    }
    return list;
  }, [activeDiluter, diluterPlan, jar0FillMl, jar1FillMl]);

  const diluterPythonSnippet = useMemo(() => {
    const lines = [
      `# zeus-pipetter/diluter.py (${activeDiluter.vialCount} vials, ${activeDiluter.crudeVolumeUl} µL crude in Plate A)`,
      diluterPlan.pythonVolumesLine,
      `solvent0 = '${activeDiluter.solvent0}'  # plate${activeDiluter.solvent0JarPlate}, pos ${activeDiluter.solvent0JarPos} (fill ${jar0FillMl} mL, Z=${surfaceHeight('jar', jar0FillMl * 1000)})`,
    ];
    if (activeDiluter.enableSecondStage) {
      lines.push(
        `solvent1 = '${activeDiluter.solvent1}'  # plate${activeDiluter.solvent1JarPlate}, pos ${activeDiluter.solvent1JarPos} (fill ${jar1FillMl} mL, Z=${surfaceHeight('jar', jar1FillMl * 1000)})`
      );
    }
    lines.push(
      `# Plate B = ${diluterPlan.totalFactorB}x diluted (${diluterPlan.plateBFinalUl} µL/vial)` +
        (activeDiluter.enableSecondStage
          ? ` | Plate C = ${diluterPlan.totalFactorC}x diluted (${diluterPlan.plateCFinalUl} µL/vial)`
          : '')
    );
    return lines.join('\n');
  }, [activeDiluter, diluterPlan, jar0FillMl, jar1FillMl]);

  // Measure spectrum fields (measure_spectrum.py)
  const [specMatchUuid, setSpecMatchUuid] = useState<boolean>(true);
  const [specPlateBarcode, setSpecPlateBarcode] = useState<string>('1');
  const [specWashPedestal, setSpecWashPedestal] = useState<boolean>(true);
  const [specStartId, setSpecStartId] = useState<number>(0);
  const [specEndId, setSpecEndId] = useState<number>(53);
  const [specOnlyIds, setSpecOnlyIds] = useState<string>('');
  const [specBlankConfirmed, setSpecBlankConfirmed] = useState<boolean>(false);

  const logEndRef = useRef<HTMLDivElement | null>(null);
  const rawScriptRun = simMode ? localSimRun : hw?.scriptRun || null;
  const scriptRun = rawScriptRun && matchesScriptMode(mode, rawScriptRun.script) ? rawScriptRun : null;
  const isScriptActive = Boolean(rawScriptRun?.active);

  useEffect(() => {
    if (logEndRef.current) {
      logEndRef.current.scrollTop = logEndRef.current.scrollHeight;
    }
  }, [scriptRun?.logTail?.length]);

  const buildExcelParams = (needsExcel: boolean): Record<string, any> | null => {
    if (!needsExcel) {
      return { excel_source: 'none' };
    }
    const saveDirTrimmed = customSaveDir.trim();
    if (excelSource === 'upload') {
      if (!run) {
        onToast('No reaction plan is loaded in the app yet. Browse a local .xlsx, paste a Robot PC path, or build a plan first.');
        return null;
      }
      if (run.blockingIssues > 0) {
        onToast(`Fix ${run.blockingIssues} blocking validation issue(s) in your plan before running it on the robot.`);
        return null;
      }
      const bytes = workbookBytes(
        {
          state,
          name: state.name,
          diluter: activeDiluter,
          diluterJar0Ml: jar0FillMl,
          diluterJar1Ml: jar1FillMl,
        },
        run
      );
      const filename = sanitizeXlsxFilename(run.runName || state.name || 'robowski_run');
      return {
        excel_source: 'upload',
        excel_filename: filename,
        excel_base64: uint8ToBase64(bytes),
        ...(saveDirTrimmed ? { save_dir: saveDirTrimmed } : {}),
      };
    }
    if (excelSource === 'local_file') {
      if (!localPickedFile) {
        onToast('Choose an .xlsx file from your computer first.');
        return null;
      }
      return {
        excel_source: 'upload',
        excel_filename: localPickedFile.name,
        excel_base64: localPickedFile.base64,
        ...(saveDirTrimmed ? { save_dir: saveDirTrimmed } : {}),
      };
    }
    if (excelSource === 'robot_path') {
      const cleaned = robotFullPath.trim().replace(/^["']|["']$/g, '');
      if (!cleaned || !cleaned.toLowerCase().endsWith('.xlsx')) {
        onToast('Paste the full path to an .xlsx file on the Robot PC (e.g. C:\\Users\\Roboski2\\Desktop\\run1.xlsx).');
        return null;
      }
      return {
        excel_source: 'robot_path',
        excel_full_path: cleaned,
      };
    }
    if (!selectedExistingXlsx) {
      onToast('Select an Excel (.xlsx) file from the list, or switch to "Any Path on Robot PC" / "Browse .xlsx".');
      return null;
    }
    return {
      excel_source: 'existing',
      excel_rel_path: selectedExistingXlsx,
    };
  };

  const launchScript = async (
    script: 'main_auto_liquid_height' | 'main' | 'diluter' | 'measure_spectrum',
    params: Record<string, any>
  ) => {
    if (simMode) {
      const displayParams = { ...params };
      if (displayParams.excel_base64) {
        displayParams.excel_base64 = `<${String(displayParams.excel_base64).length} base64 chars>`;
      }
      const nowIso = new Date().toISOString();
      setLocalSimRun({
        active: false,
        state: 'completed',
        script,
        scriptFile: `${script}.py`,
        excelFileName:
          params.excel_filename ||
          (params.excel_rel_path ? String(params.excel_rel_path).split('/').pop() : '') ||
          (params.excel_full_path ? String(params.excel_full_path).split(/[\\/]/).pop() : ''),
        pid: null,
        startedAt: nowIso,
        finishedAt: nowIso,
        exitCode: 0,
        message: `Simulation preview only — exit Simulation Mode to launch ${script}.py on the real Robot PC.`,
        logTail: [
          `[SIMULATION PREVIEW] Would release helper USB/CAN ports and launch unmodified ${script}.py`,
          ...(params.update_dilution_sheet
            ? [`[SIMULATION PREVIEW] Would write stock_solutions_dilution sheet (${dilutionSheetRows.length} rows) into the workbook first`]
            : []),
          `[SIMULATION PREVIEW] Auto-answered PySimpleGUI payload:`,
          JSON.stringify(displayParams, null, 2),
        ],
      });
      onToast(`Simulated ${script}.py launch (Simulation Mode is ON — no hardware touched).`);
      return;
    }

    await onRunCommand('run_robowski_script', { script, ...params });
  };

  const handleRunReaction = async () => {
    const excelParams = buildExcelParams(true);
    if (!excelParams) return;
    const base: Record<string, any> = {
      ...excelParams,
      plate_barcodes: plateBarcodes.trim() || '1',
      plate_dilution: plateDilution.trim() || '0',
      reaction_temperature: Number(reactionTemp) || 26,
      continue_previous: continuePrevious,
      rerun_completed: rerunCompleted,
    };
    if (reactionScript === 'main_auto_liquid_height') {
      base.initial_level_source = initialLevelSource;
      base.abort_on_volume_warning = abortOnVolWarn;
    } else {
      base.check_liquid_height = checkLiquidHeight;
      base.pipetting_method = pipettingMethod;
      base.enable_time_delay = enableTimeDelay;
      base.substance_delays = enableTimeDelay ? substanceDelays : {};
    }
    await launchScript(reactionScript, base);
  };

  const handleRunDiluter = async () => {
    const excelParams = buildExcelParams(true);
    if (!excelParams) return;
    const volumes = [
      Math.max(0, Math.round(activeDiluter.volSolventToA || 0)),
      Math.max(0, Math.round(activeDiluter.volAToB || 0)),
      Math.max(0, Math.round(activeDiluter.volSolventToB || 0)),
      activeDiluter.enableSecondStage ? Math.max(0, Math.round(activeDiluter.volSolventToBExtra || 0)) : 0,
      activeDiluter.enableSecondStage ? Math.max(0, Math.round(activeDiluter.volBToC || 0)) : 0,
      activeDiluter.enableSecondStage ? Math.max(0, Math.round(activeDiluter.volSolventToC || 0)) : 0,
    ];
    const dest1 = activeDiluter.enableSecondStage ? Math.max(1, Number.parseInt(dilDest1, 10) || 3) : 0;
    const clampedEnd = Math.max(0, Math.min(53, (activeDiluter.vialCount || 54) - 1));
    const effectiveEventIds = {
      ...dilEventIds,
      ...(showDilEventIds
        ? {}
        : {
            A_end_alpha: clampedEnd,
            A_end_beta: clampedEnd,
            A_end_gamma: clampedEnd,
            B_end_alpha: clampedEnd,
            B_end_beta: clampedEnd,
            B_end_gamma: clampedEnd,
          }),
    };
    await launchScript('diluter', {
      ...excelParams,
      crude_volume_ul: Math.max(1, Math.round(Number(activeDiluter.crudeVolumeUl) || 500)),
      source_plate_barcode: Number.parseInt(dilSourceBarcode, 10) || 1,
      dest_barcode_0: Number.parseInt(dilDest0, 10) || 2,
      dest_barcode_1: dest1,
      dilution_volumes: volumes,
      event_ids: effectiveEventIds,
      check_liquid_height: dilCheckHeight,
      update_dilution_sheet: autoSyncDilutionSheet,
      dilution_sheet_rows: dilutionSheetRows,
    });
  };

  const handleRunSpectrum = async () => {
    if (!specBlankConfirmed) {
      onToast('Confirm that NanoDrop 2000c software is open on screen and blanking is done first.');
      return;
    }
    const excelParams = buildExcelParams(specMatchUuid);
    if (!excelParams) return;
    await launchScript('measure_spectrum', {
      ...excelParams,
      match_uuid: specMatchUuid,
      plate_barcode: Number.parseInt(specPlateBarcode, 10) || 1,
      wash_pedestal: specWashPedestal,
      blanking_confirmed: true,
      start_id: Math.max(0, Math.round(Number(specStartId) || 0)),
      end_id: Math.max(0, Math.round(Number(specEndId) || 53)),
      only_do_ids: specOnlyIds.trim(),
    });
  };

  const handleStopScript = async () => {
    if (simMode) {
      setLocalSimRun((prev) => (prev ? { ...prev, active: false, state: 'stopped' } : null));
      return;
    }
    await onRunCommand('stop_robowski_script', {});
  };

  const copySnippet = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onToast(`Copied ${label}.`);
    } catch {
      onToast('Could not copy automatically.');
    }
  };

  const disabledLaunch = cmdBusy || isScriptActive || (!simMode && Boolean(hw?.busy));

  const renderExcelPicker = (disabled?: boolean) => (
    <div
      style={{
        padding: '12px',
        borderRadius: '8px',
        background: 'var(--soft)',
        border: '1px solid var(--line)',
        marginBottom: '14px',
        opacity: disabled ? 0.55 : 1,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          flexWrap: 'wrap',
          marginBottom: '8px',
        }}
      >
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12.5px', fontWeight: 700 }}>
          <FileSpreadsheet size={14} style={{ color: 'var(--acc)' }} />
          <span>Run Excel File (.xlsx)</span>
        </div>
        <div style={{ display: 'inline-flex', gap: '5px', flexWrap: 'wrap' }}>
          <button
            type="button"
            className={`btn sm${excelSource === 'upload' ? ' pri' : ''}`}
            disabled={disabled || !hasCurrentRecipe}
            onClick={() => setExcelSource('upload')}
            title={hasCurrentRecipe ? 'Auto-export & run the recipe currently built in Robowski Studio' : 'Build a valid recipe first'}
          >
            Current App Recipe
          </button>
          <button
            type="button"
            className={`btn sm${excelSource === 'local_file' ? ' pri' : ''}`}
            disabled={disabled}
            onClick={() => setExcelSource('local_file')}
            style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
          >
            <Upload size={12} />
            <span>Browse .xlsx</span>
          </button>
          <button
            type="button"
            className={`btn sm${excelSource === 'existing' ? ' pri' : ''}`}
            disabled={disabled}
            onClick={() => setExcelSource('existing')}
          >
            Robot PC List
          </button>
          <button
            type="button"
            className={`btn sm${excelSource === 'robot_path' ? ' pri' : ''}`}
            disabled={disabled}
            onClick={() => setExcelSource('robot_path')}
            style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
          >
            <FolderOpen size={12} />
            <span>Any Robot Path</span>
          </button>
        </div>
      </div>

      {excelSource === 'upload' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <div style={{ fontSize: '12px', color: 'var(--mut)' }}>
            {hasCurrentRecipe && run ? (
              <>
                Exports{' '}
                <strong className="mono" style={{ color: 'var(--ink)' }}>
                  {sanitizeXlsxFilename(run.runName || state.name || 'robowski_run')}
                </strong>{' '}
                ({run.reactions} vials, {run.plates} plate{run.plates === 1 ? '' : 's'}) and saves it on the Robot PC before launching.
              </>
            ) : (
              'Build a reaction recipe with zero blocking errors, or switch to another Excel source above.'
            )}
          </div>
          <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
            <span style={{ fontWeight: 600 }}>
              Save folder on Robot PC{' '}
              <span style={{ fontWeight: 400, color: 'var(--mut)' }}>
                (blank = default{hw?.defaultSaveFolder ? `: ${hw.defaultSaveFolder}` : ''})
              </span>
            </span>
            <input
              type="text"
              value={customSaveDir}
              disabled={disabled}
              onChange={(e) => setCustomSaveDir(e.target.value)}
              placeholder="e.g. C:\Users\Roboski2\Desktop\MyRuns or subfolder name like 2026_amidation"
              className="mono"
              style={INPUT_STYLE}
            />
          </label>
        </div>
      )}

      {excelSource === 'local_file' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <input
              type="file"
              accept=".xlsx"
              disabled={disabled}
              onChange={(e) => {
                void handlePickLocalXlsx(e.target.files?.[0] || null);
              }}
              style={{ fontSize: '12px' }}
            />
            {localPickedFile && (
              <span className="mono" style={{ fontSize: '12px', color: 'var(--ok)', fontWeight: 600 }}>
                Ready: {localPickedFile.name} ({localPickedFile.sizeKb} KB)
              </span>
            )}
          </div>
          <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
            <span style={{ fontWeight: 600 }}>
              Save folder on Robot PC <span style={{ fontWeight: 400, color: 'var(--mut)' }}>(optional)</span>
            </span>
            <input
              type="text"
              value={customSaveDir}
              disabled={disabled}
              onChange={(e) => setCustomSaveDir(e.target.value)}
              placeholder="e.g. C:\Users\Roboski2\Desktop\MyRuns or subfolder name"
              className="mono"
              style={INPUT_STYLE}
            />
          </label>
        </div>
      )}

      {excelSource === 'existing' && (
        <select
          value={selectedExistingXlsx}
          disabled={disabled}
          onChange={(e) => setSelectedExistingXlsx(e.target.value)}
          style={INPUT_STYLE}
        >
          {availableRuns.length === 0 ? (
            <option value="">No .xlsx files found in watched folders — use &quot;Any Robot Path&quot; or &quot;Browse .xlsx&quot;</option>
          ) : (
            availableRuns.map((r) => (
              <option key={r.relativePath} value={r.relativePath}>
                {r.relativePath}
              </option>
            ))
          )}
        </select>
      )}

      {excelSource === 'robot_path' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
          <input
            type="text"
            value={robotFullPath}
            disabled={disabled}
            onChange={(e) => setRobotFullPath(e.target.value)}
            placeholder="Paste any .xlsx path on the Robot PC, e.g. C:\Users\Roboski2\Desktop\experiment_01.xlsx"
            className="mono"
            style={INPUT_STYLE}
          />
          <div style={{ fontSize: '11.5px', color: 'var(--mut)' }}>
            Tip: Shift + right-click any .xlsx on the Robot PC → <strong>Copy as path</strong> and paste here (runs in place without copying).
          </div>
        </div>
      )}
    </div>
  );

  const sectionHeader = (() => {
    if (tab === 'reaction') {
      return {
        icon: <FlaskConical size={17} style={{ color: 'var(--acc)' }} />,
        title: 'Run Reaction Script',
        subtitle:
          'Executes your untouched zeus-pipetter reaction script directly on the Robot PC (helper USB/CAN ports are released automatically).',
      };
    }
    if (tab === 'diluter') {
      return {
        icon: <Droplets size={17} style={{ color: 'var(--acc)' }} />,
        title: 'Post-Reaction Dilution & diluter.py',
        subtitle:
          'Configure dilution volumes and jar deck locations once — automatically updates the stock_solutions_dilution sheet in your workbook and launches diluter.py.',
      };
    }
    return {
      icon: <Waves size={17} style={{ color: 'var(--acc)' }} />,
      title: 'Automated UV-Vis Scan (measure_spectrum.py)',
      subtitle:
        'Runs your unmodified measure_spectrum.py across the selected wells and matches output XML spectra to reaction UUIDs.',
    };
  })();

  return (
    <div className="card" style={{ borderColor: scriptRun?.active ? 'var(--ok)' : undefined }}>
      {/* Header */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          gap: '12px',
          flexWrap: 'wrap',
          marginBottom: '14px',
        }}
      >
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            {sectionHeader.icon}
            <h3 style={{ margin: 0, fontSize: '15.5px', fontWeight: 700 }}>{sectionHeader.title}</h3>
            <span className="mono" style={{ fontSize: '11.5px', color: 'var(--mut)' }}>
              · 1-to-1 zeus-pipetter runner
            </span>
          </div>
          <p style={{ margin: '4px 0 0 0', fontSize: '12.5px', color: 'var(--mut)', lineHeight: 1.45 }}>
            {sectionHeader.subtitle}
          </p>
        </div>

        {/* Show inner switcher only in standalone 'all' mode */}
        {mode === 'all' && (
          <div style={{ display: 'inline-flex', gap: '6px', flexWrap: 'wrap' }}>
            <button
              type="button"
              className={`btn sm${tab === 'reaction' ? ' pri' : ''}`}
              onClick={() => setInternalTab('reaction')}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}
            >
              <FlaskConical size={13} />
              <span>Reaction</span>
            </button>
            <button
              type="button"
              className={`btn sm${tab === 'diluter' ? ' pri' : ''}`}
              onClick={() => setInternalTab('diluter')}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}
            >
              <Sliders size={13} />
              <span>Diluter</span>
            </button>
            <button
              type="button"
              className={`btn sm${tab === 'spectrum' ? ' pri' : ''}`}
              onClick={() => setInternalTab('spectrum')}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}
            >
              <Waves size={13} />
              <span>Spectrum</span>
            </button>
          </div>
        )}
      </div>

      {/* TAB 1: REACTION (main_auto_liquid_height.py / main.py) */}
      {tab === 'reaction' && (
        <div>
          <div
            style={{
              display: 'flex',
              gap: '8px',
              alignItems: 'center',
              flexWrap: 'wrap',
              marginBottom: '12px',
            }}
          >
            <span style={{ fontSize: '12.5px', fontWeight: 600, color: 'var(--mut)' }}>Script:</span>
            <button
              type="button"
              className={`btn sm${reactionScript === 'main_auto_liquid_height' ? ' pri' : ''}`}
              onClick={() => setReactionScript('main_auto_liquid_height')}
            >
              main_auto_liquid_height.py (Auto Height)
            </button>
            <button
              type="button"
              className={`btn sm${reactionScript === 'main' ? ' pri' : ''}`}
              onClick={() => setReactionScript('main')}
            >
              main.py (Classic + Delays)
            </button>
          </div>

          {renderExcelPicker(false)}

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))',
              gap: '10px',
              marginBottom: '12px',
            }}
          >
            <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
              <span style={{ fontWeight: 600 }}>Plate barcode(s)</span>
              <input
                type="text"
                value={plateBarcodes}
                onChange={(e) => setPlateBarcodes(e.target.value)}
                placeholder="e.g. 1 or 1,2,3"
                className="mono"
                style={INPUT_STYLE}
              />
            </label>

            <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
              <span style={{ fontWeight: 600 }}>Dilution plate barcode(s)</span>
              <input
                type="text"
                value={plateDilution}
                onChange={(e) => setPlateDilution(e.target.value)}
                placeholder="e.g. 0 or 0,0,0"
                className="mono"
                style={INPUT_STYLE}
              />
            </label>

            <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
              <span style={{ fontWeight: 600 }}>Reaction temperature (°C)</span>
              <input
                type="number"
                value={reactionTemp}
                onChange={(e) => setReactionTemp(Number(e.target.value))}
                min={-20}
                max={150}
                step={0.5}
                className="mono"
                style={INPUT_STYLE}
              />
            </label>

            {reactionScript === 'main_auto_liquid_height' ? (
              <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
                <span style={{ fontWeight: 600 }}>Initial liquid level source</span>
                <select
                  value={initialLevelSource}
                  onChange={(e) =>
                    setInitialLevelSource(e.target.value as 'volume' | 'liquid_surface_height')
                  }
                  style={INPUT_STYLE}
                >
                  <option value="volume">volume (µL) → compute surface Z</option>
                  <option value="liquid_surface_height">liquid_surface_height (Zeus Z) → compute vol</option>
                </select>
              </label>
            ) : (
              <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
                <span style={{ fontWeight: 600 }}>Pipetting order</span>
                <select
                  value={pipettingMethod}
                  onChange={(e) => setPipettingMethod(e.target.value as 'by_solvent' | 'by_vial')}
                  style={INPUT_STYLE}
                >
                  <option value="by_solvent">Solvent after solvent (fastest)</option>
                  <option value="by_vial">Vial after vial</option>
                </select>
              </label>
            )}
          </div>

          <div
            style={{
              display: 'flex',
              gap: '16px',
              flexWrap: 'wrap',
              alignItems: 'center',
              marginBottom: '12px',
              fontSize: '12.5px',
            }}
          >
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={continuePrevious}
                onChange={(e) => setContinuePrevious(e.target.checked)}
              />
              <span>Continue interrupted run (if prompted)</span>
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={rerunCompleted}
                onChange={(e) => setRerunCompleted(e.target.checked)}
              />
              <span>Re-run even if marked completed</span>
            </label>
            {reactionScript === 'main_auto_liquid_height' ? (
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={abortOnVolWarn}
                  onChange={(e) => setAbortOnVolWarn(e.target.checked)}
                />
                <span>Stop automatically if stock volume warning appears</span>
              </label>
            ) : (
              <>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={checkLiquidHeight}
                    onChange={(e) => setCheckLiquidHeight(e.target.checked)}
                  />
                  <span>Probe liquid surface height in vials</span>
                </label>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={enableTimeDelay}
                    onChange={(e) => setEnableTimeDelay(e.target.checked)}
                  />
                  <span>Add delay between substances</span>
                </label>
              </>
            )}
          </div>

          {reactionScript === 'main' && enableTimeDelay && (
            <div
              style={{
                padding: '10px 12px',
                borderRadius: '8px',
                background: 'var(--soft)',
                border: '1px solid var(--line)',
                marginBottom: '12px',
              }}
            >
              <div style={{ fontSize: '12px', fontWeight: 600, marginBottom: '8px' }}>
                Delay (minutes) after finishing each substance:
              </div>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(155px, 1fr))',
                  gap: '8px',
                }}
              >
                {substanceKeys.length > 0 ? (
                  substanceKeys.map((sub) => (
                    <label
                      key={sub}
                      style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', fontSize: '12px' }}
                    >
                      <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {sub}
                      </span>
                      <input
                        type="number"
                        min={0}
                        max={1440}
                        step={0.5}
                        value={substanceDelays[sub] ?? 0}
                        onChange={(e) =>
                          setSubstanceDelays((prev) => ({ ...prev, [sub]: Number(e.target.value) || 0 }))
                        }
                        style={{ ...INPUT_STYLE, width: '68px', padding: '4px 6px' }}
                      />
                    </label>
                  ))
                ) : (
                  <div style={{ fontSize: '12px', color: 'var(--mut)' }}>
                    All substances default to 0 min when no in-app recipe is loaded.
                  </div>
                )}
              </div>
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
            <button
              type="button"
              className="btn pri"
              disabled={disabledLaunch}
              onClick={handleRunReaction}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
            >
              <Play size={14} />
              <span>Run {reactionScript}.py</span>
            </button>
          </div>
        </div>
      )}

      {/* TAB 2: UNIFIED DILUTION STUDIO & diluter.py RUNNER */}
      {tab === 'diluter' && (
        <div>
          {renderExcelPicker(false)}

          {/* Row 1: Vials, Crude Volume, & Plate Barcodes */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))',
              gap: '10px',
              marginBottom: '12px',
            }}
          >
            <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
              <span style={{ fontWeight: 600 }}>Vials to dilute (1–54)</span>
              <input
                type="number"
                min={1}
                max={54}
                value={activeDiluter.vialCount}
                onChange={(e) =>
                  updateDiluter((p) => ({
                    ...p,
                    vialCount: Math.max(1, Math.min(54, Math.round(Number(e.target.value) || 1))),
                  }))
                }
                className="mono"
                style={INPUT_STYLE}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
              <span style={{ fontWeight: 600 }}>Crude in Plate A (µL)</span>
              <input
                type="number"
                min={1}
                max={2000}
                step={50}
                value={activeDiluter.crudeVolumeUl}
                onChange={(e) =>
                  updateDiluter((p) => ({
                    ...p,
                    crudeVolumeUl: Math.max(1, Number(e.target.value) || 0),
                  }))
                }
                className="mono"
                style={INPUT_STYLE}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
              <span style={{ fontWeight: 600 }}>Source Plate A barcode</span>
              <input
                type="text"
                value={dilSourceBarcode}
                onChange={(e) => setDilSourceBarcode(e.target.value)}
                className="mono"
                style={INPUT_STYLE}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
              <span style={{ fontWeight: 600 }}>1st Dest Plate B barcode</span>
              <input
                type="text"
                value={dilDest0}
                onChange={(e) => setDilDest0(e.target.value)}
                className="mono"
                style={INPUT_STYLE}
              />
            </label>
            {activeDiluter.enableSecondStage && (
              <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
                <span style={{ fontWeight: 600 }}>2nd Dest Plate C barcode</span>
                <input
                  type="text"
                  value={dilDest1 === '0' ? '3' : dilDest1}
                  onChange={(e) => setDilDest1(e.target.value)}
                  className="mono"
                  style={INPUT_STYLE}
                />
              </label>
            )}
          </div>

          {/* Stage 1 & Stage 2 Configuration Cards */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: activeDiluter.enableSecondStage
                ? 'repeat(auto-fit, minmax(min(100%, 340px), 1fr))'
                : '1fr',
              gap: '12px',
              marginBottom: '12px',
            }}
          >
            {/* Stage 1: Plate A -> Plate B */}
            <div
              style={{
                padding: '12px',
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
                }}
              >
                <span style={{ fontSize: '12.5px', fontWeight: 700 }}>
                  Stage 1 · Plate A (plate0) → Plate B (plate1)
                </span>
                <span className="mono" style={{ fontSize: '11.5px', color: 'var(--mut)' }}>
                  Z={surfaceHeight('jar', jar0FillMl * 1000)}
                </span>
              </div>

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))',
                  gap: '8px',
                  marginBottom: '10px',
                }}
              >
                <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px' }}>
                  <span style={{ color: 'var(--mut)' }}>Diluting solvent 0</span>
                  <select
                    value={activeDiluter.solvent0}
                    onChange={(e) => updateDiluter((p) => ({ ...p, solvent0: e.target.value }))}
                    style={INPUT_STYLE}
                  >
                    {DILUTER_SOLVENTS.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px' }}>
                  <span style={{ color: 'var(--mut)' }}>Jar deck slot</span>
                  <select
                    value={`${activeDiluter.solvent0JarPlate}:${activeDiluter.solvent0JarPos}`}
                    onChange={(e) => {
                      const [pl, pos] = e.target.value.split(':').map(Number);
                      updateDiluter((p) => ({
                        ...p,
                        solvent0JarPlate: pl as 6 | 7,
                        solvent0JarPos: pos as 0 | 1,
                      }));
                    }}
                    style={INPUT_STYLE}
                  >
                    <option value="6:0">plate6 · jar 0</option>
                    <option value="6:1">plate6 · jar 1</option>
                    <option value="7:0">plate7 · jar 0</option>
                    <option value="7:1">plate7 · jar 1</option>
                  </select>
                </label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px' }}>
                  <span style={{ color: 'var(--mut)' }}>Jar fill (mL)</span>
                  <input
                    type="number"
                    min={10}
                    max={100}
                    step={5}
                    value={jar0FillMl}
                    onChange={(e) => setJar0FillMl(Math.max(10, Math.min(100, Number(e.target.value) || 10)))}
                    className="mono"
                    style={INPUT_STYLE}
                  />
                </label>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '8px' }}>
                <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px' }}>
                  <span style={{ color: 'var(--mut)' }}>Solvent → A (µL)</span>
                  <input
                    type="number"
                    min={0}
                    max={1999}
                    step={50}
                    value={activeDiluter.volSolventToA}
                    onChange={(e) =>
                      updateDiluter((p) => ({ ...p, volSolventToA: Math.max(0, Number(e.target.value) || 0) }))
                    }
                    className="mono"
                    style={INPUT_STYLE}
                  />
                </label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px' }}>
                  <span style={{ color: 'var(--mut)' }}>Crude A → B (µL)</span>
                  <input
                    type="number"
                    min={0}
                    max={1999}
                    step={10}
                    value={activeDiluter.volAToB}
                    onChange={(e) =>
                      updateDiluter((p) => ({ ...p, volAToB: Math.max(0, Number(e.target.value) || 0) }))
                    }
                    className="mono"
                    style={INPUT_STYLE}
                  />
                </label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px' }}>
                  <span style={{ color: 'var(--mut)' }}>Solvent → B (µL)</span>
                  <input
                    type="number"
                    min={0}
                    max={1999}
                    step={50}
                    value={activeDiluter.volSolventToB}
                    onChange={(e) =>
                      updateDiluter((p) => ({ ...p, volSolventToB: Math.max(0, Number(e.target.value) || 0) }))
                    }
                    className="mono"
                    style={INPUT_STYLE}
                  />
                </label>
              </div>
            </div>

            {/* Stage 2: Plate B -> Plate C (when enabled) */}
            {activeDiluter.enableSecondStage && (
              <div
                style={{
                  padding: '12px',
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
                  }}
                >
                  <span style={{ fontSize: '12.5px', fontWeight: 700 }}>
                    Stage 2 · Plate B (plate1) → Plate C (plate2)
                  </span>
                  <span className="mono" style={{ fontSize: '11.5px', color: 'var(--mut)' }}>
                    Z={surfaceHeight('jar', jar1FillMl * 1000)}
                  </span>
                </div>

                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))',
                    gap: '8px',
                    marginBottom: '10px',
                  }}
                >
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px' }}>
                    <span style={{ color: 'var(--mut)' }}>Diluting solvent 1</span>
                    <select
                      value={activeDiluter.solvent1}
                      onChange={(e) => updateDiluter((p) => ({ ...p, solvent1: e.target.value }))}
                      style={INPUT_STYLE}
                    >
                      {DILUTER_SOLVENTS.map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px' }}>
                    <span style={{ color: 'var(--mut)' }}>Jar deck slot</span>
                    <select
                      value={`${activeDiluter.solvent1JarPlate}:${activeDiluter.solvent1JarPos}`}
                      onChange={(e) => {
                        const [pl, pos] = e.target.value.split(':').map(Number);
                        updateDiluter((p) => ({
                          ...p,
                          solvent1JarPlate: pl as 6 | 7,
                          solvent1JarPos: pos as 0 | 1,
                        }));
                      }}
                      style={INPUT_STYLE}
                    >
                      <option value="6:0">plate6 · jar 0</option>
                      <option value="6:1">plate6 · jar 1</option>
                      <option value="7:0">plate7 · jar 0</option>
                      <option value="7:1">plate7 · jar 1</option>
                    </select>
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px' }}>
                    <span style={{ color: 'var(--mut)' }}>Jar fill (mL)</span>
                    <input
                      type="number"
                      min={10}
                      max={100}
                      step={5}
                      value={jar1FillMl}
                      onChange={(e) => setJar1FillMl(Math.max(10, Math.min(100, Number(e.target.value) || 10)))}
                      className="mono"
                      style={INPUT_STYLE}
                    />
                  </label>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '8px' }}>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px' }}>
                    <span style={{ color: 'var(--mut)' }}>Extra → B (µL)</span>
                    <input
                      type="number"
                      min={0}
                      max={1999}
                      step={50}
                      value={activeDiluter.volSolventToBExtra}
                      onChange={(e) =>
                        updateDiluter((p) => ({
                          ...p,
                          volSolventToBExtra: Math.max(0, Number(e.target.value) || 0),
                        }))
                      }
                      className="mono"
                      style={INPUT_STYLE}
                    />
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px' }}>
                    <span style={{ color: 'var(--mut)' }}>Sample B → C (µL)</span>
                    <input
                      type="number"
                      min={0}
                      max={1999}
                      step={10}
                      value={activeDiluter.volBToC}
                      onChange={(e) =>
                        updateDiluter((p) => ({ ...p, volBToC: Math.max(0, Number(e.target.value) || 0) }))
                      }
                      className="mono"
                      style={INPUT_STYLE}
                    />
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px' }}>
                    <span style={{ color: 'var(--mut)' }}>Solvent → C (µL)</span>
                    <input
                      type="number"
                      min={0}
                      max={1999}
                      step={50}
                      value={activeDiluter.volSolventToC}
                      onChange={(e) =>
                        updateDiluter((p) => ({ ...p, volSolventToC: Math.max(0, Number(e.target.value) || 0) }))
                      }
                      className="mono"
                      style={INPUT_STYLE}
                    />
                  </label>
                </div>
              </div>
            )}
          </div>

          {/* Stage 2 toggle + Auto-sync stock_solutions_dilution sheet toggle */}
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '12px',
              flexWrap: 'wrap',
              marginBottom: '12px',
              fontSize: '12.5px',
            }}
          >
            <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', alignItems: 'center' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={activeDiluter.enableSecondStage}
                  onChange={(e) => {
                    const on = e.target.checked;
                    updateDiluter((p) => ({ ...p, enableSecondStage: on }));
                    if (on && (!dilDest1 || dilDest1 === '0')) setDilDest1('3');
                    if (!on) setDilDest1('0');
                  }}
                />
                <span>Enable Stage 2 serial dilution (Plate B → Plate C)</span>
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={autoSyncDilutionSheet}
                  onChange={(e) => setAutoSyncDilutionSheet(e.target.checked)}
                />
                <span>
                  Auto-write <span className="mono">stock_solutions_dilution</span> sheet into Excel before launch
                </span>
              </label>
            </div>
            <button
              type="button"
              className="btn sm"
              onClick={() => setShowDilSheetPreview((v) => !v)}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
            >
              {showDilSheetPreview ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              <span>Preview Excel Sheet</span>
            </button>
          </div>

          {/* Collapsible stock_solutions_dilution preview */}
          {showDilSheetPreview && (
            <div
              style={{
                padding: '10px 12px',
                borderRadius: '8px',
                background: 'var(--soft)',
                border: '1px solid var(--line)',
                marginBottom: '12px',
                overflowX: 'auto',
              }}
            >
              <div style={{ fontSize: '11.5px', color: 'var(--mut)', marginBottom: '6px' }}>
                Exact <span className="mono">stock_solutions_dilution</span> rows written for <span className="mono">planner.py</span> / <span className="mono">diluter.py</span>:
              </div>
              <table className="mono" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11.5px' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid var(--line)', textAlign: 'left', color: 'var(--mut)' }}>
                    <th style={{ padding: '4px 8px 4px 0' }}>substance</th>
                    <th style={{ padding: '4px 8px' }}>plate</th>
                    <th style={{ padding: '4px 8px' }}>pos</th>
                    <th style={{ padding: '4px 8px' }}>solvent</th>
                    <th style={{ padding: '4px 8px', textAlign: 'right' }}>density</th>
                    <th style={{ padding: '4px 8px', textAlign: 'right' }}>volume (µL)</th>
                    <th style={{ padding: '4px 8px', textAlign: 'right' }}>surface_Z</th>
                    <th style={{ padding: '4px 0 4px 8px' }}>mode</th>
                  </tr>
                </thead>
                <tbody>
                  {dilutionSheetRows.map((r) => (
                    <tr key={r.substance} style={{ borderBottom: '1px solid var(--line2)' }}>
                      <td style={{ padding: '4px 8px 4px 0', fontWeight: 600 }}>{r.substance}</td>
                      <td style={{ padding: '4px 8px' }}>{r.breadboard_plate_id}</td>
                      <td style={{ padding: '4px 8px' }}>{r.container_id}</td>
                      <td style={{ padding: '4px 8px' }}>{r.solvent}</td>
                      <td style={{ padding: '4px 8px', textAlign: 'right' }}>{r.density}</td>
                      <td style={{ padding: '4px 8px', textAlign: 'right' }}>{r.volume}</td>
                      <td style={{ padding: '4px 8px', textAlign: 'right' }}>{r.liquid_surface_height}</td>
                      <td style={{ padding: '4px 0 4px 8px' }}>{r.pipetting_mode}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Warnings */}
          {diluterWarnings.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginBottom: '12px' }}>
              {diluterWarnings.map((w, idx) => (
                <div key={idx} className="issue bad">
                  <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: '1px' }} />
                  <span>{w}</span>
                </div>
              ))}
            </div>
          )}

          {/* Live Summary Strip */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 160px), 1fr))',
              gap: '10px',
              marginBottom: '14px',
            }}
          >
            <div style={{ padding: '10px 12px', borderRadius: '8px', background: 'var(--soft)', border: '1px solid var(--line)' }}>
              <div style={{ fontSize: '11.5px', color: 'var(--mut)' }}>Plate B dilution</div>
              <div className="mono" style={{ fontSize: '18px', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
                {diluterPlan.totalFactorB}×
              </div>
              <div style={{ fontSize: '11.5px', color: 'var(--fg2)' }}>{diluterPlan.plateBFinalUl} µL/vial final</div>
            </div>

            {activeDiluter.enableSecondStage && (
              <div style={{ padding: '10px 12px', borderRadius: '8px', background: 'var(--soft)', border: '1px solid var(--line)' }}>
                <div style={{ fontSize: '11.5px', color: 'var(--mut)' }}>Plate C dilution</div>
                <div className="mono" style={{ fontSize: '18px', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
                  {diluterPlan.totalFactorC}×
                </div>
                <div style={{ fontSize: '11.5px', color: 'var(--fg2)' }}>{diluterPlan.plateCFinalUl} µL/vial final</div>
              </div>
            )}

            <div style={{ padding: '10px 12px', borderRadius: '8px', background: 'var(--soft)', border: '1px solid var(--line)' }}>
              <div style={{ fontSize: '11.5px', color: 'var(--mut)' }}>Min solvent needed</div>
              <div className="mono" style={{ fontSize: '18px', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
                {diluterPlan.solvent0WithDeadMl} mL
              </div>
              <div style={{ fontSize: '11.5px', color: 'var(--fg2)' }}>
                {activeDiluter.solvent0} (incl. 7.4 mL dead)
                {activeDiluter.enableSecondStage && diluterPlan.solvent1TotalMl > 0
                  ? ` · S2: ${diluterPlan.solvent1WithDeadMl} mL`
                  : ''}
              </div>
            </div>

            <div style={{ padding: '10px 12px', borderRadius: '8px', background: 'var(--soft)', border: '1px solid var(--line)' }}>
              <div style={{ fontSize: '11.5px', color: 'var(--mut)' }}>Tips &amp; est. time</div>
              <div className="mono" style={{ fontSize: '18px', fontWeight: 700, display: 'flex', alignItems: 'center', gap: '5px', fontVariantNumeric: 'tabular-nums' }}>
                <Clock size={14} />
                <span>{diluterPlan.estimatedLabel}</span>
              </div>
              <div className="mono" style={{ fontSize: '11.5px', color: 'var(--fg2)' }}>
                50: {diluterPlan.tips[50]} · 300: {diluterPlan.tips[300]} · 1000: {diluterPlan.tips[1000]}
              </div>
            </div>
          </div>

          {/* Action Bar */}
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '10px',
              flexWrap: 'wrap',
            }}
          >
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12.5px', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={dilCheckHeight}
                  onChange={(e) => setDilCheckHeight(e.target.checked)}
                />
                <span>Check liquid height in vials</span>
              </label>
              <button
                type="button"
                className="btn sm"
                onClick={() => setShowDilEventIds((v) => !v)}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
              >
                {showDilEventIds ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                <span>Step IDs (0–53)</span>
              </button>
              <button
                type="button"
                className="btn sm"
                onClick={() => setShowDilStepDetails((v) => !v)}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
              >
                {showDilStepDetails ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                <span>Steps &amp; Snippet</span>
              </button>
            </div>

            <button
              type="button"
              className="btn pri"
              disabled={disabledLaunch}
              onClick={handleRunDiluter}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
            >
              <Play size={14} />
              <span>Run diluter.py</span>
            </button>
          </div>

          {/* Optional Event ID overrides */}
          {showDilEventIds && (
            <div
              style={{
                marginTop: '10px',
                padding: '10px 12px',
                borderRadius: '8px',
                background: 'var(--soft)',
                border: '1px solid var(--line)',
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))',
                gap: '8px',
              }}
            >
              {Object.keys(DEFAULT_EVENT_IDS).map((k) => (
                <label key={k} style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '11.5px' }}>
                  <span className="mono" style={{ color: 'var(--mut)' }}>
                    {k}
                  </span>
                  <input
                    type="number"
                    min={0}
                    max={500}
                    value={dilEventIds[k]}
                    onChange={(e) =>
                      setDilEventIds((prev) => ({ ...prev, [k]: Number(e.target.value) || 0 }))
                    }
                    className="mono"
                    style={{ ...INPUT_STYLE, padding: '4px 7px' }}
                  />
                </label>
              ))}
            </div>
          )}

          {/* Optional Step Breakdown & Python Snippet */}
          {showDilStepDetails && (
            <div
              style={{
                marginTop: '12px',
                padding: '12px',
                borderRadius: '8px',
                background: 'var(--soft)',
                border: '1px solid var(--line)',
              }}
            >
              <div style={{ overflowX: 'auto', marginBottom: '10px' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                  <thead>
                    <tr style={{ borderBottom: '1px solid var(--line)', textAlign: 'left', color: 'var(--mut)', fontSize: '11.5px' }}>
                      <th style={{ padding: '6px 8px 6px 0' }}>Stage</th>
                      <th style={{ padding: '6px 8px' }}>Action</th>
                      <th style={{ padding: '6px 8px', textAlign: 'right' }}>Per Vial</th>
                      <th style={{ padding: '6px 8px', textAlign: 'right' }}>Total</th>
                      <th style={{ padding: '6px 0 6px 8px', textAlign: 'right' }}>Tips</th>
                    </tr>
                  </thead>
                  <tbody>
                    {diluterPlan.steps
                      .filter((s) => s.stage === 'A->B' || activeDiluter.enableSecondStage)
                      .map((s) => (
                        <tr
                          key={`${s.stage}-${s.stepId}`}
                          style={{ borderBottom: '1px solid var(--line2)', opacity: s.active ? 1 : 0.45 }}
                        >
                          <td className="mono" style={{ padding: '6px 8px 6px 0' }}>
                            {s.stage} #{s.stepId}
                          </td>
                          <td style={{ padding: '6px 8px' }}>{s.label}</td>
                          <td className="mono" style={{ padding: '6px 8px', textAlign: 'right' }}>
                            {s.active ? `${s.volumeUl} µL` : 'Skipped'}
                          </td>
                          <td className="mono" style={{ padding: '6px 8px', textAlign: 'right' }}>
                            {s.active ? `${s.totalVolumeMl} mL` : '—'}
                          </td>
                          <td className="mono" style={{ padding: '6px 0 6px 8px', textAlign: 'right' }}>
                            {s.active && s.tipType ? `${s.tipsNeeded} × ${s.tipType.replace('ul', ' µL')}` : '0'}
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                <span style={{ fontSize: '11.5px', fontWeight: 600, color: 'var(--mut)' }}>
                  Reference diluter.py snippet
                </span>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => copySnippet(diluterPythonSnippet, 'diluter.py snippet')}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                >
                  <ClipboardCopy size={12} />
                  <span>Copy</span>
                </button>
              </div>
              <pre
                className="mono"
                style={{
                  margin: 0,
                  padding: '8px 10px',
                  borderRadius: '6px',
                  background: 'var(--panel)',
                  border: '1px solid var(--line2)',
                  fontSize: '11.5px',
                  overflowX: 'auto',
                }}
              >
                {diluterPythonSnippet}
              </pre>
            </div>
          )}
        </div>
      )}

      {/* TAB 3: SPECTRUM (measure_spectrum.py) */}
      {tab === 'spectrum' && (
        <div>
          <div
            style={{
              display: 'flex',
              gap: '16px',
              flexWrap: 'wrap',
              alignItems: 'center',
              marginBottom: '12px',
              fontSize: '12.5px',
            }}
          >
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={specMatchUuid}
                onChange={(e) => setSpecMatchUuid(e.target.checked)}
              />
              <span>Match spectrum files to reaction UUID (uses Excel + plate barcode)</span>
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={specWashPedestal}
                onChange={(e) => setSpecWashPedestal(e.target.checked)}
              />
              <span>Wash NanoDrop pedestal automatically</span>
            </label>
          </div>

          {specMatchUuid && renderExcelPicker(false)}

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))',
              gap: '10px',
              marginBottom: '12px',
            }}
          >
            {specMatchUuid && (
              <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
                <span style={{ fontWeight: 600 }}>Plate barcode to measure</span>
                <input
                  type="text"
                  value={specPlateBarcode}
                  onChange={(e) => setSpecPlateBarcode(e.target.value)}
                  className="mono"
                  style={INPUT_STYLE}
                />
              </label>
            )}
            <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
              <span style={{ fontWeight: 600 }}>Starting well ID</span>
              <input
                type="number"
                min={0}
                max={383}
                value={specStartId}
                onChange={(e) => setSpecStartId(Number(e.target.value))}
                className="mono"
                style={INPUT_STYLE}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
              <span style={{ fontWeight: 600 }}>Ending well ID</span>
              <input
                type="number"
                min={0}
                max={383}
                value={specEndId}
                onChange={(e) => setSpecEndId(Number(e.target.value))}
                className="mono"
                style={INPUT_STYLE}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
              <span style={{ fontWeight: 600 }}>Only do IDs (optional CSV)</span>
              <input
                type="text"
                value={specOnlyIds}
                onChange={(e) => setSpecOnlyIds(e.target.value)}
                placeholder="blank = full range"
                className="mono"
                style={INPUT_STYLE}
              />
            </label>
          </div>

          <div
            style={{
              padding: '10px 12px',
              borderRadius: '8px',
              background: 'color-mix(in srgb, var(--warn) 10%, var(--panel))',
              border: '1px solid color-mix(in srgb, var(--warn) 45%, var(--line))',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '12px',
              flexWrap: 'wrap',
            }}
          >
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', fontSize: '12.5px', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={specBlankConfirmed}
                onChange={(e) => setSpecBlankConfirmed(e.target.checked)}
              />
              <span>
                <strong>Pre-flight check:</strong> NanoDrop 2000c software is open on the Robot PC screen and blanking is finished.
              </span>
            </label>
            <button
              type="button"
              className="btn pri"
              disabled={disabledLaunch || !specBlankConfirmed}
              onClick={handleRunSpectrum}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
            >
              <Play size={14} />
              <span>Run measure_spectrum.py</span>
            </button>
          </div>
        </div>
      )}

      {/* LIVE SCRIPT RUN OUTPUT CONSOLE */}
      {scriptRun && (
        <div
          style={{
            marginTop: '14px',
            padding: '12px',
            borderRadius: '8px',
            background: 'var(--bg)',
            border: `1px solid ${
              scriptRun.state === 'running'
                ? 'var(--ok)'
                : scriptRun.state === 'error'
                ? 'var(--bad)'
                : 'var(--line)'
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
              marginBottom: '8px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: '12.5px' }}>
              {scriptRun.state === 'running' ? (
                <Terminal size={14} style={{ color: 'var(--ok)' }} />
              ) : scriptRun.state === 'completed' ? (
                <CheckCircle2 size={14} style={{ color: 'var(--ok)' }} />
              ) : (
                <AlertTriangle
                  size={14}
                  style={{ color: scriptRun.state === 'error' ? 'var(--bad)' : 'var(--warn)' }}
                />
              )}
              <strong className="mono">{scriptRun.scriptFile}</strong>
              <span
                style={{
                  fontWeight: 700,
                  color:
                    scriptRun.state === 'running' || scriptRun.state === 'completed'
                      ? 'var(--ok)'
                      : scriptRun.state === 'error'
                      ? 'var(--bad)'
                      : 'var(--warn)',
                }}
              >
                · {scriptRun.state}
              </span>
              {scriptRun.excelFileName && (
                <span className="mono" style={{ fontSize: '11.5px', color: 'var(--mut)' }}>
                  · {scriptRun.excelFileName}
                </span>
              )}
            </div>

            {scriptRun.active && (
              <button
                type="button"
                className="btn sm"
                onClick={handleStopScript}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                  background: 'var(--bad)',
                  color: '#fff',
                  borderColor: 'var(--bad)',
                  fontWeight: 700,
                }}
              >
                <Square size={12} />
                <span>Stop Script</span>
              </button>
            )}
          </div>

          <div style={{ fontSize: '12px', color: 'var(--mut)', marginBottom: '6px' }}>
            {scriptRun.message}
          </div>

          {Array.isArray(scriptRun.logTail) && scriptRun.logTail.length > 0 && (
            <div
              ref={logEndRef}
              className="mono"
              style={{
                maxHeight: '220px',
                overflowY: 'auto',
                padding: '8px 10px',
                borderRadius: '6px',
                background: 'var(--panel)',
                border: '1px solid var(--line2)',
                fontSize: '11.5px',
                lineHeight: 1.45,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
              }}
            >
              {scriptRun.logTail.join('\n')}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
