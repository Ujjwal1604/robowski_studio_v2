import { describe, it, expect, beforeAll } from 'vitest';
import initRDKitModule from '@rdkit/rdkit';
import { predictWellReactions } from '../src/engine/predictor/engine';
import { estimateEquilibriumRatio } from '../src/engine/predictor/scoring';
import { REACTION_RULES } from '../src/engine/predictor/rules';
import type { PredictorSubstrateInput, WellConditionConfig } from '../src/engine/predictor/types';

let rdkit: any;

const S = (code: string, smiles: string, equivalents = 1.0, conc = 50): PredictorSubstrateInput => ({
  id: code,
  code,
  name: code,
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
  waterPct: 1.5,
  solvent: 'DMSO',
  equivBasis: 'limiting',
  ...over,
});

const OPTS = { includeSpeculative: true };

/** Canonical SMILES, so a test can name one exact compound rather than a whole formula. */
function canon(smiles: string): string {
  const m = rdkit.get_mol(smiles);
  try { return m && m.is_valid() ? m.get_smiles() : smiles; } finally { try { m?.delete?.(); } catch {} }
}

/** Does any predicted species (or released fragment) reach it through this rule? */
function usesRule(res: ReturnType<typeof predictWellReactions>, ruleId: string): boolean {
  return [...res.species, ...res.releasedFragments].some((s) =>
    s.bestChain.some((st) => st.ruleId === ruleId)
  );
}

function productOf(res: ReturnType<typeof predictWellReactions>, ruleId: string, formula: string) {
  return res.species.find((s) => s.formula === formula && s.bestChain.some((st) => st.ruleId === ruleId));
}

beforeAll(async () => {
  rdkit = await initRDKitModule();
}, 30000);

describe('DC_krapcho_dmso only cleaves esters that carry a second EWG', () => {
  it('still fires on malonate diesters, β-ketoesters and α-cyanoesters', () => {
    // Diethyl malonate -> ethyl acetate
    const malonate = predictWellReactions(rdkit, [S('A', 'CCOC(=O)CC(=O)OCC')], COND({ temperatureC: 130 }), OPTS);
    expect(productOf(malonate, 'DC_krapcho_dmso', 'C4H8O2')).toBeDefined();

    // Ethyl acetoacetate -> acetone
    const ketoester = predictWellReactions(rdkit, [S('A', 'CC(=O)CC(=O)OCC')], COND({ temperatureC: 130 }), OPTS);
    expect(productOf(ketoester, 'DC_krapcho_dmso', 'C3H6O')).toBeDefined();

    // Ethyl cyanoacetate -> acetonitrile
    const cyanoester = predictWellReactions(rdkit, [S('A', 'N#CCC(=O)OCC')], COND({ temperatureC: 130 }), OPTS);
    expect(productOf(cyanoester, 'DC_krapcho_dmso', 'C2H3N')).toBeDefined();
  }, 30000);

  it('never fires on a plain aliphatic ester, whose own carbonyl used to satisfy the rule', () => {
    for (const smiles of ['CCCCCC(=O)OC', 'CCC(=O)OCC', 'CCCC(=O)OCC', 'CCCCOC(=O)CCCC']) {
      const res = predictWellReactions(rdkit, [S('A', smiles)], COND({ temperatureC: 130 }), OPTS);
      expect(usesRule(res, 'DC_krapcho_dmso'), `${smiles} must not undergo Krapcho`).toBe(false);
    }
  }, 30000);
});

describe('SNAr activation by a ring nitrogen requires a pyridine-type N', () => {
  it('still fires on azines and other genuinely activated halides', () => {
    const base = COND({
      medium: 'base',
      additiveName: 'DBU',
      additiveEquiv: 1.0,
      additivePka: 13.9,
      temperatureC: 100,
    });

    // 2-Chloropyridine + benzylamine -> N-benzylpyridin-2-amine
    const pyridine = predictWellReactions(rdkit, [S('A', 'Clc1ccccn1'), S('B', 'NCc1ccccc1')], base, OPTS);
    expect(pyridine.species.some((s) => s.formula === 'C12H12N2')).toBe(true);

    // 2-Chlorothiazole keeps its pyridine-type ring N, so SNAr stays available
    const thiazole = predictWellReactions(rdkit, [S('A', 'Clc1nccs1'), S('B', 'NCc1ccccc1')], base, OPTS);
    expect(thiazole.species.some((s) => s.formula === 'C10H10N2S')).toBe(true);

    // 4-Fluoronitrobenzene (nitro-activated, unrelated clause) is unaffected
    const nitro = predictWellReactions(
      rdkit,
      [S('A', 'Fc1ccc([N+](=O)[O-])cc1'), S('B', 'NCc1ccccc1')],
      COND({ medium: 'base', additiveName: 'DBU', additiveEquiv: 1.0, additivePka: 13.9, temperatureC: 60 }),
      OPTS
    );
    expect(nitro.species.some((s) => s.formula === 'C13H12N2O2')).toBe(true);
  }, 30000);

  it('never fires on electron-rich pyrrole / indole halides that need Pd or Cu', () => {
    const base = COND({
      medium: 'base',
      additiveName: 'DBU',
      additiveEquiv: 1.0,
      additivePka: 13.9,
      temperatureC: 100,
    });
    for (const [label, smiles] of [
      ['2-bromoindole', 'Brc1cc2ccccc2[nH]1'],
      ['2-chloropyrrole', 'Clc1ccc[nH]1'],
      ['N-methyl-2-chloropyrrole', 'Clc1cccn1C'],
    ]) {
      const res = predictWellReactions(rdkit, [S('A', smiles), S('B', 'NCc1ccccc1')], base, OPTS);
      const arylated = res.species.filter((s) => s.bestChain.some((st) => st.stepLabel === 'AR'));
      expect(arylated.map((s) => s.smiles), `${label} must not undergo uncatalysed SNAr`).toEqual([]);
    }
  }, 30000);
});

