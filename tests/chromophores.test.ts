import { describe, it, expect, beforeAll } from 'vitest';
import { predictMoleculeUvProfile } from '../src/engine/predictor';

let rdkit: any;

beforeAll(async () => {
  const mod: any = await import('@rdkit/rdkit');
  const initFn = mod.default || mod;
  rdkit = await initFn();
});

/** λmax of the strongest reported band, in ethanol unless the case says otherwise. */
const lambdaOf = (smiles: string, opts?: { solvent?: string; medium?: any }) =>
  predictMoleculeUvProfile(rdkit, smiles, {
    solvent: opts?.solvent ?? 'Ethanol',
    medium: opts?.medium ?? 'neutral',
  });

/** Distance from a published band to the nearest band the model produced. */
const closestBandError = (smiles: string, litNm: number, opts?: { solvent?: string; medium?: any }) => {
  const p = lambdaOf(smiles, opts);
  if (!p.bands.length) return Infinity;
  return Math.min(...p.bands.map((b: any) => Math.abs(b.lambdaMaxNm - litNm)));
};

/**
 * Published λmax values, in ethanol or water. These are the anchors the increment tables are built
 * on, so a drift here means the rules themselves moved, not that a molecule got misclassified.
 *
 * The window is ±12 nm. That is about what the empirical rules are worth on a well-covered class,
 * and it is far tighter than a prediction has to be to pick a monitoring wavelength.
 *
 * These check the BAND MODEL: that the molecule's published band appears somewhere in the predicted
 * set. Which of several bands gets recommended for monitoring is a separate decision, tested on its
 * own below, because for a compound like benzimidazole the strongest band and the most useful one
 * are not the same band.
 */
