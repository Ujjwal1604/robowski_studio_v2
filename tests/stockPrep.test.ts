import { describe, it, expect } from 'vitest';
import {
  allocateBottles,
  buildStockPrepPlan,
  bottleSchedule,
  defaultStockPrepSettings,
  densityAssumptionError,
  soluteVolumeError,
  dissolveForMass,
  minimumWeighableMassMg,
  soluteVolumeUl,
  solventPasses,
  suggestMassFor,
  totalVolumeForMassUl,
  uncorrectedDilutionError,
  volumetricMassMg,
  type StockPrepSettings,
  type StockPrepSubstrate,
} from '../src/engine/stockPrep';

// A light, ordinary organic solid: MW 200, density 1.3 g/mL.
const SUB: StockPrepSubstrate = { id: 's1', name: 'test substrate', molarMass: 200, solidDensity: 1.3 };
// Same thing but with no density on file, so the assumed 1.3 is used.
const UNKNOWN: StockPrepSubstrate = { id: 's2', name: 'unknown density', molarMass: 200 };

const settings = (over: Partial<StockPrepSettings> = {}): StockPrepSettings => ({
  ...defaultStockPrepSettings(),
  targetConcentrationMm: 50,
  targetVolumeUl: 1000,
  ...over,
});

describe('you ask for a volume, the app suggests a mass', () => {
  it('suggests C x M x V', () => {
    // 50 mM x 200 g/mol x 1 mL = 10 mg
    expect(suggestMassFor(SUB, settings()).suggestedMg).toBeCloseTo(10, 6);
    expect(suggestMassFor(SUB, settings({ targetVolumeUl: 500 })).suggestedMg).toBeCloseTo(5, 6);
    expect(suggestMassFor({ ...SUB, molarMass: 400 }, settings()).suggestedMg).toBeCloseTo(20, 6);
  });

  it('weighing the suggested mass hits the target concentration exactly', () => {
    const st = settings();
    const d = dissolveForMass(suggestMassFor(SUB, st).suggestedMg, SUB, st);
    expect(d.resultingConcentrationMm).toBeCloseTo(50, 1);
    expect(d.totalVolumeUl).toBeCloseTo(1000, 0);
  });

  it('weighing 5% under still gives a FULL vial, at a lower concentration', () => {
    // This is the point of fixing the volume: you never end up short of stock.
    const d = dissolveForMass(9.5, SUB, settings());
    expect(d.totalVolumeUl).toBeCloseTo(1000, 0);
    expect(d.solventVolumeUl).toBe(993);
    expect(d.resultingConcentrationMm).toBeCloseTo(47.4854, 3);
  });

  it('weighing over gives a full vial at a higher concentration', () => {
    const d = dissolveForMass(10.5, SUB, settings());
    expect(d.totalVolumeUl).toBeCloseTo(1000, 0);
    expect(d.resultingConcentrationMm).toBeGreaterThan(50);
    expect(d.resultingConcentrationMm).toBeCloseTo(52.5, 1);
  });

  it('the volume asked for is always what comes out, whatever the mass', () => {
    const st = settings();
    for (const m of [6, 8, 10, 12, 14]) {
      expect(dissolveForMass(m, SUB, st).totalVolumeUl).toBeCloseTo(1000, 0);
    }
  });

  it('refuses a vial volume the vial itself cannot hold', () => {
    // Two passes is only an inconvenience, so that one is a warning (see the hold-mode tests).
    // More solvent than the vial holds is not, and stays a refusal.
    const s = suggestMassFor(SUB, settings({ targetVolumeUl: 2500 }));
    expect(s.feasible).toBe(false);
    expect(s.reason).toContain('vial');
  });

  it('says so when the suggested mass is too small for the balance', () => {
    // 200 uL of 50 mM MW 200 is only 2 mg; 0.1 mg readability needs 14.1 mg for 1%.
    const s = suggestMassFor(SUB, settings({ targetVolumeUl: 200 }));
    expect(s.suggestedMg).toBeCloseTo(2, 6);
    expect(s.minimumMg).toBeCloseTo(14.142, 2);
    expect(s.reason).toContain('balance');
  });

  it('refuses a substrate with no molar mass instead of guessing', () => {
    const s = suggestMassFor({ id: 'x', name: 'unknown', molarMass: 0 }, settings());
    expect(s.feasible).toBe(false);
    expect(s.reason).toContain('molar mass');
  });
});

