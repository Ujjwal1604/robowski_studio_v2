import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  predictMoleculeUvProfile,
  getSolventUvCutoff,
  clearMeasuredEpsilon,
} from '../src/engine/predictor';

/**
 * The first test in this project that checks ε against measurements rather than against the model's
 * own other classes.
 *
 * Everything else here tests λ_max, which is calculated from published rules and so can be checked
 * against published numbers. ε is not calculated: each chromophore class carries one hardcoded
 * constant, and until now nothing compared any of them to a real measurement. That is the term the
 * whole dilution rests on - in A = ε·c·l the app knows c and l exactly - so an ε that drifts moves
 * every recommended dilution with nothing failing. That is exactly how the quinoline regression
 * reached a real plate.
 *
 * The fixture is 546 compounds from Joung et al. (see its own `source` block), cut down to the
 * population this model actually serves: bench-sized, absorbing below 400 nm, with a physically
 * possible ε. What is left is still not a clean match for the model's domain - it is a fluorophore
 * database, so even the small molecules in it carry more conjugation than the parent scaffolds the
 * rule tables price - and the numbers below say so honestly.
 *
 * These assertions are PINS ON TODAY'S BEHAVIOUR with slack, not targets. A number here getting
 * better is good news and means the pin should be tightened; a number getting worse means a class
 * constant moved, which is the thing this file exists to catch.
 */

interface Record {
  smiles: string;
  solvent: string;
  lambdaNm: number;
  epsilon: number;
  n: number;
  ref: string;
}

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(join(here, 'fixtures', 'measuredEpsilon.json'), 'utf8')) as {
  source: Record<string, unknown>;
  records: Record[];
};

let rdkit: any;

beforeAll(async () => {
  const mod: any = await import('@rdkit/rdkit');
  const initFn = mod.default || mod;
  rdkit = await initFn();
  // A measured-ε entry left in the library would override the very values under test.
  clearMeasuredEpsilon();
});

const median = (xs: number[]) => {
  const a = [...xs].sort((x, y) => x - y);
  return a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2;
};
/** Share of ratios inside a factor of `f` either way. */
const within = (xs: number[], f: number) => xs.filter((r) => r >= 1 / f && r <= f).length / xs.length;

/** How near the measured peak a model band has to sit before the two describe the same band. */
const SAME_BAND_NM = 15;

interface Scored {
  rec: Record;
  cls: string;
  ratio: number;
  modelNm: number;
  modelEps: number;
}

let nearest: Scored[] = [];
let principal: Scored[] = [];
let scoredCount = 0;

beforeAll(() => {
  for (const rec of fixture.records) {
    const p = predictMoleculeUvProfile(rdkit, rec.smiles, { solvent: rec.solvent, medium: 'neutral' });
    if (!p?.bands?.length) continue;
    scoredCount++;

    // (a) Nearest band: does the model have ANY band where the measurement found one, and is its
    // strength right? Generous, and the right question for a monitoring wavelength.
    const near = [...p.bands].sort(
      (x, y) => Math.abs(x.lambdaMaxNm - rec.lambdaNm) - Math.abs(y.lambdaMaxNm - rec.lambdaNm)
    )[0];
    if (near && near.epsilonMax > 0 && Math.abs(near.lambdaMaxNm - rec.lambdaNm) <= SAME_BAND_NM) {
      nearest.push({
        rec, cls: p.chromophoreClass, ratio: rec.epsilon / near.epsilonMax,
        modelNm: near.lambdaMaxNm, modelEps: near.epsilonMax,
      });
    }

    // (b) Principal band: the strongest band above the solvent cutoff, which is the one that sizes
    // the dilution. Stricter, and the question that decides whether a well lands on scale.
    const cut = getSolventUvCutoff(rec.solvent).cutoffNm;
    const usable = p.bands.filter((b) => b.lambdaMaxNm >= cut && b.epsilonMax > 0);
    if (!usable.length) continue;
    const strongest = [...usable].sort((x, y) => y.epsilonMax - x.epsilonMax)[0];
    if (Math.abs(strongest.lambdaMaxNm - rec.lambdaNm) <= SAME_BAND_NM) {
      principal.push({
        rec, cls: p.chromophoreClass, ratio: rec.epsilon / strongest.epsilonMax,
        modelNm: strongest.lambdaMaxNm, modelEps: strongest.epsilonMax,
      });
    }
  }
});