const LITERATURE: Array<[name: string, smiles: string, litNm: number]> = [
  // Monosubstituted benzenes - the parents the whole aromatic side rests on
  ['benzene', 'c1ccccc1', 204],
  ['phenol', 'Oc1ccccc1', 211],
  ['aniline', 'Nc1ccccc1', 230],
  ['anisole', 'COc1ccccc1', 217],
  ['nitrobenzene', 'O=[N+]([O-])c1ccccc1', 269],
  ['benzonitrile', 'N#Cc1ccccc1', 224],

  // Scott's rules for aryl carbonyls
  ['benzaldehyde', 'O=Cc1ccccc1', 250],
  ['acetophenone', 'CC(=O)c1ccccc1', 246],
  ['benzoic acid', 'OC(=O)c1ccccc1', 230],
  ['benzophenone', 'O=C(c1ccccc1)c1ccccc1', 252],

  // Nitroarene donor series, read off the measured 4-substituted parents
  ['4-nitrotoluene', 'Cc1ccc([N+](=O)[O-])cc1', 285],
  ['4-nitroanisole', 'COc1ccc([N+](=O)[O-])cc1', 302],
  ['4-nitrophenol', 'Oc1ccc([N+](=O)[O-])cc1', 317],
  ['4-nitroaniline', 'Nc1ccc([N+](=O)[O-])cc1', 380],

  // Extended conjugation
  ['azobenzene', 'c1ccc(N=Nc2ccccc2)cc1', 320],
  ['trans-stilbene', 'c1ccc(C=Cc2ccccc2)cc1', 300],
  ['chalcone', 'O=C(C=Cc1ccccc1)c1ccccc1', 308],
  ['cinnamaldehyde', 'O=CC=Cc1ccccc1', 285],
  ['benzylideneaniline', 'c1ccc(C=Nc2ccccc2)cc1', 315],
  ['coumarin', 'O=c1ccc2ccccc2o1', 310],

  // Polyaromatics - the strongest band, which is the short-wavelength one
  ['naphthalene', 'c1ccc2ccccc2c1', 221],
  ['anthracene', 'c1ccc2cc3ccccc3cc2c1', 252],
  ['phenanthrene', 'c1ccc2c(c1)ccc1ccccc12', 251],
  ['pyrene', 'c1cc2ccc3cccc4ccc(c1)c2c34', 334],
  ['carbazole', 'c1ccc2c(c1)[nH]c1ccccc12', 293],
  ['indole', 'c1ccc2[nH]ccc2c1', 220],
  ['pyridine', 'c1ccncc1', 251],

  // Classes the model did not have before
  ['p-benzoquinone', 'O=C1C=CC(=O)C=C1', 242],
  ['1,4-naphthoquinone', 'O=C1C=CC(=O)c2ccccc21', 257],
  ['nitrosobenzene', 'O=Nc1ccccc1', 305],
  ['PBN nitrone', 'CC(C)(C)[N+]([O-])=Cc1ccccc1', 294],
  ['benzylidenemalononitrile', 'N#CC(C#N)=Cc1ccccc1', 310],

  // Heteroaromatic ring systems. Each of these used to share a parent with a ring system it is
  // nothing like, which is where this model's largest errors were.
  ['quinoline', 'c1ccc2ncccc2c1', 226],
  ['quinoxaline', 'c1ccc2nccnc2c1', 238],
  ['benzimidazole', 'c1ccc2[nH]cnc2c1', 274],
  ['benzofuran', 'c1ccc2occc2c1', 244],
  ['benzothiazole', 'c1ccc2scnc2c1', 252],
  ['pyrrole', 'c1cc[nH]c1', 210],
  ['furan', 'c1ccoc1', 200],
  ['thiophene', 'c1ccsc1', 231],
  ['thiazole', 'c1cscn1', 233],
  ['imidazole', 'c1c[nH]cn1', 206],

  // Carbonyls on a heteroaromatic ring sit far to the red of their benzene analogues
  ['thiophene-2-carboxaldehyde', 'O=Cc1cccs1', 290],
  ['furfural', 'O=Cc1ccco1', 277],

  // Aromatic lactams and thiones, which had no branch at all
  ['2-pyridone', 'O=c1cccc[nH]1', 293],
  ['uracil', 'O=c1cc[nH]c(=O)[nH]1', 258],

  // Woodward-Fieser
  ['mesityl oxide', 'CC(C)=CC(C)=O', 237],
  ['1,3-butadiene', 'C=CC=C', 217],
  ['2,3-dimethylbutadiene', 'CC(=C)C(C)=C', 226],
  [
    'beta-carotene',
    'CC(=CC=CC=C(C)C=CC=C(C)C=CC1=C(C)CCCC1(C)C)C=CC=C(C)C=CC1=C(C)CCCC1(C)C',
    452,
  ],
];

describe('Chromophore model vs published lambda-max values', () => {
  it.each(LITERATURE)('%s reproduces its published band within 12 nm', (_name, smiles, litNm) => {
    const p = lambdaOf(smiles);
    expect(p.bands.length).toBeGreaterThan(0);
    expect(closestBandError(smiles, litNm)).toBeLessThanOrEqual(12);
  });

  it('keeps the whole set inside the stated tolerance on average', () => {
    const errors = LITERATURE.map(([, smiles, lit]) => closestBandError(smiles, lit));
    const mean = errors.reduce((a, b) => a + b, 0) / errors.length;
    expect(mean).toBeLessThan(5);
  });

  it('recommends the band that carries the intensity, not the nearest shoulder', () => {
    // Benzaldehyde: the eps 13000 K-band at 250, not the eps 1600 shoulder at 278.
    expect(lambdaOf('O=Cc1ccccc1').primaryLambdaNm).toBeLessThan(265);
    // Azobenzene: the eps 21000 pi->pi* at 320, not the forbidden n->pi* at 443.
    expect(lambdaOf('c1ccc(N=Nc2ccccc2)cc1').primaryLambdaNm).toBeLessThan(360);
  });
});

