// Robowski Studio - Turning a pasted list of compounds into a plate the UV predictor can read.
//
// This module deliberately does NO absorbance or dilution maths of its own. A pasted sample is just
// a well holding one compound, so once the list is parsed it is built into an ordinary RunState and
// RunResult and handed to predictWellUv, which is the same path the 54-well forecast takes. One
// model, one set of rules, one place to fix.

import type { Reagent, RecipeItem, RunResult, RunRow, RunState } from '../../types';

export interface SampleListRow {
  /** 1-based row number as pasted, so a problem can be pointed at. */
  lineNumber: number;
  name: string;
  cas: string;
  smiles: string;
  concentrationMm: number;
  /** Anything on the line that did not look like a name, CAS, SMILES or concentration. */
  extra: string[];
}

/** Where a row's structure came from, which decides how much to trust it. */
export type StructureSource = 'pasted' | 'library' | 'pubchem' | 'unresolved';

export interface ResolvedSampleRow {
  row: SampleListRow;
  smiles: string;
  source: StructureSource;
}

const CAS_RE = /^\d{2,7}-\d{2}-\d$/;

/**
 * Looks like a SMILES rather than a name.
 *
 * Guessing from stray characters does not work, because chemical names also carry digits, dashes
 * and brackets, and a plain structure like CCO carries none of them. So this walks the string the
 * way a SMILES reader would: every character has to belong to an atom, a ring closure, a bond or a
 * branch. "Boron" fails on the lone r, "2-Hydrazinoquinoline" on the z, and CCO passes.
 *
 * This is a shape test, not a validity test. RDKit still has to parse it.
 */
export function looksLikeSmiles(value: string): boolean {
  const s = (value || '').trim();
  if (!s || /\s/.test(s)) return false;
  if (CAS_RE.test(s)) return false;
  if (!/[A-Za-z]/.test(s)) return false; // a bare number is a concentration

  // Two-character element symbols have to be tried before their first letter alone.
  const TWO_CHAR = ['Cl', 'Br'];
  const ORGANIC = 'BCNOPSFI'; // the organic subset, which needs no brackets
  const AROMATIC = 'bcnops';
  const STRUCTURE = '()=#$-+/\\.%@*~:';

  let i = 0;
  let sawAtom = false;
  while (i < s.length) {
    const two = s.slice(i, i + 2);
    if (TWO_CHAR.indexOf(two) >= 0) {
      sawAtom = true;
      i += 2;
      continue;
    }
    const ch = s[i];
    if (ch === '[') {
      // A bracket atom: accept anything up to the closing bracket, which is where SMILES puts
      // charges, isotopes and stereo. An unclosed bracket is not a structure.
      const close = s.indexOf(']', i);
      if (close < 0) return false;
      sawAtom = true;
      i = close + 1;
      continue;
    }
    if (ORGANIC.indexOf(ch) >= 0 || AROMATIC.indexOf(ch) >= 0) {
      sawAtom = true;
      i++;
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      // Ring-closure digits only ever follow an atom; a leading digit means a number or a name.
      if (!sawAtom) return false;
      i++;
      continue;
    }
    if (STRUCTURE.indexOf(ch) >= 0) {
      i++;
      continue;
    }
    return false; // any other letter, space or punctuation means this is a name
  }
  return sawAtom;
}

/** Splits a pasted block into cells, accepting what Excel, CSV and plain text all produce. */
function splitCells(line: string): string[] {
  if (line.indexOf('\t') >= 0) return line.split('\t');
  if (line.indexOf(',') >= 0 && line.indexOf('|') < 0) return splitCsv(line);
  if (line.indexOf('|') >= 0) return line.split('|');
  if (line.indexOf(';') >= 0) return line.split(';');
  return [line];
}

