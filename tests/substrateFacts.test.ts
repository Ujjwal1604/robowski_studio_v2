import { describe, it, expect } from 'vitest';
import {
  buildWikidataQuery,
  combineStatements,
  densityConflictCostPct,
  molarMassCheck,
  parseWikidataResult,
  reconcile,
  wikidataDensityToGPerMl,
  DENSITY_AGREEMENT_PCT,
} from '../src/engine/substrateFacts';

// Rows copied from live Wikidata answers, so the shapes are the real ones.
const row = (key: string, label: string, dens?: string, unit?: string) => ({
  key: { value: key },
  cLabel: { value: label },
  ...(dens ? { dens: { value: dens }, unit: { value: `http://www.wikidata.org/entity/${unit}` } } : {}),
});

describe('reading a density out of Wikidata', () => {
  it('turns kilograms per cubic metre into grams per millilitre', () => {
    // Iodine is filed as 4841.14 kg/m3. As a solid that is 4.84 g/mL.
    expect(wikidataDensityToGPerMl(4841.14, 'http://www.wikidata.org/entity/Q844211')).toBeCloseTo(4.84114, 5);
  });

  it('leaves grams per cubic centimetre alone', () => {
    expect(wikidataDensityToGPerMl(1.2659, 'http://www.wikidata.org/entity/Q13147228')).toBeCloseTo(1.2659, 6);
  });

  it('falls back on the magnitude when the unit is one it does not know', () => {
    // No solid is 1200 g/mL and no liquid worth weighing is 0.0012, so the scale decides.
    expect(wikidataDensityToGPerMl(1200, 'http://www.wikidata.org/entity/Q999999')).toBeCloseTo(1.2, 6);
    expect(wikidataDensityToGPerMl(1.2, 'http://www.wikidata.org/entity/Q999999')).toBeCloseTo(1.2, 6);
  });

  it('refuses nonsense', () => {
    expect(wikidataDensityToGPerMl(0)).toBeUndefined();
    expect(wikidataDensityToGPerMl(NaN)).toBeUndefined();
  });
});

describe('an item with more than one density statement', () => {
  it('takes the middle one and reports how far apart they were', () => {
    // Benzoic acid carries 1.266 and 1.2659: the same number to different precision.
    const r = combineStatements([1.266, 1.2659]);
    expect(r.value).toBeCloseTo(1.26595, 5);
    expect(r.spreadPct).toBeLessThan(0.01);
  });

  it('is a median, so one stray statement does not drag it', () => {
    expect(combineStatements([1.2, 1.25, 4.9]).value).toBeCloseTo(1.25, 6);
  });
});

describe('folding a SPARQL answer', () => {
  it('gives one hit per key, however many statements came back', () => {
    const hits = parseWikidataResult({
      results: {
        bindings: [
          row('InChI=1S/C7H6O2/c8-7(9)6-4-2-1-3-5-6/h1-5H,(H,8,9)', 'benzoic acid', '1.266', 'Q13147228'),
          row('InChI=1S/C7H6O2/c8-7(9)6-4-2-1-3-5-6/h1-5H,(H,8,9)', 'benzoic acid', '1.2659', 'Q13147228'),
          row('7553-56-2', 'iodine', '4841.14', 'Q844211'),
          row('InChI=1S/C6H10O3/c1-3-9-6(8)4-5(2)7/h3-4H2,1-2H3', 'ethyl acetoacetate'),
        ],
      },
    });
    expect(hits).toHaveLength(3);
    const benzoic = hits.find((h) => h.label === 'benzoic acid')!;
    expect(benzoic.densityGPerMl).toBeCloseTo(1.26595, 5);
    expect(hits.find((h) => h.key === '7553-56-2')!.densityGPerMl).toBeCloseTo(4.84114, 4);
    // Matched the item but it carries no density: still a hit, just an empty one.
    expect(hits.find((h) => h.label === 'ethyl acetoacetate')!.densityGPerMl).toBeUndefined();
  });

  it('survives an empty answer', () => {
    expect(parseWikidataResult({})).toEqual([]);
    expect(parseWikidataResult({ results: { bindings: [] } })).toEqual([]);
  });
});

