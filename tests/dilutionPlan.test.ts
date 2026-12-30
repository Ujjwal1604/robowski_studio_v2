import { describe, it, expect } from 'vitest';
import { planDilutionSeries, formatPlanFactor, NICE_DILUTION_LADDER } from '../src/engine/predictor';

const wells = (...aus: number[]) =>
  aus.map((neatAu, i) => ({ wellLabel: `A${i + 1}`, containerId: i, neatAu }));

/** Every well lands inside the window, and says which factor put it there. */
const assertAllOnScale = (plan: ReturnType<typeof planDilutionSeries>) => {
  for (const step of plan.steps) {
    for (const w of step.wells) {
      expect(w.projectedAu, `${w.wellLabel} at ${step.factor}x`).toBeGreaterThanOrEqual(plan.targetMinAu - 1e-9);
      expect(w.projectedAu, `${w.wellLabel} at ${step.factor}x`).toBeLessThanOrEqual(plan.targetMaxAu + 1e-9);
      expect(w.projectedAu).toBeCloseTo(w.neatAu / step.factor, 9);
    }
  }
};

describe('Covering a plate with as few dilutions as possible', () => {
  it('uses one dilution when one will do', () => {
    // 0.3-0.8 spans a factor of 2.67, so anything inside that range shares a factor.
    const plan = planDilutionSeries(wells(10, 15, 20), { targetMinAu: 0.3, targetMaxAu: 0.8 });
    expect(plan.steps).toHaveLength(1);
    expect(plan.unplanned).toHaveLength(0);
    assertAllOnScale(plan);
  });

  it('beats one-dilution-per-well on the real plate from the screenshot', () => {
    // Six wells whose own best factors were 40x, 25x, 1x, 75x, 75x and 8x: six separate dilutions.
    const plan = planDilutionSeries(wells(22.4, 15, 0.6, 36.75, 35.25, 4.56), {
      targetMinAu: 0.3,
      targetMaxAu: 0.8,
    });
    expect(plan.unplanned).toHaveLength(0);
    expect(plan.wellsPlanned).toBe(6);
    expect(plan.steps.length).toBeLessThanOrEqual(3);
    assertAllOnScale(plan);
  });

  it('is minimal, not merely small', () => {
    // Three wells a decade apart cannot share a window spanning 2.67x, so three is the floor.
    const plan = planDilutionSeries(wells(0.5, 5, 50), { targetMinAu: 0.3, targetMaxAu: 0.8 });
    expect(plan.steps).toHaveLength(3);
    assertAllOnScale(plan);
  });

  it('puts every well in exactly one step', () => {
    const plan = planDilutionSeries(wells(0.6, 2, 7, 22, 60, 180), { targetMinAu: 0.3, targetMaxAu: 0.8 });
    const seen = plan.steps.flatMap((s) => s.wells.map((w) => w.containerId));
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.length + plan.unplanned.length).toBe(6);
    assertAllOnScale(plan);
  });

  it('only ever picks factors off the bench ladder', () => {
    const plan = planDilutionSeries(wells(0.9, 3.3, 11, 47, 130), { targetMinAu: 0.3, targetMaxAu: 0.8 });
    for (const s of plan.steps) expect(NICE_DILUTION_LADDER).toContain(s.factor);
  });

  it('orders the steps weakest first, the order you would make them in', () => {
    const plan = planDilutionSeries(wells(90, 0.5, 9), { targetMinAu: 0.3, targetMaxAu: 0.8 });
    const factors = plan.steps.map((s) => s.factor);
    expect([...factors].sort((a, b) => a - b)).toEqual(factors);
  });

  it('widening the window needs no more dilutions, and usually fewer', () => {
    const sample = wells(0.6, 2, 7, 22, 60, 180);
    const narrow = planDilutionSeries(sample, { targetMinAu: 0.4, targetMaxAu: 0.6 });
    const wide = planDilutionSeries(sample, { targetMinAu: 0.2, targetMaxAu: 1.0 });
    expect(wide.steps.length).toBeLessThanOrEqual(narrow.steps.length);
  });
});

describe('Wells no dilution can rescue', () => {
  it('flags one too faint to reach the window, and says why', () => {
    const plan = planDilutionSeries(wells(0.04, 10), { targetMinAu: 0.3, targetMaxAu: 0.8 });
    expect(plan.unplanned).toHaveLength(1);
    expect(plan.unplanned[0].reason).toBe('too-faint');
    expect(plan.unplanned[0].note).toMatch(/longer path/);
    // The rest of the plate is still planned.
    expect(plan.steps).toHaveLength(1);
  });

  it('flags one too strong for the ladder, and suggests two steps', () => {
    const plan = planDilutionSeries(wells(80_000, 10), { targetMinAu: 0.3, targetMaxAu: 0.8 });
    expect(plan.unplanned).toHaveLength(1);
    expect(plan.unplanned[0].reason).toBe('too-strong');
    expect(plan.unplanned[0].note).toMatch(/two steps/);
  });

  it('treats a well with no predicted absorbance as unplanned rather than dividing by zero', () => {
    const plan = planDilutionSeries(wells(0, 10), { targetMinAu: 0.3, targetMaxAu: 0.8 });
    expect(plan.unplanned).toHaveLength(1);
    expect(plan.steps).toHaveLength(1);
    assertAllOnScale(plan);
  });

  it('returns an empty plan for an empty plate instead of throwing', () => {
    const plan = planDilutionSeries([], {});
    expect(plan.steps).toHaveLength(0);
    expect(plan.unplanned).toHaveLength(0);
    expect(plan.wellsPlanned).toBe(0);
  });
});