describe('DC_beta_acid decarboxylates β-keto and malonic acids, and nothing else', () => {
  it('fires on the acids it was written for', () => {
    // Acetoacetic acid -> acetone
    const ketoAcid = predictWellReactions(rdkit, [S('A', 'CC(=O)CC(=O)O')], COND(), OPTS);
    expect(productOf(ketoAcid, 'DC_beta_acid', 'C3H6O')).toBeDefined();

    // Malonic acid -> acetic acid
    const malonic = predictWellReactions(rdkit, [S('A', 'OC(=O)CC(=O)O')], COND(), OPTS);
    expect(productOf(malonic, 'DC_beta_acid', 'C2H4O2')).toBeDefined();

    // Benzoylacetic acid -> acetophenone
    const benzoyl = predictWellReactions(rdkit, [S('A', 'OC(=O)CC(=O)c1ccccc1')], COND(), OPTS);
    expect(productOf(benzoyl, 'DC_beta_acid', 'C8H8O')).toBeDefined();

    // Fully substituted α-carbon still decarboxylates
    const disub = predictWellReactions(rdkit, [S('A', 'CC(=O)C(C)(C)C(=O)O')], COND(), OPTS);
    expect(productOf(disub, 'DC_beta_acid', 'C5H10O')).toBeDefined();

    // Cyanoacetic acid -> acetonitrile
    const cyano = predictWellReactions(rdkit, [S('A', 'N#CCC(=O)O')], COND(), OPTS);
    expect(productOf(cyano, 'DC_beta_acid', 'C2H3N')).toBeDefined();
  }, 30000);

  it('never fires on an ordinary carboxylic acid with no second EWG', () => {
    for (const smiles of ['CC(C)C(=O)O', 'CC(c1ccccc1)C(=O)O', 'CC(C)(C)C(=O)O', 'OC(=O)C1CCCCC1', 'CCCC(=O)O']) {
      const res = predictWellReactions(rdkit, [S('A', smiles)], COND(), OPTS);
      expect(usesRule(res, 'DC_beta_acid'), `${smiles} must not decarboxylate`).toBe(false);
    }
  }, 30000);
});

/**
 * The "unmodeled reactive group" alert used to be a hand-written list of SMARTS kept alongside the
 * rule book, so it drifted: the Petasis rule was added and boronic acids went on being reported as
 * not modeled by any rule. It now asks the rule set, and separates the two things a chemist needs
 * to tell apart - no rule covers this group, versus a rule covers it but this well has no partner.
 */
describe('unmodeled-group alert tracks the rule set', () => {
  const unmodeled = (res: any) =>
    res.alerts.filter((a: any) => a.kind === 'unmodeled_reactive_group');
  const msg = (res: any) => unmodeled(res).map((a: any) => `${a.severity}:${a.message}`).join(' | ');

  it('stays silent when a rule actually consumes the group', () => {
    // Petasis can run here: boronic acid + glyoxylic acid + a secondary amine.
    const res = predictWellReactions(
      rdkit,
      [S('E', 'OB(O)c1ccccc1'), S('F', 'O=CC(=O)O'), S('G', 'C1COCCN1')],
      COND({ medium: 'acid', additiveName: 'TsOH', additiveEquiv: 0.5, additivePka: 0.9, temperatureC: 70 }),
      OPTS
    );
    expect(res.species.some((s) => s.bestChain.some((st) => st.ruleId === 'PC_petasis_borono_mannich'))).toBe(true);
    expect(unmodeled(res), msg(res)).toHaveLength(0);
  }, 30000);

  it('reports a modeled group that this well cannot use as info, not as "not modeled"', () => {
    // A boronic acid with no amine and no carbonyl anywhere in the well: Petasis is modeled, but
    // there is nothing here to run it with.
    const res = predictWellReactions(
      rdkit,
      [S('E', 'OB(O)c1ccccc1'), S('T', 'Cc1ccccc1')],
      COND({ temperatureC: 80 }),
      OPTS
    );
    const alerts = unmodeled(res);
    expect(alerts, msg(res)).toHaveLength(1);
    expect(alerts[0].severity).toBe('info');
    expect(alerts[0].message).toContain('nothing in this well reacts with it');
    expect(alerts[0].message).not.toContain('not modeled by rules');
  }, 30000);

  it('stays silent once an amine and a carbonyl make the boronic acid usable', () => {
    // Same boronic acid as the test above, now with a hydrazine and an aldehyde present. The
    // undirected Petasis can run, so the group is no longer reported at all - this is the pair of
    // wells that shows the alert tracks the well and not just the molecule.
    const res = predictWellReactions(
      rdkit,
      [S('B', 'NNc1ccc2ccccc2n1'), S('C', 'O=CC1CCC=CC1', 2, 25), S('E', 'O=Cc1ccc(B(O)O)s1', 1, 12.5)],
      COND({ temperatureC: 80, waterPct: 2.0 }),
      OPTS
    );
    expect(unmodeled(res), msg(res)).toHaveLength(0);
    expect(
      res.species.some((s) => s.bestChain.some((st) => st.ruleId === 'PC_petasis_undirected'))
    ).toBe(true);
  }, 30000);

  it('still warns properly for a group no rule covers', () => {
    const res = predictWellReactions(
      rdkit,
      [S('X', 'CCN=C=NCCCN(C)C'), S('Y', 'NCc1ccccc1')],
      COND({ temperatureC: 80 }),
      OPTS
    );
    const alerts = unmodeled(res);
    expect(alerts, msg(res)).toHaveLength(1);
    expect(alerts[0].severity).toBe('warn');
    expect(alerts[0].message).toContain('not modeled by rules');
    expect(alerts[0].message).toContain('carbodiimide');
  }, 30000);

  it('does not count a rule brushing one shared atom as handling the group', () => {
    // Plenty of rules match the ring of phenylboronic acid; none of them touch the boron.
    const res = predictWellReactions(
      rdkit,
      [S('E', 'OB(O)c1ccccc1'), S('T', 'Cc1ccccc1')],
      COND({ temperatureC: 80 }),
      OPTS
    );
    const alerts = unmodeled(res);
    expect(alerts, msg(res)).toHaveLength(1);
    expect(alerts[0].message).toContain('boronic acid/ester');
  }, 30000);
});

