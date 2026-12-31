// Robowski Studio - Post-Reaction Plate Dilution Planner (synced strictly with zeus-pipetter/diluter.py)
import { BOTTLE_MAX_ML, CONTAINER_GEOMETRY, JAR_CAPACITY_ML, PLATE_CAPACITY, VIAL_CAPACITY_UL } from './constants';
import { formatDuration, surfaceHeightExact, tipSize } from './deckTiming';

export const DILUTER_SOLVENTS = [
  'ethanol',
  'water',
  'DMF',
  'Dioxane',
  'DCE',
  'TolueneMix',
  'glycerin',
  'serum',
] as const;

export interface DiluterPlanInput {
  /** Number of vials on the reaction plate (1..54) */
  vialCount: number;
  /** Initial crude reaction volume in Plate A vials (µL) */
  crudeVolumeUl: number;
  /** First dilution stage A -> B */
  solvent0: string;
  solvent0JarPlate: 6 | 7;
  solvent0JarPos: 0 | 1;
  /** volumes[0]: solvent added to Plate A before transfer (µL, 0 to skip) */
  volSolventToA: number;
  /** volumes[1]: aliquot transferred from Plate A -> Plate B (µL) */
  volAToB: number;
  /** volumes[2]: diluting solvent added into Plate B (µL) */
  volSolventToB: number;
  /** Optional second dilution stage B -> C */
  enableSecondStage: boolean;
  solvent1: string;
  solvent1JarPlate: 6 | 7;
  solvent1JarPos: 0 | 1;
  /** volumes[3]: extra solvent added to Plate B before B->C transfer (µL, usually 0) */
  volSolventToBExtra: number;
  /** volumes[4]: aliquot transferred from Plate B -> Plate C (µL) */
  volBToC: number;
  /** volumes[5]: diluting solvent added into Plate C (µL) */
  volSolventToC: number;
}

export interface DiluterStepSummary {
  stage: 'A->B' | 'B->C';
  stepId: 0 | 1 | 2;
  label: string;
  volumeUl: number;
  active: boolean;
  tipType: '50ul' | '300ul' | '1000ul' | null;
  tipsNeeded: number;
  totalVolumeMl: number;
  estimatedSeconds: number;
}

export interface DiluterPlanResult {
  volumesArray: [number, number, number, number, number, number];
  pythonVolumesLine: string;
  plateAFinalUl: number;
  plateBFinalUl: number;
  plateCFinalUl: number;
  factorA: number;
  factorAB: number;
  factorBC: number;
  totalFactorB: number;
  totalFactorC: number;
  solvent0TotalMl: number;
  solvent0WithDeadMl: number;
  solvent1TotalMl: number;
  solvent1WithDeadMl: number;
  tips: { 50: number; 300: number; 1000: number };
  estimatedSeconds: number;
  estimatedLabel: string;
  steps: DiluterStepSummary[];
  warnings: string[];
  ok: boolean;
}

