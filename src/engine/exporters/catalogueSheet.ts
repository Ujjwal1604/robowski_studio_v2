// Robowski Studio - Substrate Catalogue Export
//
// Two ways to get the catalogue off the screen:
//   1. A CSV whose columns are exactly the ones the catalogue importer reads back, so the list
//      round-trips: export, edit in Excel, re-import. Nothing is lost on the way out.
//   2. A printed sheet to take to the bench, with a blank column to write in.
//
// A density of 0 means "solid, density not known" everywhere else in the app, so it is written
// out as an empty cell rather than as a number somebody might believe.

import { localDate } from '../constants';
import { csvText } from './csv';
import { xmlEsc } from './xlsx';

export interface CatalogueEntry {
  name: string;
  cas?: string;
  smiles?: string;
  molarMass?: number;
  density?: number;
}

/** Headers the catalogue importer looks for, in the order it is happiest to see them. */
export const CATALOGUE_COLUMNS = ['name', 'cas', 'smiles', 'molar_mass', 'density'] as const;

/**
 * Printed to 2 decimals, trailing zeros trimmed, so the sheet shows the same molar mass as the
 * screen does. benchNum's 4 significant figures would turn 136.15 into 136.2.
 */
function num2(x: number): string {
  return String(parseFloat(Number(x).toFixed(2)));
}

/** 0 and undefined both mean "not known"; only a real positive number is a value. */
function known(x: number | undefined): number | '' {
  return Number(x) > 0 ? Number(x) : '';
}

/** Header row plus one row per entry, in the importer's own column names. */
export function catalogueRows(items: CatalogueEntry[]): any[][] {
  return [
    [...CATALOGUE_COLUMNS],
    ...items.map((it) => [
      it.name || '',
      it.cas || '',
      it.smiles || '',
      known(it.molarMass),
      known(it.density),
    ]),
  ];
}

/** The catalogue as CSV. Re-importing this file reproduces the list. */
export function catalogueCsv(items: CatalogueEntry[]): string {
  return csvText(catalogueRows(items));
}

const CAT_CSS = `.cat{font-family:Arial,Helvetica,sans-serif;color:#1b241f;font-size:13px;line-height:1.4}.cat h1{font-size:21px;margin:0 0 2px}.cat .meta{color:#435047;margin:0 0 10px}.cat table{border-collapse:collapse;width:100%}.cat th{text-align:left;background:#e8f1ee;color:#315e49;font-size:12px;font-weight:700}.cat th,.cat td{border:1px solid #cfd6cd;padding:5px 7px;vertical-align:top;text-align:left;font-size:13px;color:#1b241f;background:#fff}.cat .mono{font-family:Consolas,Menlo,monospace}.cat .smi{font-family:Consolas,Menlo,monospace;font-size:11px;word-break:break-all}.cat .fill{background:#fffdf0;min-width:110px}.cat .miss{color:#9a3412}.cat .note{color:#5b655d;font-size:12px;margin-top:8px}`;

/**
 * The catalogue as a sheet to print and take to the bench.
 * Anything not known is shown as a dash in brown rather than left blank, so a gap in the
 * record cannot be mistaken for a column that simply did not print.
 */
export function catalogueSheetHtml(
  items: CatalogueEntry[],
  opts: { title?: string; date?: string } = {}
): string {
  const e = xmlEsc;
  const date = opts.date || localDate();
  const title = opts.title || 'Substrate catalogue';

  const missingMw = items.filter((it) => !(Number(it.molarMass) > 0)).length;
  const missingDensity = items.filter((it) => !(Number(it.density) > 0)).length;

  const meta = [
    date,
    `${items.length} substrate${items.length === 1 ? '' : 's'}`,
    missingMw ? `${missingMw} without a molar mass` : 'all have a molar mass',
  ];

  const miss = '<span class="miss">\u2014</span>';
  const rows = items
    .map(
      (it) => `<tr><td><b>${e(it.name || '')}</b></td><td class="mono">${
        it.cas ? e(it.cas) : miss
      }</td><td class="mono">${
        Number(it.molarMass) > 0 ? num2(it.molarMass!) : miss
      }</td><td class="mono">${
        Number(it.density) > 0 ? num2(it.density!) : miss
      }</td><td class="smi">${it.smiles ? e(it.smiles) : miss}</td><td class="fill"></td></tr>`
    )
    .join('');

  return `<style>${CAT_CSS}</style><div class="cat">
<h1>${e(title)}</h1><p class="meta">${e(meta.join(' \u00b7 '))}</p>
<table><thead><tr><th>Substrate</th><th>CAS</th><th>M (g/mol)</th><th>Density (g/mL)</th><th>SMILES</th><th>Notes</th></tr></thead><tbody>${rows}</tbody></table>
<p class="note">A dash means the app does not have that value, not that it is zero.${
    missingDensity
      ? ` ${missingDensity} substrate${missingDensity === 1 ? ' has' : 's have'} no density, so stock preparation assumes one for ${
          missingDensity === 1 ? 'it' : 'them'
        }.`
      : ''
  } Molar masses are computed from the SMILES; CAS and density are looked up, not verified.</p>
</div>`;
}
