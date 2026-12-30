import { describe, it, expect, beforeAll } from 'vitest';
import { predictMoleculeUvProfile } from '../src/engine/predictor';

let rdkit: any;

beforeAll(async () => {
  const mod: any = await import('@rdkit/rdkit');
  const initFn = mod.default || mod;
  rdkit = await initFn();
});

/**
 * A real bench inventory, used as a regression fixture.
 *
 * This is here because of how the worst defects in the chromophore model were found: not by a
 * failing test, but by a run whose dilution moved. The model gave every member of a structural
 * family one parent value, so a quinoline was priced as a naphthalene, a benzimidazole as an
 * indole, and eight different five-membered rings shared a single number. Nothing failed, because
 * the literature set had one representative of each family and that representative was right.
 *
 * So these tests do not check wavelengths. They check that the model still TELLS THINGS APART, and
 * that nothing with a genuine chromophore is reported as transparent. A new lumping bug fails here.
 */
const INVENTORY: Array<[string, string]> = [
  ['Morpholine', 'C1COCCN1'],
  ['1H-1,2,3-Triazole', 'c1cn[nH]n1'],
  ['Cyanuric chloride', 'Clc1nc(Cl)nc(Cl)n1'],
  ['3,5-Diamino-1,2,4-triazole', 'Nc1n[nH]c(N)n1'],
  ['1H-Benzotriazol-1-ylmethyl isocyanide', '[C-]#[N+]Cn1nnc2ccccc21'],
  ['(2-aminopyrimidin-5-yl)boronic acid', 'Nc1ncc(B(O)O)cn1'],
  ['2,3-Pyrazinedicarboxylic Acid', 'O=C(O)c1nccnc1C(=O)O'],
  ['4-Methyl-5-imidazolecarboxaldehyde', 'Cc1[nH]cnc1C=O'],
  ['5-Aminobenzimidazole', 'Nc1ccc2nc[nH]c2c1'],
  ['2,4-dihydroxypyridine', 'O=c1cc(O)cc[nH]1'],
  ['Furfuryl isocyanate', 'O=C=NCc1ccco1'],
  ['1-(tert-Butoxycarbonyl)-2-pyrroleboronic Acid', 'CC(C)(C)OC(=O)n1cccc1B(O)O'],
  ['1,2,3,9-Tetrahydro-4H-carbazol-4-one', 'O=C1CCCc2[nH]c3ccccc3c21'],
  ['2-Hydrazinoquinoline', 'NNc1ccc2ccccc2n1'],
  ['Glycoluril', 'O=C1NC2NC(=O)NC2N1'],
  ['2-Cyclopenten-1-one', 'O=C1C=CCC1'],
  ['Alloxan Monohydrate', 'O.O=C1NC(=O)C(=O)C(=O)N1'],
  ['2,2-Dimethyl-1,3-dioxane-4,6-dione', 'CC1(C)OC(=O)CC(=O)O1'],
  ['Thiosemicarbazide', 'NNC(N)=S'],
  ['3-Cyclohexene-1-carboxaldehyde', 'O=CC1CC=CCC1'],
  ['2,5-Hexanedione', 'CC(=O)CCC(C)=O'],
  ['dithioerythritol', 'O[C@H](CS)[C@@H](O)CS'],
  ['Ethyl cyanoacetate', 'CCOC(=O)CC#N'],
  ['4-Nitrobenzenesulfonyl chloride', 'O=[N+]([O-])c1ccc(S(=O)(=O)Cl)cc1'],
  ['2,4,6-Trihydroxyacetophenone monohydrate', 'CC(=O)c1c(O)cc(O)cc1O.O'],
  ['3,4-Diaminofurazan', 'Nc1nonc1N'],
  ['Bismuthiol', 'S=c1[nH][nH]c(=S)s1'],
  ['6-Bromoimidazo[1,2-b]pyridazine', 'Brc1ccc2nccn2n1'],
  ['4,5-Diamino-2,6-mercaptopyrimidine', 'Nc1[nH]c(=S)[nH]c(=S)c1N'],
  ['6-Chloro-2,4-dimethoxypyrimidine', 'COc1cc(Cl)nc(OC)n1'],
  ['3-(3,5-Dimethylisoxazol-4-yl)propanoic acid', 'Cc1noc(C)c1CCC(=O)O'],
  ['3-(1H-Pyrazol-1-yl)propanoic acid', 'O=C(O)CCn1cccn1'],
  ['3-(Pyrazin-2-yl)propanoic acid', 'O=C(O)CCc1cnccn1'],
  ['6,7-Difluoroquinoxaline', 'Fc1cc2nccnc2cc1F'],
  ['3-Chloro-7-fluoro-1H-indazole', 'Fc1cccc2c(Cl)[nH]nc12'],
  ['Pyrrole', 'c1cc[nH]c1'],
  ['3-Furylboronic Acid', 'OB(O)c1ccoc1'],
  ['3-(2-Thiazolyl)propionic acid', 'O=C(O)CCc1nccs1'],
  ['3-aminocumarine', 'Nc1cc2ccccc2oc1=O'],
  ['3-(1-Methyl-1H-indol-3-yl)propanoic acid', 'Cn1cc(CCC(=O)O)c2ccccc21'],
  ['3-Pyrroline', 'C1=CCNC1'],
  ['Cyclobutanone', 'O=C1CCC1'],
  ['5-Formyl-2-thiopheneboronic Acid', 'O=Cc1ccc(B(O)O)s1'],
  ['1,3-Dimethylurea', 'CNC(=O)NC'],
  ['2-Bromoethanol', 'OCCBr'],
  ['2-Amino-2-methyl-1,3-propanediol', 'CC(N)(CO)CO'],
  ['3-(Thiophen-3-yl)propanoic acid', 'O=C(O)CCc1ccsc1'],
  ['2,3,4,5-Tetrahydro-1H-3-benzazepine', 'c1ccc2c(c1)CCNCC2'],
  ['N-Cyclohexylaniline', 'c1ccc(NC2CCCCC2)cc1'],
  ['4-Aminobutan-1-ol', 'NCCCCO'],
  ['1-Phenylcyclohexanol', 'OC1(c2ccccc2)CCCCC1'],
  ['2,4-Dibromo-1-naphthol', 'Oc1c(Br)cc(Br)c2ccccc12'],
  ['1-Benzosuberone', 'O=C1CCCCc2ccccc21'],
  ['Tetrachlorohydroquinone', 'Oc1c(Cl)c(Cl)c(O)c(Cl)c1Cl'],
  ['2-Bromo-1-indanol', 'OC1c2ccccc2CC1Br'],
  ['Cyclohexyl Phenyl Ketone', 'O=C(c1ccccc1)C1CCCCC1'],
  ['4-amino-1-benzylpiperidine', 'NC1CCN(Cc2ccccc2)CC1'],
  ['S-(Thiobenzoyl)thioglycolic acid', 'O=C(O)CSC(=S)c1ccccc1'],
  ['3-Phenylpropiolaldehyde', 'O=CC#Cc1ccccc1'],
  ['N-Butylaniline', 'CCCCNc1ccccc1'],
  ['Methyl Cinnamate', 'COC(=O)/C=C/c1ccccc1'],
  ['4-Aminopyridine-3-carboxaldehyde', 'Nc1ccncc1C=O'],
  ['ethyl benzoylacetate', 'CCOC(=O)CC(=O)c1ccccc1'],
  ['N-(Pyridin-4-ylmethyl)guanidine', 'NC(N)=NCc1ccncc1'],
  ['2-Amino-3,5-dibromobenzoic acid', 'Nc1c(Br)cc(Br)cc1C(=O)O'],
  ['N-(4-Nitrophenyl)formamide', 'O=CNc1ccc([N+](=O)[O-])cc1'],
  ['p-Toluenesulfonylmethyl Isocyanide', '[C-]#[N+]CS(=O)(=O)c1ccc(C)cc1'],
  ['3-(2,4-Dioxopyrimidin-1-yl)propanoic acid', 'O=C(O)CCn1ccc(=O)[nH]c1=O'],
  ['4-Chloro-6,7-dimethoxyquinoline', 'COc1cc2nccc(Cl)c2cc1OC'],
  ['Phenylglyoxal', 'O=CC(=O)c1ccccc1'],
  ['Anthranilic acid', 'Nc1ccccc1C(=O)O'],
];

