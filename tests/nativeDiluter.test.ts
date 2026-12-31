import { describe, expect, it } from 'vitest';
import {
  calculateNativeDilutionPlan,
  containerCapacityMl,
  resolveStageVolumes,
  splitVolumeIntoPasses,
  suggestAutoSplitFactors,
  suggestSolventSplit,
  type NativeDilutionStageConfig,
} from '../src/engine/robotDiluter';
import { RobotSimulator } from '../src/engine/robotSimulator';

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

  it('supports 40 mL bottles up to 40 mL fill with 2.0 mL dead volume and flags >40 mL overflow', () => {
    expect(containerCapacityMl('bottle')).toBe(40);
    expect(containerCapacityMl('jar')).toBe(100);

    // 36 wells * 950 uL = 34.2 mL + 2.0 mL dead = 36.2 mL <= 40 mL bottle
    const singleBottle = makeStage({
      targetFactor: 20,
      finalVolumeUl: 1000,
      sourceKind: 'bottle',
      sourcePlate: 3,
      sourcePos: 0,
      sourceFillMl: 37,
    });
    const okPlan = calculateNativeDilutionPlan([singleBottle], 36, 500);
    expect(okPlan.ok).toBe(true);
    expect(okPlan.containers[0].capacityMl).toBe(40);
    expect(okPlan.containers[0].deadVolumeMl).toBe(2);
    expect(okPlan.containers[0].remainingMl).toBeCloseTo(2.8, 1);

    // Exceeding 40 mL capacity is rejected
    const overfilled = makeStage({
      sourceKind: 'bottle',
      sourcePlate: 3,
      sourcePos: 0,
      sourceFillMl: 42,
    });
    const badFillPlan = calculateNativeDilutionPlan([overfilled], 10, 500);
    expect(badFillPlan.ok).toBe(false);
    expect(badFillPlan.warnings.some((w) => w.includes('40 mL'))).toBe(true);
  });

  it('splits >35 mL solvent requirements across multiple 40 mL bottles and tracks sequential drawdown', () => {
    // 54 wells * 950 uL = 51.3 mL needed -> splits into 2 x 40 mL bottles (<= 35 mL each)
    const split = suggestSolventSplit({
      neededMl: 51.3,
      sourceKind: 'bottle',
      availablePlates: [{ plateId: 3, slotCount: 8 }],
      preferredPlate: 3,
      preferredPos: 0,
      maxFillPerContainerMl: 35,
      occupiedSlots: new Set(['3:1']), // skip occupied slot 3:1
    });
    expect(split.length).toBe(2);
    expect(split[0].sourcePlate).toBe(3);
    expect(split[0].sourcePos).toBe(0);
    expect(split[1].sourcePlate).toBe(3);
    expect(split[1].sourcePos).toBe(2); // skipped 3:1
    expect(split[0].sourceFillMl).toBeLessThanOrEqual(35);
    expect(split[1].sourceFillMl).toBeLessThanOrEqual(35);

    const stageSplit = makeStage({
      targetFactor: 20,
      finalVolumeUl: 1000,
      sourceKind: 'bottle',
      sourcePlate: split[0].sourcePlate,
      sourcePos: split[0].sourcePos,
      sourceFillMl: split[0].sourceFillMl,
      extraSolventSources: split.slice(1),
    });
    const plan = calculateNativeDilutionPlan([stageSplit], 54, 500);
    expect(plan.ok).toBe(true);
    expect(plan.containers.length).toBe(2);
    expect(plan.containers.every((c) => c.ok)).toBe(true);
    // Bottle #1 draws down to its 2.0 mL dead volume, remainder spills to Bottle #2
    expect(plan.containers[0].remainingMl).toBeCloseTo(2, 1);
    const totalAllocated = plan.stages[0].solventAllocations.reduce((s, a) => s + a.allocatedMl, 0);
    expect(totalAllocated).toBeCloseTo(51.3, 1);
  });

  it('switches bottles mid-plate in RobotSimulator once Bottle #1 reaches its 2.0 mL dead volume', () => {
    const sim = new RobotSimulator();
    sim.reset('right');
    sim.executeCommand('init_hardware', {});

    // 10 wells * 950 uL = 9.5 mL total. Bottle #1 has 6.0 mL (4.0 mL usable -> 4 wells = 3.8 mL, leaving 2.2 mL; 5th well needs 0.95+2.0=2.95 > 2.2 -> switches to Bottle #2!)
    const init = sim.initNativeDilutionJob({
      crude_volume_ul: 500,
      wells: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
      stages: [
        {
          label: 'Stage 1',
          src_plate: 0,
          dst_plate: 1,
          aliquot_ul: 50,
          solvent_ul: 950,
          pre_dilute_source_ul: 0,
          solvent: 'ethanol',
          source_kind: 'bottle',
          source_plate: 3,
          source_pos: 0,
          source_fill_ml: 6,
          solvent_sources: [
            { source_kind: 'bottle', source_plate: 3, source_pos: 0, source_fill_ml: 6 },
            { source_kind: 'bottle', source_plate: 3, source_pos: 1, source_fill_ml: 10 },
          ],
          dispense_order: 'solvent_first',
          prewet: false,
          mix_after: false,
          mix_cycles: 0,
          fresh_tip_per_vial: true,
        },
      ],
    });
    expect(init.ok).toBe(true);
    const solventOps = (init.ops || []).filter((o) => o.phase === 'solvent');
    expect(solventOps.length).toBe(10);
    // First 4 wells from plate3 pos 0, remaining 6 wells from plate3 pos 1
    expect(solventOps.slice(0, 4).every((o) => o.srcPlate === 3 && o.srcSlot === 0)).toBe(true);
    expect(solventOps.slice(4).every((o) => o.srcPlate === 3 && o.srcSlot === 1)).toBe(true);
  });

  it('computes remaining transfer from in-source pre-dilution in factor mode and supports in-source-only dilution', () => {
    // 500 uL crude + 500 uL in-source = 2x in source; 20x total stage target -> remaining transfer is 10x (100 uL + 900 uL = 1000 uL)
    const stageWithPre = makeStage({
      inputMode: 'factor',
      targetFactor: 20,
      finalVolumeUl: 1000,
      preDiluteSourceUl: 500,
      sourceKind: 'jar',
      sourcePlate: 6,
      sourcePos: 0,
      sourceFillMl: 95,
    });
    const plan = calculateNativeDilutionPlan([stageWithPre], 24, 500);
    expect(plan.ok).toBe(true);
    expect(plan.stages[0].sourcePreDiluteFactor).toBe(2);
    expect(plan.stages[0].transferStageFactor).toBe(10);
    expect(plan.stages[0].stageFactor).toBe(20);
    expect(plan.stages[0].aliquotUl).toBe(100);
    expect(plan.stages[0].solventUl).toBe(900);
    // Solvent needed includes BOTH 500 uL in-source + 900 uL destination = 1400 uL * 24 = 33.6 mL
    expect(plan.stages[0].solventNeededMl).toBeCloseTo(33.6, 1);
    expect(plan.finalFactorByPlate[0]).toBe(2);
    expect(plan.finalFactorByPlate[1]).toBe(20);

    // Pure in-source dilution: 500 uL crude + 500 uL in-source = 2x, target = 2x -> no transfer needed
    const inSourceOnlyStage = makeStage({
      inputMode: 'factor',
      targetFactor: 2,
      finalVolumeUl: 1000,
      preDiluteSourceUl: 500,
      sourceKind: 'bottle',
      sourcePlate: 3,
      sourcePos: 0,
      sourceFillMl: 30,
    });
    const inSourcePlan = calculateNativeDilutionPlan([inSourceOnlyStage], 24, 500);
    expect(inSourcePlan.ok).toBe(true);
    expect(inSourcePlan.stages[0].aliquotUl).toBe(0);
    expect(inSourcePlan.stages[0].solventUl).toBe(0);
    expect(inSourcePlan.stages[0].stageFactor).toBe(2);
    expect(inSourcePlan.finalFactorByPlate[0]).toBe(2);
    expect(inSourcePlan.finalFactorByPlate[1]).toBeUndefined();
  });
});
