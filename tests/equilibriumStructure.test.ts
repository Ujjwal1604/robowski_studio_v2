import { describe, it, expect, beforeAll } from 'vitest';
import initRDKitModule from '@rdkit/rdkit';
import { estimateEquilibriumRatio } from '../src/engine/predictor/scoring';
import { REACTION_RULES } from '../src/engine/predictor/rules';
import type { ReactionRuleDef } from '../src/engine/predictor/rules';

/**
 * Known answers for the equilibrium model.
 *
 * `stepWeight` is worked out from the actual molecules - Hammett electronics, pKa at the reacting
 * atom, how crowded it is, ring strain. The equilibrium was not: it was a table of about seven
 * numbers keyed by the TYPE of step, so formaldehyde, acetone and benzophenone adding an amine all
 * got the same 3, and an imine, a conjugated enaminone and a hydrazone all got the same 50. Those
 * differ by orders of magnitude, and once the network solver runs steps backwards that number is
 * what decides where each one settles - a wrong one deletes a product outright.
 *
 * These are facts about chemistry, written down before the model was built so the model answers to
 * them and not the other way round. They are orderings and rough ratios, never absolute values:
 * what has to be right is that formaldehyde beats a ketone by a lot, not that it beats it by 2000.
 *
 * Speed and position are NOT the same thing and this panel must not be allowed to drift into
 * testing speed. The aldol case at the bottom is the guard: it is fast and uphill, which is exactly
 * why the dehydration after it is what makes aldol condensations go.
 */

let rdkit: any;
beforeAll(async () => {
  rdkit = await initRDKitModule();
}, 30000);

const ruleOf = (id: string): ReactionRuleDef => {
  const r = REACTION_RULES.find((x) => x.id === id);
  if (!r) throw new Error(`no rule ${id}`);
  return r;
};

/** Equilibrium ratio for a step, at a typical 50 mM well with a little water. */
const K = (
  ruleId: string,
  reactants: string[],
  product: string,
  over: { concMm?: number; waterPct?: number } = {}
): number =>
  estimateEquilibriumRatio(ruleOf(ruleId), reactants, product, { concMm: 50, waterPct: 1.5, ...over }, rdkit);

// Carbonyls, from most to least willing to be added to.
const FORMALDEHYDE = 'C=O';
const ACETALDEHYDE = 'CC=O';
const BENZALDEHYDE = 'O=Cc1ccccc1';
const ACETONE = 'CC(C)=O';
const ACETOPHENONE = 'CC(=O)c1ccccc1';
const BENZOPHENONE = 'O=C(c1ccccc1)c1ccccc1';

const BENZYLAMINE = 'NCc1ccccc1';
const PHENYLHYDRAZINE = 'NNc1ccccc1';
const HYDROXYLAMINE = 'NO';
const ANILINE = 'Nc1ccccc1';
const PYRROLIDINE = 'C1CCNC1';

/** Carbinolamine of a carbonyl and an amine, built the lazy way for readability. */
const carbinolamine = (c: string, n: string) => `${c}.${n}`;