describe('solute volume arithmetic', () => {
  it('the solid occupies mass / density, in uL', () => {
    expect(soluteVolumeUl(10, 1.3)).toBeCloseTo(7.6923, 3);
  });

  it('10 mg of MW 200 would make exactly 1 mL of 50 mM', () => {
    expect(totalVolumeForMassUl(10, 200, 50)).toBeCloseTo(1000, 6);
  });

  it('ignoring the solid volume leaves the stock 0.763% dilute', () => {
    const err = uncorrectedDilutionError(50, 200, 1.3);
    expect(err).toBeLessThan(0); // always too dilute, never too concentrated
    expect(err * 100).toBeCloseTo(-0.7634, 3);
  });

  it('the correction subtracts the solid volume from the solvent', () => {
    const corrected = dissolveForMass(10, SUB, settings());
    const not = dissolveForMass(10, SUB, settings({ correctForSoluteVolume: false }));
    expect(corrected.solventVolumeUl).toBe(992);
    expect(not.solventVolumeUl).toBe(1000);
    // Without the correction the vial overfills and the stock reads low.
    expect(not.totalVolumeUl).toBeCloseTo(1007.69, 1);
    expect(not.resultingConcentrationMm).toBeLessThan(corrected.resultingConcentrationMm);
  });
});

describe('error in concentration from the volume the solute occupies', () => {
  it('is how dilute the stock would be if the solid took up no room', () => {
    // A vial is not a volumetric flask: 10 mg of solid at 1.3 g/mL adds 7.69 uL of its own.
    const err = soluteVolumeError(SUB, settings());
    expect(err.ifIgnoredPct).toBeCloseTo(-0.7634, 3);
  });

  it('is always negative, because ignoring volume can only ever make a stock weaker', () => {
    for (const M of [100, 200, 350, 500]) {
      for (const rho of [0.9, 1.3, 2.0, 4.93]) {
        const e = soluteVolumeError({ ...SUB, molarMass: M, solidDensity: rho }, settings());
        expect(e.ifIgnoredPct).toBeLessThan(0);
      }
    }
  });

  it('grows with molar mass and concentration, and not with batch size', () => {
    const base = soluteVolumeError(SUB, settings());
    const heavy = soluteVolumeError({ ...SUB, molarMass: 400 }, settings());
    const strong = soluteVolumeError(SUB, settings({ targetConcentrationMm: 100 }));
    expect(heavy.ifIgnoredPct).toBeCloseTo(-1.5152, 3);
    expect(Math.abs(heavy.ifIgnoredPct)).toBeGreaterThan(Math.abs(base.ifIgnoredPct));
    expect(Math.abs(strong.ifIgnoredPct)).toBeGreaterThan(Math.abs(base.ifIgnoredPct));
    // Making a tenth as much changes nothing: the solid and the solvent scale together.
    const small = soluteVolumeError(SUB, settings({ targetVolumeUl: 100 }));
    expect(small.ifIgnoredPct).toBeCloseTo(base.ifIgnoredPct, 6);
  });

  it('is much smaller for a dense solid, which takes less room for the same moles', () => {
    const iodine = soluteVolumeError(
      { id: 'i', name: 'iodine', molarMass: 253.81, solidDensity: 4.93 },
      settings()
    );
    expect(iodine.ifIgnoredPct).toBeCloseTo(-0.2568, 3);
    expect(Math.abs(iodine.ifIgnoredPct)).toBeLessThan(
      Math.abs(soluteVolumeError(SUB, settings()).ifIgnoredPct)
    );
  });

  it('leaves nothing behind when the density is known', () => {
    const err = soluteVolumeError(SUB, settings());
    expect(err.assumed).toBe(false);
    expect(err.residualPct).toBe(0);
  });

  it('leaves a small band behind when the density had to be assumed', () => {
    const err = soluteVolumeError(UNKNOWN, settings());
    expect(err.assumed).toBe(true);
    expect(err.lowPct).toBeCloseTo(-0.2302, 3); // true density as low as 1.0
    expect(err.highPct).toBeCloseTo(0.1444, 3); // as high as 1.6
    expect(err.residualPct).toBeCloseTo(0.2302, 3);
    // Correcting with a guess still beats not correcting, by about threefold.
    expect(err.residualPct).toBeLessThan(Math.abs(err.ifIgnoredPct));
  });

  it('carries the whole error when the correction is switched off', () => {
    const err = soluteVolumeError(UNKNOWN, settings({ correctForSoluteVolume: false }));
    expect(err.residualPct).toBeCloseTo(Math.abs(err.ifIgnoredPct), 6);
    expect(err.residualPct).toBeCloseTo(0.7634, 3);
  });

  it('matches what dissolveForMass actually produces when the correction is off', () => {
    // The predicted error has to show up in the real numbers, not just in its own formula.
    const st = settings({ correctForSoluteVolume: false });
    const d = dissolveForMass(suggestMassFor(SUB, st).suggestedMg, SUB, st);
    const actualPct = ((d.resultingConcentrationMm - st.targetConcentrationMm) / st.targetConcentrationMm) * 100;
    expect(actualPct).toBeCloseTo(soluteVolumeError(SUB, st).ifIgnoredPct, 2);
  });
});