describe('Ring systems are priced apart, not lumped under one parent', () => {
  it('does not give a quinoline naphthalene intensity', () => {
    const naphthalene = lambdaOf('c1ccc2ccccc2c1');
    const quinoline = lambdaOf('c1ccc2ncccc2c1');
    const quinoxaline = lambdaOf('c1ccc2nccnc2c1');

    // Naphthalene's main band is roughly four times quinoline's; they are not interchangeable.
    expect(naphthalene.primaryEpsilon).toBeGreaterThan(quinoline.primaryEpsilon * 2.5);
    expect(quinoline.chromophoreClass).toMatch(/quinoline/i);
    expect(quinoxaline.chromophoreClass).toMatch(/quinoxaline|diazanaphthalene/i);
    expect(naphthalene.chromophoreClass).toMatch(/naphthalene/i);
  });

  it('does not give a benzimidazole indole intensity', () => {
    const indole = lambdaOf('c1ccc2[nH]ccc2c1');
    const benzimidazole = lambdaOf('c1ccc2[nH]cnc2c1');
    expect(indole.primaryEpsilon).toBeGreaterThan(benzimidazole.primaryEpsilon * 2.5);
    expect(indole.chromophoreClass).toMatch(/indole/i);
    expect(benzimidazole.chromophoreClass).toMatch(/benzimidazole|indazole|benzotriazole/i);
  });

  it('separates the five-membered heteroaromatics, mixed heteroatoms included', () => {
    const seen = new Map<string, string>();
    for (const [smiles, expected] of [
      ['c1cc[nH]c1', /pyrrole/i],
      ['c1ccoc1', /furan/i],
      ['c1ccsc1', /thiophene/i],
      ['c1cscn1', /thiazole/i],
      ['c1c[nH]cn1', /imidazole|pyrazole|triazole/i],
      ['c1cc(C)on1', /oxazole|isoxazole|furazan/i],
    ] as Array<[string, RegExp]>) {
      const p = lambdaOf(smiles);
      expect(p.chromophoreClass).toMatch(expected);
      seen.set(smiles, p.chromophoreClass);
    }
    // Six ring systems, and no two of them collapsed onto the same parent.
    expect(new Set(seen.values()).size).toBe(6);
  });
});

