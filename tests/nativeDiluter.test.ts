import { describe, expect, it } from 'vitest';
import {
  calculateNativeDilutionPlan,
  resolveStageVolumes,
  splitVolumeIntoPasses,
  suggestAutoSplitFactors,
  type NativeDilutionStageConfig,
} from '../src/engine/robotDiluter';

function makeStage(overrides: Partial<NativeDilutionStageConfig> = {}): NativeDilutionStageConfig {
  return {
    id: 's1',
    label: 'Stage 1',
    inputMode: 'factor',
    targetFactor: 20,
    finalVolumeUl: 1000,
    aliquotUl: 50,
    solventUl: 950,
    preDiluteSourceUl: 0,
    srcPlate: 0,
    dstPlate: 1,
    srcPresetId: 'default_54',
    dstPresetId: 'default_54',
    solvent: 'ethanol',
    sourceKind: 'jar',
    sourcePlate: 6,
    sourcePos: 0,
    sourceFillMl: 85,
    dispenseOrder: 'solvent_first',
    prewet: true,
    mixAfter: true,
    mixCycles: 3,
    freshTipPerVial: true,
    ...overrides,
  };
}

describe('Native Multi-Stage Diluter Engine', () => {
  it('converts target dilution factor and final volume into accurate aliquot + solvent volumes', () => {
    const solved = resolveStageVolumes(makeStage({ inputMode: 'factor', targetFactor: 20, finalVolumeUl: 1000 }));
    expect(solved.aliquotUl).toBe(50);
    expect(solved.solventUl).toBe(950);
    expect(solved.finalVialUl).toBe(1000);
  });

  it('auto-splits high target dilution factors into balanced serial stages with accurate aliquots', () => {
    expect(suggestAutoSplitFactors(20, 1000, 15, 2)).toEqual([20]);
    const split500 = suggestAutoSplitFactors(500, 1000, 15, 2);
    expect(split500.length).toBe(2);
    expect(split500[0] * split500[1]).toBeCloseTo(500, 1);
    expect(1000 / split500[0]).toBeGreaterThanOrEqual(15);
    expect(1000 / split500[1]).toBeGreaterThanOrEqual(15);
  });

  it('calculates serial 2-stage cumulative factor, jar consumption, and tip counts accurately', () => {
    const stage1 = makeStage({
      id: 's1',
      targetFactor: 20,
      finalVolumeUl: 1000,
      srcPlate: 0,
      dstPlate: 1,
      sourcePlate: 6,
      sourcePos: 0,
      sourceFillMl: 85,
    });
    const stage2 = makeStage({
      id: 's2',
      label: 'Stage 2',
      targetFactor: 25,
      finalVolumeUl: 1000,
      srcPlate: 1,
      dstPlate: 2,
      sourcePlate: 6,
      sourcePos: 1,
      sourceFillMl: 85,
    });
    const plan = calculateNativeDilutionPlan([stage1, stage2], 54, 500);
    expect(plan.ok).toBe(true);
    expect(plan.stages[0].stageFactor).toBe(20);
    expect(plan.stages[1].stageFactor).toBe(25);
    expect(plan.stages[1].cumulativeFactor).toBe(500);
    expect(plan.overallCumulativeFactor).toBe(500);
    // 54 fresh 50ul tips for stage 1 (50 uL) + 54 fresh 50ul tips for stage 2 (40 uL) = 108 x 50ul
    // 1 shared 1000ul tip per stage for solvent = 2 x 1000ul
    expect(plan.tips[50]).toBe(108);
    expect(plan.tips[1000]).toBe(2);
  });

  it('supports parallel dilutions from the same source plate into two destination plates', () => {
    const hplcStage = makeStage({
      id: 'hplc',
      label: 'HPLC 10x',
      targetFactor: 10,
      finalVolumeUl: 1000,
      srcPlate: 0,
      dstPlate: 1,
      sourcePlate: 6,
      sourcePos: 0,
      sourceFillMl: 95,
    });
    const uvStage = makeStage({
      id: 'uv',
      label: 'UV 50x',
      targetFactor: 50,
      finalVolumeUl: 1000,
      srcPlate: 0,
      dstPlate: 2,
      sourcePlate: 6,
      sourcePos: 1,
      sourceFillMl: 95,
    });
    const plan = calculateNativeDilutionPlan([hplcStage, uvStage], 24, 500);
    expect(plan.ok).toBe(true);
    expect(plan.finalFactorByPlate[1]).toBe(10);
    expect(plan.finalFactorByPlate[2]).toBe(50);
  });

  it('splits volumes > 1000 uL into balanced safe passes and flags jar shortfalls', () => {
    expect(splitVolumeIntoPasses(1400, 1000)).toEqual([700, 700]);
    const lowJar = makeStage({
      targetFactor: 20,
      finalVolumeUl: 1000,
      sourceFillMl: 20, // way below 54 * 0.95 mL = 51.3 mL + dead volume
    });
    const plan = calculateNativeDilutionPlan([lowJar], 54, 500);
    expect(plan.ok).toBe(false);
    expect(plan.warnings.some((w) => w.includes('needs at least'))).toBe(true);
  });
});
