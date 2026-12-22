import { describe, it, expect, beforeAll } from 'vitest';
import initRDKitModule from '@rdkit/rdkit';
import { predictWellReactions } from '../src/engine/predictor/engine';
import {
  ROUTE_ARROW_W,
  ROUTE_MOL_W,
  buildRouteScheme,
  conditionLine,
} from '../src/utils/routeScheme';
import type { PredictorSubstrateInput, WellConditionConfig } from '../src/engine/predictor/types';

let rdkit: any;

const S = (code: string, smiles: string, equivalents = 1.0, conc = 50): PredictorSubstrateInput => ({
  id: code,
  code,
  name: code === 'A' ? 'Benzaldehyde' : code === 'B' ? 'Phenylhydrazine' : code,
  smiles,
  equivalents,
  concentrationMm: conc,
});

const COND = (over: Partial<WellConditionConfig> = {}): WellConditionConfig => ({
  medium: 'neutral',
  additiveName: '',
  additiveEquiv: 0,
  additivePka: 7,
  temperatureC: 120,
  waterPct: 2.0,
  solvent: 'DMSO',
  equivBasis: 'limiting',
  reactionTimeHours: 16,
  ...over,
});

beforeAll(async () => {
  rdkit = await initRDKitModule();
}, 60000);

/**
 * The scheme is what gets pasted into a talk, so these tests are about whether it READS right -
 * the molecules in the order they happen, the co-reactant on the arrow that consumes it, the
 * water on the arrow that loses it. Positions are only checked where they carry meaning (left to
 * right, no overlaps), never pixel by pixel, so the drawing can be restyled freely.
 */
