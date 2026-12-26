/**
 * Cross-checking a substrate against more than one public source.
 *
 * Two different jobs live here, and they are worth very different things:
 *
 *   Molar mass. The molar mass used for weighing comes from the SMILES, computed by RDKit, and is
 *   exact for that structure. What it cannot tell you is whether the structure is the substance in
 *   the bottle. Comparing it against the molar mass PubChem files under the same name or CAS catches
 *   the mistakes that ruin an experiment: a free base drawn where you have the hydrochloride, an
 *   anhydrous structure for a hydrate, the wrong compound pasted in. Those are whole percent errors
 *   or worse.
 *
 *   Density. Only used to subtract the room the solid itself takes up, which moves the final
 *   concentration by well under one percent. A disagreement between sources is worth showing, but it
 *   is never the thing that spoils a stock. The code says so where it reports one.
 *
 * Nothing here overwrites a value the user typed, and nothing here is treated as verified.
 */

/** Below this the two numbers are the same number, written to different precision. */
export const DENSITY_AGREEMENT_PCT = 3;
/**
 * Molar masses are quoted to 2 decimals at most, so anything under this is rounding. Above it, the
 * structure and the name are not the same substance.
 */
export const MOLAR_MASS_AGREEMENT_PCT = 0.5;

export type FactSource = 'pubchem' | 'wikidata' | 'structure' | 'user';

export interface SourcedValue {
  source: FactSource;
  value: number;
  /** Free text for the record: which item, which unit, how many statements agreed. */
  note?: string;
}

export interface Reconciled {
  /** The value to use: the first source that had one, in the order given. */
  value?: number;
  /** Every source that returned something, in the order given. */
  used: SourcedValue[];
  /** Set when the sources disagree by more than the tolerance. */
  conflict?: string;
}

const pct = (a: number, b: number): number => {
  const mid = (Math.abs(a) + Math.abs(b)) / 2;
  return mid > 0 ? (Math.abs(a - b) / mid) * 100 : 0;
};

const sourceName: Record<FactSource, string> = {
  pubchem: 'PubChem',
  wikidata: 'Wikidata',
  structure: 'the structure',
  user: 'your own entry',
};

/**
 * Picks a value from several sources and says whether they disagree. The first source given wins
 * when they do: the caller puts them in the order it trusts them.
 */
export function reconcile(values: SourcedValue[], tolerancePct: number, what: string): Reconciled {
  const used = values.filter((v) => Number.isFinite(v.value) && v.value > 0);
  if (!used.length) return { used: [] };
  const out: Reconciled = { value: used[0].value, used };

  let worst = 0;
  let worstPair: [SourcedValue, SourcedValue] | null = null;
  for (let i = 0; i < used.length; i++) {
    for (let j = i + 1; j < used.length; j++) {
      const d = pct(used[i].value, used[j].value);
      if (d > worst) {
        worst = d;
        worstPair = [used[i], used[j]];
      }
    }
  }
  if (worst > tolerancePct && worstPair) {
    const [a, b] = worstPair;
    out.conflict =
      `${what}: ${sourceName[a.source]} says ${trim(a.value)}, ${sourceName[b.source]} says ` +
      `${trim(b.value)} (${worst.toFixed(1)}% apart). Using ${trim(used[0].value)} from ` +
      `${sourceName[used[0].source]}.`;
  }
  return out;
}

const trim = (x: number): string => String(parseFloat(x.toPrecision(6)));

/**
 * What a density disagreement actually costs, in percent of the final concentration. The solvent is
 * cut by mass/density, so the two densities give two slightly different volumes; everything else
 * cancels. Returned positive.
 */
export function densityConflictCostPct(
  concentrationMm: number,
  molarMassGMol: number,
  rhoA: number,
  rhoB: number
): number {
  if (!(concentrationMm > 0) || !(molarMassGMol > 0) || !(rhoA > 0) || !(rhoB > 0)) return 0;
  // c*M/1e4 is the percent of the vial filled by the solid at density 1; divide by each density.
  const k = (concentrationMm * molarMassGMol) / 1e4;
  return Math.abs(k / rhoA - k / rhoB);
}

/** Compares the molar mass of the drawn structure against the one filed under the name or CAS. */
export function molarMassCheck(
  fromStructure: number | undefined,
  fromDatabase: number | undefined,
  label: string
): string | undefined {
  if (!(Number(fromStructure) > 0) || !(Number(fromDatabase) > 0)) return undefined;
  const d = pct(Number(fromStructure), Number(fromDatabase));
  if (d <= MOLAR_MASS_AGREEMENT_PCT) return undefined;
  const diff = Number(fromDatabase) - Number(fromStructure);
  return (
    `${label}: the SMILES gives ${trim(Number(fromStructure))} g/mol but PubChem files ` +
    `${trim(Number(fromDatabase))} g/mol under this name (${d.toFixed(1)}% apart` +
    `${hint(diff)}). Check you have the right form before weighing anything.`
  );
}