describe('equilibrium is read off the molecules, not a table of step types', () => {
  describe('how willing the carbonyl is', () => {
    // Formalin is essentially all hydrate; benzophenone barely adds anything. The span between
    // them is the single biggest thing the old table could not say.
    it('ranks formaldehyde >> aldehyde > aliphatic ketone > aryl ketone > diaryl ketone', () => {
      const k = (c: string) =>
        K('NA_N_carbonyl', [c, BENZYLAMINE], carbinolamine(c, BENZYLAMINE));
      const form = k(FORMALDEHYDE);
      const acet = k(ACETALDEHYDE);
      const benz = k(BENZALDEHYDE);
      const ketone = k(ACETONE);
      const aryl = k(ACETOPHENONE);
      const diaryl = k(BENZOPHENONE);

      // Spacings follow the measured hydration series: the aldehyde/ketone gap is real but modest
      // (benzaldehyde is only a few times acetone), while formaldehyde is in another league.
      expect(form).toBeGreaterThan(100 * benz);
      expect(acet).toBeGreaterThan(5 * benz);
      expect(benz).toBeGreaterThan(ketone);
      expect(ketone).toBeGreaterThan(3 * aryl);
      expect(aryl).toBeGreaterThan(3 * diaryl);
      // ...and the whole span is large. A table of one number per step type cannot do this.
      expect(form).toBeGreaterThan(500 * diaryl);
    });

    it('puts a plain ketone addition uphill at well concentrations', () => {
      // Acetone + an amine does not sit as the carbinolamine; it has to be driven.
      expect(K('NA_N_carbonyl', [ACETONE, BENZYLAMINE], carbinolamine(ACETONE, BENZYLAMINE))).toBeLessThan(1);
    });
  });

  describe('how willing the nucleophile is', () => {
    // Hydrazone and oxime ligation hold up in water where imine chemistry does not, and the
    // comparison has to be made over BOTH steps: the advantage is mostly in the conjugated C=N at
    // the end, only a little of it in the tetrahedral adduct on the way. Testing the addition
    // alone is what previously left a hydrazine's carbinolamine looking like a real product.
    const overall = (addRule: string, nucleophile: string, imineProduct: string) =>
      K(addRule, [BENZALDEHYDE, nucleophile], 'x') * K('DH_imine', ['x'], imineProduct);

    it('ranks hydrazone and oxime formation well above a plain imine, over the whole route', () => {
      const amine = overall('NA_N_carbonyl', BENZYLAMINE, 'C(=NCc1ccccc1)c1ccccc1');
      const hydrazone = overall('NA_N_carbonyl_hydrazine', PHENYLHYDRAZINE, 'c1ccc(NN=Cc2ccccc2)cc1');
      const oxime = overall('NA_N_carbonyl_hydrazine', HYDROXYLAMINE, 'O/N=C/c1ccccc1');
      expect(hydrazone).toBeGreaterThan(10 * amine);
      expect(oxime).toBeGreaterThan(10 * amine);
    });

    it('does not let a hydrazine pile up as its carbinolamine', () => {
      // The adduct before the dehydration is an intermediate, not a product: it must stay a small
      // fraction of the well even though the hydrazone it leads to is nearly quantitative.
      expect(K('NA_N_carbonyl_hydrazine', [BENZALDEHYDE, PHENYLHYDRAZINE], 'x')).toBeLessThan(0.25);
    });

    it('ranks an aryl amine below an alkyl amine', () => {
      expect(K('NA_N_carbonyl', [BENZALDEHYDE, ANILINE], 'x')).toBeLessThan(
        K('NA_N_carbonyl', [BENZALDEHYDE, BENZYLAMINE], 'x')
      );
    });

    it('ranks a secondary amine below a primary one', () => {
      expect(K('NA_N_carbonyl', [BENZALDEHYDE, PYRROLIDINE], 'x')).toBeLessThan(
        K('NA_N_carbonyl', [BENZALDEHYDE, BENZYLAMINE], 'x')
      );
    });
  });

  describe('what the dehydration settles into', () => {
    // A step the rule book already calls irreversible has no equilibrium to speak of: it commits,
    // and a solver running steps backwards must leave it alone. Worth pinning, because both of
    // these look like ordinary dehydrations and are not - an aldol condensation and an enaminone
    // are where the material stops.
    it('reports no equilibrium for the condensations that commit', () => {
      expect(K('DH_enaminone', ['CCOC(=O)CC(C)=O.NCc1ccccc1'], 'CCOC(=O)C=C(C)NCc1ccccc1')).toBe(0);
      expect(K('DH_aldol', ['x'], 'O=C(/C=C/c1ccccc1)c1ccccc1')).toBe(0);
    });

    it('ranks a hydrazone above a plain alkyl imine', () => {
      const imine = K('DH_imine', ['x'], 'C(=NCc1ccccc1)c1ccccc1');
      const hydrazone = K('DH_imine', ['x'], 'c1ccc(NN=Cc2ccccc2)cc1');
      expect(hydrazone).toBeGreaterThan(2 * imine);
    });

    it('still lets water push a dehydration back', () => {
      const dry = K('DH_imine', ['x'], 'C(=NCc1ccccc1)c1ccccc1', { waterPct: 0.2 });
      const wet = K('DH_imine', ['x'], 'C(=NCc1ccccc1)c1ccccc1', { waterPct: 30 });
      expect(wet).toBeLessThan(0.5 * dry);
    });
  });

  describe('position is not speed', () => {
    // The guard on this whole panel. An aldol addition is FAST and UPHILL - that is exactly why an
    // aldol condensation needs the dehydration to pull it over, and why the addition does not pile
    // up. If the equilibrium is ever derived from the rate, this is the test that catches it.
    it('keeps the aldol addition uphill even though the step is fast', () => {
      const aldol = K('NA_C_carbonyl_single', [BENZALDEHYDE, ACETOPHENONE], 'x');
      expect(aldol).toBeLessThan(1);
      // ...and what carries an aldol condensation over is that the dehydration after it does not
      // come back at all, which is the pair of facts this panel exists to keep straight.
      expect(K('DH_aldol', ['x'], 'O=C(/C=C/c1ccccc1)c1ccccc1')).toBe(0);
    });
  });

  describe('concentration enters a bimolecular step and not a unimolecular one', () => {
    it('scales an addition with concentration', () => {
      const dilute = K('NA_N_carbonyl', [BENZALDEHYDE, BENZYLAMINE], 'x', { concMm: 5 });
      const conc = K('NA_N_carbonyl', [BENZALDEHYDE, BENZYLAMINE], 'x', { concMm: 200 });
      expect(conc).toBeGreaterThan(5 * dilute);
    });

    it('leaves a dehydration alone', () => {
      const dilute = K('DH_imine', ['x'], 'C(=NCc1ccccc1)c1ccccc1', { concMm: 5 });
      const conc = K('DH_imine', ['x'], 'C(=NCc1ccccc1)c1ccccc1', { concMm: 200 });
      expect(conc).toBeCloseTo(dilute, 6);
    });
  });

  it('returns 0 for a step that does not come back', () => {
    const irreversible = REACTION_RULES.find((r) => !r.reversible)!;
    expect(estimateEquilibriumRatio(irreversible, ['CC=O'], 'CC=O', { concMm: 50 }, rdkit)).toBe(0);
  });
});