export function calculateDiluterPlan(input: DiluterPlanInput): DiluterPlanResult {
  const n = Math.max(1, Math.min(PLATE_CAPACITY, Math.round(input.vialCount || 54)));
  const crude = Math.max(0, Number(input.crudeVolumeUl) || 0);
  const v0 = Math.max(0, Number(input.volSolventToA) || 0);
  const v1 = Math.max(0, Number(input.volAToB) || 0);
  const v2 = Math.max(0, Number(input.volSolventToB) || 0);
  const v3 = input.enableSecondStage ? Math.max(0, Number(input.volSolventToBExtra) || 0) : 0;
  const v4 = input.enableSecondStage ? Math.max(0, Number(input.volBToC) || 0) : 0;
  const v5 = input.enableSecondStage ? Math.max(0, Number(input.volSolventToC) || 0) : 0;

  const volumesArray: [number, number, number, number, number, number] = [v0, v1, v2, v3, v4, v5];
  const warnings: string[] = [];

  // Volumes inside each vial during dilution
  const plateAFinalUl = crude + v0;
  const plateBPostFirstUl = v1 + v2;
  const plateBFinalUl = plateBPostFirstUl + v3;
  const plateCFinalUl = v4 + v5;

  if (plateAFinalUl > VIAL_CAPACITY_UL) {
    warnings.push(
      `Plate A vials will reach ${plateAFinalUl.toFixed(0)} µL (exceeds 2000 µL max of a 2 mL vial). Reduce Step 0 solvent to Plate A.`
    );
  }
  if (plateBFinalUl > VIAL_CAPACITY_UL) {
    warnings.push(
      `Plate B vials will reach ${plateBFinalUl.toFixed(0)} µL (exceeds 2000 µL max of a 2 mL vial). Reduce Plate B solvent.`
    );
  }
  if (input.enableSecondStage && plateCFinalUl > VIAL_CAPACITY_UL) {
    warnings.push(
      `Plate C vials will reach ${plateCFinalUl.toFixed(0)} µL (exceeds 2000 µL max of a 2 mL vial). Reduce Plate C solvent.`
    );
  }
  if (v1 > 0 && plateAFinalUl - v1 < CONTAINER_GEOMETRY.vial.deadVolumeUl) {
    warnings.push(
      `Plate A transfer (${v1} µL) leaves less than ${CONTAINER_GEOMETRY.vial.deadVolumeUl} µL dead volume in 2 mL vials.`
    );
  }
  if (input.enableSecondStage && v4 > 0 && plateBFinalUl - v4 < CONTAINER_GEOMETRY.vial.deadVolumeUl) {
    warnings.push(
      `Plate B transfer (${v4} µL) leaves less than ${CONTAINER_GEOMETRY.vial.deadVolumeUl} µL dead volume in 2 mL vials.`
    );
  }

  // Dilution factors
  const factorA = crude > 0 ? plateAFinalUl / crude : 1;
  const factorAB = v1 > 0 ? plateBPostFirstUl / v1 : 1;
  const totalFactorB = factorA * factorAB;

  const factorBExtra = plateBPostFirstUl > 0 ? plateBFinalUl / plateBPostFirstUl : 1;
  const factorBC = input.enableSecondStage && v4 > 0 ? plateCFinalUl / v4 : 1;
  const totalFactorC = totalFactorB * factorBExtra * factorBC;

  const stepsMeta: Array<{
    stage: 'A->B' | 'B->C';
    stepId: 0 | 1 | 2;
    label: string;
    vol: number;
    newTipEveryVial: boolean;
  }> = [
    { stage: 'A->B', stepId: 0, label: `Add ${input.solvent0} to Plate A (quench / pre-dilute)`, vol: v0, newTipEveryVial: false },
    { stage: 'A->B', stepId: 1, label: 'Transfer reaction sample Plate A → Plate B', vol: v1, newTipEveryVial: true },
    { stage: 'A->B', stepId: 2, label: `Add ${input.solvent0} to Plate B`, vol: v2, newTipEveryVial: false },
    { stage: 'B->C', stepId: 0, label: `Add ${input.solvent1} to Plate B (optional)`, vol: v3, newTipEveryVial: false },
    { stage: 'B->C', stepId: 1, label: 'Transfer diluted sample Plate B → Plate C', vol: v4, newTipEveryVial: true },
    { stage: 'B->C', stepId: 2, label: `Add ${input.solvent1} to Plate C`, vol: v5, newTipEveryVial: false },
  ];

  const tips = { 50: 0, 300: 0, 1000: 0 };
  let estimatedSeconds = 0;

  const steps: DiluterStepSummary[] = stepsMeta.map((sm) => {
    const active = sm.vol >= 0.5;
    const ts = active ? tipSize(sm.vol) : null;
    if (active && ts === null) {
      warnings.push(`Step "${sm.label}" volume (${sm.vol} µL) is outside the 0.5–1999 µL tip range.`);
    }
    const tipsNeeded = active && ts ? (sm.newTipEveryVial ? n : 1) : 0;
    if (ts && tipsNeeded > 0) tips[ts] += tipsNeeded;
    const cycles = active && ts ? Math.max(1, Math.ceil(sm.vol / ts - 1e-9)) : 0;
    const secs = active && ts ? tipsNeeded * 30 + n * (13 + (cycles - 1) * 9) : 0;
    estimatedSeconds += secs;

    return {
      stage: sm.stage,
      stepId: sm.stepId,
      label: sm.label,
      volumeUl: sm.vol,
      active,
      tipType: ts ? (`${ts}ul` as '50ul' | '300ul' | '1000ul') : null,
      tipsNeeded,
      totalVolumeMl: Number(((sm.vol * n) / 1000).toFixed(2)),
      estimatedSeconds: Math.round(secs),
    };
  });

  const jarDeadMl = CONTAINER_GEOMETRY.jar.deadVolumeUl / 1000;
  const solvent0TotalMl = Number((((v0 + v2) * n) / 1000).toFixed(2));
  const solvent0WithDeadMl = Number((solvent0TotalMl + (solvent0TotalMl > 0 ? jarDeadMl : 0)).toFixed(2));
  const solvent1TotalMl = Number((((v3 + v5) * n) / 1000).toFixed(2));
  const solvent1WithDeadMl = Number((solvent1TotalMl + (solvent1TotalMl > 0 ? jarDeadMl : 0)).toFixed(2));

  const sameJar =
    input.enableSecondStage &&
    input.solvent0JarPlate === input.solvent1JarPlate &&
    input.solvent0JarPos === input.solvent1JarPos;

  if (sameJar) {
    const combined = Number((solvent0TotalMl + solvent1TotalMl + jarDeadMl).toFixed(2));
    if (combined > JAR_CAPACITY_ML) {
      warnings.push(
        `Shared jar (plate${input.solvent0JarPlate} pos ${input.solvent0JarPos}) needs ${combined.toFixed(1)} mL (exceeds 100 mL jar). Use a second jar position.`
      );
    }
  } else {
    if (solvent0WithDeadMl > JAR_CAPACITY_ML) {
      warnings.push(
        `Stage 1 jar (${input.solvent0}, plate${input.solvent0JarPlate} pos ${input.solvent0JarPos}) needs ${solvent0WithDeadMl.toFixed(1)} mL including dead volume (exceeds 100 mL jar).`
      );
    }
    if (input.enableSecondStage && solvent1WithDeadMl > JAR_CAPACITY_ML) {
      warnings.push(
        `Stage 2 jar (${input.solvent1}, plate${input.solvent1JarPlate} pos ${input.solvent1JarPos}) needs ${solvent1WithDeadMl.toFixed(1)} mL including dead volume (exceeds 100 mL jar).`
      );
    }
  }

  return {
    volumesArray,
    pythonVolumesLine: `volumes = [${volumesArray.join(', ')}]`,
    plateAFinalUl: Math.round(plateAFinalUl),
    plateBFinalUl: Math.round(plateBFinalUl),
    plateCFinalUl: Math.round(plateCFinalUl),
    factorA: Number(factorA.toFixed(2)),
    factorAB: Number(factorAB.toFixed(2)),
    factorBC: Number(factorBC.toFixed(2)),
    totalFactorB: Number(totalFactorB.toFixed(2)),
    totalFactorC: Number(totalFactorC.toFixed(2)),
    solvent0TotalMl,
    solvent0WithDeadMl,
    solvent1TotalMl,
    solvent1WithDeadMl,
    tips,
    estimatedSeconds: Math.round(estimatedSeconds),
    estimatedLabel: formatDuration(estimatedSeconds),
    steps,
    warnings,
    ok: warnings.length === 0,
  };
}