describe('solvent bottles', () => {
  const bottle = (plateId: number, containerId: number, fillMl = 40) => ({ plateId, containerId, fillMl });

  it('a 40 mL bottle gives 39 mL after its measured 1 mL dead volume', () => {
    const { usageUl, unserved } = allocateBottles([39000], [bottle(3, 0)]);
    expect(unserved).toBe(0);
    expect(usageUl[0]).toBe(39000);
  });

  it('two bottles cover a full plate of 54 vials at 1 mL each', () => {
    const needs = Array.from({ length: 54 }, () => 1000);
    const { unserved, usageUl } = allocateBottles(needs, [bottle(3, 0), bottle(3, 1)]);
    expect(unserved).toBe(0);
    expect(usageUl[0] + usageUl[1]).toBe(54000);
  });

  it('never splits one vial across two bottles, abandoning the remainder instead', () => {
    const { assignment, usageUl, unserved } = allocateBottles(
      [900, 900],
      [bottle(3, 0, 2), bottle(3, 1, 2)]
    );
    expect(assignment).toEqual([0, 1]);
    expect(usageUl).toEqual([900, 900]); // 100 uL left in each, not topped up from the next
    expect(unserved).toBe(0);
  });

  it('reports vials it cannot serve rather than silently short-filling them', () => {
    const { unserved, assignment } = allocateBottles([900, 900, 900], [bottle(3, 0, 2), bottle(3, 1, 2)]);
    expect(unserved).toBe(1);
    expect(assignment[2]).toBe(null);
  });
});

describe('volumetric flask route', () => {
  it('asks for the plain stoichiometric mass, with no solute-volume correction', () => {
    expect(volumetricMassMg(200, 50, 1)).toBeCloseTo(10, 6);
    expect(volumetricMassMg(200, 50, 10)).toBeCloseTo(100, 6);
  });

  it('agrees with the vial route on the mass to aim for', () => {
    // Both routes weigh the same thing; they differ only in how the volume is made up.
    expect(volumetricMassMg(200, 50, 1)).toBeCloseTo(suggestMassFor(SUB, settings()).suggestedMg, 6);
  });
});

