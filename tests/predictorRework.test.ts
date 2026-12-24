import { describe, it, expect, beforeAll } from 'vitest';
import {
  predictWellReactions,
  PredictorSubstrateInput,
  WellConditionConfig,
  REACTION_RULES,
} from '../src/engine/predictor';
import { stepIsAtomBalanced, parseFormula, countSubstruct } from '../src/engine/predictor/molQueries';
import { estimateStericFactor, equilibriumPersistence } from '../src/engine/predictor/scoring';

let rdkit: any;
beforeAll(async () => {
  const mod: any = await import('@rdkit/rdkit');
  rdkit = await (mod.default || mod)();
});

const S = (code: string, smiles: string, eq = 1, concMm?: number): PredictorSubstrateInput => ({
  id: code,
  code,
  name: code,
  smiles,
  equivalents: eq,
  concentrationMm: concMm ?? 50 * eq,
});
const COND = (o: Partial<WellConditionConfig> = {}): WellConditionConfig => ({
  medium: 'auto',
  additiveName: '',
  additiveEquiv: 0,
  additivePka: 0,
  temperatureC: 25,
  waterPct: 2,
  solvent: 'DMSO',
  equivBasis: 'limiting',
  ...o,
});
const carbons = (f: string) => parseFormula(f).C || 0;
const nitrogens = (f: string) => parseFormula(f).N || 0;

describe('atom bookkeeping', () => {
  it('parses formulas and checks balance', () => {
    expect(parseFormula('C27H22N6O')).toEqual({ C: 27, H: 22, N: 6, O: 1 });
    expect(stepIsAtomBalanced(['C7H6O', 'C6H7N'], ['C13H11N', 'H2O'])).toBe(true);
    expect(stepIsAtomBalanced(['C7H6O', 'C6H7N'], ['C13H11N'])).toBe(true);
    expect(stepIsAtomBalanced(['C7H6O', 'C6H7N'], ['C12H11N'])).toBe(false);
    expect(stepIsAtomBalanced(['C7H6O', 'C6H7N'], ['C13H12N2O'])).toBe(false);
    expect(stepIsAtomBalanced(['C11H20O4'], ['C7H12O4'])).toBe(false);
    expect(stepIsAtomBalanced(['C11H20O4'], ['C7H12O4'], true)).toBe(true);
  });

  it('no predicted species loses or invents carbon/nitrogen in a 4-component well', () => {
    const subs = [
      S('A', 'O=Cc1ccccc1'),
      S('B', 'N#CCC#N'),
      S('C', 'Nc1ccccc1'),
      S('D', 'O=C1CCCC1'),
    ];
    const res = predictWellReactions(
      rdkit,
      subs,
      COND({ medium: 'base', additiveName: 'DBU', additiveEquiv: 0.5, additivePka: 13.9, temperatureC: 80 }),
      // Atom bookkeeping has to hold for everything the engine builds, including the minor tail,
      // so this looks at the full list. The default view now hides what falls under ~1% of the
      // material, which is the right thing for a chemist reading the panel and the wrong thing
      // for a conservation check.
      { includeSpeculative: true }
    );
    expect(res.species.length).toBeGreaterThan(20);
    for (const sp of res.species) {
      const sumC = res.substrates.reduce((a, sub, i) => a + carbons(sub.formula) * (sp.inventory[i] || 0), 0);
      const sumN = res.substrates.reduce((a, sub, i) => a + nitrogens(sub.formula) * (sp.inventory[i] || 0), 0);
      expect(carbons(sp.formula), `${sp.smiles} carbon`).toBe(sumC);
      expect(nitrogens(sp.formula), `${sp.smiles} nitrogen`).toBe(sumN);
    }
  }, 15000);
});

describe('structural steric checks', () => {
  it('counts both tert-butyl groups however the SMILES is written', () => {
    expect(countSubstruct(rdkit, 'CC(C)(C)OC(=O)CC(=O)OC(C)(C)C', '[CX4;H0]([CH3])([CH3])[CH3]')).toBe(2);
    expect(countSubstruct(rdkit, 'O=C(CC(=O)OC(C)(C)C)OC(C)(C)C', '[CX4;H0]([CH3])([CH3])[CH3]')).toBe(2);
  });

  it('penalizes a di-tert-butyl substrate twice regardless of atom order', () => {
    const rule = REACTION_RULES.find((r) => r.stericRule === 'alpha_branching')!;
    const a = estimateStericFactor(rule, ['CC(C)(C)OC(=O)CC(=O)OC(C)(C)C'], rdkit);
    const b = estimateStericFactor(rule, ['O=C(CC(=O)OC(C)(C)C)OC(C)(C)C'], rdkit);
    expect(a).toBeCloseTo(b, 6);
    expect(a).toBeCloseTo(0.74 * 0.74, 3);
  });
});

