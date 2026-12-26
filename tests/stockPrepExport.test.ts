import { describe, it, expect } from 'vitest';
import { buildStockPrepPlan, defaultStockPrepSettings, type StockPrepSubstrate } from '../src/engine/stockPrep';
import {
  STOCK_PREP_FORMAT,
  stockPrepSheets,
  stockPrepWorkbookBytes,
} from '../src/engine/exporters/stockPrepWorkbook';
import {
  pickVolumetricFlaskMl,
  volumetricBenchSheetHtml,
  weighingWorksheetHtml,
} from '../src/engine/exporters/stockPrepSheet';
import { surfaceHeight } from '../src/engine/deckTiming';

const SUBS: StockPrepSubstrate[] = [
  { id: 'a', name: 'alpha', smiles: 'c1ccccc1', molarMass: 200, solidDensity: 1.3 },
  { id: 'b', name: 'beta', molarMass: 350, solidDensity: 1.2 },
  { id: 'c', name: 'gamma', molarMass: 150 },
];

// 50 mM in 1000 uL needs C x M x V: 10 mg for MW 200, 17.5 for MW 350, 6.5-ish for MW 150.
const makePlan = (masses?: Record<string, number>) =>
  buildStockPrepPlan({
    substrates: SUBS,
    settings: {
      ...defaultStockPrepSettings(),
      targetConcentrationMm: 50,
      targetVolumeUl: 1000,
      maxWeighingErrorPct: 2,
    },
    bottles: [
      { plateId: 3, containerId: 0, fillMl: 40 },
      { plateId: 3, containerId: 1, fillMl: 40 },
    ],
    massesMg: masses,
  });

const sheet = (sheets: Array<{ name: string; rows: any[][] }>, name: string) =>
  sheets.find((s) => s.name === name)!.rows;