const profileOf = (smiles: string, solvent = 'DMSO') =>
  predictMoleculeUvProfile(rdkit, smiles, { solvent, medium: 'neutral' });

/** Compounds with no pi system worth speaking of: these SHOULD come back UV-silent. */
const EXPECTED_TRANSPARENT = new Set([
  'Morpholine',
  'dithioerythritol',
  '3-Pyrroline',
  '2-Bromoethanol',
  '2-Amino-2-methyl-1,3-propanediol',
  '4-Aminobutan-1-ol',
]);

describe('Bench inventory regression fixture', () => {
  it('returns a profile for every compound', () => {
    for (const [name, smiles] of INVENTORY) {
      const p = profileOf(smiles);
      expect(p, name).toBeTruthy();
      expect(p.chromophoreClass, name).toBeTruthy();
    }
  });

  it('calls nothing transparent that has a real chromophore', () => {
    const wronglySilent: string[] = [];
    for (const [name, smiles] of INVENTORY) {
      if (EXPECTED_TRANSPARENT.has(name)) continue;
      if (profileOf(smiles).bands.length === 0) wronglySilent.push(name);
    }
    expect(wronglySilent).toEqual([]);
  });

  it('still recognises the genuinely transparent ones as transparent', () => {
    for (const [name, smiles] of INVENTORY) {
      if (!EXPECTED_TRANSPARENT.has(name)) continue;
      expect(profileOf(smiles).uvActive, name).toBe(false);
    }
  });

  it('does not collapse the inventory onto a handful of parents', () => {
    const byClass = new Map<string, string[]>();
    for (const [name, smiles] of INVENTORY) {
      const cls = profileOf(smiles).chromophoreClass;
      byClass.set(cls, [...(byClass.get(cls) || []), name]);
    }

    // No single branch may swallow more than a tenth of the shelf. Before the ring systems were
    // split, one branch held 12 of 71 and two more held 6 and 5.
    const biggest = [...byClass.entries()].sort((a, b) => b[1].length - a[1].length)[0];
    expect(biggest[1].length, `"${biggest[0]}" holds ${biggest[1].join(', ')}`).toBeLessThanOrEqual(
      Math.ceil(INVENTORY.length / 10)
    );

    // And the shelf should still spread across a lot of distinct chromophore classes.
    expect(byClass.size).toBeGreaterThanOrEqual(30);
  });

  it('keeps every heteroaromatic ring system distinct from its neighbours', () => {
    const classOf = (smiles: string) => profileOf(smiles).chromophoreClass;
    const families = [
      classOf('NNc1ccc2ccccc2n1'), // quinoline
      classOf('Fc1cc2nccnc2cc1F'), // quinoxaline
      classOf('Oc1c(Br)cc(Br)c2ccccc12'), // naphthalene
      classOf('Nc1ccc2nc[nH]c2c1'), // benzimidazole
      classOf('Cn1cc(CCC(=O)O)c2ccccc21'), // indole
      classOf('O=C(O)CCc1ccsc1'), // thiophene
      classOf('O=C(O)CCc1nccs1'), // thiazole
      classOf('Cc1noc(C)c1CCC(=O)O'), // isoxazole
      classOf('O=C(O)CCn1cccn1'), // pyrazole
      classOf('OB(O)c1ccoc1'), // furan
    ];
    expect(new Set(families).size).toBe(families.length);
  });

  it('gives the plate reagents a band above the DMSO cutoff to monitor', () => {
    // DMSO blocks below 268 nm, and predictWellUv will not pick a diagnostic wavelength under
    // cutoff + 10. A reagent whose every band sits below that is invisible in this solvent.
    const PLATE: Array<[string, string]> = [
      ['A 1,2,3,9-tetrahydro-4H-carbazol-4-one', 'O=C1CCCc2[nH]c3ccccc3c21'],
      ['B 2-hydrazinoquinoline', 'NNc1ccc2ccccc2n1'],
      ['D 3-aminocoumarin', 'Nc1cc2ccccc2oc1=O'],
      ['E 5-formyl-2-thiopheneboronic acid', 'O=Cc1ccc(B(O)O)s1'],
      ['F ethyl benzoylacetate', 'CCOC(=O)CC(=O)c1ccccc1'],
    ];
    for (const [name, smiles] of PLATE) {
      const usable = profileOf(smiles).bands.filter(
        (b: any) => b.lambdaMaxNm >= 278 && b.epsilonMax >= 200
      );
      expect(usable.length, `${name} has no band above the DMSO cutoff`).toBeGreaterThan(0);
    }
  });
});