/**
 * Petasis is amine + carbonyl + aryl/vinylboronic acid. The rule first went in encoding only the
 * glyoxylic-acid route, which made it look as though the reaction needed an alpha-keto acid.
 * What it actually needs is a free OH or COOH next to the carbonyl to deliver the boron, so all
 * three established substrate classes belong, and a plain aldehyde still must not fire.
 */
describe('Petasis borono-Mannich covers its real substrate scope', () => {
  const petasisProduct = (res: any) =>
    res.species.find((s: any) => s.bestChain.some((st: any) => st.ruleId === 'PC_petasis_borono_mannich'));

  const well = (carbonyl: string, amine: string, boron: string) =>
    predictWellReactions(
      rdkit,
      [S('A', carbonyl), S('B', amine), S('C', boron)],
      COND({ temperatureC: 80, waterPct: 2.0 }),
      OPTS
    );

  it('alpha-keto acid gives an alpha-amino acid', () => {
    const p = petasisProduct(well('O=CC(=O)O', 'C1COCCN1', 'OB(O)c1ccccc1'));
    expect(p).toBeDefined();
    expect(p!.smiles).toBe('O=C(O)C(c1ccccc1)N1CCOCC1');
  }, 30000);

  it('salicylaldehyde gives an aminomethylphenol', () => {
    const p = petasisProduct(well('O=Cc1ccccc1O', 'C1COCCN1', 'OB(O)c1ccccc1'));
    expect(p).toBeDefined();
    expect(p!.smiles).toBe('Oc1ccccc1C(c1ccccc1)N1CCOCC1');
  }, 30000);

  it('alpha-hydroxy aldehyde gives an amino alcohol', () => {
    const p = petasisProduct(well('OCC=O', 'C1COCCN1', 'OB(O)c1ccccc1'));
    expect(p).toBeDefined();
    expect(p!.smiles).toBe('OCC(c1ccccc1)N1CCOCC1');
  }, 30000);

  it('transfers a vinyl group, not only an aryl one', () => {
    const p = petasisProduct(well('O=Cc1ccccc1O', 'C1COCCN1', 'OB(O)/C=C/c1ccccc1'));
    expect(p).toBeDefined();
    expect(p!.smiles).toContain('C=C');
  }, 30000);

  it('accepts a hydrazine as the amine component', () => {
    const p = petasisProduct(well('O=Cc1ccccc1O', 'NNc1ccc2ccccc2n1', 'OB(O)c1ccccc1'));
    expect(p).toBeDefined();
  }, 30000);

  it('routes a plain aldehyde through the undirected rule, not the directed one', () => {
    // A plain carbonyl still goes: the carbinolamine's own OH binds the boron and the ate complex
    // collapses to the iminium. It just takes the harder, lower-prior PC_petasis_undirected route,
    // never the directed rule, whose substrate requirement is not met here.
    const res = well('O=Cc1ccccc1', 'C1COCCN1', 'OB(O)c1ccccc1');
    expect(petasisProduct(res), 'directed rule must not fire without a directing group').toBeUndefined();
    const undirected = res.species.find((s: any) =>
      s.bestChain.some((st: any) => st.ruleId === 'PC_petasis_undirected')
    );
    expect(undirected).toBeDefined();
    expect(undirected!.smiles).toBe('c1ccc(C(c2ccccc2)N2CCOCC2)cc1');
  }, 30000);

  it('ranks the undirected route well below a directed one and raises it with heat', () => {
    const directed = petasisProduct(well('O=Cc1ccccc1O', 'C1COCCN1', 'OB(O)c1ccccc1'))!;
    const undirectedOf = (temperatureC: number) => {
      const r = predictWellReactions(
        rdkit,
        [S('A', 'O=Cc1ccccc1'), S('B', 'C1COCCN1'), S('C', 'OB(O)c1ccccc1')],
        COND({ temperatureC, waterPct: 2.0 }),
        OPTS
      );
      return r.species.find((s) => s.bestChain.some((st) => st.ruleId === 'PC_petasis_undirected'))!;
    };
    const warm = undirectedOf(80);
    const hot = undirectedOf(120);
    expect(directed.score).toBeGreaterThan(4 * warm.score);
    expect(hot.score).toBeGreaterThan(warm.score);
  }, 30000);

  it('the two Petasis rules never both fire on one substrate', () => {
    for (const carbonyl of ['O=CC(=O)O', 'O=Cc1ccccc1O', 'OCC=O']) {
      const res = well(carbonyl, 'C1COCCN1', 'OB(O)c1ccccc1');
      const both = res.species.filter((s) =>
        s.bestChain.some((st) => st.ruleId === 'PC_petasis_undirected')
      );
      expect(both, `${carbonyl} is a directed substrate`).toHaveLength(0);
    }
  }, 30000);
});

/**
 * Ketone chemistry must survive the kinetic model.
 *
 * The rate curve maps stepWeight to a rate constant, and the first version used one straight slope
 * of four decades. Measured across real wells the weight scale turns out to be bimodal: chemistry
 * that must not happen clusters at w = 0.03 - 0.07, ordinary bench chemistry at w = 0.26 - 0.80,
 * with an empty gap between. Four decades across that whole range put a ketone 250x below an
 * aldehyde - both ordinary chemistry - so ketone imines, enamines and ketone aldols collapsed to
 * Speculative and dropped out of the default view. The curve now bends at the gap.
 *
 * These are the bread-and-butter reactions that regression killed. They are asserted by tier and
 * by ratio rather than by exact score, so the numbers can be retuned without rewriting the tests,
 * but no retune may send a ketone back under.
 */