describe('stock preparation workbook', () => {
  const plan = makePlan({ a: 10, b: 17.5, c: 7.5 });
  const sheets = stockPrepSheets(plan, { batchName: 'batch1', exportDate: '2026-01-01' });

  it('carries the sheets the robot looks for', () => {
    const names = sheets.map((s) => s.name);
    expect(names).toContain('reactions_with_run_info');
    expect(names).toContain('stock_solutions');
    expect(names).toContain('stock_solution_concentration');
  });

  it('tags itself as a stock prep file, not a run', () => {
    const meta = sheet(sheets, 'robowski_meta');
    const asObj = Object.fromEntries(meta.slice(1).map((r) => [r[0], r[1]]));
    expect(asObj.format).toBe(STOCK_PREP_FORMAT);
    expect(asObj.mode).toBe('stock_preparation');
  });

  it('gives one dispense row per weighed vial, with the solvent as the only source', () => {
    const rx = sheet(sheets, 'reactions_with_run_info');
    expect(rx[0]).toEqual(['local_index', 'global_index', 'vol#solvent_0', 'vol#solvent_1']);
    expect(rx).toHaveLength(1 + 3);
    // Every vial draws its whole dose from exactly one bottle; the other column is zero.
    for (const row of rx.slice(1)) {
      const vols = row.slice(2).filter((v: number) => v > 0);
      expect(vols).toHaveLength(1);
    }
  });

  it('dispenses exactly what the plan computed, and never more than one pass', () => {
    const rx = sheet(sheets, 'reactions_with_run_info');
    const dispensed = rx.slice(1).map((r) => r.slice(2).reduce((a: number, b: number) => a + b, 0));
    expect(dispensed).toEqual(plan.vials.map((v) => v.solventVolumeUl));
    for (const d of dispensed) expect(d).toBeLessThanOrEqual(1000);
  });

  it('describes each 40 mL bottle with its real fill and liquid height', () => {
    const ss = sheet(sheets, 'stock_solutions');
    expect(ss).toHaveLength(1 + 2);
    const [name, plate, container, , , volume, height] = ss[1];
    expect(name).toBe('solvent_0');
    expect(plate).toBe(3);
    expect(container).toBe(0);
    expect(volume).toBe(40000);
    expect(height).toBe(surfaceHeight('bottle', 40000));
  });

  it('records the suggested mass, the mass weighed and the concentration that resulted', () => {
    const desc = sheet(sheets, 'description');
    const header = desc[0] as string[];
    const row = desc[1] as any[];
    expect(header).toContain('suggested_mass_mg');
    expect(header).toContain('mass_weighed_mg');
    expect(header).toContain('resulting_mM');
    expect(row[header.indexOf('suggested_mass_mg')]).toBeCloseTo(10, 3);
    expect(row[header.indexOf('mass_weighed_mg')]).toBe(10);
    expect(row[header.indexOf('resulting_mM')]).toBeCloseTo(50, 1);
    expect(row[header.indexOf('smiles')]).toBe('c1ccccc1');
  });

  it('records the error the solid volume would cause, and what is left after correcting', () => {
    const desc = sheet(sheets, 'description');
    const header = desc[0] as string[];
    const ignored = header.indexOf('solute_volume_error_pct_if_ignored');
    const residual = header.indexOf('residual_error_pct');
    expect(ignored).toBeGreaterThan(-1);
    // Ignoring the volume the solid occupies can only ever make a stock too dilute.
    for (const row of desc.slice(1)) expect(Number(row[ignored])).toBeLessThan(0);
    expect(desc[1][residual]).toBe('corrected'); // alpha has a known density
    expect(String(desc[3][residual])).toContain('+/-'); // gamma's was assumed
  });

  it('records the volume asked for, which every vial gets', () => {
    const meta = Object.fromEntries(sheet(sheets, 'robowski_meta').slice(1).map((r) => [r[0], r[1]]));
    expect(meta.vial_volume_uL).toBe(1000);
    const desc = sheet(sheets, 'description');
    const col = (desc[0] as string[]).indexOf('total_volume_uL');
    for (const row of desc.slice(1)) expect(row[col]).toBeCloseTo(1000, 0);
  });

  it('marks the substrate whose density was assumed', () => {
    const desc = sheet(sheets, 'description');
    const header = desc[0] as string[];
    const col = header.indexOf('density_assumed');
    expect(desc.slice(1).map((r) => r[col])).toEqual(['no', 'no', 'yes']);
  });

  it('leaves unweighed vials out of the robot file entirely', () => {
    const partial = stockPrepSheets(makePlan({ a: 9 }));
    expect(sheet(partial, 'reactions_with_run_info')).toHaveLength(1 + 1);
  });

  it('refuses to export before anything has been weighed', () => {
    expect(() => stockPrepSheets(makePlan())).toThrow(/balance readings/i);
  });

  it('produces a real zip package', () => {
    const bytes = stockPrepWorkbookBytes(plan, { batchName: 'batch1' });
    expect(bytes.length).toBeGreaterThan(500);
    expect(bytes[0]).toBe(0x50); // 'P'
    expect(bytes[1]).toBe(0x4b); // 'K'
  });
});