/**
 * The model's principal band for every compound above, frozen.
 *
 * This is NOT measured data and claims no accuracy: it is a snapshot of what the model says today.
 * It exists because the measured harness in epsilonAccuracy.test.ts provably cannot guard these
 * numbers - that fixture reports each compound's longest-wavelength maximum, while the band pinned
 * here is the strongest one, and for quinoline those are 311 nm and 226 nm respectively. Breaking
 * the 226 nm constant leaves the measured harness green. It does not leave this green.
 *
 * That is the exact shape of the regression that moved a real plate: one class constant changed,
 * every dilution moved, nothing failed. Any deliberate change to a chromophore constant will fail
 * here; update the number in the same commit and the diff then records what moved and by how much.
 *
 * Solvent is DMSO because that is the plate solvent. Wavelengths are exact; epsilon is allowed 2%
 * of drift so that an unrelated rounding change does not spam the diff.
 */
const EPSILON_SNAPSHOT: Array<[name: string, lambdaNm: number, epsilon: number]> = [
  ["Morpholine", 0, 0],
  ["1H-1,2,3-Triazole", 206, 4500],
  ["Cyanuric chloride", 249, 2000],
  ["3,5-Diamino-1,2,4-triazole", 206, 4500],
  ["1H-Benzotriazol-1-ylmethyl isocyanide", 250, 6300],
  ["(2-aminopyrimidin-5-yl)boronic acid", 249, 2000],
  ["2,3-Pyrazinedicarboxylic Acid", 238, 13000],
  ["4-Methyl-5-imidazolecarboxaldehyde", 283, 13000],
  ["5-Aminobenzimidazole", 250, 6300],
  ["2,4-dihydroxypyridine", 226, 6300],
  ["Furfuryl isocyanate", 198, 10000],
  ["1-(tert-Butoxycarbonyl)-2-pyrroleboronic Acid", 208, 15000],
  ["1,2,3,9-Tetrahydro-4H-carbazol-4-one", 220, 35000],
  ["2-Hydrazinoquinoline", 226, 35500],
  ["Glycoluril", 208, 65],
  ["2-Cyclopenten-1-one", 207, 11000],
  ["Alloxan Monohydrate", 253, 5000],
  ["2,2-Dimethyl-1,3-dioxane-4,6-dione", 208, 65],
  ["Thiosemicarbazide", 245, 11000],
  ["3-Cyclohexene-1-carboxaldehyde", 283, 22],
  ["2,5-Hexanedione", 283, 22],
  ["dithioerythritol", 0, 0],
  ["Ethyl cyanoacetate", 208, 65],
  ["4-Nitrobenzenesulfonyl chloride", 228, 8500],
  ["2,4,6-Trihydroxyacetophenone monohydrate", 283, 15530],
  ["3,4-Diaminofurazan", 209, 4000],
  ["Bismuthiol", 335, 18000],
  ["6-Bromoimidazo[1,2-b]pyridazine", 205, 20000],
  ["4,5-Diamino-2,6-mercaptopyrimidine", 335, 18000],
  ["6-Chloro-2,4-dimethoxypyrimidine", 249, 2000],
  ["3-(3,5-Dimethylisoxazol-4-yl)propanoic acid", 209, 4000],
  ["3-(1H-Pyrazol-1-yl)propanoic acid", 206, 4500],
  ["3-(Pyrazin-2-yl)propanoic acid", 249, 2000],
  ["6,7-Difluoroquinoxaline", 238, 38000],
  ["3-Chloro-7-fluoro-1H-indazole", 250, 6300],
  ["Pyrrole", 208, 15000],
  ["3-Furylboronic Acid", 198, 10000],
  ["3-(2-Thiazolyl)propionic acid", 231, 3900],
  ["3-aminocumarine", 276, 11000],
  ["3-(1-Methyl-1H-indol-3-yl)propanoic acid", 220, 35000],
  ["3-Pyrroline", 0, 0],
  ["Cyclobutanone", 283, 22],
  ["5-Formyl-2-thiopheneboronic Acid", 283, 13000],
  ["1,3-Dimethylurea", 208, 65],
  ["2-Bromoethanol", 0, 0],
  ["2-Amino-2-methyl-1,3-propanediol", 0, 0],
  ["3-(Thiophen-3-yl)propanoic acid", 229, 7100],
  ["2,3,4,5-Tetrahydro-1H-3-benzazepine", 228, 8600],
  ["N-Cyclohexylaniline", 228, 8600],
  ["4-Aminobutan-1-ol", 0, 0],
  ["1-Phenylcyclohexanol", 207, 7400],
  ["2,4-Dibromo-1-naphthol", 221, 133000],
  ["1-Benzosuberone", 247, 13392],
  ["Tetrachlorohydroquinone", 209, 6200],
  ["2-Bromo-1-indanol", 207, 7400],
  ["Cyclohexyl Phenyl Ketone", 244, 13000],
  ["4-amino-1-benzylpiperidine", 228, 8600],
  ["S-(Thiobenzoyl)thioglycolic acid", 300, 9500],
  ["3-Phenylpropiolaldehyde", 246, 14500],
  ["N-Butylaniline", 228, 8600],
  ["Methyl Cinnamate", 284, 21000],
  ["4-Aminopyridine-3-carboxaldehyde", 273, 16456],
  ["ethyl benzoylacetate", 244, 13000],
  ["N-(Pyridin-4-ylmethyl)guanidine", 249, 2000],
  ["2-Amino-3,5-dibromobenzoic acid", 245, 15400],
  ["N-(4-Nitrophenyl)formamide", 299, 13800],
  ["p-Toluenesulfonylmethyl Isocyanide", 221, 9000],
  ["3-(2,4-Dioxopyrimidin-1-yl)propanoic acid", 256, 8200],
  ["4-Chloro-6,7-dimethoxyquinoline", 226, 35500],
  ["Phenylglyoxal", 244, 13000],
  ["Anthranilic acid", 241, 15400],
  ["A 1,2,3,9-tetrahydro-4H-carbazol-4-one", 220, 35000],
  ["B 2-hydrazinoquinoline", 226, 35500],
  ["D 3-aminocoumarin", 276, 11000],
  ["E 5-formyl-2-thiopheneboronic acid", 283, 13000],
  ["F ethyl benzoylacetate", 244, 13000],
];