describe('ordinary ketone chemistry stays predicted', () => {
  const TEMP = 120;
  const hot = (over: Partial<WellConditionConfig> = {}) =>
    COND({ temperatureC: TEMP, waterPct: 2.0, ...over });
  const find = (subs: PredictorSubstrateInput[], formula: string, over = {}) => {
    const res = predictWellReactions(rdkit, subs, hot(over), OPTS);
    const hit = res.species.find((s) => s.formula === formula);
    expect(hit, `${formula} must be predicted`).toBeDefined();
    return hit!;
  };

  it('ketone HYDRAZONES are strong, which is what a ketone + a hydrazine really does', () => {
    // The condensation a ketone actually gives in a sealed wet well. A phenylhydrazone is a
    // classic solid derivative precisely because the equilibrium is good even with water about.
    expect(find([S('A', 'CC(=O)c1ccccc1'), S('B', 'NNc1ccccc1')], 'C14H14N2').tier).not.toBe('Speculative');
    expect(find([S('A', 'O=C1CCCCC1'), S('B', 'NNc1ccccc1')], 'C12H16N2').tier).toBe('High');
  }, 30000);

  it('plain ketimines are modest in wet DMSO but answer to water, and stay below the aldimine', () => {
    // NOT asserted High, and that is the point. With ~2% water and nothing removing it, a plain
    // ketimine genuinely sits at a poor equilibrium - which is why every classic prep uses sieves
    // or a Dean-Stark trap. What the engine has to get right is the ordering and the response to
    // water, not a confident call the chemistry does not support.
    const aldimine = find([S('A', 'O=Cc1ccccc1'), S('B', 'NCc1ccccc1')], 'C14H13N');
    const ketimine = find([S('A', 'CC(=O)c1ccccc1'), S('B', 'NCc1ccccc1')], 'C15H15N');
    const cyclic = find([S('A', 'O=C1CCCCC1'), S('B', 'NCc1ccccc1')], 'C13H17N');
    expect(aldimine.tier).toBe('High');
    expect(aldimine.score).toBeGreaterThan(cyclic.score);
    expect(cyclic.score).toBeGreaterThan(ketimine.score); // aliphatic beats aryl ketone
    // Taking the water out has to help, and it is the only thing changing here.
    const dry = find([S('A', 'CC(=O)c1ccccc1'), S('B', 'NCc1ccccc1')], 'C15H15N', { waterPct: 0.1 });
    expect(dry.score).toBeGreaterThan(ketimine.score);
  }, 30000);

  it('enamine formation answers to water the same way', () => {
    const enamineOf = (waterPct: number) => {
      const res = predictWellReactions(
        rdkit,
        [S('A', 'O=C1CCCCC1'), S('B', 'C1CCNC1')],
        hot({ waterPct }),
        OPTS
      );
      const e = res.species.find((s) => s.bestChain.some((st) => st.ruleId === 'DH_enamine'));
      expect(e, `enamine at ${waterPct}% water`).toBeDefined();
      return e!;
    };
    // Enamines hydrolyse readily, which is why the classic prep is a Dean-Stark trap; the engine
    // should show that rather than call a wet enamine a confident product.
    expect(enamineOf(0.1).score).toBeGreaterThan(enamineOf(10).score);
    expect(enamineOf(30).score).toBeLessThan(0.5 * enamineOf(0.1).score);
  }, 30000);

  it('aldol condensation onto a ketone is High', () => {
    expect(find([S('A', 'O=Cc1ccccc1'), S('B', 'CC(=O)c1ccccc1')], 'C15H12O').tier).toBe('High');
    expect(find([S('A', 'O=Cc1ccccc1'), S('B', 'CC(C)=O')], 'C10H10O').tier).toBe('High');
    expect(find([S('A', 'O=Cc1ccccc1'), S('B', 'O=C1CCCCC1')], 'C13H14O').tier).toBe('High');
  }, 30000);

  it('a ketone and an aldehyde competing for one amine both stay visible', () => {
    // The well that surfaced this: a cyclic ketone (2 eq) and an aldehyde (1 eq) both chasing one
    // equivalent of hydrazine. The aldehyde should win the split; the ketone must not vanish.
    const res = predictWellReactions(
      rdkit,
      [
        S('A', 'O=C1CCCc2[nH]c3ccccc3c12', 2, 25),
        S('B', 'NNc1ccc2ccccc2n1', 1, 12.5),
        S('C', 'O=CC1CCC=CC1', 1, 12.5),
      ],
      hot(),
      OPTS
    );
    const ketoneHydrazone = res.species.find((s) => s.formula === 'C21H18N4');
    const aldehydeHydrazone = res.species.find((s) => s.formula === 'C16H17N3');
    const aldol = res.species.find((s) => s.formula === 'C19H19NO');
    expect(ketoneHydrazone, 'hydrazone of the ketone').toBeDefined();
    expect(aldehydeHydrazone, 'hydrazone of the aldehyde').toBeDefined();
    expect(aldol, 'aldol condensation of ketone + aldehyde').toBeDefined();
    expect(aldehydeHydrazone!.score).toBeGreaterThan(ketoneHydrazone!.score);
    // A 2 eq ketone losing by more than ~15x to the aldehyde means the branching has gone
    // exponential again, which is exactly the regression this guards.
    expect(aldehydeHydrazone!.score).toBeLessThan(15 * ketoneHydrazone!.score);
  }, 30000);

  it('still refuses the chemistry below the gap', () => {
    const dead: Array<[string, PredictorSubstrateInput[], string]> = [
      ['unactivated SNAr', [S('A', 'Fc1cccc([N+](=O)[O-])c1'), S('B', 'C1COCCN1')], 'C10H12N2O3'],
      ['chlorobenzene + amine', [S('A', 'Clc1ccccc1'), S('B', 'NCc1ccccc1')], 'C13H13N'],
    ];
    for (const [label, subs, formula] of dead) {
      const hit = predictWellReactions(rdkit, subs, hot(), OPTS).species.find(
        (s) => s.formula === formula
      );
      if (hit) expect(hit.score, label).toBeLessThan(0.05);
    }
    // The temperature gate must still bite: same reaction, cold.
    const cold = predictWellReactions(
      rdkit,
      [S('A', 'Clc1ccccn1'), S('B', 'NCc1ccccc1')],
      hot({ temperatureC: 25 }),
      OPTS
    ).species.find((s) => s.formula === 'C12H12N2');
    const warm = find([S('A', 'Clc1ccccn1'), S('B', 'NCc1ccccc1')], 'C12H12N2');
    if (cold) expect(cold.score).toBeLessThan(0.05);
    expect(warm.tier).toBe('High');
  }, 30000);
});