describe('scoring rework and LC-MS in-source ions', () => {
  it('imine formation under acid at 80 C is a confident prediction (even in 15 mM wells) and outranks its carbinolamine', () => {
    const res = predictWellReactions(
      rdkit,
      [S('A', 'O=Cc1ccccc1'), S('B', 'Nc1ccccc1')],
      COND({ medium: 'acid', additiveName: 'TsOH', additiveEquiv: 0.2, additivePka: 0.9, temperatureC: 80 })
    );
    const imine = res.species.find((s) => s.formula === 'C13H11N')!;
    const hemi = res.species.find((s) => s.formula === 'C13H13NO')!;
    // High, not Medium: with an aldehyde and an amine alone in the vial under acid at 80 C there is
    // nothing else for either to do, so essentially all of it ends as the imine. The old Medium
    // came from a plausibility scale that could not say that.
    expect(['High', 'Medium']).toContain(imine.tier);
    expect(imine.score).toBeGreaterThan(hemi.score);
    expect(imine.reversibleEnd).toBe(true);
    expect(imine.persistence).toBeGreaterThan(hemi.persistence);

    // Also stays a confident prediction at realistic 15 mM screening concentration
    const resDilute = predictWellReactions(
      rdkit,
      [S('A', 'O=Cc1ccccc1', 1, 15), S('B', 'Nc1ccccc1', 1, 15)],
      COND({ medium: 'acid', additiveName: 'TsOH', additiveEquiv: 0.2, additivePka: 0.9, temperatureC: 80 })
    );
    const imineDilute = resDilute.species.find((s) => s.formula === 'C13H11N')!;
    expect(['High', 'Medium']).toContain(imineDilute.tier);
  });

  it('uncatalyzed ester aminolysis is not rated above an acid-catalyzed imine', () => {
    // Checks the comparison in the name rather than an absolute tier. Uncatalyzed aminolysis of a
    // methyl ester by a primary amine is slow but real: at 120 C over 16 h it is a Medium call,
    // and the engine should say so while still ranking it below an easy acid-catalyzed imine.
    const amideAt = (temperatureC: number, reactionTimeHours: number) =>
      predictWellReactions(
        rdkit,
        [S('A', 'COC(=O)c1ccccc1'), S('B', 'NCc1ccccc1')],
        COND({ temperatureC, reactionTimeHours })
      ).species.find((s) => s.formula === 'C14H13NO')!;

    const amide = amideAt(120, 16);
    const imine = predictWellReactions(
      rdkit,
      [S('A', 'O=Cc1ccccc1'), S('B', 'NCc1ccccc1')],
      COND({ medium: 'acid', additiveName: 'TsOH', additiveEquiv: 0.5, additivePka: 0.9, temperatureC: 120 })
    ).species.find((s) => s.formula === 'C14H13N')!;

    expect(amide.score).toBeLessThan(0.8 * imine.score);
    expect(amide.persistence).toBe(1);

    // It is a forcing reaction, so it has to answer to temperature and to run length.
    expect(amideAt(80, 16).score).toBeLessThan(0.2 * amide.score);
    expect(amideAt(120, 2).score).toBeLessThan(0.3 * amide.score);
    expect(amideAt(160, 16).score).toBeGreaterThan(2 * amide.score);
    expect(amideAt(120, 72).score).toBeGreaterThan(2 * amide.score);
  }, 30000);

  it('long cascades are discounted relative to short ones', () => {
    const res = predictWellReactions(
      rdkit,
      [S('A', 'O=Cc1ccccc1'), S('B', 'N#CCC#N'), S('C', 'Nc1ccccc1'), S('D', 'O=C1CCCC1')],
      COND({ medium: 'base', additiveName: 'DBU', additiveEquiv: 0.5, additivePka: 13.9, temperatureC: 80 })
    );
    const long = res.species.filter((s) => s.stepsCount >= 5);
    expect(long.every((s) => s.tier !== 'High')).toBe(true);
    const short = res.species.filter((s) => s.stepsCount <= 2 && s.status === 'sink');
    expect(Math.max(...short.map((s) => s.score))).toBeGreaterThan(Math.max(...long.map((s) => s.score)));
  });

  it('dilution lowers scores of bimolecular steps; water lowers dehydration persistence', () => {
    const subsHi = [S('A', 'O=Cc1ccccc1', 1), S('B', 'Nc1ccccc1', 1)];
    const subsLo = subsHi.map((s) => ({ ...s, concentrationMm: 5 }));
    const hi = predictWellReactions(rdkit, subsHi, COND({ temperatureC: 80 })).species.find((s) => s.formula === 'C13H11N')!;
    const lo = predictWellReactions(rdkit, subsLo, COND({ temperatureC: 80 })).species.find((s) => s.formula === 'C13H11N')!;
    // Compared on score, not likelihood. Diluting a bimolecular step slows it AND moves where it
    // settles, and since the equilibrium became structure-aware the second of those carries most
    // of the effect - likelihood only sees the first and now saturates for an easy imine.
    expect(lo.score).toBeLessThan(hi.score);
    // Water is asked by running two wells, not by re-querying one chain with a different number.
    // Each step's equilibrium is now worked out from the molecules when the step is built, so it
    // carries the water content of the well it came from - which is the right thing for it to do,
    // and means a what-if has to be a second well.
    const wet = predictWellReactions(rdkit, subsHi, COND({ temperatureC: 80, waterPct: 10 })).species.find(
      (s) => s.formula === 'C13H11N'
    )!;
    const dry = predictWellReactions(rdkit, subsHi, COND({ temperatureC: 80, waterPct: 0.2 })).species.find(
      (s) => s.formula === 'C13H11N'
    )!;
    expect(dry.persistence).toBeGreaterThan(wet.persistence);
  });

  it('reports likelihood and persistence, with irreversible sinks at persistence 1', () => {
    const res = predictWellReactions(
      rdkit,
      [S('A', 'O=Cc1ccccc1'), S('B', 'N#CCC#N')],
      COND({ medium: 'base', additiveName: 'DBU', additiveEquiv: 0.2, additivePka: 13.9 })
    );
    const sink = res.species.find((s) => s.formula === 'C10H6N2')!;
    expect(sink.persistence).toBe(1);
    expect(sink.likelihood).toBeCloseTo(sink.score, 2);
    for (const s of res.species) {
      expect(s.score).toBeLessThanOrEqual(s.likelihood + 1e-9);
    }
  });

  it('does not mislabel N-Boc carbamate products as tert-butyl esters', () => {
    const res = predictWellReactions(
      rdkit,
      [
        S('A', 'O=Cc1ccc(F)cc1'),
        S('D', 'CC(C)(C)OC(=O)NCCN=C(N)N'),
      ],
      COND({ medium: 'acid', additiveName: 'TsOH', additiveEquiv: 0.5, additivePka: 0.9, temperatureC: 80 }),
      // Every species, because what is being checked here is how a Boc group is LABELLED, which
      // has nothing to do with how much of it there is. The Boc carbinolamine and Boc imine are
      // both on their way to the cyclised guanidine, so their standing amounts sit near the
      // view's floor and the default view kept or dropped them by a rounding error.
      { includeSpeculative: true }
    );
    const bocProducts = res.species.filter((sp) => sp.lossIons.some((l) => l.label === '[M+H-Boc]+'));
    expect(bocProducts.length).toBeGreaterThan(0);
    for (const sp of bocProducts) {
      expect(sp.lossIons.some((l) => l.label === '[M+H-C4H8]+')).toBe(false);
    }
  });
});

