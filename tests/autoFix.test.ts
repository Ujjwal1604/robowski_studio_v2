import { describe, it, expect } from 'vitest';
import { suggestFixes, explainNoFix } from '../src/engine/autoFix';

describe('Auto-Fix Solver & Diagnostics', () => {
  it('returns empty fixes when there are no blocking issues', () => {
    const data = {
      vialVolume: 500,
      threshold: 50,
      dilutionFactor: 5,
      reactionSolvent: 'ethanol',
      leftoverMl: 2,
      reagents: [
        { code: 'R1', stock: 100, min: 20, step: 1, max: 20 },
        { code: 'R2', stock: 100, min: 20, step: 1, max: 20 },
      ],
    };
    const fixes = suggestFixes(data);
    expect(fixes).toEqual([]);
  });

  it('suggests raising stock concentration when transfer volumes exceed vial capacity', () => {
    // 500 µL vial, but reagents add up to 300 + 300 = 600 µL -> negative solvent
    const data = {
      vialVolume: 500,
      threshold: 50,
      dilutionFactor: 5,
      reactionSolvent: 'ethanol',
      leftoverMl: 2,
      reagents: [
        { code: 'R1', stock: 100, min: 60, step: 1, max: 60 },
        { code: 'R2', stock: 100, min: 60, step: 1, max: 60 },
      ],
    };
    const fixes = suggestFixes(data);
    expect(fixes.length).toBeGreaterThan(0);
    const stockFix = fixes.find((f) => f.kind === 'stock');
    expect(stockFix).toBeDefined();
    expect(stockFix!.patch.stocks).toBeDefined();
  });

  it('explains the reason when no single fix is possible', () => {
    const data = {
      vialVolume: 500,
      threshold: 50,
      dilutionFactor: 5,
      reactionSolvent: 'ethanol',
      leftoverMl: 2,
      reagents: [
        { code: 'R1', stock: 100, min: 60, step: 1, max: 60 },
        { code: 'R2', stock: 100, min: 60, step: 1, max: 60 },
      ],
    };
    const reasons = explainNoFix(data);
    expect(reasons.length).toBeGreaterThan(0);
    expect(reasons.some((r) => r.includes('undiluted stocks') || r.includes('Vial'))).toBe(true);
  });

  it('suggests multiple combined multi-parameter fixes when no single change clears all blockers', () => {
    // Vial 500 µL, threshold 50 µL:
    // R1 stock 100 mM, target 110 mM -> 550 µL (> 500 µL vial)
    // R2 stock 100 mM, target 110 mM -> 550 µL (> 500 µL vial)
    // NO single change can fix this (even infinite stock for one reagent still leaves 550 µL for the other).
    // Combined changes (e.g. raising both R1 and R2 stocks together) clear every blocking issue.
    const data = {
      vialVolume: 500,
      threshold: 50,
      dilutionFactor: 5,
      reactionSolvent: 'ethanol',
      leftoverMl: 2,
      reagents: [
        { code: 'R1', stock: 100, min: 110, step: 1, max: 110 },
        { code: 'R2', stock: 100, min: 110, step: 1, max: 110 },
      ],
    };

    const fixes = suggestFixes(data);
    expect(fixes.length).toBeGreaterThanOrEqual(1);
    expect(fixes.every((f) => (f.changeCount ?? 1) >= 2)).toBe(true);
    expect(
      fixes.some((f) => f.patch.stocks && Object.keys(f.patch.stocks).length >= 2)
    ).toBe(true);
  });

  it('suggests diverse combined fixes when a 3-reagent range conflict cannot be fixed by any single change', () => {
    // 3 reagents at 100 mM stock, range 10..70 mM in a 500 µL vial (threshold 50 µL):
    // At (70, 70, 70) direct volumes are 350 + 350 + 350 = 1050 µL (> 500 µL vial).
    // No single stock, vial, threshold, or dilution factor change alone can clear all vials.
    const data = {
      vialVolume: 500,
      threshold: 50,
      dilutionFactor: 5,
      reactionSolvent: 'ethanol',
      leftoverMl: 2,
      reagents: [
        { code: 'R1', stock: 100, min: 10, step: 60, max: 70 },
        { code: 'R2', stock: 100, min: 10, step: 60, max: 70 },
        { code: 'R3', stock: 100, min: 10, step: 60, max: 70 },
      ],
    };

    const fixes = suggestFixes(data);
    expect(fixes.length).toBeGreaterThanOrEqual(1);
    expect(fixes.every((f) => (f.changeCount ?? 1) >= 2)).toBe(true);
    // Uniform 3-stock change should be formatted concisely instead of repeating each reagent
    expect(fixes.some((f) => /All 3 stocks \d+ → \d+ mM/.test(f.label))).toBe(true);
    // Should not include dominated supersets of an already-working "All 3 stocks" fix
    const allStocksFix = fixes.find(
      (f) => f.patch.stocks && Object.keys(f.patch.stocks).length === 3 && f.patch.vialVolume == null && f.patch.threshold == null
    );
    if (allStocksFix) {
      const dominated = fixes.find(
        (f) =>
          f !== allStocksFix &&
          f.patch.stocks &&
          Object.keys(f.patch.stocks).length === 3 &&
          JSON.stringify(f.patch.stocks) === JSON.stringify(allStocksFix.patch.stocks) &&
          (f.patch.vialVolume != null || f.patch.threshold != null) &&
          f.warns >= allStocksFix.warns
      );
      expect(dominated).toBeUndefined();
    }
  });
});