describe('The gaps that made real compounds unreadable', () => {
  it('keeps an acyl group conjugated to a heteroaromatic ring', () => {
    // 1,2,3,9-Tetrahydro-4H-carbazol-4-one: an acylindole. Read as a bare indole it has nothing
    // above 280 nm, which in DMSO (cutoff 268) leaves almost no window to monitor.
    const p = lambdaOf('O=C1CCCc2[nH]c3ccccc3c21');
    expect(p.chromophoreClass).toMatch(/acyl/i);
    expect(p.bands.some((b: any) => b.lambdaMaxNm > 300 && b.epsilonMax > 5000)).toBe(true);
  });

  it('puts a heteroaryl aldehyde above the DMSO cutoff, where it belongs', () => {
    const p = lambdaOf('O=Cc1ccc(B(O)O)s1', { solvent: 'DMSO' });
    expect(p.primaryLambdaNm as number).toBeGreaterThan(278);
  });

  it('reads an aromatic lactam as a lactam, not as a benzene ring', () => {
    const uracil = lambdaOf('O=C(O)CCn1ccc(=O)[nH]c1=O');
    expect(uracil.chromophoreClass).toMatch(/uracil|lactam|diimide/i);
    expect(uracil.primaryLambdaNm as number).toBeGreaterThan(240);
  });

  it('reads an aromatic thione far to the red of its oxo analogue', () => {
    const thione = lambdaOf('S=c1[nH][nH]c(=S)s1');
    expect(thione.chromophoreClass).toMatch(/thione/i);
    expect(thione.primaryLambdaNm as number).toBeGreaterThan(300);
  });

  it('gives an aryl dithioester the visible band that makes it coloured', () => {
    const p = lambdaOf('O=C(O)CSC(=S)c1ccccc1');
    expect(p.chromophoreClass).toMatch(/thiocarbonyl|dithioester/i);
    expect(p.bands.some((b: any) => b.lambdaMaxNm > 420)).toBe(true);
  });

  it('does not call a vicinal tricarbonyl UV-silent', () => {
    // Alloxan has no sp3 carbon, so every aliphatic carbonyl pattern that demanded one missed it.
    const p = lambdaOf('O.O=C1NC(=O)C(=O)C(=O)N1');
    expect(p.uvActive).toBe(true);
    expect(p.chromophoreClass).toMatch(/carbonyl/i);
    expect(p.bands.some((b: any) => b.lambdaMaxNm > 400)).toBe(true);
  });

  it('keeps the visible band of an aryl alpha-dicarbonyl', () => {
    const p = lambdaOf('O=CC(=O)c1ccccc1');
    expect(p.bands.some((b: any) => b.lambdaMaxNm > 400 && b.transition === 'n-pi*')).toBe(true);
  });

  it('adds every Scott increment, not just the best-placed one', () => {
    // 2',4',6'-trihydroxyacetophenone: 246 + 7 (ortho) + 7 (ortho) + 25 (para) = 285.
    const tri = lambdaOf('CC(=O)c1c(O)cc(O)cc1O');
    const mono = lambdaOf('CC(=O)c1ccc(O)cc1'); // 246 + 25 = 271
    expect(tri.primaryLambdaNm as number).toBeGreaterThan((mono.primaryLambdaNm as number) + 8);
    expect(Math.abs((tri.primaryLambdaNm as number) - 285)).toBeLessThanOrEqual(6);
  });

  it('applies positional increments on an N-heteroaromatic ring', () => {
    // The ring templates used to be all-carbon, so every azine scored zero increments.
    const substituted = lambdaOf('Nc1ccncc1C=O');
    const bare = lambdaOf('O=Cc1ccncc1');
    expect(substituted.primaryLambdaNm as number).toBeGreaterThan(bare.primaryLambdaNm as number);
  });

  it('shifts an enone to the red in DMSO, not to the blue', () => {
    const etoh = lambdaOf('CC(C)=CC(C)=O', { solvent: 'Ethanol' });
    const dmso = lambdaOf('CC(C)=CC(C)=O', { solvent: 'DMSO' });
    const pi = (p: any) => p.bands.find((b: any) => b.transition === 'pi-pi*').lambdaMaxNm;
    expect(pi(dmso)).toBeGreaterThan(pi(etoh));
  });
});

describe('Substituent position decides whether there is a charge-transfer band', () => {
  it('separates 4-nitroaniline from its cross-conjugated meta isomer', () => {
    const para = lambdaOf('Nc1ccc([N+](=O)[O-])cc1');
    const meta = lambdaOf('Nc1cccc([N+](=O)[O-])c1');

    // The para pair conjugates through the ring and carries a real CT band; the meta pair cannot.
    expect(para.primaryLambdaNm as number).toBeGreaterThan((meta.primaryLambdaNm as number) + 60);
    expect(para.primaryEpsilon).toBeGreaterThan(meta.primaryEpsilon);
    expect(para.chromophoreClass).toMatch(/push-pull/i);
    expect(meta.chromophoreClass).not.toMatch(/push-pull/i);
    expect(meta.notes.join(' ')).toMatch(/cross-conjugated/i);
  });

  it('applies Scott increments by position, not by presence', () => {
    const para = lambdaOf('CC(=O)c1ccc(N)cc1'); // +58
    const meta = lambdaOf('CC(=O)c1cccc(N)c1'); // +13
    const parent = lambdaOf('CC(=O)c1ccccc1'); // 246

    expect(parent.primaryLambdaNm).toBeCloseTo(246, -1);
    expect(para.primaryLambdaNm as number).toBeGreaterThan((meta.primaryLambdaNm as number) + 30);
    expect(meta.primaryLambdaNm as number).toBeGreaterThan(parent.primaryLambdaNm as number);
  });

  it('reads an ortho donor as conjugated but weaker than para', () => {
    const para = lambdaOf('Oc1ccc([N+](=O)[O-])cc1');
    const ortho = lambdaOf('Oc1ccccc1[N+](=O)[O-]');
    const parent = lambdaOf('O=[N+]([O-])c1ccccc1');

    expect(ortho.primaryLambdaNm as number).toBeGreaterThan(parent.primaryLambdaNm as number);
    expect(ortho.primaryLambdaNm as number).toBeLessThan(para.primaryLambdaNm as number);
  });
});