/** CSV split that respects double quotes, since chemical names contain commas. */
function splitCsv(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

const HEADER_PATTERNS: Array<[keyof SampleListRow, RegExp]> = [
  ['smiles', /^\s*smiles?\s*$/i],
  ['cas', /^\s*cas(\s*(no|number|rn|#))?\s*$/i],
  ['concentrationMm', /^\s*(conc|concentration|c)\b.*|^\s*m\s*m\s*$/i],
  ['name', /^\s*(compound|reagent|chemical|substance)?\s*_?\s*(name|iupac|title)\s*$/i],
];

function classifyHeader(cell: string): keyof SampleListRow | null {
  const c = (cell || '').trim();
  if (!c) return null;
  for (const [key, re] of HEADER_PATTERNS) {
    if (re.test(c)) return key;
  }
  return null;
}

/** Pulls a concentration in mM out of a cell such as "25", "25 mM", "0.025 M" or "12.5mM". */
export function parseConcentrationMm(cell: string): number | null {
  const s = (cell || '').trim().toLowerCase();
  if (!s) return null;
  const m = s.match(/^([0-9]*\.?[0-9]+(?:e[-+]?\d+)?)\s*(mm|um|µm|nm|m)?$/);
  if (!m) return null;
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return null;
  switch (m[2]) {
    case 'm':
      return value * 1000;
    case 'um':
    case 'µm':
      return value / 1000;
    case 'nm':
      return value / 1e6;
    default:
      return value; // bare number or explicit mM
  }
}

/**
 * Parses a pasted block into rows.
 *
 * A header row is used when there is one. Without a header each cell is classified by what it
 * looks like, so "Anthranilic acid, 118-92-3, 25" works with no setup at all.
 */
export function parseSampleList(text: string): SampleListRow[] {
  const lines = (text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^[|\s:+-]+$/.test(l)); // drop markdown rule rows
  if (!lines.length) return [];

  // Markdown tables arrive with leading and trailing pipes; strip them so the cells line up.
  const stripOuterPipes = (cells: string[]) => {
    const c = [...cells];
    if (c.length && c[0].trim() === '') c.shift();
    if (c.length && c[c.length - 1].trim() === '') c.pop();
    return c;
  };

  const rawRows = lines.map((l) => stripOuterPipes(splitCells(l)).map((c) => c.trim()));

  // Is the first row a header?
  const headerMap = new Map<number, keyof SampleListRow>();
  const first = rawRows[0];
  let headerHits = 0;
  first.forEach((cell, i) => {
    const key = classifyHeader(cell);
    if (key) {
      headerMap.set(i, key);
      headerHits++;
    }
  });
  const hasHeader = headerHits >= 2;
  const bodyRows = hasHeader ? rawRows.slice(1) : rawRows;
  const lineOffset = hasHeader ? 2 : 1;

  const out: SampleListRow[] = [];
  bodyRows.forEach((cells, idx) => {
    const row: SampleListRow = {
      lineNumber: idx + lineOffset,
      name: '',
      cas: '',
      smiles: '',
      concentrationMm: 0,
      extra: [],
    };

    const leftovers: string[] = [];
    cells.forEach((cell, i) => {
      if (!cell) return;
      const mapped = hasHeader ? headerMap.get(i) : undefined;
      if (mapped === 'smiles') {
        row.smiles = cell;
        return;
      }
      if (mapped === 'cas') {
        row.cas = cell;
        return;
      }
      if (mapped === 'name') {
        row.name = cell;
        return;
      }
      if (mapped === 'concentrationMm') {
        const mm = parseConcentrationMm(cell);
        if (mm != null) row.concentrationMm = mm;
        return;
      }
      leftovers.push(cell);
    });

    // Anything unmapped gets classified by shape, which is also the whole path for a headerless
    // paste. Order matters: CAS and concentration are unambiguous, SMILES is tested before name.
    for (const cell of leftovers) {
      if (!row.cas && CAS_RE.test(cell)) {
        row.cas = cell;
        continue;
      }
      if (!row.concentrationMm) {
        const mm = parseConcentrationMm(cell);
        if (mm != null) {
          row.concentrationMm = mm;
          continue;
        }
      }
      if (!row.smiles && looksLikeSmiles(cell)) {
        row.smiles = cell;
        continue;
      }
      if (!row.name) {
        row.name = cell;
        continue;
      }
      row.extra.push(cell);
    }

    if (row.name || row.cas || row.smiles) out.push(row);
  });

  return out;
}

export interface SampleListPlate {
  state: RunState;
  run: RunResult;
  /** Reagent code for each sample, keyed by the line it was pasted on. */
  codeByLine: Map<number, string>;
  /** Rows with no structure or no concentration, which cannot become wells. */
  skipped: Array<{ row: SampleListRow; reason: string }>;
}

/** A short, unique code for one pasted sample. S-prefixed so it never collides with a reagent letter. */
function codeFor(index: number): string {
  return `S${index + 1}`;
}

/**
 * Builds the pasted list into a plate.
 *
 * Each sample becomes one well holding one compound at its own concentration, which is exactly what
 * a dilution check is: no reaction, no limiting reagent, just Beer-Lambert on one compound. Every
 * number shown afterwards comes from predictWellUv, the same code the 54-well forecast runs.
 *
 * Only the fields the UV path reads are filled in. This is not a runnable robot recipe: it must not
 * be handed to the deck builder, the exporters or the robot, only to the predictor.
 */
export function buildSampleListPlate(
  resolved: ResolvedSampleRow[],
  options?: {
    solvent?: string;
    runName?: string;
    temperatureC?: number;
    /**
     * Concentration for rows that did not bring one of their own, in mM. A concentration in the
     * pasted text or the loaded file always wins, so one typed default covers a whole list while
     * still letting any single row differ.
     */
    defaultConcentrationMm?: number;
  }
): SampleListPlate {
  const solvent = options?.solvent || 'DMSO';
  const fallbackMm =
    options?.defaultConcentrationMm && options.defaultConcentrationMm > 0
      ? options.defaultConcentrationMm
      : 0;

  /** The row's own concentration where it has one, otherwise the typed default. */
  const concentrationFor = (row: SampleListRow) =>
    row.concentrationMm > 0 ? row.concentrationMm : fallbackMm;

  const usable: ResolvedSampleRow[] = [];
  const skipped: Array<{ row: SampleListRow; reason: string }> = [];
  for (const r of resolved) {
    if (!r.smiles) {
      skipped.push({ row: r.row, reason: 'No structure found. Paste a SMILES for this row.' });
    } else if (!(concentrationFor(r.row) > 0)) {
      skipped.push({
        row: r.row,
        reason: 'No concentration on this row, and no default set.',
      });
    } else {
      usable.push(r);
    }
  }

  const codeByLine = new Map<number, string>();
  const reagents: Reagent[] = usable.map((r, i) => {
    const code = codeFor(i);
    codeByLine.set(r.row.lineNumber, code);
    return {
      code,
      name: r.row.name || r.row.cas || code,
      molarMass: 0,
      density: 0,
      stock: concentrationFor(r.row),
      solvent,
      smiles: r.smiles,
      ...(r.row.name ? { iupac: r.row.name } : {}),
    };
  });

  const rows: RunRow[] = usable.map((r, i) => {
    const code = codeFor(i);
    const concMm = concentrationFor(r.row);
    const item: RecipeItem = {
      code,
      name: r.row.name || code,
      color: '',
      target_concentration: concMm,
      value: concMm,
      equivalence: 1,
      base_volume: 0,
      transfer_volume: 0,
      stock_key: null,
      dilution_level: 0,
      stock_concentration: concMm,
      solvent,
      molarMass: 0,
      chemicalDensity: null,
      liquidDensity: 0,
    };
    return {
      local_index: i % 54,
      global_index: i,
      combo_index: i,
      plate_number: Math.floor(i / 54),
      container_id: i % 54,
      recipe: [item],
      'vol#solvent': 0,
      label: { name: r.row.name || r.row.cas || code, cond: r.source },
    };
  });

  // Cast because a RunState and RunResult carry a great deal that only the robot and the exporters
  // need. The UV path reads reagents, rows, plates and the solvent, and those are all real here.
  const state = {
    id: null,
    name: options?.runName || 'Sample list',
    mode: 'concentration',
    hood: 'left',
    vialVolume: 0,
    threshold: 0,
    dilutionFactor: 1,
    reactionSolvent: solvent,
    temperatureC: options?.temperatureC ?? 25,
    waterPct: 0,
    leftoverMl: 0,
    flasksText: '',
    randomize: false,
    randomSeed: 0,
    solventAfter: 0,
    deckPlates: null,
    stockVolumeCheck: false,
    newTipEveryTransfer: false,
    reagents,
  } as unknown as RunState;

  const run = {
    runName: state.name,
    descMeta: null,
    solventAfter: 0,
    mode: 'concentration',
    hood: 'left',
    reactionSolvent: solvent,
    temperatureC: options?.temperatureC ?? 25,
    waterPct: 0,
    vialVolume: 0,
    threshold: 0,
    dilutionFactor: 1,
    leftoverMl: 0,
    randomize: false,
    randomSeed: 0,
    rows,
    stocks: {},
    issues: [],
    blockingIssues: 0,
    warningCount: 0,
    reactions: rows.length,
    plates: Math.max(1, Math.ceil(rows.length / 54)),
    reagents,
  } as unknown as RunResult;

  return { state, run, codeByLine, skipped };
}