describe('whole batch plan', () => {
  const subs: StockPrepSubstrate[] = [
    { id: 'a', name: 'alpha', molarMass: 200, solidDensity: 1.3 },
    { id: 'b', name: 'beta', molarMass: 350, solidDensity: 1.2 },
    { id: 'c', name: 'gamma', molarMass: 150 }, // no density -> assumed
  ];

  const plan = (massesMg?: Record<string, number>, over: Partial<StockPrepSettings> = {}) =>
    buildStockPrepPlan({
      substrates: subs,
      settings: settings(over),
      bottles: [{ plateId: 3, containerId: 0, fillMl: 40 }],
      massesMg,
      vialPlates: [0],
    });

  it('suggests a mass for every substrate and keeps unweighed ones free of volumes', () => {
    const p = plan();
    expect(p.vials).toHaveLength(3);
    expect(p.vials.every((v) => v.suggestion.feasible)).toBe(true);
    expect(p.vials.map((v) => v.suggestion.suggestedMg)).toEqual([10, 17.5, 7.5]);
    expect(p.vials.every((v) => v.solventVolumeUl === undefined)).toBe(true);
    expect(p.totalSolventUl).toBe(0);
  });

  it('carries a solute volume error for each substrate', () => {
    const p = plan();
    // Every substrate would be too dilute if the solid's own volume were ignored.
    for (const v of p.vials) expect(v.soluteVolumeError.ifIgnoredPct).toBeLessThan(0);
    expect(p.vials[0].soluteVolumeError.residualPct).toBe(0); // density known
    expect(p.vials[1].soluteVolumeError.residualPct).toBe(0); // density known
    expect(p.vials[2].soluteVolumeError.residualPct).toBeGreaterThan(0); // assumed
    expect(p.vials[2].soluteVolumeError.assumed).toBe(true);
  });

  it('flags the substrate whose density had to be assumed', () => {
    const p = plan({ a: 10, b: 17.5, c: 7.5 });
    expect(p.vials[0].densityAssumed).toBe(false);
    expect(p.vials[2].densityAssumed).toBe(true);
    expect(p.vials[2].warnings.join(' ')).toContain('assumed');
  });

  it('carries on onto the next plate instead of failing past 54 vials', () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ ...subs[0], id: `s${i}`, name: `s${i}` }));
    const p = buildStockPrepPlan({
      substrates: many,
      settings: settings(),
      bottles: [{ plateId: 3, containerId: 0, fillMl: 40 }, { plateId: 3, containerId: 1, fillMl: 40 }],
    });
    expect(p.vials.every((v) => v.placed)).toBe(true);
    expect(p.warnings.join(' ')).not.toContain('nowhere');
    expect(p.vials[53]).toMatchObject({ plateId: 0, slot: 53 }); // last slot of the first rack
    expect(p.vials[54]).toMatchObject({ plateId: 1, slot: 0 }); // spills onto the next rack
    expect(p.vials[59]).toMatchObject({ plateId: 1, slot: 5 });
  });

  it('never gives two vials the same deck position', () => {
    const many = Array.from({ length: 162 }, (_, i) => ({ ...subs[0], id: `s${i}`, name: `s${i}` }));
    const p = buildStockPrepPlan({ substrates: many, settings: settings(), bottles: [] });
    const seen = new Set(p.vials.map((v) => `${v.plateId}:${v.slot}`));
    expect(seen.size).toBe(162); // all three racks, every slot distinct
    expect(p.vials.every((v) => v.placed)).toBe(true);
  });

  it('says plainly when the deck is genuinely full', () => {
    const many = Array.from({ length: 163 }, (_, i) => ({ ...subs[0], id: `s${i}`, name: `s${i}` }));
    const p = buildStockPrepPlan({ substrates: many, settings: settings(), bottles: [] });
    expect(p.vials.filter((v) => v.placed)).toHaveLength(162);
    expect(p.vials[162].placed).toBe(false);
    expect(p.warnings.join(' ')).toContain('nowhere to go');
  });

  it('starting on a later plate leaves fewer slots, and says so', () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ ...subs[0], id: `s${i}`, name: `s${i}` }));
    const p = buildStockPrepPlan({
      substrates: many,
      settings: settings(),
      bottles: [],
      vialPlates: [2],
    });
    expect(p.vials.filter((v) => v.placed)).toHaveLength(54);
    expect(p.warnings.join(' ')).toContain('nowhere to go');
  });

  it('assigns deck positions in order and draws solvent from the bottle', () => {
    const p = plan({ a: 10, b: 17.5, c: 7.5 });
    expect(p.vials.map((v) => v.slot)).toEqual([0, 1, 2]);
    expect(p.vials.every((v) => v.plateId === 0)).toBe(true);
    expect(p.vials.every((v) => v.bottleIndex === 0)).toBe(true);
    expect(p.unservedVials).toBe(0);
  });

  it('every vial holds the volume asked for, whatever was weighed', () => {
    const p = plan({ a: 8.4, b: 20.1, c: 6.7 });
    for (const v of p.vials) {
      expect(v.totalVolumeUl).toBeCloseTo(1000, 0);
    }
  });

  it('records the real concentration rather than pretending it hit the target', () => {
    const p = plan({ a: 8.4 });
    // 8.4 mg instead of 10 is 16% under, so the stock is 16% weaker, and it says so.
    expect(p.vials[0].resultingConcentrationMm).toBeCloseTo(42, 0);
  });

  it('warns loudly when the mass gives a wildly different concentration', () => {
    const p = plan({ a: 40 });
    expect(p.vials[0].warnings.join(' ')).toContain('not 50 mM');
  });

  it('leaves a vial unserved rather than half-filling it when the bottle runs dry', () => {
    const many = Array.from({ length: 3 }, (_, i) => ({ ...subs[0], id: `s${i}`, name: `s${i}` }));
    const p = buildStockPrepPlan({
      substrates: many,
      settings: settings(),
      bottles: [{ plateId: 3, containerId: 0, fillMl: 2 }], // 1000 uL usable
      massesMg: { s0: 10, s1: 10, s2: 10 },
    });
    expect(p.unservedVials).toBe(2);
    expect(p.warnings.join(' ')).toContain('short');
  });
});