describe('Medium changes the donor, and every rule table sees the change', () => {
  it('deprotonates a phenol in base wherever it sits', () => {
    const neutral = lambdaOf('Oc1ccccc1');
    const basic = lambdaOf('Oc1ccccc1', { medium: 'base' });
    expect(basic.primaryLambdaNm as number).toBeGreaterThan(neutral.primaryLambdaNm as number);
    expect(basic.chromophoreClass).toMatch(/phenolate/i);
  });

  it('turns 4-nitrophenol bright yellow in base', () => {
    const neutral = lambdaOf('Oc1ccc([N+](=O)[O-])cc1');
    const basic = lambdaOf('Oc1ccc([N+](=O)[O-])cc1', { medium: 'base' });
    expect(basic.primaryLambdaNm as number).toBeGreaterThan((neutral.primaryLambdaNm as number) + 50);
    expect(basic.visibleColorHint).toBeTruthy();
  });

  it('protonates an arylamine in acid, which switches its donation off', () => {
    const neutral = lambdaOf('Nc1ccc([N+](=O)[O-])cc1');
    const acidic = lambdaOf('Nc1ccc([N+](=O)[O-])cc1', { medium: 'acid' });
    // Without the lone pair there is no charge transfer, so the band falls back to nitrobenzene's.
    expect(acidic.primaryLambdaNm as number).toBeLessThan((neutral.primaryLambdaNm as number) - 80);
    expect(acidic.chromophoreClass).not.toMatch(/push-pull/i);
  });
});

describe('Independent chromophores add instead of being swallowed', () => {
  it('keeps a carbonyl that sits outside the dominant conjugated system', () => {
    // An indole with an alkyl ketone tacked on: the indole dominates, the ketone still absorbs.
    const p = lambdaOf('CC(=O)CCc1c[nH]c2ccccc12');
    expect(p.chromophoreClass).toMatch(/indole/i);
    const nPiStar = p.bands.filter((b) => b.transition === 'n-pi*');
    expect(nPiStar.length).toBeGreaterThan(0);
    expect(p.notes.join(' ')).toMatch(/outside the main conjugated system/i);
  });

  it('keeps a nitro group that the dominant chromophore did not use', () => {
    // Nitro on one ring, the azo system on the other pair: the azo wins, the nitro still shows.
    const p = lambdaOf('O=[N+]([O-])c1ccccc1CCc1ccc(C=Cc2ccccc2)cc1');
    expect(p.bands.some((b) => b.label.includes('Nitroarene'))).toBe(true);
  });
});

describe('Solvent moves bands in the direction it should', () => {
  it('blue-shifts an enone pi->pi* in hexane and red-shifts its n->pi*', () => {
    const etoh = lambdaOf('CC(C)=CC(C)=O', { solvent: 'Ethanol' });
    const hexane = lambdaOf('CC(C)=CC(C)=O', { solvent: 'Hexane' });
    const pi = (p: any) => p.bands.find((b: any) => b.transition === 'pi-pi*').lambdaMaxNm;
    const nPi = (p: any) => p.bands.find((b: any) => b.transition === 'n-pi*').lambdaMaxNm;

    // Woodward-Fieser tabulates hexane at -11 nm relative to ethanol.
    expect(pi(hexane)).toBeLessThan(pi(etoh));
    expect(pi(etoh) - pi(hexane)).toBeGreaterThanOrEqual(8);
    expect(nPi(hexane)).toBeGreaterThan(nPi(etoh));
  });
});