describe('printed sheets', () => {
  it('prints the mass to aim for and the volume every vial will hold', () => {
    const html = weighingWorksheetHtml(makePlan(), { batchName: 'batch1', date: '2026-01-01' });
    expect(html).toContain('Weigh about');
    expect(html).toContain('10 mg'); // alpha: 50 mM x 200 g/mol x 1 mL
    expect(html).toContain('17.5 mg'); // beta: MW 350
    expect(html).toContain('1000 µL per vial');
    expect(html).toContain('alpha');
    // It must tell you to mix, since the robot does not.
    expect(html.toLowerCase()).toContain('vortex');
  });

  it('prints the solute volume error per substrate, and says what it means', () => {
    const html = weighingWorksheetHtml(makePlan(), { date: '2026-01-01' });
    expect(html).toContain('Solute volume');
    expect(html).toContain('% left'); // gamma, density assumed
    expect(html).toContain('corrected'); // alpha, density known
    expect(html).toContain('room taken up by the solid itself');
    expect(html).toContain('always too weak, never too strong');
  });

  it('picks a flask big enough to weigh accurately into', () => {
    // At 50 mM, MW 200 gives 10 mg per mL. Needing 15 mg forces the 2 mL flask.
    expect(pickVolumetricFlaskMl(200, 50, 15)).toBe(2);
    expect(pickVolumetricFlaskMl(200, 50, 5)).toBe(1);
  });

  it('tells you to fill to the mark and claims no density', () => {
    const html = volumetricBenchSheetHtml(makePlan(), { date: '2026-01-01' });
    expect(html).toContain('fill to the mark');
    expect(html).toContain('no density is assumed');
  });
});

describe('the record says which masses were measured', () => {
  it('writes weighed or assumed per vial', () => {
    const plan = buildStockPrepPlan({
      substrates: SUBS,
      settings: { ...defaultStockPrepSettings(), targetConcentrationMm: 50, targetVolumeUl: 1000, maxWeighingErrorPct: 2 },
      bottles: [{ plateId: 3, containerId: 0, fillMl: 40 }],
      massesMg: { a: 10, b: 17.5, c: 7.5 },
      assumedMassIds: ['b'],
    });
    const desc = stockPrepSheets(plan, { batchName: 'batch1', exportDate: '2026-01-01' }).find(
      (s) => s.name === 'description'
    )!.rows;
    const col = desc[0].indexOf('mass_source');
    expect(col).toBeGreaterThan(-1);
    const byName = Object.fromEntries(desc.slice(1).map((r) => [r[3], r[col]]));
    expect(byName['beta']).toBe('assumed');
    expect(byName['alpha']).toBe('weighed');
  });
});

describe('the worksheet says how to fill the bottles', () => {
  const subs: StockPrepSubstrate[] = Array.from({ length: 50 }, (_, i) => ({
    id: `s${i}`,
    name: `sub ${i}`,
    molarMass: 200,
    solidDensity: 1.3,
  }));
  const plan = buildStockPrepPlan({
    substrates: subs,
    settings: { ...defaultStockPrepSettings(), targetConcentrationMm: 50, targetVolumeUl: 1000 },
    bottles: [
      { plateId: 3, containerId: 0, fillMl: 40 },
      { plateId: 3, containerId: 1, fillMl: 40 },
    ],
    massesMg: Object.fromEntries(subs.map((s) => [s.id, 10])),
  });
  const html = weighingWorksheetHtml(plan, { batchName: 'batch1', date: '2026-01-01' });

  it('gives a fill figure for every bottle the batch draws from', () => {
    expect(html).toContain('Fill the solvent bottles');
    expect(html).toContain('Bottle 1');
    expect(html).toContain('Bottle 2');
    // 39 vials at 992 uL is 38.688 mL, plus the 1 mL dead volume, rounded up.
    expect(html).toContain('39.7 mL');
  });

  it('warns that nothing checks the level during the run', () => {
    expect(html).toContain('never checks the level');
    expect(html).toContain('draws air');
  });

  it('leaves the block out when one bottle covers the batch', () => {
    const small = buildStockPrepPlan({
      substrates: subs.slice(0, 3),
      settings: { ...defaultStockPrepSettings(), targetConcentrationMm: 50, targetVolumeUl: 1000 },
      bottles: [
        { plateId: 3, containerId: 0, fillMl: 40 },
        { plateId: 3, containerId: 1, fillMl: 40 },
      ],
      massesMg: { s0: 10, s1: 10, s2: 10 },
    });
    const out = weighingWorksheetHtml(small);
    expect(out).toContain('Bottle 1');
    // The second bottle is on the deck but never drawn from, so it is not in the fill list.
    expect(out).not.toContain('Bottle 2');
  });
});