// ============================================================================
// Native Multi-Stage Diluter Engine (Factor Mode + Exact Volume Mode)
// ============================================================================

export const NATIVE_DILUTER_SOLVENTS = [
  'ethanol',
  'water',
  'DMF',
  'Dioxane',
  'DCE',
  'MeCN',
  'CHCl3',
  'DMSO',
  'TolueneMix',
  'glycerin',
  'serum',
] as const;

export const VOLATILE_DILUTION_SOLVENTS = new Set(['ethanol', 'DCE', 'MeCN', 'CHCl3', 'Dioxane', 'TolueneMix']);

export type DilutionInputMode = 'factor' | 'volume';
export type DilutionDispenseOrder = 'solvent_first' | 'sample_first';
export type DilutionContainerKind = 'jar' | 'bottle';

export interface SolventSourceSlot {
  sourceKind: DilutionContainerKind;
  /** Deck slot holding the diluting solvent: 6 or 7 for 100 mL jar, 3..5 for 20/40 mL bottle */
  sourcePlate: 3 | 4 | 5 | 6 | 7;
  /** Position on sourcePlate: 0..1 for jar, 0..7 for bottle */
  sourcePos: number;
  /** Current liquid volume filled in the jar/bottle (mL) */
  sourceFillMl: number;
}

export interface NativeDilutionStageConfig {
  id: string;
  label: string;
  inputMode: DilutionInputMode;
  /** Target stage dilution factor (used when inputMode === 'factor') */
  targetFactor: number;
  /** Target final vial volume in destination plate (µL, used when inputMode === 'factor') */
  finalVolumeUl: number;
  /** Exact aliquot transferred from srcPlate -> dstPlate (µL, used when inputMode === 'volume') */
  aliquotUl: number;
  /** Exact diluting solvent added to dstPlate (µL, used when inputMode === 'volume') */
  solventUl: number;
  /** Optional solvent added directly to srcPlate before sampling (e.g. quench / pre-dilute, µL) */
  preDiluteSourceUl: number;
  srcPlate: 0 | 1 | 2;
  dstPlate: 0 | 1 | 2;
  srcPresetId: string;
  dstPresetId: string;
  solvent: string;
  /** Liquid class solvent used for the sample aliquot (defaults to previous stage solvent or stage solvent) */
  sampleSolvent?: string;
  sourceKind: DilutionContainerKind;
  /** Deck slot holding the primary diluting solvent: 6 or 7 for 100 mL jar, 3..5 for 20/40 mL bottle */
  sourcePlate: 3 | 4 | 5 | 6 | 7;
  /** Position on sourcePlate: 0..1 for jar, 0..7 for bottle */
  sourcePos: number;
  /** Current liquid volume filled in the primary jar/bottle (mL) */
  sourceFillMl: number;
  /** Optional backup / split solvent containers drawn sequentially once the primary container reaches its dead volume */
  extraSolventSources?: SolventSourceSlot[];
  dispenseOrder: DilutionDispenseOrder;
  prewet: boolean;
  mixAfter: boolean;
  mixCycles: number;
  freshTipPerVial: boolean;
}

export interface SolvedStageResult {
  id: string;
  label: string;
  aliquotUl: number;
  solventUl: number;
  preDiluteSourceUl: number;
  finalVialUl: number;
  sourcePreDiluteFactor: number;
  transferStageFactor: number;
  stageFactor: number;
  cumulativeFactor: number;
  samplePasses: number[];
  solventPasses: number[];
  preDilutePasses: number[];
  sampleTip: '50ul' | '300ul' | '1000ul' | null;
  solventTip: '50ul' | '300ul' | '1000ul' | null;
  preDiluteTip: '50ul' | '300ul' | '1000ul' | null;
  tipsNeeded: { 50: number; 300: number; 1000: number };
  solventNeededMl: number;
  solventAllocations: Array<SolventSourceSlot & { allocatedMl: number }>;
  estimatedSeconds: number;
  warnings: string[];
}

