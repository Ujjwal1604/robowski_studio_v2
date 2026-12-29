import { describe, it, expect, beforeAll } from 'vitest';
import {
  parseSampleList,
  parseConcentrationMm,
  looksLikeSmiles,
  buildSampleListPlate,
  type ResolvedSampleRow,
} from '../src/engine/predictor/sampleList';
import { predictPlateUv } from '../src/engine/predictor';

let rdkit: any;

beforeAll(async () => {
  const mod: any = await import('@rdkit/rdkit');
  const initFn = mod.default || mod;
  rdkit = await initFn();
});

describe('Telling a SMILES apart from a name', () => {
  it('accepts real structures', () => {
    for (const s of ['CCO', 'c1ccccc1', 'O=Cc1ccccc1', 'NNc1ccc2ccccc2n1', 'CC(=O)OC(C)=O']) {
      expect(looksLikeSmiles(s), s).toBe(true);
    }
  });

  it('rejects chemical names, which also carry digits and dashes', () => {
    for (const s of [
      '2-Hydrazinoquinoline',
      'Ethyl benzoylacetate',
      '1,2,3,9-Tetrahydro-4H-carbazol-4-one',
      'p-Toluenesulfonic acid',
      '118-92-3',
      'Boron', // every letter is a SMILES atom except the lone r, which only exists in Br
      'Benzaldehyde',
      'Pyrrole',
      'DBU',
      '25',
      '',
    ]) {
      expect(looksLikeSmiles(s), s).toBe(false);
    }
  });
});

describe('Reading a concentration out of a cell', () => {
  it('handles the units people actually type', () => {
    expect(parseConcentrationMm('25')).toBe(25);
    expect(parseConcentrationMm('25 mM')).toBe(25);
    expect(parseConcentrationMm('12.5mM')).toBe(12.5);
    expect(parseConcentrationMm('0.025 M')).toBe(25);
    expect(parseConcentrationMm('500 uM')).toBe(0.5);
    expect(parseConcentrationMm('500 µM')).toBe(0.5);
  });

  it('returns null for anything that is not a concentration', () => {
    expect(parseConcentrationMm('anthranilic acid')).toBeNull();
    expect(parseConcentrationMm('118-92-3')).toBeNull();
    expect(parseConcentrationMm('')).toBeNull();
  });
});