describe('the query it sends', () => {
  it('asks on both keys at once', () => {
    const q = buildWikidataQuery(['InChI=1S/I2/c1-2'], ['7553-56-2']);
    expect(q).toContain('wdt:P234');
    expect(q).toContain('wdt:P231');
    expect(q).toContain('UNION');
    expect(q).toContain('P2054');
  });

  it('is empty when there is nothing to ask about', () => {
    expect(buildWikidataQuery([], [])).toBe('');
  });

  it('escapes a quote rather than breaking out of the query', () => {
    expect(buildWikidataQuery([], ['12-34"5'])).toContain('12-34\\"5');
  });
});

describe('deciding between sources', () => {
  it('says nothing when they agree', () => {
    const r = reconcile(
      [
        { source: 'pubchem', value: 1.19 },
        { source: 'wikidata', value: 1.19 },
      ],
      DENSITY_AGREEMENT_PCT,
      'density of malononitrile'
    );
    expect(r.value).toBe(1.19);
    expect(r.conflict).toBeUndefined();
  });

  it('flags a real disagreement and keeps the first source', () => {
    // 2-naphthol: PubChem 1.28, Wikidata 1.217. About 5% apart.
    const r = reconcile(
      [
        { source: 'pubchem', value: 1.28 },
        { source: 'wikidata', value: 1.217 },
      ],
      DENSITY_AGREEMENT_PCT,
      'density of 2-naphthol'
    );
    expect(r.value).toBe(1.28);
    expect(r.conflict).toContain('PubChem');
    expect(r.conflict).toContain('Wikidata');
    expect(r.conflict).toMatch(/5\.\d% apart/);
  });

  it('ignores a source that returned nothing', () => {
    const r = reconcile(
      [
        { source: 'wikidata', value: 0 },
        { source: 'pubchem', value: 1.3 },
      ],
      DENSITY_AGREEMENT_PCT,
      'density'
    );
    expect(r.value).toBe(1.3);
    expect(r.used).toHaveLength(1);
  });

  it('has nothing to say with no sources at all', () => {
    expect(reconcile([], DENSITY_AGREEMENT_PCT, 'density').value).toBeUndefined();
  });
});

describe('what a density disagreement actually costs', () => {
  it('is a few hundredths of a percent, not a few percent', () => {
    // 2-naphthol, M 144.17, at 50 mM. The solid fills 0.56% of the vial at 1.28 g/mL and 0.59% at
    // 1.217, so the whole 5% argument moves the concentration by 0.03%.
    const cost = densityConflictCostPct(50, 144.17, 1.28, 1.217);
    expect(cost).toBeGreaterThan(0.02);
    expect(cost).toBeLessThan(0.05);
  });

  it('grows with concentration, because the solid takes up more of the vial', () => {
    const low = densityConflictCostPct(50, 144.17, 1.28, 1.217);
    const high = densityConflictCostPct(500, 144.17, 1.28, 1.217);
    expect(high).toBeCloseTo(low * 10, 6);
  });

  it('is nothing when a density is missing', () => {
    expect(densityConflictCostPct(50, 144.17, 1.28, 0)).toBe(0);
  });
});

describe('checking the structure against the name', () => {
  it('passes when they are the same substance', () => {
    // p-toluic acid: RDKit from the SMILES, PubChem under the name.
    expect(molarMassCheck(136.15, 136.15, 'p-toluic acid')).toBeUndefined();
    // Rounding at the second decimal is not a disagreement.
    expect(molarMassCheck(136.149, 136.15, 'p-toluic acid')).toBeUndefined();
  });

  it('catches a free base drawn for a hydrochloride', () => {
    // Benzylamine 107.15 vs its hydrochloride 143.61: 36.5 g/mol of HCl.
    const msg = molarMassCheck(107.15, 143.61, 'benzylamine');
    expect(msg).toContain('about one HCl');
    expect(msg).toContain('right form');
  });

  it('catches an anhydrous structure for a hydrate', () => {
    // One water on a 200 g/mol solid.
    expect(molarMassCheck(200, 218.02, 'something hydrate')).toContain('about one water');
  });

  it('stays quiet when either number is missing', () => {
    expect(molarMassCheck(undefined, 136.15, 'x')).toBeUndefined();
    expect(molarMassCheck(136.15, undefined, 'x')).toBeUndefined();
    expect(molarMassCheck(136.15, 0, 'x')).toBeUndefined();
  });
});