export interface SolventContainerUsage {
  key: string;
  sourceKind: DilutionContainerKind;
  sourcePlate: number;
  sourcePos: number;
  solvent: string;
  fillMl: number;
  neededMl: number;
  deadVolumeMl: number;
  requiredFillMl: number;
  capacityMl: number;
  remainingMl: number;
  startZ: number;
  endZ: number;
  ok: boolean;
}

export interface NativeDilutionPlanSummary {
  wellCount: number;
  stages: SolvedStageResult[];
  containers: SolventContainerUsage[];
  tips: { 50: number; 300: number; 1000: number };
  totalTips: number;
  estimatedSeconds: number;
  estimatedLabel: string;
  finalFactorByPlate: Record<number, number>;
  overallCumulativeFactor: number;
  warnings: string[];
  ok: boolean;
}

export function splitVolumeIntoPasses(totalUl: number, maxPassUl = 1000): number[] {
  const v = Number(totalUl);
  if (!Number.isFinite(v) || v < 0.5) return [];
  if (v <= maxPassUl) return [Number(v.toFixed(2))];
  const n = Math.ceil(v / maxPassUl - 1e-9);
  const each = Number((v / n).toFixed(2));
  const out: number[] = [];
  let rem = Number(v.toFixed(2));
  for (let i = 0; i < n; i += 1) {
    const chunk = i === n - 1 ? Number(rem.toFixed(2)) : each;
    out.push(chunk);
    rem -= chunk;
  }
  return out;
}

export function containerCapacityMl(kind: DilutionContainerKind): number {
  return kind === 'jar' ? JAR_CAPACITY_ML : BOTTLE_MAX_ML;
}

/**
 * Returns the ordered, deduplicated list of solvent containers for a stage
 * (primary container first, followed by any backup / split containers).
 */