describe('filling a vial with the suggested mass instead of weighing it', () => {
  const sub: StockPrepSubstrate = { id: 'pta', name: 'p-toluic acid', molarMass: 136.15, solidDensity: 1.3 };

  it('lands on the target concentration, because that is what the suggestion is for', () => {
    const st = settings();
    const suggested = suggestMassFor(sub, st).suggestedMg;
    expect(suggested).toBeCloseTo(6.808, 3);
    const plan = buildStockPrepPlan({
      substrates: [sub],
      settings: st,
      bottles: [{ plateId: 3, containerId: 0, fillMl: 40 }],
      massesMg: { pta: suggested },
      assumedMassIds: ['pta'],
    });
    // 6.808 mg / 136.15 g/mol = 5.0004e-5 mol in 1.000 mL. Only the 0.0005 mg rounding is left.
    expect(plan.vials[0].resultingConcentrationMm).toBeCloseTo(50, 1);
    expect(plan.vials[0].totalVolumeUl).toBeCloseTo(1000, 0);
  });

  it('marks the vial as assumed, and leaves a real reading unmarked', () => {
    const plan = buildStockPrepPlan({
      substrates: [sub, { id: 'b', name: 'other', molarMass: 200, solidDensity: 1.3 }],
      settings: settings(),
      bottles: [{ plateId: 3, containerId: 0, fillMl: 40 }],
      massesMg: { pta: 6.808, b: 9.7 },
      assumedMassIds: ['pta'],
    });
    expect(plan.vials[0].massAssumed).toBe(true);
    expect(plan.vials[1].massAssumed).toBeFalsy();
  });

  it('changes no arithmetic: the same mass gives the same vial either way', () => {
    const base = {
      substrates: [sub],
      settings: settings(),
      bottles: [{ plateId: 3, containerId: 0, fillMl: 40 }],
      massesMg: { pta: 6.808 },
    };
    const weighed = buildStockPrepPlan(base).vials[0];
    const assumed = buildStockPrepPlan({ ...base, assumedMassIds: ['pta'] }).vials[0];
    expect(assumed.solventVolumeUl).toBe(weighed.solventVolumeUl);
    expect(assumed.resultingConcentrationMm).toBe(weighed.resultingConcentrationMm);
  });
});