/**
 * The bottom two tiers answer a different question from the top three.
 *
 * The user's actual need from this tool: "if there is a possibility of something forming even 5%
 * I want to know". So a minor product must never be filtered away, and - just as important - a
 * perfectly ordinary reaction that only reaches a few percent must not wear the same word as a
 * route we do not believe in. High/Medium/Low say how much; Trace and Speculative split on whether
 * the chemistry is real at all.
 */
describe('Trace separates "real but minor" from "we doubt this route"', () => {
  const hot = (over: Partial<WellConditionConfig> = {}) =>
    COND({ temperatureC: 120, waterPct: 2.0, ...over });

  it('calls a sound reaction at a few percent Trace, never Speculative', () => {
    // Plain ketimines sit at a poor equilibrium in wet DMSO - a few percent, not zero. That is
    // ordinary chemistry in a small amount, which is exactly what the chemist wants flagged.
    const res = predictWellReactions(rdkit, [S('A', 'CC(=O)c1ccccc1'), S('B', 'NCc1ccccc1')], hot(), {});
    const ketimine = res.species.find((s) => s.formula === 'C15H15N');
    expect(ketimine, 'the ketimine must still be listed').toBeDefined();
    expect(ketimine!.score).toBeLessThan(0.05);
    expect(ketimine!.tier).toBe('Trace');

    // Same for an enamine, the other case that reads as "nothing happened" if it is called doubtful.
    const en = predictWellReactions(rdkit, [S('A', 'O=C1CCCCC1'), S('B', 'C1CCNC1')], hot(), {});
    const enamine = en.species.find((s) => s.bestChain.some((st) => st.ruleId === 'DH_enamine'));
    expect(enamine, 'the enamine must still be listed').toBeDefined();
    expect(enamine!.tier).toBe('Trace');
  }, 30000);

  it('keeps Speculative for routes whose chemistry is the doubtful part', () => {
    // An unactivated aryl chloride with an amine and no catalyst. Not a small amount of real
    // chemistry - a route that should not be planned around at all.
    const res = predictWellReactions(rdkit, [S('A', 'Clc1ccccc1'), S('B', 'NCc1ccccc1')], hot(), OPTS);
    const snar = res.species.find((s) => s.bestChain.some((st) => st.ruleId.startsWith('SNAr')));
    if (snar) expect(snar.tier).toBe('Speculative');
  }, 30000);

  it('never hides a species that could be a visible spot', () => {
    // The cut for the default view is the SHARE, not the tier: at 1% of the material a spot can
    // still show on a plate, whatever we think of the route that gets there.
    const subs = [
      S('A', 'O=C1CCCc2[nH]c3ccccc3c12', 2, 25),
      S('B', 'NNc1ccc2ccccc2n1', 1, 12.5),
      S('C', 'O=CC1CCC=CC1', 1, 12.5),
    ];
    const shown = predictWellReactions(rdkit, subs, hot(), {});
    const all = predictWellReactions(rdkit, subs, hot(), OPTS);
    const shownKeys = new Set(shown.species.map((s) => s.tautomerKey));
    for (const s of all.species) {
      if (s.score >= 0.01) {
        expect(shownKeys.has(s.tautomerKey), `${s.formula} at ${s.score} must not be hidden`).toBe(true);
      }
    }
    // ...and the noise below that really is dropped, or the list is useless.
    expect(shown.species.length).toBeLessThan(all.species.length);
  }, 30000);

  it('does not let Trace leak above the 5% line', () => {
    // Trace is defined by being under the visible-spot line. Anything above it has to be ranked by
    // how much there is, not by how sure we are.
    const res = predictWellReactions(
      rdkit,
      [S('A', 'O=Cc1ccccc1'), S('B', 'NNc1ccccc1')],
      hot(),
      OPTS
    );
    for (const s of res.species) {
      if (s.tier === 'Trace') expect(s.score).toBeLessThan(0.05);
      if (s.score >= 0.05) expect(s.tier).not.toBe('Trace');
    }
  }, 30000);
});

/**
 * "This is small here, but it would be a real spot if you changed one thing."
 *
 * A Trace row says a reaction is real but minor. The next question is always what to change, and
 * the engine can answer it by re-running the same well drier and hotter. It RE-RUNS rather than
 * estimating, so the hint can never disagree with the prediction it sits next to.
 */