describe('route scheme reads like a chemist would draw it', () => {
  const hydrazoneRoute = () => {
    const res = predictWellReactions(
      rdkit,
      [S('A', 'O=Cc1ccccc1'), S('B', 'NNc1ccccc1')],
      COND(),
      {}
    );
    const sp = res.species.find((s) => s.formula === 'C13H12N2')!;
    expect(sp, 'the hydrazone must be predicted').toBeDefined();
    return { sp, res };
  };

  it('puts one more molecule than there are steps, in the order they happen', () => {
    const { sp, res } = hydrazoneRoute();
    const scheme = buildRouteScheme(sp, res.substrates, res.condition);
    expect(scheme.arrows.length).toBe(sp.bestChain.length);
    // One molecule per step, plus the one it all starts from.
    expect(scheme.molecules.length).toBe(sp.bestChain.length + 1);
    expect(scheme.molecules[0].smiles).toBe(sp.bestChain[0].reactantSmiles[0]);
    expect(scheme.molecules[scheme.molecules.length - 1].smiles).toBe(
      sp.bestChain[sp.bestChain.length - 1].productSmiles
    );
  }, 60000);

  it('names the starting material by its well code, not by its SMILES', () => {
    const { sp, res } = hydrazoneRoute();
    const scheme = buildRouteScheme(sp, res.substrates, res.condition);
    expect(['A', 'B']).toContain(scheme.molecules[0].caption);
    expect(scheme.molecules[0].subCaption).toMatch(/Benzaldehyde|Phenylhydrazine/);
  }, 60000);

  it('writes the second reagent on the arrow that actually consumes it', () => {
    const { sp, res } = hydrazoneRoute();
    const scheme = buildRouteScheme(sp, res.substrates, res.condition);
    const joining = sp.bestChain.findIndex((st) => st.reactantSmiles.length > 1);
    expect(joining, 'two substrates have to meet somewhere').toBeGreaterThanOrEqual(0);
    expect(scheme.arrows[joining].above.join(' ')).toMatch(/^\+ [AB]/);
    // And an arrow that adds nothing says nothing above it.
    sp.bestChain.forEach((st, i) => {
      if (st.reactantSmiles.length === 1) expect(scheme.arrows[i].above).toHaveLength(0);
    });
  }, 60000);

  it('says what leaves on the arrow that loses it', () => {
    const { sp, res } = hydrazoneRoute();
    const scheme = buildRouteScheme(sp, res.substrates, res.condition);
    const dh = sp.bestChain.findIndex((st) => st.stepLabel === 'DH');
    expect(dh, 'making a hydrazone loses water').toBeGreaterThanOrEqual(0);
    expect(scheme.arrows[dh].below.join(' ')).toContain('H₂O');
    expect(scheme.arrows[dh].below.join(' ')).toContain('−');
  }, 60000);

  it('describes each step in words rather than a rule id', () => {
    const { sp, res } = hydrazoneRoute();
    const scheme = buildRouteScheme(sp, res.substrates, res.condition);
    for (const a of scheme.arrows) {
      expect(a.below.length).toBeGreaterThan(0);
      // No rule ids such as NA_N_carbonyl_hydrazine or DH_imine on an audience slide.
      expect(a.below.join(' ')).not.toMatch(/[A-Z]{2,}_[a-z]/);
    }
  }, 60000);

  it('carries the predicted share and the conditions into the heading', () => {
    const { sp, res } = hydrazoneRoute();
    const scheme = buildRouteScheme(sp, res.substrates, res.condition);
    expect(scheme.title).toContain('C13H12N2');
    expect(scheme.share).toBeCloseTo(sp.score, 5);
    expect(scheme.shareLabel).toMatch(/^\d+(\.\d)?%$/);
    expect(scheme.tier).toBe(sp.tier);
    expect(scheme.subtitle).toContain('DMSO');
    expect(scheme.subtitle).toContain('120 °C');
    expect(scheme.subtitle).toContain('16 h');
  }, 60000);

  it('lays molecules out left to right without overlapping an arrow', () => {
    const { sp, res } = hydrazoneRoute();
    const scheme = buildRouteScheme(sp, res.substrates, res.condition, { maxStepsPerRow: 9 });
    const row = scheme.molecules.filter((m) => m.y === scheme.molecules[0].y);
    for (let i = 1; i < row.length; i++) {
      expect(row[i].x).toBeGreaterThanOrEqual(row[i - 1].x + ROUTE_MOL_W);
    }
    for (let i = 0; i < scheme.arrows.length; i++) {
      // The arrow sits in the gap, and the gap is exactly one arrow wide.
      expect(scheme.arrows[i].x).toBe(scheme.molecules[i].x + ROUTE_MOL_W);
      expect(scheme.molecules[i + 1].x).toBe(scheme.arrows[i].x + ROUTE_ARROW_W);
    }
    // Nothing may stick out of the picture.
    for (const m of scheme.molecules) expect(m.x + m.width).toBeLessThanOrEqual(scheme.width);
    for (const a of scheme.arrows) expect(a.x + a.width).toBeLessThanOrEqual(scheme.width);
  }, 60000);

  it('wraps a long route onto more rows and repeats the molecule it carries over', () => {
    const res = predictWellReactions(
      rdkit,
      [
        S('A', 'O=C1CCCc2[nH]c3ccccc3c12', 2, 25),
        S('B', 'NNc1ccc2ccccc2n1', 1, 12.5),
        S('C', 'O=CC1CCC=CC1', 1, 12.5),
      ],
      COND(),
      { includeSpeculative: true }
    );
    const long = res.species.filter((s) => s.bestChain.length >= 3).sort((a, b) => b.score - a.score)[0];
    expect(long, 'the dense well should give a route of three steps or more').toBeDefined();

    const scheme = buildRouteScheme(long, res.substrates, res.condition, { maxStepsPerRow: 2 });
    const rowYs = [...new Set(scheme.molecules.map((m) => m.y))];
    expect(rowYs.length).toBeGreaterThan(1);

    // Every row after the first opens with a repeat, and it is the molecule the row before ended
    // on - otherwise the thread is lost at the line break.
    const carried = scheme.molecules.filter((m) => m.isCarryOver);
    expect(carried.length).toBe(rowYs.length - 1);
    for (const c of carried) {
      const above = scheme.molecules
        .filter((m) => m.y < c.y)
        .sort((a, b) => b.y - a.y || b.x - a.x)[0];
      expect(c.smiles).toBe(above.smiles);
    }
    expect(scheme.height).toBeGreaterThan(rowYs.length * 100);
  }, 60000);

  it('says so plainly when the compound is a starting material with no route', () => {
    const { res } = hydrazoneRoute();
    const sm = res.species.find((s) => s.bestChain.length === 0);
    if (!sm) return; // not every well lists its substrates as species
    const scheme = buildRouteScheme(sm, res.substrates, res.condition);
    expect(scheme.arrows).toHaveLength(0);
    expect(scheme.molecules).toHaveLength(1);
    expect(scheme.note).toBeTruthy();
  }, 60000);

  it('writes the conditions line the way it would head a scheme', () => {
    expect(conditionLine(COND())).toBe('DMSO · 120 °C · 16 h · neutral · 2% H₂O');
    expect(
      conditionLine(COND({ medium: 'acid', additiveName: 'TsOH', additiveEquiv: 0.5 }))
    ).toContain('0.5 eq TsOH');
  });
});