describe('The fixture itself', () => {
  it('carries its attribution, because the data is CC BY 4.0', () => {
    expect(fixture.source.doi).toBe('10.1038/s41597-020-00634-8');
    expect(fixture.source.licence).toBe('CC BY 4.0');
    expect(String(fixture.source.citation)).toMatch(/Scientific Data/);
  });

  it('holds only physically possible measurements', () => {
    for (const r of fixture.records) {
      expect(r.epsilon).toBeGreaterThanOrEqual(100);
      expect(r.epsilon).toBeLessThanOrEqual(320_000);
      expect(r.lambdaNm).toBeGreaterThanOrEqual(200);
      expect(r.lambdaNm).toBeLessThanOrEqual(400);
    }
  });

  it('is big enough and varied enough to mean something', () => {
    expect(fixture.records.length).toBeGreaterThanOrEqual(1000);
    const compounds = new Set(fixture.records.map((r) => r.smiles));
    expect(compounds.size).toBeGreaterThanOrEqual(500);
    const solvents = new Set(fixture.records.map((r) => r.solvent));
    expect(solvents.size).toBeGreaterThanOrEqual(10);
    // DMSO is the plate solvent, so it has to be represented.
    expect(fixture.records.filter((r) => r.solvent === 'DMSO').length).toBeGreaterThanOrEqual(30);
  });
});

describe('ε against measurement', () => {
  it('produces a profile for essentially every compound', () => {
    expect(scoredCount / fixture.records.length).toBeGreaterThanOrEqual(0.98);
  });

  it('puts a band where the measurement found one, often enough to be worth measuring', () => {
    // 21% today. Low because the fixture is a fluorophore database: even its small molecules carry
    // substituents that shift the real peak well clear of the parent scaffold the model prices.
    // The pin guards against that collapsing, not against it being low.
    const rate = nearest.length / scoredCount;
    expect(rate).toBeGreaterThanOrEqual(0.16);
  });

  it('is right on ε to within a factor of about two where the band lines up', () => {
    const ratios = nearest.map((s) => s.ratio);
    // Today: median 2.31x, 45% within 2x, 55% within 3x.
    expect(median(ratios)).toBeGreaterThan(1.2);
    expect(median(ratios)).toBeLessThan(3.5);
    expect(within(ratios, 3)).toBeGreaterThanOrEqual(0.45);
  });

  it('does better on the band that actually sizes the dilution', () => {
    // The principal band - strongest above the solvent cutoff - is what the dilution is computed
    // from. Today: 65 records agree on λ, median 1.33x, 62% within 2x, 78% within 3x.
    expect(principal.length).toBeGreaterThanOrEqual(50);
    const ratios = principal.map((s) => s.ratio);
    expect(median(ratios)).toBeGreaterThan(0.7);
    expect(median(ratios)).toBeLessThan(2.2);
    expect(within(ratios, 2)).toBeGreaterThanOrEqual(0.5);
    expect(within(ratios, 3)).toBeGreaterThanOrEqual(0.65);
  });

  it('under-predicts rather than over-predicts, which is the dangerous direction', () => {
    // A model that under-predicts ε under-predicts absorbance, so it recommends too little
    // dilution and the well reads HIGH. That is why the target window keeps ~3x of room below
    // 1.5 AU. If this ever flips to over-prediction the window can be revisited.
    const ratios = nearest.map((s) => s.ratio);
    expect(median(ratios)).toBeGreaterThan(1);
  });
});

/**
 * Per-class pins, and an honest statement of what they do and do not guard.
 *
 * WHAT THIS CANNOT CATCH. The database records each compound's LONGEST-WAVELENGTH maximum, because
 * that is what fluorophore work cares about. The dilution, in a transparent solvent, is sized on
 * the STRONGEST band, which is usually much further to the blue. Those are different bands, so the
 * strong short-wavelength constants are invisible here. Measured directly: every quinoline record
 * in the fixture lands on the 311 nm Lb vibronic, never on the 226 nm Bb band - so pricing
 * quinoline as naphthalene again, the regression that moved a real plate, leaves this whole file
 * green. That was verified by reintroducing it, twice. The snapshot pins in
 * chromophoreInventory.test.ts are what guard that; this file does not.
 *
 * WHAT IT DOES GUARD. The long-wavelength bands, which is not a consolation prize: in DMSO nothing
 * below 268 nm is readable, so the weak red-side bands ARE the ones a plate is monitored and sized
 * on. Those are exactly the bands this fixture probes.
 *
 * Each class with enough measurements behind it is pinned on its own, because an aggregate hides a
 * single bad constant. Tolerance is a factor of 2 - wider than any honest refinement, narrower
 * than the 2.4x that bug cost.
 *
 * A pin here is TODAY'S BEHAVIOUR, not a target. Several are terrible - "Donor-substituted aryl
 * carbonyl" at 25x means the model offers a near-silent n->pi* where a charge-transfer band
 * belongs - and they are written down precisely so the badness is visible and tracked rather than
 * averaged away. Improve the model and these fail; update them in the same commit.
 */