/** A nudge towards the usual causes, from the size and sign of the gap. */
function hint(diff: number): string {
  const a = Math.abs(diff);
  if (diff > 0 && a > 17 && a < 19) return ', about one water';
  if (diff > 0 && a > 35 && a < 37) return ', about one HCl';
  if (diff > 0 && a > 21 && a < 23) return ', about sodium for hydrogen';
  return '';
}

// --- Wikidata ------------------------------------------------------------------------------

/**
 * Unit ids Wikidata files densities in, and what to multiply by to reach g/mL. Both were read off
 * live statements: salicylaldehyde and benzoic acid carry Q13147228, iodine carries Q844211.
 */
const DENSITY_UNITS: Record<string, number> = {
  Q13147228: 1, // gram per cubic centimetre
  Q844211: 0.001, // kilogram per cubic metre
};

/**
 * Turns a Wikidata quantity into g/mL. The unit is a Q-id in the value's unit URI; when it is one
 * we do not know, the magnitude decides, because a solid at 4841 can only be kg/m3.
 */
export function wikidataDensityToGPerMl(amount: number, unitUri?: string): number | undefined {
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  const q = (unitUri || '').split('/').pop() || '';
  const factor = DENSITY_UNITS[q];
  if (factor === 0.001 || (factor === undefined && amount > 100)) return amount / 1000;
  if (factor === 1 || factor === undefined) return amount;
  return amount * factor;
}

/** One number from however many density statements an item carries. */
export function combineStatements(values: number[]): { value?: number; spreadPct: number } {
  const xs = values.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (!xs.length) return { spreadPct: 0 };
  const mid = Math.floor(xs.length / 2);
  const median = xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
  return { value: median, spreadPct: xs.length > 1 ? pct(xs[0], xs[xs.length - 1]) : 0 };
}

export interface WikidataHit {
  /** The key this row was matched on, so the caller can put it back on the right substrate. */
  key: string;
  label?: string;
  densityGPerMl?: number;
  /** How far apart that item's own density statements were. */
  spreadPct?: number;
}

/**
 * Builds one SPARQL query for a whole batch. Matching on InChI is exact: it is the structure the
 * user will weigh, not a name that several substances share. CAS is the fallback, which also picks
 * up the element items - Wikidata files iodine's density on "iodine" and not on "diiodine", so an
 * InChI match alone finds the right item with nothing on it.
 */
export function buildWikidataQuery(inchis: string[], cas: string[]): string {
  const esc = (s: string) => s.replace(/["\\]/g, '\\$&');
  const parts: string[] = [];
  if (inchis.length) {
    parts.push(
      `{ VALUES ?key { ${inchis.map((s) => `"${esc(s)}"`).join(' ')} } ?c wdt:P234 ?key . }`
    );
  }
  if (cas.length) {
    parts.push(`{ VALUES ?key { ${cas.map((s) => `"${esc(s)}"`).join(' ')} } ?c wdt:P231 ?key . }`);
  }
  if (!parts.length) return '';
  return (
    'SELECT ?key ?cLabel ?dens ?unit WHERE { ' +
    parts.join(' UNION ') +
    ' OPTIONAL { ?c p:P2054/psv:P2054 [ wikibase:quantityAmount ?dens ; wikibase:quantityUnit ?unit ] } ' +
    'SERVICE wikibase:label { bd:serviceParam wikibase:language "en" } }'
  );
}

/** Folds a SPARQL result into one hit per key. */
export function parseWikidataResult(json: any): WikidataHit[] {
  const rows: any[] = json?.results?.bindings || [];
  const byKey = new Map<string, { label?: string; densities: number[] }>();
  for (const r of rows) {
    const key = r?.key?.value;
    if (!key) continue;
    const entry = byKey.get(key) || { label: undefined, densities: [] };
    if (!entry.label && r?.cLabel?.value) entry.label = r.cLabel.value;
    const amount = parseFloat(r?.dens?.value);
    const d = wikidataDensityToGPerMl(amount, r?.unit?.value);
    if (d !== undefined) entry.densities.push(d);
    byKey.set(key, entry);
  }
  return [...byKey.entries()].map(([key, e]) => {
    const { value, spreadPct } = combineStatements(e.densities);
    return { key, label: e.label, densityGPerMl: value, spreadPct };
  });
}

export const WIKIDATA_SPARQL = 'https://query.wikidata.org/sparql';

/** Runs the query. Kept apart from the parsing above so the parsing can be tested without a network. */
export async function fetchWikidataFacts(
  inchis: string[],
  cas: string[],
  signal?: AbortSignal
): Promise<WikidataHit[]> {
  const q = buildWikidataQuery(inchis, cas);
  if (!q) return [];
  const url = `${WIKIDATA_SPARQL}?format=json&query=${encodeURIComponent(q)}`;
  const res = await fetch(url, { headers: { Accept: 'application/sparql-results+json' }, signal });
  if (!res.ok) throw new Error(`Wikidata returned ${res.status}`);
  return parseWikidataResult(await res.json());
}