describe('Parsing a pasted list', () => {
  it('reads a tab-separated paste with a header, as Excel produces', () => {
    const rows = parseSampleList(
      [
        'Compound Name\tCAS No\tSMILES\tConcentration (mM)',
        'Anthranilic acid\t118-92-3\tNc1ccccc1C(=O)O\t25',
        'Ethyl benzoylacetate\t94-02-0\tCCOC(=O)CC(=O)c1ccccc1\t12.5',
      ].join('\n')
    );
    expect(rows).toHaveLength(2);
    expect(rows[0].name).toBe('Anthranilic acid');
    expect(rows[0].cas).toBe('118-92-3');
    expect(rows[0].smiles).toBe('Nc1ccccc1C(=O)O');
    expect(rows[0].concentrationMm).toBe(25);
    expect(rows[1].concentrationMm).toBe(12.5);
  });

  it('works with no header at all, by what each cell looks like', () => {
    const rows = parseSampleList('Anthranilic acid, 118-92-3, Nc1ccccc1C(=O)O, 25 mM');
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe('Anthranilic acid');
    expect(rows[0].cas).toBe('118-92-3');
    expect(rows[0].smiles).toBe('Nc1ccccc1C(=O)O');
    expect(rows[0].concentrationMm).toBe(25);
  });

  it('accepts a name and concentration only', () => {
    const rows = parseSampleList('2-Hydrazinoquinoline\t25');
    expect(rows[0].name).toBe('2-Hydrazinoquinoline');
    expect(rows[0].smiles).toBe('');
    expect(rows[0].concentrationMm).toBe(25);
  });

  it('accepts a CAS and concentration only', () => {
    const rows = parseSampleList('118-92-3, 10');
    expect(rows[0].cas).toBe('118-92-3');
    expect(rows[0].concentrationMm).toBe(10);
    expect(rows[0].name).toBe('');
  });

  it('keeps commas inside a quoted chemical name', () => {
    const rows = parseSampleList('"1,2,3,9-Tetrahydro-4H-carbazol-4-one",15128-52-6,25');
    expect(rows[0].name).toBe('1,2,3,9-Tetrahydro-4H-carbazol-4-one');
    expect(rows[0].cas).toBe('15128-52-6');
    expect(rows[0].concentrationMm).toBe(25);
  });

  it('reads a markdown table, since that is what people paste from chat', () => {
    const rows = parseSampleList(
      ['| Name | SMILES | mM |', '| --- | --- | --- |', '| Benzaldehyde | O=Cc1ccccc1 | 5 |'].join('\n')
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe('Benzaldehyde');
    expect(rows[0].smiles).toBe('O=Cc1ccccc1');
    expect(rows[0].concentrationMm).toBe(5);
  });

  it('numbers rows so a bad one can be pointed at', () => {
    const rows = parseSampleList('Name\tSMILES\tmM\nA\tCCO\t1\nB\tc1ccccc1\t2');
    expect(rows.map((r) => r.lineNumber)).toEqual([2, 3]);
  });
});

const resolveAll = (text: string): ResolvedSampleRow[] =>
  parseSampleList(text).map((row) => ({
    row,
    smiles: row.smiles,
    source: row.smiles ? ('pasted' as const) : ('unresolved' as const),
  }));

describe('Building a pasted list into a plate', () => {
  const LIST = [
    'Name\tSMILES\tmM',
    'anthracene\tc1ccc2cc3ccccc3cc2c1\t25',
    'benzaldehyde\tO=Cc1ccccc1\t25',
  ].join('\n');

  it('gives each sample its own well holding only that compound', () => {
    const built = buildSampleListPlate(resolveAll(LIST), { solvent: 'DMSO' });
    expect(built.run.rows).toHaveLength(2);
    expect(built.state.reagents).toHaveLength(2);
    for (const row of built.run.rows) {
      expect(row.recipe).toHaveLength(1);
      expect(row.recipe[0].target_concentration).toBe(25);
    }
    // Distinct codes, so two samples never share a well's chemistry.
    expect(new Set(built.state.reagents.map((r) => r.code)).size).toBe(2);
  });

  it('carries the solvent through to the run', () => {
    const built = buildSampleListPlate(resolveAll(LIST), { solvent: 'Acetonitrile' });
    expect(built.state.reactionSolvent).toBe('Acetonitrile');
  });

  it('sets rows aside when they cannot be used, rather than making an empty well', () => {
    const built = buildSampleListPlate(
      [
        ...resolveAll('Name\tSMILES\tmM\ngood\tO=Cc1ccccc1\t25'),
        { row: { lineNumber: 9, name: 'no structure', cas: '', smiles: '', concentrationMm: 5, extra: [] }, smiles: '', source: 'unresolved' },
        { row: { lineNumber: 10, name: 'no conc', cas: '', smiles: 'CCO', concentrationMm: 0, extra: [] }, smiles: 'CCO', source: 'pasted' },
      ],
      { solvent: 'DMSO' }
    );
    expect(built.run.rows).toHaveLength(1);
    expect(built.skipped).toHaveLength(2);
    expect(built.skipped[0].reason).toMatch(/no structure/i);
    expect(built.skipped[1].reason).toMatch(/concentration/i);
  });
});

describe('The typed default concentration', () => {
  it('fills in rows that did not bring one', () => {
    const built = buildSampleListPlate(resolveAll('Name\tSMILES\nbenzaldehyde\tO=Cc1ccccc1'), {
      solvent: 'DMSO',
      defaultConcentrationMm: 8,
    });
    expect(built.run.rows).toHaveLength(1);
    expect(built.run.rows[0].recipe[0].target_concentration).toBe(8);
    expect(built.skipped).toHaveLength(0);
  });

  it('never overrides a concentration that was pasted', () => {
    const built = buildSampleListPlate(
      resolveAll(
        ['Name\tSMILES\tmM', 'has one\tO=Cc1ccccc1\t25', 'has none\tc1ccccc1\t'].join('\n')
      ),
      { solvent: 'DMSO', defaultConcentrationMm: 8 }
    );
    const conc = built.run.rows.map((r) => r.recipe[0].target_concentration);
    expect(conc).toEqual([25, 8]);
  });

  it('still sets a row aside when there is no concentration anywhere', () => {
    const built = buildSampleListPlate(resolveAll('Name\tSMILES\nbenzaldehyde\tO=Cc1ccccc1'), {
      solvent: 'DMSO',
    });
    expect(built.run.rows).toHaveLength(0);
    expect(built.skipped[0].reason).toMatch(/no default/i);
  });

  it('splits across plates once there are more than 54 samples', () => {
    const many = ['Name\tSMILES\tmM', ...Array.from({ length: 60 }, (_, i) => `c${i}\tO=Cc1ccccc1\t25`)].join('\n');
    const built = buildSampleListPlate(resolveAll(many), { solvent: 'DMSO' });
    expect(built.run.rows).toHaveLength(60);
    expect(built.run.plates).toBe(2);
    expect(built.run.rows[54].plate_number).toBe(1);
    expect(built.run.rows[54].container_id).toBe(0);
  });
});

describe('The built plate runs through the ordinary plate predictor', () => {
  const build = (text: string, solvent = 'DMSO') =>
    buildSampleListPlate(resolveAll(text), { solvent });

  it('produces one well per sample, each sized to the target window', () => {
    const built = build(
      ['Name\tSMILES\tmM', 'anthracene\tc1ccc2cc3ccccc3cc2c1\t25', 'benzaldehyde\tO=Cc1ccccc1\t25'].join('\n')
    );
    const plate = predictPlateUv(rdkit, built.state, built.run, 0, {}, {
      pathlengthCm: 1.0,
      targetMinAu: 0.2,
      targetMaxAu: 0.6,
    });

    expect(plate.wells).toHaveLength(2);
    for (const w of plate.wells) {
      expect(w.recommendedDilution).toBeGreaterThan(1);
      expect(w.projectedAbsAfterDilution).toBeLessThan(1.0);
      expect(w.species.length).toBeGreaterThan(0);
    }
    // Two very different chromophores should not get the same dilution.
    expect(plate.wells[0].recommendedDilution).not.toBe(plate.wells[1].recommendedDilution);
  });

  it('scales with pathlength, so a custom cell changes the answer', () => {
    const built = build('Name\tSMILES\tmM\nbenzaldehyde\tO=Cc1ccccc1\t25');
    const at = (cm: number) =>
      predictPlateUv(rdkit, built.state, built.run, 0, {}, {
        pathlengthCm: cm,
        targetMinAu: 0.2,
        targetMaxAu: 0.6,
      }).wells[0];

    expect(at(0.1).sizingRefAu).toBeCloseTo(at(1.0).sizingRefAu / 10, 4);
    expect(at(0.1).recommendedDilution).toBeLessThan(at(1.0).recommendedDilution);
  });

  it('reports a uniform factor for the whole list, as it does for a real plate', () => {
    const built = build(
      ['Name\tSMILES\tmM', 'anthracene\tc1ccc2cc3ccccc3cc2c1\t25', 'benzaldehyde\tO=Cc1ccccc1\t25'].join('\n')
    );
    const plate = predictPlateUv(rdkit, built.state, built.run, 0, {}, {
      pathlengthCm: 1.0,
      targetMinAu: 0.2,
      targetMaxAu: 0.6,
    });
    expect(plate.uniformDilutionFactor).toBeGreaterThan(1);
    for (const w of plate.wells) {
      expect(w.sizingRefAu / plate.uniformDilutionFactor).toBeLessThan(1.5);
    }
  });

  it('respects the solvent cutoff when choosing where to monitor', () => {
    const built = build('Name\tSMILES\tmM\nbenzaldehyde\tO=Cc1ccccc1\t25', 'DMSO');
    const plate = predictPlateUv(rdkit, built.state, built.run, 0, {}, { pathlengthCm: 1.0 });
    const w = plate.wells[0];
    if (w.peakWlNm != null) expect(w.peakWlNm).toBeGreaterThanOrEqual(plate.solvent.cutoffNm);
  });
});