describe('knowing when the robot moves to the next bottle', () => {
  const many = (n: number): StockPrepSubstrate[] =>
    Array.from({ length: n }, (_, i) => ({
      id: `s${i}`,
      name: `sub ${i}`,
      molarMass: 200,
      solidDensity: 1.3,
    }));

  const planFor = (n: number, bottleMl = 40) =>
    buildStockPrepPlan({
      substrates: many(n),
      settings: settings(),
      bottles: [
        { plateId: 3, containerId: 0, fillMl: bottleMl },
        { plateId: 3, containerId: 1, fillMl: bottleMl },
      ],
      massesMg: Object.fromEntries(many(n).map((s) => [s.id, 10])),
    });

  it('hands over only when what is left will not fill one more vial', () => {
    const plan = planFor(50);
    const stints = bottleSchedule(plan);
    const perVial = plan.vials[0].solventVolumeUl!;
    expect(stints[0].vials.length).toBeGreaterThan(30);
    // The whole point: the first bottle is used until the next vial would not fit.
    expect(stints[0].spareUl).toBeLessThan(perVial);
    expect(stints[1].vials.length).toBe(50 - stints[0].vials.length);
  });

  it('takes the dead volume off before deciding, because the tip cannot reach it', () => {
    const stints = bottleSchedule(planFor(50));
    // A 40 mL bottle holds 40 mL; 39 of them can be drawn.
    expect(stints[0].usableUl).toBe(39000);
  });

  it('says the least you can pour in, rounded up and with the dead volume in it', () => {
    const stints = bottleSchedule(planFor(50));
    const b = stints[0];
    expect(b.minimumFillMl * 1000).toBeGreaterThanOrEqual(b.drawnUl + 1000);
    expect(b.minimumFillMl).toBeLessThanOrEqual(40);
    // A bottle this batch never draws from needs nothing poured into it.
    expect(bottleSchedule(planFor(5)).find((s) => s.drawnUl === 0)!.minimumFillMl).toBe(0);
  });

  it('accounts for every vial exactly once', () => {
    const plan = planFor(50);
    const stints = bottleSchedule(plan);
    const ids = stints.flatMap((s) => s.vials.map((v) => v.substrateId));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBe(plan.vials.filter((v) => v.bottleIndex != null).length);
    expect(stints.reduce((a, s) => a + s.drawnUl, 0)).toBeCloseTo(plan.totalSolventUl, 2);
  });

  it('leaves a small batch entirely on the first bottle', () => {
    const stints = bottleSchedule(planFor(5));
    expect(stints[0].vials).toHaveLength(5);
    expect(stints[1].vials).toHaveLength(0);
    expect(stints[1].drawnUl).toBe(0);
  });
});