/**
 * The six reagents of the real Suzuki plate, which are pinned alongside the shelf because they are
 * the ones whose dilutions actually moved. They are declared again here because the copy above
 * lives inside a test body.
 */
const PLATE_REAGENTS: Array<[string, string]> = [
  ['A 1,2,3,9-tetrahydro-4H-carbazol-4-one', 'O=C1CCCc2[nH]c3ccccc3c21'],
  ['B 2-hydrazinoquinoline', 'NNc1ccc2ccccc2n1'],
  ['D 3-aminocoumarin', 'Nc1cc2ccccc2oc1=O'],
  ['E 5-formyl-2-thiopheneboronic acid', 'O=Cc1ccc(B(O)O)s1'],
  ['F ethyl benzoylacetate', 'CCOC(=O)CC(=O)c1ccccc1'],
];

describe('The model does not change its mind quietly', () => {
  it.each(EPSILON_SNAPSHOT)('%s stays at %i nm, eps %i', (name, lambdaNm, epsilon) => {
    const smiles =
      INVENTORY.find(([n]) => n === name)?.[1] ?? PLATE_REAGENTS.find(([n]) => n === name)?.[1];
    expect(smiles, name + ' is pinned but no longer in the inventory').toBeDefined();
    const p = predictMoleculeUvProfile(rdkit, smiles as string, { solvent: 'DMSO', medium: 'neutral' });
    const strongest = p.bands.length
      ? [...p.bands].sort((a, b) => b.epsilonMax - a.epsilonMax)[0]
      : null;
    if (!epsilon) {
      expect(strongest?.epsilonMax ?? 0).toBe(0);
      return;
    }
    expect(strongest).toBeTruthy();
    expect(strongest!.lambdaMaxNm).toBe(lambdaNm);
    expect(strongest!.epsilonMax).toBeGreaterThan(epsilon * 0.98);
    expect(strongest!.epsilonMax).toBeLessThan(epsilon * 1.02);
  });
});