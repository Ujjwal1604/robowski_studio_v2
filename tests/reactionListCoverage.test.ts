import { describe, it, expect, beforeAll } from 'vitest';
import initRDKitModule from '@rdkit/rdkit';
import { predictWellReactions } from '../src/engine/predictor/engine';
import type { PredictorSubstrateInput, WellConditionConfig } from '../src/engine/predictor/types';

/**
 * Coverage of the 31 named reactions in the TsOH / DBU compatibility matrix
 * (Reaction_compatibility_TsOH_DBU_rebuilt.xlsx, sheet "Conditions").
 *
 * Each case runs a representative well under the best condition that sheet gives the reaction,
 * and checks the real product comes out.
 *
 * Products are matched on STRUCTURE, not on molecular formula: the key is the InChI with its stereo
 * layers removed, exactly the `tautomerKey` the engine stores, so tautomers count as the same
 * compound. Matching on formula alone silently passes on isomers — an imine instead of the
 * Pictet-Spengler product, an anilide instead of the Gould-Jacobs enamine.
 */

let rdkit: any;

const S = (smiles: string, equivalents = 1.0): PredictorSubstrateInput => ({
  id: smiles, code: smiles, name: smiles, smiles, equivalents, concentrationMm: 50,
});

type Cond = 'TsOH/70' | 'TsOH/120' | 'DBU/70' | 'DBU/120';

const COND = (c: Cond): WellConditionConfig => {
  const [additive, t] = c.split('/');
  const base: WellConditionConfig = {
    medium: 'neutral', additiveName: '', additiveEquiv: 0, additivePka: 7,
    temperatureC: Number(t), waterPct: 0.5, solvent: 'DMSO', equivBasis: 'limiting',
  };
  return additive === 'TsOH'
    ? { ...base, medium: 'acid', additiveName: 'TsOH', additiveEquiv: 0.5, additivePka: 0.9 }
    : { ...base, medium: 'base', additiveName: 'DBU', additiveEquiv: 1.0, additivePka: 13.9 };
};

/** The engine's own tautomer folding: InChI without the /b /t /m /s layers. */
const structureKey = (smiles: string): string => {
  const mol = rdkit.get_mol(smiles);
  const inchi = mol.get_inchi();
  mol.delete();
  return inchi ? inchi.split('/').filter((l: string, i: number) => i === 0 || !/^[btms]/i.test(l)).join('/') : '';
};

interface Case {
  name: string;
  cond: Cond;
  subs: Array<[string, number]>;
  product: string;
  /** The rule that must appear in the winning chain, where one rule defines the reaction. */
  rule?: string;
}