describe('Wells whose signal changes as the reaction runs', () => {
  // Sizing on the strongest the well can get keeps the detector off its ceiling and says nothing
  // about whether a signal survives. These pin the other end.
  const swinging = (strong: number, weak: number) => [
    { wellLabel: 'A1', containerId: 0, neatAu: strong, neatAuMin: weak },
  ];

  it('picks a factor that reads at both ends, not just the strong one', () => {
    // 20 AU fading to 10 AU. Sizing on 20 alone would allow 50x, which reads 0.20 at the weak end.
    const plan = planDilutionSeries(swinging(20, 10), { targetMinAu: 0.3, targetMaxAu: 0.8 });
    expect(plan.unplanned).toHaveLength(0);
    const w = plan.steps[0].wells[0];
    expect(w.projectedAu).toBeLessThanOrEqual(0.8 + 1e-9);
    expect(w.projectedMinAu).toBeGreaterThanOrEqual(0.3 - 1e-9);
  });

  it('still plans a swing wider than the window, and flags it rather than refusing', () => {
    // 0.8/0.3 is 2.67x of room; a 10x swing cannot fit however it is diluted. Refusing would drop
    // most of a working plate, since any reaction building a strong new band swings further.
    const plan = planDilutionSeries(swinging(100, 10), { targetMinAu: 0.3, targetMaxAu: 0.8 });
    expect(plan.unplanned).toHaveLength(0);
    expect(plan.steps).toHaveLength(1);
    const w = plan.steps[0].wells[0];
    expect(w.readableAtBothEnds).toBe(false);
    // The hard requirement still holds: never over the ceiling.
    expect(w.projectedAu).toBeLessThanOrEqual(0.8 + 1e-9);
    expect(w.projectedMinAu).toBeLessThan(0.3);
  });

  it('marks a well readable at both ends when it does fit', () => {
    const plan = planDilutionSeries(swinging(20, 10), { targetMinAu: 0.3, targetMaxAu: 0.8 });
    expect(plan.steps[0].wells[0].readableAtBothEnds).toBe(true);
  });

  it('widening the window turns a flagged well into a clean one', () => {
    const narrow = planDilutionSeries(swinging(30, 10), { targetMinAu: 0.4, targetMaxAu: 0.6 });
    const wide = planDilutionSeries(swinging(30, 10), { targetMinAu: 0.1, targetMaxAu: 1.0 });
    expect(narrow.steps[0].wells[0].readableAtBothEnds).toBe(false);
    expect(wide.steps[0].wells[0].readableAtBothEnds).toBe(true);
  });

  it('never sacrifices the ceiling to chase an unreachable weak end', () => {
    // The weak end is hopeless at 1000x down; the factor must still respect the ceiling and not
    // drift weaker in a doomed attempt to lift it.
    const plan = planDilutionSeries(swinging(500, 0.5), { targetMinAu: 0.3, targetMaxAu: 0.8 });
    const w = plan.steps[0].wells[0];
    expect(w.readableAtBothEnds).toBe(false);
    expect(w.projectedAu).toBeLessThanOrEqual(0.8 + 1e-9);
    expect(w.projectedAu).toBeGreaterThanOrEqual(0.3 - 1e-9);
  });

  it('leaves a well that does not change exactly as it was', () => {
    const withMin = planDilutionSeries(swinging(20, 20), { targetMinAu: 0.3, targetMaxAu: 0.8 });
    const without = planDilutionSeries([{ wellLabel: 'A1', containerId: 0, neatAu: 20 }], {
      targetMinAu: 0.3, targetMaxAu: 0.8,
    });
    expect(withMin.steps[0].factor).toBe(without.steps[0].factor);
    expect(without.steps[0].wells[0].projectedMinAu).toBe(without.steps[0].wells[0].projectedAu);
    expect(without.steps[0].wells[0].readableAtBothEnds).toBe(true);
  });

  it('ignores a weak end above the strong end rather than inverting the window', () => {
    const plan = planDilutionSeries(swinging(10, 999), { targetMinAu: 0.3, targetMaxAu: 0.8 });
    expect(plan.unplanned).toHaveLength(0);
    expect(plan.steps[0].wells[0].projectedMinAu).toBeLessThanOrEqual(
      plan.steps[0].wells[0].projectedAu + 1e-9
    );
  });

  it('still groups wells that share a workable factor', () => {
    const plan = planDilutionSeries(
      [
        { wellLabel: 'A1', containerId: 0, neatAu: 20, neatAuMin: 12 },
        { wellLabel: 'A2', containerId: 1, neatAu: 18, neatAuMin: 11 },
      ],
      { targetMinAu: 0.3, targetMaxAu: 0.8 }
    );
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0].wells).toHaveLength(2);
  });
});

describe('How a factor is written', () => {
  it('calls 1x neat, because that is what you do', () => {
    expect(formatPlanFactor(1)).toBe('1× (neat)');
  });

  it('keeps halves and drops trailing zeroes', () => {
    expect(formatPlanFactor(25)).toBe('25×');
    expect(formatPlanFactor(2.5)).toBe('2.5×');
  });
});