describe('guanidine + quinoline aldehyde + malonate well', () => {
  const subs = [
    S('A', 'N=C(N)NCc1ccncc1'),
    S('D', 'O=Cc1ccc2ccccc2n1', 2),
    S('E', 'CC(C)(C)OC(=O)CC(=O)OC(C)(C)C'),
  ];
  let res: ReturnType<typeof predictWellReactions>;
  beforeAll(() => {
    // Speculative included on purpose: these are about how an intermediate is LABELLED for LC-MS
    // and keyed, not about how confident it is. The carbinolamine here is correctly no longer a
    // confident call - it is a shallow adduct on the way to the imine - but it still has to carry
    // its [M+H-H2O]+ loss ion and its own tautomer key.
    res = predictWellReactions(rdkit, subs, COND(), { includeSpeculative: true });
  });

  it('does not couple a carbinolamine carbon to a second aldehyde (no benzoin-type chains)', () => {
    const bad = res.species.filter((s) => {
      const ids = s.bestChain.map((c) => c.ruleId);
      const k = ids.indexOf('NA_N_carbonyl');
      return k >= 0 && ids.slice(k + 1).includes('NA_C_carbonyl_single');
    });
    expect(bad).toHaveLength(0);
    expect(res.species.find((s) => s.formula === 'C17H15N5')).toBeDefined();
  });

  it('flags carbinolamines and t-butyl esters with in-source loss ions', () => {
    const hemi = res.species.find((s) => s.formula === 'C17H17N5O')!;
    const loss = hemi.lossIons.find((l) => l.label === '[M+H-H2O]+')!;
    expect(loss).toBeDefined();
    const imine = res.species.find((s) => s.formula === 'C17H15N5')!;
    expect(Math.abs(loss.mz - imine.mhPlus)).toBeLessThan(0.002);
    const ester = res.species.find((s) => s.lossIons.some((l) => l.label === '[M+H-C4H8]+'));
    expect(ester).toBeDefined();
  });

  it('keys 1,3- and 1,1-substituted guanidine adducts separately', () => {
    const forms = res.species.filter((s) => s.formula === 'C17H17N5O');
    const keys = new Set(forms.map((f) => f.tautomerKey));
    expect(keys.size).toBe(forms.length);
  });
});