export function getStageSolventSources(stage: NativeDilutionStageConfig): SolventSourceSlot[] {
  const raw: SolventSourceSlot[] = [
    {
      sourceKind: stage.sourceKind,
      sourcePlate: stage.sourcePlate,
      sourcePos: stage.sourcePos,
      sourceFillMl: Math.max(0, Number(stage.sourceFillMl) || 0),
    },
    ...(Array.isArray(stage.extraSolventSources) ? stage.extraSolventSources : []).map((s) => ({
      sourceKind: s.sourceKind,
      sourcePlate: s.sourcePlate,
      sourcePos: s.sourcePos,
      sourceFillMl: Math.max(0, Number(s.sourceFillMl) || 0),
    })),
  ];
  const seen = new Set<string>();
  const out: SolventSourceSlot[] = [];
  for (const s of raw) {
    const key = `${s.sourceKind}:${s.sourcePlate}:${s.sourcePos}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

export const NATIVE_DILUTER_BOTTLE_DEAD_ML = 2;

export function nativeDiluterDeadVolumeMl(kind: DilutionContainerKind): number {
  return kind === 'bottle'
    ? NATIVE_DILUTER_BOTTLE_DEAD_ML
    : Number((CONTAINER_GEOMETRY.jar.deadVolumeUl / 1000).toFixed(2));
}

/**
 * Suggests a multi-container split when a single bottle/jar cannot hold a stage's solvent
 * (e.g., splitting > 35 mL across multiple 40 mL bottles on plates 3–5).
 */
export function suggestSolventSplit(params: {
  neededMl: number;
  sourceKind: DilutionContainerKind;
  availablePlates: Array<{ plateId: number; slotCount: number }>;
  preferredPlate: 3 | 4 | 5 | 6 | 7;
  preferredPos: number;
  /** Max fill target per container (mL). Defaults to 35 mL for 40 mL bottles, 90 mL for 100 mL jars. */
  maxFillPerContainerMl?: number;
  /** Deck slots already used by other stages (keyed as "plate:pos") */
  occupiedSlots?: Set<string>;
}): SolventSourceSlot[] {
  const { neededMl, sourceKind, availablePlates, preferredPlate, preferredPos, occupiedSlots } = params;
  const cap = containerCapacityMl(sourceKind);
  const deadMl = nativeDiluterDeadVolumeMl(sourceKind);
  const defaultSafeCap = sourceKind === 'jar' ? 90 : 35;
  const maxFill = Math.max(
    deadMl + 1,
    Math.min(cap, Number(params.maxFillPerContainerMl ?? defaultSafeCap) || defaultSafeCap)
  );
  const usablePerContainer = Math.max(1, maxFill - deadMl);
  const count = Math.max(1, Math.ceil(Math.max(0.1, neededMl) / usablePerContainer));

  // Build candidate slots starting at preferredPlate/preferredPos, avoiding occupied slots from other stages
  const candidates: Array<{ plate: 3 | 4 | 5 | 6 | 7; pos: number }> = [];
  const seen = new Set<string>();
  const pushIfFree = (plate: number, pos: number, forcePrimary = false) => {
    const k = `${plate}:${pos}`;
    if (seen.has(k)) return;
    if (!forcePrimary && occupiedSlots?.has(k)) return;
    seen.add(k);
    candidates.push({ plate: plate as 3 | 4 | 5 | 6 | 7, pos });
  };

  const orderedPlates = [...availablePlates].sort((a, b) =>
    a.plateId === preferredPlate ? -1 : b.plateId === preferredPlate ? 1 : a.plateId - b.plateId
  );

  // Always start with the stage's current primary slot
  pushIfFree(preferredPlate, preferredPos, true);
  for (const pl of orderedPlates) {
    const startPos = pl.plateId === preferredPlate ? preferredPos + 1 : 0;
    for (let pos = startPos; pos < pl.slotCount; pos += 1) {
      pushIfFree(pl.plateId, pos);
    }
    if (pl.plateId === preferredPlate) {
      for (let pos = 0; pos < preferredPos; pos += 1) {
        pushIfFree(pl.plateId, pos);
      }
    }
  }

  const chosen = candidates.slice(0, Math.min(count, candidates.length));
  const usedCount = Math.max(1, chosen.length);
  const neededPerSlot = neededMl / usedCount;
  // Round fill up cleanly to nearest 0.5 mL (bottles) or 1 mL (jars), never exceeding container capacity
  const step = sourceKind === 'jar' ? 1 : 0.5;
  const rawFill = Math.ceil((neededPerSlot + deadMl) / step) * step;
  const fillMl = Number(Math.min(cap, Math.max(deadMl + 1, rawFill)).toFixed(1));

  return chosen.map((slot) => ({
    sourceKind,
    sourcePlate: slot.plate,
    sourcePos: slot.pos,
    sourceFillMl: fillMl,
  }));
}

export function computeContainerSurfaceZ(kind: 'vial' | 'bottle' | 'jar', volumeUl: number): number {
  const geom = CONTAINER_GEOMETRY[kind];
  const h = Math.round(surfaceHeightExact(kind, Math.max(0, Number(volumeUl) || 0)));
  return Math.max(880, Math.min(geom.bottom - 20, h));
}

/**
 * Given a target total dilution factor (e.g. 500x) and destination final volume (e.g. 1000 uL),
 * splits it cleanly into 1, 2, or 3 balanced serial stages so every sample aliquot stays
 * accurate (>= minAliquotUl, typically 15-20 uL).
 */
export function suggestAutoSplitFactors(
  totalFactor: number,
  finalVolumeUl = 1000,
  minAliquotUl = 15,
  maxStages = 3
): number[] {
  const target = Math.max(1.1, Number(totalFactor) || 10);
  const finalV = Math.max(100, Math.min(VIAL_CAPACITY_UL, Number(finalVolumeUl) || 1000));
  const maxSingleFactor = Math.max(2, Math.floor(finalV / Math.max(5, minAliquotUl)));

  if (target <= maxSingleFactor) {
    return [Number(target.toFixed(2))];
  }

  // Pick clean human-friendly factorizations when possible (e.g. 100 -> [10, 10], 500 -> [20, 25], 200 -> [10, 20], 1000 -> [25, 40])
  const niceFactors = [2, 4, 5, 8, 10, 12.5, 15, 20, 25, 30, 40, 50, 60, 80, 100];
  const pickTwoStage = (t: number): [number, number] | null => {
    let best: [number, number] | null = null;
    let bestBalance = Infinity;
    for (const f1 of niceFactors) {
      if (f1 > maxSingleFactor) continue;
      const f2 = t / f1;
      if (f2 >= 1.5 && f2 <= maxSingleFactor) {
        const isClean = Math.abs(f2 - Math.round(f2 * 2) / 2) < 1e-6;
        const balance = Math.abs(Math.log(f1 / f2)) + (isClean ? 0 : 0.45);
        if (balance < bestBalance) {
          bestBalance = balance;
          best = [Number(f1.toFixed(2)), Number(f2.toFixed(2))];
        }
      }
    }
    if (best) return best;
    const sq = Math.sqrt(t);
    if (sq <= maxSingleFactor) {
      const f1 = Number(sq.toFixed(2));
      const f2 = Number((t / f1).toFixed(2));
      return [f1, f2];
    }
    return null;
  };

  const two = pickTwoStage(target);
  if (two) return two;

  if (maxStages >= 3) {
    const cbrt = Math.cbrt(target);
    const f1 = Math.min(maxSingleFactor, Math.max(2, Math.round(cbrt)));
    const rem = target / f1;
    const pair = pickTwoStage(rem);
    if (pair) return [f1, pair[0], pair[1]];
    const f2 = Math.min(maxSingleFactor, Number(Math.sqrt(rem).toFixed(2)));
    const f3 = Number((target / (f1 * f2)).toFixed(2));
    return [f1, f2, f3];
  }

  const f1 = maxSingleFactor;
  const f2 = Number((target / f1).toFixed(2));
  return [f1, f2];
}

export function resolveStageVolumes(
  stage: NativeDilutionStageConfig,
  srcVolBeforeUl?: number
): {
  aliquotUl: number;
  solventUl: number;
  preDiluteSourceUl: number;
  finalVialUl: number;
} {
  const preDiluteSourceUl = Math.max(0, Number(stage.preDiluteSourceUl) || 0);
  const srcBefore = Math.max(0, Number(srcVolBeforeUl) || 0);
  const sourcePreDiluteFactor =
    preDiluteSourceUl > 0 && srcBefore > 0 ? (srcBefore + preDiluteSourceUl) / srcBefore : 1;

  if (stage.inputMode === 'factor') {
    const targetFactor = Math.max(1.01, Number(stage.targetFactor) || 10);
    const finalV = Math.max(10, Number(stage.finalVolumeUl) || 1000);
    const remainingTransferFactor = targetFactor / sourcePreDiluteFactor;

    // If in-source dilution alone already satisfies (or exceeds) the stage's target factor, no transfer is needed
    if (preDiluteSourceUl > 0 && remainingTransferFactor <= 1.001) {
      return {
        aliquotUl: 0,
        solventUl: 0,
        preDiluteSourceUl: Number(preDiluteSourceUl.toFixed(1)),
        finalVialUl: 0,
      };
    }

    // Round aliquot cleanly to 0.5 uL for >= 10 uL or 0.1 uL for < 10 uL
    const rawAliquot = finalV / Math.max(1.001, remainingTransferFactor);
    const aliquotUl =
      rawAliquot >= 10
        ? Math.max(1, Math.round(rawAliquot * 2) / 2)
        : Math.max(1, Math.round(rawAliquot * 10) / 10);
    const solventUl = Math.max(0, Number((finalV - aliquotUl).toFixed(1)));
    return {
      aliquotUl,
      solventUl,
      preDiluteSourceUl: Number(preDiluteSourceUl.toFixed(1)),
      finalVialUl: Number((aliquotUl + solventUl).toFixed(1)),
    };
  }

  const aliquotUl = Math.max(0, Number(stage.aliquotUl) || 0);
  const solventUl = Math.max(0, Number(stage.solventUl) || 0);
  return {
    aliquotUl: Number(aliquotUl.toFixed(1)),
    solventUl: Number(solventUl.toFixed(1)),
    preDiluteSourceUl: Number(preDiluteSourceUl.toFixed(1)),
    finalVialUl: Number((aliquotUl + solventUl).toFixed(1)),
  };
}

export function calculateNativeDilutionPlan(
  stages: NativeDilutionStageConfig[],
  wellCount: number,
  crudeVolumeUl: number
): NativeDilutionPlanSummary {
  const n = Math.max(1, Math.min(384, Math.round(wellCount || 54)));
  const crude = Math.max(0, Number(crudeVolumeUl) || 0);
  const warnings: string[] = [];

  // Track live liquid volume and cumulative dilution factor on each plate slot (0, 1, 2)
  const plateVolumeUl: Record<number, number> = { 0: crude, 1: 0, 2: 0 };
  const plateFactor: Record<number, number> = { 0: 1, 1: 1, 2: 1 };
  const plateHasSample: Record<number, boolean> = { 0: true, 1: false, 2: false };

  // Set initial crude volume on the first stage's source plate if it's not plate0
  if (stages.length > 0 && stages[0].srcPlate !== 0) {
    plateVolumeUl[stages[0].srcPlate] = crude;
    plateHasSample[stages[0].srcPlate] = true;
    plateVolumeUl[0] = 0;
    plateHasSample[0] = false;
  }

  const containerMap = new Map<
    string,
    {
      sourceKind: DilutionContainerKind;
      sourcePlate: number;
      sourcePos: number;
      solvent: string;
      fillMl: number;
      neededMl: number;
    }
  >();

  const totalTips = { 50: 0, 300: 0, 1000: 0 };
  let totalSeconds = 0;
  const solvedStages: SolvedStageResult[] = [];

  stages.forEach((stage, idx) => {
    const stageWarnings: string[] = [];
    // Track volume currently in source plate BEFORE resolving remaining transfer volumes
    const srcVolBefore = plateVolumeUl[stage.srcPlate] || 0;
    const { aliquotUl, solventUl, preDiluteSourceUl, finalVialUl } = resolveStageVolumes(stage, srcVolBefore);
    const srcVolAfterPre = srcVolBefore + preDiluteSourceUl;
    const sourcePreDiluteFactor =
      preDiluteSourceUl > 0 && srcVolBefore > 0 ? srcVolAfterPre / srcVolBefore : 1;
    const inSourceOnly = preDiluteSourceUl > 0 && aliquotUl === 0 && solventUl === 0;

    if (!inSourceOnly && stage.srcPlate === stage.dstPlate) {
      stageWarnings.push(`Stage ${idx + 1}: Source plate and destination plate must be different.`);
    }
    if (!plateHasSample[stage.srcPlate]) {
      stageWarnings.push(
        `Stage ${idx + 1}: Source plate${stage.srcPlate} has not received sample yet (check stage plate order).`
      );
    }

    if (preDiluteSourceUl > 0 && srcVolAfterPre > VIAL_CAPACITY_UL) {
      stageWarnings.push(
        `Stage ${idx + 1}: Pre-diluting plate${stage.srcPlate} reaches ${srcVolAfterPre.toFixed(0)} µL (exceeds 2000 µL vial max).`
      );
    }

    if (inSourceOnly) {
      if (stage.inputMode === 'factor' && sourcePreDiluteFactor > stage.targetFactor * 1.02) {
        stageWarnings.push(
          `Stage ${idx + 1}: In-source dilution alone is ${sourcePreDiluteFactor.toFixed(2)}× (already exceeds your ${stage.targetFactor}× target). Reduce in-source solvent or increase target factor.`
        );
      }
    } else {
      if (aliquotUl < 1) {
        stageWarnings.push(`Stage ${idx + 1}: Sample aliquot (${aliquotUl} µL) must be at least 1 µL.`);
      } else if (aliquotUl < 5) {
        stageWarnings.push(
          `Stage ${idx + 1}: Very small aliquot (${aliquotUl} µL) reduces pipetting accuracy. Consider splitting into 2 stages.`
        );
      }

      if (finalVialUl > VIAL_CAPACITY_UL) {
        stageWarnings.push(
          `Stage ${idx + 1}: Destination plate${stage.dstPlate} reaches ${finalVialUl.toFixed(0)} µL (exceeds 2000 µL 2 mL vial max).`
        );
      }

      if (aliquotUl > 0 && srcVolAfterPre - aliquotUl < CONTAINER_GEOMETRY.vial.deadVolumeUl) {
        stageWarnings.push(
          `Stage ${idx + 1}: Taking ${aliquotUl} µL from plate${stage.srcPlate} (${srcVolAfterPre.toFixed(0)} µL) leaves less than ${CONTAINER_GEOMETRY.vial.deadVolumeUl} µL dead volume.`
        );
      }
    }

    const transferStageFactor = aliquotUl > 0 ? finalVialUl / aliquotUl : 1;
    const stageFactor = sourcePreDiluteFactor * transferStageFactor;
    const parentFactor = (plateFactor[stage.srcPlate] || 1) * sourcePreDiluteFactor;
    const cumulativeFactor = parentFactor * transferStageFactor;

    // Update tracked plate volumes & factors
    plateVolumeUl[stage.srcPlate] = Math.max(0, srcVolAfterPre - aliquotUl);
    plateFactor[stage.srcPlate] = parentFactor;
    if (!inSourceOnly) {
      plateVolumeUl[stage.dstPlate] = finalVialUl;
      plateFactor[stage.dstPlate] = cumulativeFactor;
      plateHasSample[stage.dstPlate] = true;
    }

    const samplePasses = splitVolumeIntoPasses(aliquotUl, 1000);
    const solventPasses = splitVolumeIntoPasses(solventUl, 1000);
    const preDilutePasses = splitVolumeIntoPasses(preDiluteSourceUl, 1000);

    const sampleTipSize = samplePasses.length > 0 ? tipSize(Math.max(...samplePasses)) : null;
    const solventTipSize = solventPasses.length > 0 ? tipSize(Math.max(...solventPasses)) : null;
    const preDiluteTipSize = preDilutePasses.length > 0 ? tipSize(Math.max(...preDilutePasses)) : null;

    const stageTips = { 50: 0, 300: 0, 1000: 0 };
    if (preDiluteTipSize) stageTips[preDiluteTipSize] += 1;
    if (solventTipSize) {
      // Reuse the same solvent tip if pre-dilute used the exact same tip size & solvent
      if (!(preDiluteTipSize && preDiluteTipSize === solventTipSize)) {
        stageTips[solventTipSize] += 1;
      }
    }
    if (sampleTipSize) {
      stageTips[sampleTipSize] += stage.freshTipPerVial ? n : 1;
    }

    totalTips[50] += stageTips[50];
    totalTips[300] += stageTips[300];
    totalTips[1000] += stageTips[1000];

    const tipChangesCount = stageTips[50] + stageTips[300] + stageTips[1000];
    const mixPenalty = stage.mixAfter ? Math.max(1, stage.mixCycles || 3) * 1.8 : 0;
    const prewetPenalty = stage.prewet ? 2.5 : 0;
    const stageSeconds = Math.round(
      tipChangesCount * 22 +
        (preDilutePasses.length > 0 ? n * (9 + (preDilutePasses.length - 1) * 7) : 0) +
        (solventPasses.length > 0 ? n * (9 + (solventPasses.length - 1) * 7) : 0) +
        (samplePasses.length > 0 ? n * (11 + (samplePasses.length - 1) * 8 + mixPenalty + prewetPenalty) : 0)
    );
    totalSeconds += stageSeconds;

    const solventNeededMl = Number((((preDiluteSourceUl + solventUl) * n) / 1000).toFixed(2));
    const stageSources = getStageSolventSources(stage);
    const solventAllocations: Array<SolventSourceSlot & { allocatedMl: number }> = [];

    if (solventNeededMl > 0) {
      let remainingToAllocateMl = solventNeededMl;
      stageSources.forEach((src, srcIdx) => {
        const cKey = `${src.sourceKind}:${src.sourcePlate}:${src.sourcePos}`;
        const deadMl = nativeDiluterDeadVolumeMl(src.sourceKind);
        const fillMl = Math.max(0, Number(src.sourceFillMl) || 0);
        let existing = containerMap.get(cKey);
        if (existing) {
          if (existing.solvent !== stage.solvent) {
            stageWarnings.push(
              `Stage ${idx + 1}: Container plate${src.sourcePlate} pos ${src.sourcePos} is already assigned to ${existing.solvent}, not ${stage.solvent}.`
            );
          }
        } else {
          existing = {
            sourceKind: src.sourceKind,
            sourcePlate: src.sourcePlate,
            sourcePos: src.sourcePos,
            solvent: stage.solvent,
            fillMl,
            neededMl: 0,
          };
          containerMap.set(cKey, existing);
        }

        const isLast = srcIdx === stageSources.length - 1;
        let allocMl = 0;
        if (isLast) {
          allocMl = Number(Math.max(0, remainingToAllocateMl).toFixed(2));
        } else {
          const usableLeftMl = Math.max(0, existing.fillMl - deadMl - existing.neededMl);
          allocMl = Number(Math.min(remainingToAllocateMl, usableLeftMl).toFixed(2));
        }

        existing.neededMl = Number((existing.neededMl + allocMl).toFixed(2));
        remainingToAllocateMl = Math.max(0, Number((remainingToAllocateMl - allocMl).toFixed(2)));
        solventAllocations.push({ ...src, allocatedMl: allocMl });
      });
    }

    warnings.push(...stageWarnings);
    solvedStages.push({
      id: stage.id,
      label: stage.label || `Stage ${idx + 1}`,
      aliquotUl,
      solventUl,
      preDiluteSourceUl,
      finalVialUl,
      sourcePreDiluteFactor: Number(sourcePreDiluteFactor.toFixed(2)),
      transferStageFactor: Number(transferStageFactor.toFixed(2)),
      stageFactor: Number(stageFactor.toFixed(2)),
      cumulativeFactor: Number(cumulativeFactor.toFixed(2)),
      samplePasses,
      solventPasses,
      preDilutePasses,
      sampleTip: sampleTipSize ? (`${sampleTipSize}ul` as '50ul' | '300ul' | '1000ul') : null,
      solventTip: solventTipSize ? (`${solventTipSize}ul` as '50ul' | '300ul' | '1000ul') : null,
      preDiluteTip: preDiluteTipSize ? (`${preDiluteTipSize}ul` as '50ul' | '300ul' | '1000ul') : null,
      tipsNeeded: stageTips,
      solventNeededMl,
      solventAllocations,
      estimatedSeconds: stageSeconds,
      warnings: stageWarnings,
    });
  });

  const containers: SolventContainerUsage[] = Array.from(containerMap.entries()).map(([key, c]) => {
    const capacityMl = containerCapacityMl(c.sourceKind);
    const deadVolumeMl = nativeDiluterDeadVolumeMl(c.sourceKind);
    const requiredFillMl = Number((c.neededMl + deadVolumeMl).toFixed(2));
    const remainingMl = Number((c.fillMl - c.neededMl).toFixed(2));
    const startZ = computeContainerSurfaceZ(c.sourceKind, c.fillMl * 1000);
    const endZ = computeContainerSurfaceZ(c.sourceKind, Math.max(0, remainingMl) * 1000);

    let ok = true;
    if (c.fillMl > capacityMl) {
      ok = false;
      warnings.push(
        `${c.solvent} in ${c.sourceKind} plate${c.sourcePlate} pos ${c.sourcePos} fill (${c.fillMl.toFixed(1)} mL) exceeds ${capacityMl} mL container capacity.`
      );
    } else if (requiredFillMl > capacityMl) {
      ok = false;
      const hint =
        c.sourceKind === 'bottle'
          ? 'Split across multiple 40 mL bottles or switch to a 100 mL jar.'
          : 'Split across two 100 mL jars.';
      warnings.push(
        `${c.solvent} in ${c.sourceKind} plate${c.sourcePlate} pos ${c.sourcePos} needs ${requiredFillMl.toFixed(1)} mL (exceeds ${capacityMl} mL capacity). ${hint}`
      );
    } else if (c.fillMl < requiredFillMl) {
      ok = false;
      warnings.push(
        `${c.solvent} in ${c.sourceKind} plate${c.sourcePlate} pos ${c.sourcePos} has ${c.fillMl.toFixed(1)} mL filled, but needs at least ${requiredFillMl.toFixed(1)} mL (including ${deadVolumeMl} mL dead volume).`
      );
    }

    return {
      key,
      sourceKind: c.sourceKind,
      sourcePlate: c.sourcePlate,
      sourcePos: c.sourcePos,
      solvent: c.solvent,
      fillMl: c.fillMl,
      neededMl: c.neededMl,
      deadVolumeMl,
      requiredFillMl,
      capacityMl,
      remainingMl,
      startZ,
      endZ,
      ok,
    };
  });

  const finalFactorByPlate: Record<number, number> = {};
  for (const s of solvedStages) {
    const cfg = stages.find((st) => st.id === s.id);
    if (!cfg) continue;
    if (s.preDiluteSourceUl > 0) {
      finalFactorByPlate[cfg.srcPlate] = Number(plateFactor[cfg.srcPlate].toFixed(2));
    }
    if (s.aliquotUl > 0 || s.solventUl > 0) {
      finalFactorByPlate[cfg.dstPlate] = s.cumulativeFactor;
    }
  }

  const overallCumulativeFactor =
    solvedStages.length > 0 ? solvedStages[solvedStages.length - 1].cumulativeFactor : 1;

  return {
    wellCount: n,
    stages: solvedStages,
    containers,
    tips: totalTips,
    totalTips: totalTips[50] + totalTips[300] + totalTips[1000],
    estimatedSeconds: totalSeconds,
    estimatedLabel: formatDuration(totalSeconds),
    finalFactorByPlate,
    overallCumulativeFactor,
    warnings,
    ok: warnings.length === 0 && stages.length > 0,
  };
}