const CLASS_PINS: Array<[cls: string, nToday: number, medianToday: number]> = [
  ['Linear polyacene (anthracene / acridine-type)', 34, 1.38],
  ['Carbazole', 26, 2.82],
  ['Naphthalene / fused bicyclic', 20, 20.57],
  ['Benzoate / benzoic acid', 20, 11.38],
  ['Donor-substituted aryl carbonyl', 13, 25.46],
  ['Aniline / arylamine', 13, 4.95],
  ['Pyrene (peri-fused polyaromatic)', 12, 0.82],
  ['Quinoline / bicyclic N-heterocycle', 12, 3.84],
  ['Indole', 12, 1.84],
  ['Coumarin', 11, 2.10],
  ['Stilbene / diaryl alkene', 9, 0.59],
  ['Oligothiophene', 9, 1.05],
  ['Acyl indole', 7, 17.34],
];

/** How far a class median may drift before it counts as a regression. */
const CLASS_TOLERANCE = 2;

describe('Each class holds its own ε, so one bad constant cannot hide in an average', () => {
  const byClass = () => {
    const m = new Map<string, number[]>();
    for (const s of nearest) {
      const l = m.get(s.cls) ?? [];
      l.push(s.ratio);
      m.set(s.cls, l);
    }
    return m;
  };

  it.each(CLASS_PINS)('%s stays near %i-record median %f', (cls, nToday, medianToday) => {
    const ratios = byClass().get(cls);
    expect(ratios, `class "${cls}" vanished from the fixture - was it renamed?`).toBeDefined();
    // Losing a few records to a λ refinement is fine; losing most means the class stopped matching.
    expect(ratios!.length).toBeGreaterThanOrEqual(Math.ceil(nToday * 0.6));
    const now = median(ratios!);
    expect(now).toBeGreaterThan(medianToday / CLASS_TOLERANCE);
    expect(now).toBeLessThan(medianToday * CLASS_TOLERANCE);
  });

  it('pins enough of the matched set to be meaningful', () => {
    const covered = CLASS_PINS.reduce((s, [cls]) => s + (byClass().get(cls)?.length ?? 0), 0);
    expect(covered / nearest.length).toBeGreaterThanOrEqual(0.75);
  });
});

describe('Known gaps, kept visible', () => {
  /**
   * Push-pull aryl carbonyls are the model's worst case by a wide margin: it offers only a weak
   * n->pi* near 330 nm (ε 65) where a donor-acceptor pair actually produces an intramolecular
   * charge-transfer band of ε 20,000-60,000. Anthranilic acid is the same defect at bench scale -
   * the model says ε 65 at 325 nm, the literature ~4,400 at 335.
   *
   * This counts those misses rather than asserting they are gone. It fails if they multiply, and
   * it fails if they disappear - at which point the gap is fixed and this test should be rewritten
   * to assert the fix instead of the gap.
   */
  it('still mis-prices charge-transfer bands, and the count has not grown', () => {
    const gross = nearest.filter((s) => s.ratio > 50);
    expect(gross.length).toBeGreaterThan(0);
    expect(gross.length).toBeLessThanOrEqual(40);
    // Every one of them is the model offering a near-silent band where a strong one exists.
    for (const g of gross) expect(g.modelEps).toBeLessThan(2000);
  });

  it('never claims a strong band where the measurement found a weak one', () => {
    // The opposite error would be worse: over-predicting ε means over-diluting, and a well read at
    // 0.03 AU tells you nothing at all. Allow a factor of 20, which today nothing reaches.
    const overs = nearest.filter((s) => s.ratio < 1 / 20);
    expect(overs.length).toBeLessThanOrEqual(2);
  });
});