const CASES: Case[] = [
  { name: 'Groebke-Blackburn-Bienayme', cond: 'TsOH/70', rule: 'PC_gbb_imidazoazine',
    subs: [['Nc1ccccn1', 1], ['O=Cc1ccccc1', 1], ['[C-]#[N+]C(C)(C)C', 1]],
    product: 'CC(C)(C)Nc1c(-c2ccccc2)nc2ccccn12' },
  { name: 'Knoevenagel condensation', cond: 'DBU/70',
    subs: [['O=Cc1ccccc1', 1], ['N#CCC#N', 1]], product: 'N#CC(C#N)=Cc1ccccc1' },
  { name: 'Michael addition', cond: 'DBU/70', rule: 'MI_C',
    subs: [['CC(=O)C=C', 1], ['COC(=O)CC(=O)OC', 1]], product: 'COC(=O)C(C(=O)OC)CCC(C)=O' },
  { name: 'Mannich reaction', cond: 'TsOH/120',
    subs: [['C=O', 1], ['CNC', 1], ['CC(=O)c1ccccc1', 1]], product: 'CN(C)CCC(=O)c1ccccc1' },
  { name: 'Aldol condensation', cond: 'DBU/120',
    subs: [['O=Cc1ccccc1', 1], ['CC(=O)c1ccccc1', 1]], product: 'O=C(/C=C/c1ccccc1)c1ccccc1' },
  { name: 'Urea formation', cond: 'DBU/70', rule: 'NA_N_isocyanate',
    subs: [['O=C=Nc1ccccc1', 1], ['NCc1ccccc1', 1]], product: 'O=C(NCc1ccccc1)Nc1ccccc1' },
  { name: 'N-alkylation (SN2)', cond: 'DBU/70', rule: 'SN_N_fast',
    subs: [['BrCc1ccccc1', 1], ['NCc1ccccc1', 1]], product: 'C(NCc1ccccc1)c1ccccc1' },
  { name: 'Biginelli', cond: 'TsOH/70', rule: 'PC_biginelli_cyclization',
    subs: [['O=Cc1ccccc1', 1], ['CCOC(=O)CC(C)=O', 1], ['NC(N)=O', 1]],
    product: 'CCOC(=O)C1=C(C)NC(=O)NC1c1ccccc1' },
  { name: 'Kabbe condensation', cond: 'DBU/120', rule: 'MI_O_intra',
    subs: [['CC(=O)c1ccccc1O', 1], ['O=C1CCCCC1', 1]], product: 'O=C1CC2(CCCCC2)Oc2ccccc21' },
  { name: 'Pictet-Spengler', cond: 'TsOH/70', rule: 'EA_pictet_spengler_intra',
    subs: [['NCCc1c[nH]c2ccccc12', 1], ['O=Cc1ccccc1', 1]],
    product: 'c1ccc(C2NCCc3c2[nH]c2ccccc32)cc1' },
  { name: 'Niementowski quinazolinone', cond: 'TsOH/120', rule: 'PC_niementowski_quinazolinone',
    subs: [['Nc1ccccc1C(=O)O', 1], ['NC=O', 2]], product: 'O=c1[nH]cnc2ccccc12' },
  { name: 'Hantzsch thiazole', cond: 'TsOH/70', rule: 'PC_hantzsch_thiazole',
    subs: [['O=C(CBr)c1ccccc1', 1], ['NC(=S)c1ccccc1', 1]],
    product: 'c1ccc(-c2csc(-c3ccccc3)n2)cc1' },
  { name: 'Pinner pyrimidine', cond: 'DBU/70', rule: 'PC_pyrimidine',
    subs: [['CC(=O)CC(C)=O', 1], ['N=C(N)c1ccccc1', 1]], product: 'Cc1cc(C)nc(-c2ccccc2)n1' },
  { name: 'Hantzsch dihydropyridine', cond: 'TsOH/70', rule: 'PC_hantzsch_dhp',
    subs: [['O=Cc1ccccc1', 1], ['CCOC(=O)CC(C)=O', 2], ['N', 1]],
    product: 'CCOC(=O)C1=C(C)NC(C)=C(C(=O)OCC)C1c1ccccc1' },
  { name: 'Paal-Knorr pyrrole', cond: 'TsOH/120', rule: 'PC_paal_knorr',
    subs: [['CC(=O)CCC(C)=O', 1], ['NCc1ccccc1', 1]], product: 'Cc1ccc(C)n1Cc1ccccc1' },
  { name: 'Pyrazole synthesis', cond: 'TsOH/70', rule: 'PC_pyrazole_sub',
    subs: [['CC(=O)CC(C)=O', 1], ['NNc1ccccc1', 1]], product: 'Cc1cc(C)n(-c2ccccc2)n1' },
  { name: 'Debus-Radziszewski imidazole', cond: 'TsOH/120', rule: 'PC_debus_imidazole',
    subs: [['O=CC=O', 1], ['O=Cc1ccccc1', 1], ['N', 2]], product: 'c1ccc(-c2ncc[nH]2)cc1' },
  { name: 'SNAr', cond: 'DBU/70',
    subs: [['Fc1ccc([N+](=O)[O-])cc1', 1], ['NCc1ccccc1', 1]],
    product: 'O=[N+]([O-])c1ccc(NCc2ccccc2)cc1' },
  { name: 'Reductive amination', cond: 'DBU/70', rule: 'RD_imine_hydride',
    subs: [['O=Cc1ccccc1', 1], ['NCc1ccccc1', 1], ['[BH3-]C#N', 1]],
    product: 'C(NCc1ccccc1)c1ccccc1' },
  { name: 'Sulfonamide formation', cond: 'DBU/70', rule: 'SN_N_sulfonyl_halide',
    subs: [['Cc1ccc(S(=O)(=O)Cl)cc1', 1], ['NCc1ccccc1', 1]],
    product: 'Cc1ccc(S(=O)(=O)NCc2ccccc2)cc1' },
  { name: 'Carbamate formation', cond: 'DBU/70',
    subs: [['O=C(Cl)OCc1ccccc1', 1], ['NCc1ccccc1', 1]], product: 'O=C(NCc1ccccc1)OCc1ccccc1' },
  { name: 'Gewald', cond: 'DBU/70', rule: 'PC_gewald_thiophene',
    subs: [['O=C1CCCCC1', 1], ['N#CCC(=O)OCC', 1], ['S1SSSSSSS1', 1]],
    product: 'CCOC(=O)c1c(N)sc2c1CCCC2' },
  { name: 'Gould-Jacobs (open enamine)', cond: 'TsOH/120', rule: 'AS_N_vinylogous_ester',
    subs: [['Nc1ccccc1', 1], ['CCOC=C(C(=O)OCC)C(=O)OCC', 1]],
    product: 'CCOC(=O)C(=CNc1ccccc1)C(=O)OCC' },
  { name: 'Fischer indole', cond: 'TsOH/120', rule: 'PC_fischer_indole',
    subs: [['NNc1ccccc1', 1], ['O=C1CCCCC1', 1]], product: 'c1ccc2c(c1)[nH]c1c2CCCC1' },
  { name: 'Friedlander', cond: 'DBU/120',
    subs: [['Nc1ccccc1C=O', 1], ['CC(=O)c1ccccc1', 1]], product: 'c1ccc(-c2ccc3ccccc3n2)cc1' },
  { name: 'Paal-Knorr furan', cond: 'TsOH/120', rule: 'PC_paal_knorr_furan',
    subs: [['CC(=O)CCC(C)=O', 1]], product: 'Cc1ccc(C)o1' },
  { name: 'Imine formation', cond: 'TsOH/70', rule: 'DH_imine',
    subs: [['O=Cc1ccccc1', 1], ['NCc1ccccc1', 1]], product: 'C(=NCc1ccccc1)c1ccccc1' },
  { name: 'Passerini', cond: 'TsOH/70', rule: 'IS_passerini',
    subs: [['O=Cc1ccccc1', 1], ['CC(=O)O', 1], ['[C-]#[N+]C(C)(C)C', 1]],
    product: 'CC(=O)OC(C(=O)NC(C)(C)C)c1ccccc1' },
  { name: 'Kabachnik-Fields', cond: 'TsOH/70', rule: 'NA_P_imine',
    subs: [['O=Cc1ccccc1', 1], ['NCc1ccccc1', 1], ['COP(=O)OC', 1]],
    product: 'COP(=O)(OC)C(NCc1ccccc1)c1ccccc1' },
  { name: 'Petasis borono-Mannich', cond: 'TsOH/70', rule: 'PC_petasis_borono_mannich',
    subs: [['OB(O)c1ccccc1', 1], ['O=CC(=O)O', 1], ['C1COCCN1', 1]],
    product: 'O=C(O)C(c1ccccc1)N1CCOCC1' },
  { name: 'Van Leusen', cond: 'DBU/70', rule: 'PC_van_leusen_oxazole',
    subs: [['O=Cc1ccccc1', 1], ['Cc1ccc(S(=O)(=O)[CH2][N+]#[C-])cc1', 1]],
    product: 'c1ccc(-c2cnco2)cc1' },
];

beforeAll(async () => { rdkit = await initRDKitModule(); }, 30000);

describe('every reaction in the TsOH/DBU list is predictable', () => {
  it.each(CASES.map((c) => [c.name, c] as const))('predicts %s', (_name, c) => {
    const want = structureKey(c.product);
    expect(want, 'expected-product SMILES must parse').not.toBe('');

    const res = predictWellReactions(
      rdkit,
      c.subs.map(([smiles, eq]) => S(smiles, eq)),
      COND(c.cond),
      { includeSpeculative: true }
    );

    const hit = res.species.find((s) => s.tautomerKey === want);
    const seen = res.species.slice(0, 5).map((s) => `${s.formula}@${s.score}`).join(', ');
    expect(hit, `${c.name} under ${c.cond}: product not predicted. Top species: ${seen || '(none)'}`).toBeDefined();

    if (c.rule) {
      expect(
        hit!.bestChain.map((st) => st.ruleId),
        `${c.name}: expected rule ${c.rule} in the winning chain`
      ).toContain(c.rule);
    }
  }, 30000);

  it('covers all 31 reactions from the spreadsheet', () => {
    expect(CASES).toHaveLength(31);
  });
});