describe('condition hints say what would make a minor product bigger', () => {
  const hot = (over: Partial<WellConditionConfig> = {}) =>
    COND({ temperatureC: 120, waterPct: 2.0, ...over });

  it('tells you to dry the solvent when water is what is holding a product back', () => {
    const res = predictWellReactions(
      rdkit,
      [S('A', 'CC(=O)c1ccccc1'), S('B', 'NCc1ccccc1')],
      hot(),
      { conditionHints: true }
    );
    const ketimine = res.species.find((s) => s.formula === 'C15H15N')!;
    expect(ketimine.tier).toBe('Trace');
    const dry = ketimine.conditionHints?.find((h) => h.lever === 'dry solvent');
    expect(dry, 'the ketimine should point at the water').toBeDefined();
    // It has to promise a visible spot, and more than it already has.
    expect(dry!.wouldBe).toBeGreaterThanOrEqual(0.05);
    expect(dry!.wouldBe).toBeGreaterThan(ketimine.score);
  }, 60000);

  it('still works when the caller passes baseWaterPct, not just waterPct', () => {
    // The trap this walked into once: effectiveCondition carries baseWaterPct, and the engine
    // re-reads that in preference to waterPct. A probe built by spreading it silently reinstated
    // the well's own water, so every hint came back "no change" and looked like there was nothing
    // to say. The probes are built from the caller's condition and set both fields.
    const res = predictWellReactions(
      rdkit,
      [S('A', 'CC(=O)c1ccccc1'), S('B', 'NCc1ccccc1')],
      hot({ baseWaterPct: 2.0 }),
      { conditionHints: true }
    );
    const ketimine = res.species.find((s) => s.formula === 'C15H15N')!;
    expect(ketimine.conditionHints?.some((h) => h.lever === 'dry solvent')).toBe(true);
  }, 60000);

  it('tells you to run hotter when temperature is the limit', () => {
    const res = predictWellReactions(
      rdkit,
      [
        S('B', 'NNc1ccc2ccccc2n1', 1, 12.5),
        S('C', 'O=CC1CCC=CC1', 2, 25),
        S('E', 'O=Cc1ccc(B(O)O)s1', 1, 12.5),
      ],
      hot({ temperatureC: 80 }),
      { conditionHints: true, includeSpeculative: true }
    );
    const petasis = res.species.find((s) =>
      s.bestChain.some((st) => st.ruleId.startsWith('PC_petasis'))
    );
    expect(petasis, 'the Petasis product should be listed at 80 C').toBeDefined();
    const hotter = petasis!.conditionHints?.find((h) => h.lever.includes('°C'));
    expect(hotter, 'and it should say that heating helps').toBeDefined();
    expect(hotter!.wouldBe).toBeGreaterThanOrEqual(0.05);
  }, 60000);

  it('says nothing unless asked, and never on a product that is already confident', () => {
    const subs = [S('A', 'CC(=O)c1ccccc1'), S('B', 'NCc1ccccc1')];
    // Off by default: two extra predictions is the wrong price for a loop over a plate.
    const plain = predictWellReactions(rdkit, subs, hot(), {});
    expect(plain.species.every((s) => !s.conditionHints)).toBe(true);

    // And a product that is already High or Medium does not need advice.
    const strong = predictWellReactions(
      rdkit,
      [S('A', 'O=Cc1ccccc1'), S('B', 'NNc1ccccc1')],
      hot(),
      { conditionHints: true, includeSpeculative: true }
    );
    for (const s of strong.species) {
      if (s.tier === 'High' || s.tier === 'Medium') expect(s.conditionHints).toBeUndefined();
    }
  }, 60000);
});

/**
 * Three faults found by running nine three-component wells from a real plate through the engine.
 * Each test is written against the chemistry, not against the SMARTS, so a future rewrite of the
 * rule still has to give the right compound.
 */
describe('a beta-ketoester is not a 1,3-diketone', () => {
  const B = 'NNc1ccc2ccccc2n1'; // 2-hydrazinoquinoline
  const F = 'CCOC(=O)CC(=O)c1ccccc1'; // ethyl benzoylacetate
  const DIKETONE = 'CC(=O)CC(=O)c1ccccc1'; // 1-phenylbutane-1,3-dione

  it('gives the pyrazol-5-one, not an alkoxypyrazole', async () => {
    const res = predictWellReactions(rdkit, [S('B', B), S('F', F)], COND(), OPTS);
    // Correct: the ketone condenses, then the ester is closed onto and expels ethanol.
    //   C9H9N3 + C11H12O3 - H2O - EtOH = C18H13N3O
    const right = res.species.find((s) => s.formula === 'C18H13N3O');
    expect(right, 'pyrazol-5-one should be formed').toBeTruthy();
    expect(right!.score).toBeGreaterThan(0.2);
    // Wrong: losing two waters keeps the ethyl on as a ring ether. Match the STRUCTURE, not the
    // formula - an unrelated Fischer product happens to share C20H17N3O.
    const wrong = canon('CCOc1cc(-c2ccccc2)nn1-c1ccc2ccccc2n1');
    expect(res.species.some((s) => canon(s.smiles) === wrong)).toBe(false);
  }, 60000);

  it('still makes the ordinary pyrazole from a real 1,3-diketone', async () => {
    const res = predictWellReactions(rdkit, [S('B', B), S('D', DIKETONE)], COND(), OPTS);
    const pz = res.species.find((s) => s.formula === 'C19H15N3');
    expect(pz, 'Knorr pyrazole should survive the fix').toBeTruthy();
    expect(pz!.score).toBeGreaterThan(0.2);
  }, 60000);

  it('does not mistake a plain ester for the second carbonyl of any ring synthesis', async () => {
    // Ethyl 4-oxopentanoate is a 1,4-KETOESTER. Paal-Knorr wants a 1,4-diketone, so the pyrrole
    // that aromatises both ends (C10H13NO, losing both oxygens) must not be offered.
    const res = predictWellReactions(
      rdkit,
      [S('K', 'CCOC(=O)CCC(C)=O'), S('A', 'NCc1ccccc1')],
      COND(),
      OPTS
    );
    expect(res.species.some((s) => s.formula === 'C13H15N')).toBe(false);
  }, 60000);
});

describe('Krapcho is gated at the temperature it really needs', () => {
  const F = 'CCOC(=O)CC(=O)c1ccccc1';
  const krapcho = (t: number) => {
    const res = predictWellReactions(rdkit, [S('F', F)], COND({ temperatureC: t }), OPTS);
    return res.species.find((s) => s.bestChain.some((x) => x.ruleId === 'DC_krapcho_dmso'))?.score ?? 0;
  };

  it('is a minor path at the 120 C these plates run at', async () => {
    // It used to be 61% here, which put a decarboxylation at the top of three wells. Krapcho
    // wants 150-190 C and a halide salt; neither is present at 120 C in plain DMSO.
    expect(krapcho(120)).toBeLessThan(0.1);
  }, 60000);

  it('is still available when the well is actually hot', async () => {
    expect(krapcho(180)).toBeGreaterThan(krapcho(120) * 3);
  }, 90000);
});

