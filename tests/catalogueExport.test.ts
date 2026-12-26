import { describe, it, expect } from 'vitest';
import {
  CATALOGUE_COLUMNS,
  catalogueCsv,
  catalogueRows,
  catalogueSheetHtml,
  type CatalogueEntry,
} from '../src/engine/exporters/catalogueSheet';

const ITEMS: CatalogueEntry[] = [
  { name: 'p-toluic acid', cas: '99-94-5', smiles: 'Cc1ccc(cc1)C(O)=O', molarMass: 136.15 },
  { name: 'iodine', cas: '7553-56-2', smiles: 'II', molarMass: 253.81, density: 4.93 },
  { name: 'mystery solid', molarMass: 0, density: 0 },
];

describe('catalogue CSV', () => {
  it('uses the column names the importer reads, so the list round-trips', () => {
    expect(catalogueRows(ITEMS)[0]).toEqual(['name', 'cas', 'smiles', 'molar_mass', 'density']);
    // Guards the contract with handleImport in CatalogueView.
    expect([...CATALOGUE_COLUMNS]).toContain('molar_mass');
  });

  it('writes a known density and leaves an unknown one blank', () => {
    const rows = catalogueRows(ITEMS);
    const densityCol = rows[0].indexOf('density');
    expect(rows[2][densityCol]).toBe(4.93); // iodine, known
    expect(rows[1][densityCol]).toBe(''); // p-toluic acid, none on file
    expect(rows[3][densityCol]).toBe(''); // stored as 0, which means unknown
  });

  it('never writes 0 where the app means "not known"', () => {
    const csv = catalogueCsv([{ name: 'mystery solid', molarMass: 0, density: 0 }]);
    expect(csv).toContain('mystery solid');
    expect(csv).not.toContain('mystery solid,,,0,0');
    expect(csv.trim().split('\n')[1]).toBe('mystery solid,,,,');
  });

  it('quotes a name containing a comma rather than splitting it into two columns', () => {
    const csv = catalogueCsv([{ name: 'ethyl 2-oxo-2,3-dihydroindole', molarMass: 100 }]);
    expect(csv).toContain('"ethyl 2-oxo-2,3-dihydroindole"');
  });
});

describe('catalogue bench sheet', () => {
  const html = catalogueSheetHtml(ITEMS, { date: '2026-01-01' });

  it('prints every substrate with its CAS, mass and structure', () => {
    expect(html).toContain('p-toluic acid');
    expect(html).toContain('99-94-5');
    expect(html).toContain('253.81');
    expect(html).toContain('Cc1ccc(cc1)C(O)=O');
    expect(html).toContain('3 substrates');
  });

  it('marks what is missing instead of printing a blank that looks like a value', () => {
    expect(html).toContain('class="miss"');
    expect(html).toContain('1 without a molar mass');
    expect(html).toContain('does not have that value');
  });

  it('says how many substrates will have a density assumed for them', () => {
    expect(html).toContain('2 substrates have no density');
  });

  it('leaves a column to write in at the bench', () => {
    expect(html).toContain('<th>Notes</th>');
    expect(html).toContain('class="fill"');
  });
});