describe('what the balance reading is allowed to move', () => {
  // p-toluic acid at 50 mM. The suggestion for a 1000 uL vial is 6.808 mg; weigh 6.9 instead.
  const pta: StockPrepSubstrate = { id: 'pta', name: 'p-toluic acid', molarMass: 136.15, solidDensity: 1.3 };

  it('holding the volume: a full vial, and the concentration says what you really made', () => {
    const r = dissolveForMass(6.9, pta, settings({ hold: 'volume' }));
    expect(r.solventVolumeUl).toBe(995); // 1000 - 6.9/1.3
    expect(r.totalVolumeUl).toBeCloseTo(1000.31, 1);
    expect(r.resultingConcentrationMm).toBeCloseTo(50.66, 1);
  });

  it('holding the concentration: 50 mM exactly, and the volume moves instead', () => {
    const r = dissolveForMass(6.9, pta, settings({ hold: 'concentration' }));
    // 6.9 mg / 136.15 g/mol at 50 mM needs 1013.6 uL of stock.
    expect(r.totalVolumeUl).toBeCloseTo(1013.6, 0);
    expect(r.solventVolumeUl).toBe(1008);
    expect(r.resultingConcentrationMm).toBeCloseTo(50, 1);
  });

  it('warns about the second pass rather than refusing it', () => {
    const r = dissolveForMass(6.9, pta, settings({ hold: 'concentration' }));
    expect(r.warnings.join(' ')).toContain('2 equal passes of 504');
    expect(r.solventVolumeUl).toBeGreaterThan(0); // still made, not blocked
  });

  it('stays in one pass when the nominal volume leaves room', () => {
    const r = dissolveForMass(6.3, pta, settings({ hold: 'concentration', targetVolumeUl: 900 }));
    expect(r.solventVolumeUl).toBe(921);
    expect(r.resultingConcentrationMm).toBeCloseTo(50, 1);
    expect(r.warnings.join(' ')).not.toContain('two');
  });

  it('weighing under gives less stock, not weaker stock', () => {
    const under = dissolveForMass(6.0, pta, settings({ hold: 'concentration' }));
    expect(under.resultingConcentrationMm).toBeCloseTo(50, 1);
    expect(under.totalVolumeUl).toBeLessThan(1000);
    // The same reading with the volume held is a full vial of weaker stock.
    const held = dissolveForMass(6.0, pta, settings({ hold: 'volume' }));
    expect(held.totalVolumeUl).toBeCloseTo(1000, 0);
    expect(held.resultingConcentrationMm).toBeLessThan(45);
  });

  it('says so when the reading is so far off that the volume is nothing like the vial', () => {
    const r = dissolveForMass(13.6, pta, settings({ hold: 'concentration' }));
    expect(r.warnings.join(' ')).toContain('Check the reading');
  });

  it('a vial volume over one pass is a warning now, not a refusal', () => {
    const sg = suggestMassFor(SUB, settings({ targetVolumeUl: 1500 }));
    expect(sg.feasible).toBe(true);
    expect(sg.suggestedMg).toBeCloseTo(15, 6);
    expect(sg.reason).toContain('2 equal passes of 750');
    // More than the vial holds is still a refusal: that one is physics, not passes.
    expect(suggestMassFor(SUB, settings({ targetVolumeUl: 2500 })).feasible).toBe(false);
  });
});

describe('how a volume over one tipful actually reaches the vial', () => {
  // Mirrors _split_volume_passes in python_backend/robot_pc_agent.py. The robot does the
  // splitting, so the exported file carries the whole volume in one cell.
  it('sends anything up to a tipful in one pass', () => {
    expect(solventPasses(992)).toEqual([992]);
    expect(solventPasses(1000)).toEqual([1000]);
  });

  it('splits into equal passes, not a full tip and a remainder', () => {
    // 1000 then 13.6 would need a second, smaller tip and a tip change.
    expect(solventPasses(1013.6)).toEqual([506.8, 506.8]);
    expect(solventPasses(1200)).toEqual([600, 600]);
  });

  it('delivers the whole volume, however it is split', () => {
    for (const v of [992, 1013.6, 1200, 1999, 2000, 2500]) {
      const total = solventPasses(v).reduce((a, b) => a + b, 0);
      expect(Math.abs(total - v)).toBeLessThan(0.02);
    }
  });

  it('keeps every pass within one tip', () => {
    for (const v of [1001, 1500, 2000, 2500, 3300]) {
      for (const p of solventPasses(v)) expect(p).toBeLessThanOrEqual(1000);
    }
  });

  it('skips a volume the robot would not see', () => {
    expect(solventPasses(0.4)).toEqual([]);
    expect(solventPasses(NaN)).toEqual([]);
  });

  it('tells you the split rather than just refusing', () => {
    const s = suggestMassFor(
      { id: 'a', name: 'p-toluic acid', molarMass: 136.15 },
      { ...defaultStockPrepSettings(), targetVolumeUl: 1200, targetConcentrationMm: 50 }
    );
    expect(s.feasible).toBe(true);
    expect(s.reason).toContain('2 equal passes of 600');
  });
});