describe('Fischer indole is not limited to all-carbon arenes', () => {
  const KETONE = 'O=C1CCCCC1';

  it('still does the textbook phenylhydrazine case', async () => {
    const res = predictWellReactions(rdkit, [S('P', 'NNc1ccccc1'), S('K', KETONE)], COND({ medium: 'acid', additiveName: 'TsOH', additiveEquiv: 0.2, additivePka: 0.9 }), OPTS);
    // tetrahydrocarbazole
    expect(res.species.some((s) => s.formula === 'C12H13N')).toBe(true);
  }, 60000);

  it('now also works on a heteroaryl hydrazine, as the azaindole preps do', async () => {
    const res = predictWellReactions(rdkit, [S('H', 'NNc1ccccn1'), S('K', KETONE)], COND({ medium: 'acid', additiveName: 'TsOH', additiveEquiv: 0.2, additivePka: 0.9 }), OPTS);
    // 2-hydrazinopyridine + cyclohexanone -> the tetrahydro-azacarbazole
    expect(res.species.some((s) => s.formula === 'C11H12N2')).toBe(true);
  }, 60000);

  it('does not fire on a hydrazine that is not on a ring', async () => {
    const res = predictWellReactions(rdkit, [S('Z', 'NNCc1ccccc1'), S('K', KETONE)], COND({ medium: 'acid', additiveName: 'TsOH', additiveEquiv: 0.2, additivePka: 0.9 }), OPTS);
    expect(usesRule(res, 'PC_fischer_indole')).toBe(false);
  }, 60000);
});

/** Three faults the rule fixes above made visible, each checked against the chemistry. */
describe('Pictet-Spengler needs a genuinely electron-rich ring', () => {
  const ACID = { medium: 'acid' as const, additiveName: 'TsOH', additiveEquiv: 0.2, additivePka: 0.9 };

  it('still closes on an indole, as tryptamine does', async () => {
    const res = predictWellReactions(
      rdkit,
      [S('T', 'NCCc1c[nH]c2ccccc12'), S('B', 'O=Cc1ccccc1')],
      COND(ACID),
      OPTS
    );
    expect(usesRule(res, 'EA_pictet_spengler_intra')).toBe(true);
  }, 60000);

  it('still closes on a benzene ring carrying a donor', async () => {
    const res = predictWellReactions(
      rdkit,
      [S('D', 'COc1ccc(CCN)cc1OC'), S('B', 'O=Cc1ccccc1')],
      COND(ACID),
      OPTS
    );
    expect(usesRule(res, 'EA_pictet_spengler_intra')).toBe(true);
  }, 60000);

  it('does not close on the electron-poor ring of a quinoline', async () => {
    // The pyrazolone from 2-hydrazinoquinoline + a beta-ketoester used to cyclise to a spiro
    // compound at 35% High, purely because the quinoline C3-H sits next to a nitrogen-bearing
    // carbon. A pyridine-type ring is not a Friedel-Crafts nucleophile.
    const res = predictWellReactions(
      rdkit,
      [S('B', 'NNc1ccc2ccccc2n1'), S('F', 'CCOC(=O)CC(=O)c1ccccc1')],
      COND(ACID),
      OPTS
    );
    expect(usesRule(res, 'EA_pictet_spengler_intra')).toBe(false);
  }, 60000);
});

describe('the equilibrium does not depend on which reactant the search reached first', () => {
  const rule = REACTION_RULES.find((r) => r.id === 'NA_N_carbonyl')!;
  const K = (a: string, b: string) =>
    estimateEquilibriumRatio(rule, [a, b], 'x', { concMm: 50, waterPct: 2 }, rdkit);

  it('gives the same answer either way round', async () => {
    // The engine passes the species it is EXPANDING first, so the order is an accident of the
    // search. Reading the electrophile off position meant an amine-first pair silently skipped
    // the whole structure-aware model.
    for (const [carbonyl, amine] of [
      ['CC(=O)c1ccccc1', 'NCc1ccccc1'],   // acetophenone, a weak electrophile
      ['O=Cc1ccccc1', 'Nc1ccccc1'],       // benzaldehyde + aniline
      ['O=CC1CCC=CC1', 'N'],              // an aldehyde and bare ammonia
    ] as Array<[string, string]>) {
      expect(K(carbonyl, amine)).toBeCloseTo(K(amine, carbonyl), 6);
    }
  }, 60000);

  it('keeps the ketone-versus-aldehyde gap when the amine comes first', async () => {
    const amineFirst = (c: string) => K('NCc1ccccc1', c);
    expect(amineFirst('CC(=O)c1ccccc1')).toBeLessThan(amineFirst('O=Cc1ccccc1'));
  }, 60000);

  it('treats released ammonia as the poor partner it is', async () => {
    expect(K('O=CC1CCC=CC1', 'N')).toBeLessThan(0.25 * K('O=CC1CCC=CC1', 'NCc1ccccc1'));
  }, 60000);
});

/**
 * Equivalents are the first knob a chemist turns, and for a long time they did nothing.
 * The flux solver started every substrate at 1 whatever its equivalents, and then clamped the
 * other-reactant term at 1 as well, so two aldehydes competing for one amine split the same way
 * at 1:1 and at 8:1. Found from a real well: 2 eq of one aldehyde still lost to 1 eq of the other.
 */
describe('two reagents competing for the same partner answer to their equivalents', () => {
  const ALKYL_ALD = 'O=CC1CCC=CC1';   // 3-cyclohexene-1-carboxaldehyde
  const AMINE = 'O=C1Oc2ccccc2C=C1N'; // 3-aminocoumarin, the limiting partner
  const ARYL_ALD = 'OB(O)c1ccc(C=O)s1';

  /** share of the two imines when the two aldehydes are present at eqC : eqE */
  const split = (eqC: number, eqE: number) => {
    const res = predictWellReactions(
      rdkit,
      [
        S('C', ALKYL_ALD, eqC, 12.5 * eqC),
        S('D', AMINE, 1, 12.5),
        S('E', ARYL_ALD, eqE, 12.5 * eqE),
      ],
      COND(),
      OPTS
    );
    const pick = (formula: string) =>
      res.species.find((s) => s.formula === formula && s.bestChain.length === 2)?.score ?? 0;
    return { c: pick('C16H15NO2'), e: pick('C14H10BNO4S') };
  };

  it('gives more of the imine whose aldehyde is in excess', async () => {
    const even = split(1, 1);
    const moreC = split(4, 1);
    expect(moreC.c).toBeGreaterThan(even.c);
    expect(moreC.e).toBeLessThan(even.e);
  }, 120000);

  it('keeps shifting as the excess grows, rather than saturating at the first step', async () => {
    const ratio = (eqC: number, eqE: number) => {
      const { c, e } = split(eqC, eqE);
      return e > 0 ? c / e : Infinity;
    };
    const r1 = ratio(1, 1);
    const r2 = ratio(2, 1);
    const r4 = ratio(4, 1);
    expect(r2).toBeGreaterThan(r1 * 1.4);
    expect(r4).toBeGreaterThan(r2 * 1.4);
  }, 180000);

  it('is symmetric - an excess of the other aldehyde swings it the other way', async () => {
    expect(split(1, 4).c).toBeLessThan(split(1, 1).c);
    expect(split(1, 4).e).toBeGreaterThan(split(4, 1).e);
  }, 180000);
});

/**
 * The predicted mixture cannot contain more of a substrate than was weighed into the well.
 *
 * `score` is documented as the share of the limiting substrate, so adding up
 * `inventory[i] x score` over every species says how many equivalents of substrate i the
 * prediction claims. A dense well used to claim 1.68 of a substrate there was 1.00 of, through
 * three separate faults: a precursor kept its whole inflow after nearly all of it had reacted on,
 * a thermodynamic bonus multiplied a number that was already a share, and two forms of one
 * equilibrium each took the whole pool.
 */
describe('the well never contains more of a substrate than was put into it', () => {
  const A = 'O=C1CCCc2[nH]c3ccccc3c12'; // cyclic ketone on an indole
  const B = 'NNc1ccc2ccccc2n1'; // heteroaryl hydrazine
  const C = 'O=CC1CCC=CC1'; // aliphatic aldehyde
  const F = 'CCOC(=O)CC(=O)c1ccccc1'; // beta-ketoester

  /** Equivalents of substrate `i` the predicted mixture accounts for. */
  const claimed = (res: ReturnType<typeof predictWellReactions>, i: number): number =>
    res.species.reduce((acc, s) => acc + (s.inventory?.[i] ?? 0) * s.score, 0);

  it('a dense three-component well hands out no more than one equivalent of each', () => {
    for (const combo of [
      [S('A', A), S('B', B), S('C', C)],
      [S('A', A), S('B', B), S('F', F)],
      [S('B', B), S('C', C), S('F', F)],
    ]) {
      const res = predictWellReactions(rdkit, combo, COND({ waterPct: 2 }), OPTS);
      combo.forEach((sub, i) => {
        expect(claimed(res, i), `${combo.map((s) => s.code).join('+')} claims too much ${sub.code}`)
          .toBeLessThanOrEqual(1.05);
      });
    }
  }, 180000);

  it('nothing is ever reported above the material that reached it', () => {
    const res = predictWellReactions(rdkit, [S('A', A), S('B', B), S('F', F)], COND({ waterPct: 2 }), OPTS);
    expect(res.species.length).toBeGreaterThan(3);
    for (const s of res.species) {
      // The thermodynamic factor used to run to 1.1 and multiply the flux, so a favourable
      // reaction was reported above the material it was actually given.
      expect(s.score, `${s.formula} scores above its own throughput`).toBeLessThanOrEqual(
        (s.throughput ?? 0) + 1e-6
      );
    }
  }, 120000);

  it('a precursor empties out as the thing it turns into fills up', () => {
    // Indole + benzaldehyde under acid: the mono-carbinol is not a compound you can isolate, it
    // is taken on by a second indole to the bis(indolyl)methane. So almost none of it is left at
    // the end, and the regiochemistry lives in how much material went THROUGH it.
    const res = predictWellReactions(
      rdkit,
      [S('I', 'c1ccc2[nH]ccc2c1', 2.0, 100), S('P', 'O=Cc1ccccc1', 1.0, 50)],
      COND({ medium: 'acid', additiveName: 'TsOH', additiveEquiv: 0.2, additivePka: 0.9, temperatureC: 60, waterPct: 0.5 }),
      OPTS
    );
    const carbinol = res.species.find((s) => s.smiles === canon('OC(c1ccccc1)c1c[nH]c2ccccc12'));
    const bis = res.species.find((s) => s.smiles === canon('c1ccc(C(c2c[nH]c3ccccc23)c2c[nH]c3ccccc23)cc1'));
    expect(carbinol, 'the carbinol must still be listed').toBeDefined();
    expect(bis, 'the bis(indolyl)methane must be predicted').toBeDefined();
    expect(carbinol!.throughput!, 'most of the aldehyde goes through the carbinol').toBeGreaterThan(0.5);
    expect(carbinol!.score, 'but almost none of it is left standing').toBeLessThan(0.05);
    expect(bis!.score, 'the bis adduct is what is actually in the well').toBeGreaterThan(0.5);
  }, 120000);

  it('two forms of one equilibrium divide a pool rather than each taking it whole', () => {
    // A ketimine and its enamine tautomer are one pool of material. Priced one at a time they
    // came to 109% of it. They must now add up to less than what reached them, and the C=N form
    // has to be the major one - unlike keto/enol, the imine is the stable tautomer.
    const res = predictWellReactions(
      rdkit,
      [S('K', 'CC(=O)c1ccccc1'), S('N', 'NCc1ccccc1')],
      COND({ waterPct: 2 }),
      OPTS
    );
    const forms = res.species.filter((s) => s.formula === 'C15H15N');
    expect(forms.length, 'both the imine and its enamine are listed').toBeGreaterThanOrEqual(2);
    const imine = forms.find((s) => s.bestChain.some((st) => st.ruleId === 'DH_imine') && !s.bestChain.some((st) => st.stepLabel === 'Tautomer'));
    const enamine = forms.find((s) => s.bestChain.some((st) => st.stepLabel === 'Tautomer'));
    expect(imine).toBeDefined();
    expect(enamine).toBeDefined();
    expect(imine!.score).toBeGreaterThan(enamine!.score);
    const pool = forms.reduce((a, s) => a + s.score, 0);
    expect(pool, 'the pool cannot hold more than what arrived in it').toBeLessThanOrEqual(
      Math.max(...forms.map((s) => s.throughput ?? 0)) + 1e-6
    );
  }, 120000);
});
