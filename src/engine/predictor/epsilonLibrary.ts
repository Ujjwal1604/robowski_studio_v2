// Robowski Studio - Measured molar absorptivities, keyed by structure.
//
// Every epsilon in chromophores.ts is a class average: the value a typical quinoline has, not the
// value yours has. Wavelength is calculated from published rules and tested against literature;
// epsilon is a lookup with nothing behind it. So in A = eps * c * l the app knows c and l exactly
// and guesses the only remaining term, which is where the whole dilution error lives.
//
// This is where a real number goes instead. One measured (lambda, epsilon) point - off your own
// NanoDrop, a supplier CoA, or the paper the compound came from - replaces the guess for that
// compound everywhere: the plate forecast, the sample list, the heatmap, the CSV.
//
// Public databases do not solve this. Of a 76-compound bench shelf, PubChem had a published
// epsilon for four, and of those four one was plainly wrong (pyrrole quoted at 324 nm, which is
// not a band pyrrole has) and one was in E1% rather than molar units with nothing saying so. A
// value you entered knowingly beats a value scraped blindly, so nothing here is auto-populated.

/** One measured band: where it peaks and how strongly it absorbs. */
export interface MeasuredBand {
  lambdaNm: number;
  /** Molar absorptivity, M^-1 cm^-1. */
  epsilon: number;
}

export interface MeasuredEpsilonEntry {
  /** The structure this describes. Canonicalised on save where RDKit is available. */
  smiles: string;
  /** What you call it. Only ever shown in the editor; matching is on structure. */
  name: string;
  /**
   * Solvent the measurement was made in. Empty means "applies anywhere". A mismatch does not
   * discard the value - you entered it deliberately - but it does get a note on the profile.
   */
  solvent: string;
  bands: MeasuredBand[];
  /** Where the number came from: "NanoDrop 2026-12-30", "Sigma CoA lot #...", a DOI. */
  source: string;
  updatedAt: number;
  /**
   * Every spelling this entry answers to: the SMILES as typed, and its canonical form. Derived on
   * load rather than stored, so a library written before RDKit was available still gains the
   * canonical key the next time it is read.
   */
  aliases?: string[];
}

/**
 * How near a measured band has to be to a predicted one to be treated as the same band, in nm.
 *
 * Wide enough to cover the model's own accuracy - it is tested to within 12 nm - so entering the
 * real position of a band the model already has replaces it rather than doubling it. A measured
 * band further out than this is taken to be one the model missed entirely, and is added.
 */
export const BAND_MATCH_WINDOW_NM = 15;

/** Used when a measured band replaces nothing and so inherits no width. */
const DEFAULT_FWHM_NM = 32;

const STORAGE_KEY = 'rs.measuredEps1';

/** Entries by every key they can be found under: the SMILES as typed, and its canonical form. */
let index = new Map<string, MeasuredEpsilonEntry>();
/** Entries in their own right, so the editor can list them without de-duplicating aliases. */
let entries: MeasuredEpsilonEntry[] = [];

/**
 * Bumped on every change. predictMoleculeUvProfile caches a profile per molecule and solvent, so
 * without this an edit here would leave every already-computed profile showing the old guess.
 */
let revision = 0;

export function getEpsilonLibraryRevision(): number {
  return revision;
}

const keyOf = (smiles: string) => (smiles || '').trim();

/**
 * The structure as RDKit writes it, so that OCC and C-C-O, or a kekulised and an aromatic ring,
 * are one key. Falls back to the trimmed string when RDKit is not loaded, which only costs an
 * exact-text match.
 */
export function canonicalSmiles(rdkit: any, smiles: string): string {
  const clean = keyOf(smiles);
  if (!clean || !rdkit || typeof rdkit.get_mol !== 'function') return clean;
  let mol: any = null;
  try {
    mol = rdkit.get_mol(clean);
    if (!mol || (typeof mol.is_valid === 'function' && !mol.is_valid())) return clean;
    const out = mol.get_smiles();
    return typeof out === 'string' && out ? out : clean;
  } catch {
    return clean;
  } finally {
    try {
      mol?.delete?.();
    } catch {
      /* RDKit's WASM heap is already gone; nothing to free. */
    }
  }
}

function rebuildIndex(): void {
  const next = new Map<string, MeasuredEpsilonEntry>();
  for (const e of entries) {
    for (const alias of e.aliases ?? [e.smiles]) {
      const k = keyOf(alias);
      if (k) next.set(k, e);
    }
  }
  index = next;
  revision += 1;
}

/** Everything in the library, newest edit first. */
export function listMeasuredEpsilon(): MeasuredEpsilonEntry[] {
  return [...entries].sort((a, b) => b.updatedAt - a.updatedAt);
}

/** The entry for a structure, or null. Matches the SMILES as typed and its canonical form. */
export function findMeasuredEpsilon(smiles: string, rdkit?: any): MeasuredEpsilonEntry | null {
  const direct = index.get(keyOf(smiles));
  if (direct) return direct;
  if (rdkit) {
    const canon = canonicalSmiles(rdkit, smiles);
    if (canon) return index.get(canon) ?? null;
  }
  return null;
}

/** Replaces the whole library, for tests and for loading from storage. */
export function setMeasuredEpsilonEntries(next: MeasuredEpsilonEntry[], rdkit?: any): void {
  entries = next.map((e) => withAliases(sanitize(e), rdkit));
  rebuildIndex();
}

function withAliases(e: MeasuredEpsilonEntry, rdkit?: any): MeasuredEpsilonEntry {
  const aliases = new Set<string>();
  const raw = keyOf(e.smiles);
  if (raw) aliases.add(raw);
  if (rdkit) {
    const canon = canonicalSmiles(rdkit, raw);
    if (canon) aliases.add(canon);
  }
  return { ...e, aliases: [...aliases] };
}

/** Drops anything unusable rather than letting a bad row poison a prediction. */
function sanitize(e: MeasuredEpsilonEntry): MeasuredEpsilonEntry {
  const bands = (e.bands || [])
    .map((b) => ({ lambdaNm: Math.round(Number(b.lambdaNm)), epsilon: Math.round(Number(b.epsilon)) }))
    .filter((b) => Number.isFinite(b.lambdaNm) && Number.isFinite(b.epsilon))
    .filter((b) => b.lambdaNm >= 190 && b.lambdaNm <= 1100 && b.epsilon >= 0)
    .sort((a, b) => a.lambdaNm - b.lambdaNm);
  return {
    smiles: keyOf(e.smiles),
    name: (e.name || '').trim(),
    solvent: (e.solvent || '').trim(),
    source: (e.source || '').trim(),
    bands,
    updatedAt: Number(e.updatedAt) || Date.now(),
  };
}

/** Adds or replaces the entry for a structure. Returns the library as it now stands. */
export function upsertMeasuredEpsilon(
  entry: MeasuredEpsilonEntry,
  rdkit?: any
): MeasuredEpsilonEntry[] {
  const clean = withAliases(sanitize({ ...entry, updatedAt: Date.now() }), rdkit);
  if (!clean.smiles || !clean.bands.length) return listMeasuredEpsilon();
  const keys = new Set(clean.aliases ?? []);
  entries = entries.filter((e) => !(e.aliases ?? []).some((a) => keys.has(a)));
  entries.push(clean);
  rebuildIndex();
  return listMeasuredEpsilon();
}

/** Removes the entry matching a structure. */
export function removeMeasuredEpsilon(smiles: string, rdkit?: any): MeasuredEpsilonEntry[] {
  const hit = findMeasuredEpsilon(smiles, rdkit);
  if (!hit) return listMeasuredEpsilon();
  entries = entries.filter((e) => e !== hit);
  rebuildIndex();
  return listMeasuredEpsilon();
}

export function clearMeasuredEpsilon(): void {
  entries = [];
  rebuildIndex();
}

export function loadMeasuredEpsilonFromStorage(rdkit?: any): MeasuredEpsilonEntry[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    if (Array.isArray(parsed)) setMeasuredEpsilonEntries(parsed, rdkit);
  } catch {
    /* Nothing stored, or a half-written value. Start empty rather than throwing on boot. */
  }
  return listMeasuredEpsilon();
}

export function saveMeasuredEpsilonToStorage(): void {
  try {
    // aliases are derived, so they are rebuilt on load rather than stored.
    const plain = entries.map(({ aliases, ...rest }) => rest);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(plain));
  } catch {
    /* Private browsing, or the quota is full. The in-memory library still works this session. */
  }
}

/** A band as the predictor models it. Kept structural so this module need not import the engine. */
interface BandLike {
  lambdaMaxNm: number;
  epsilonMax: number;
  fwhmNm: number;
  transition: string;
  label: string;
}

export interface EpsilonOverrideResult<T extends BandLike> {
  bands: T[];
  /** One line per change, for the profile's notes, so an overridden number never looks predicted. */
  notes: string[];
  applied: boolean;
}

/**
 * Puts measured bands in place of predicted ones.
 *
 * A measured band within BAND_MATCH_WINDOW_NM of a predicted band is the same band seen properly,
 * so it replaces it and keeps its width and assignment. Further out it is a band the model missed,
 * and is added. Predicted bands the measurement says nothing about are left alone - entering the
 * strong band of a compound should not silently delete its weak n->pi* tail.
 *
 * Anthranilic acid is the case that shapes this: the model puts a 65-epsilon n->pi* at 325 nm where
 * the real intramolecular charge-transfer band is ~4,400 at 335. Replacing within the window fixes
 * that band and leaves the 243 nm pi->pi* untouched. Scaling the whole spectrum to match instead,
 * as the global epsilon scale does, would have multiplied it by 67 and ruined everything else.
 */
export function applyMeasuredEpsilon<T extends BandLike>(
  bands: T[],
  entry: MeasuredEpsilonEntry | null,
  options?: { solvent?: string }
): EpsilonOverrideResult<T> {
  if (!entry || !entry.bands.length) return { bands, notes: [], applied: false };

  const notes: string[] = [];
  const kept = [...bands];
  const out: T[] = [];

  for (const m of entry.bands) {
    let bestIdx = -1;
    let bestGap = Infinity;
    for (let i = 0; i < kept.length; i++) {
      const gap = Math.abs(kept[i].lambdaMaxNm - m.lambdaNm);
      if (gap <= BAND_MATCH_WINDOW_NM && gap < bestGap) {
        bestGap = gap;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      const old = kept[bestIdx];
      kept.splice(bestIdx, 1);
      out.push({
        ...old,
        lambdaMaxNm: m.lambdaNm,
        epsilonMax: m.epsilon,
        label: `${old.label} (measured)`,
      });
      notes.push(
        `Measured: ${m.lambdaNm} nm, ε ${m.epsilon.toLocaleString()} replaces the predicted ` +
          `${old.lambdaMaxNm} nm, ε ${Math.round(old.epsilonMax).toLocaleString()}.`
      );
    } else {
      out.push({
        lambdaMaxNm: m.lambdaNm,
        epsilonMax: m.epsilon,
        fwhmNm: DEFAULT_FWHM_NM,
        transition: 'pi-pi*',
        label: 'Measured band',
      } as unknown as T);
      notes.push(
        `Measured: ${m.lambdaNm} nm, ε ${m.epsilon.toLocaleString()} added; the model had no band there.`
      );
    }
  }

  const wantedSolvent = (options?.solvent || '').trim().toLowerCase();
  const entrySolvent = entry.solvent.trim().toLowerCase();
  if (entrySolvent && wantedSolvent && entrySolvent !== wantedSolvent) {
    notes.push(
      `Measured in ${entry.solvent}, predicted for ${options?.solvent}. Used as given; ` +
        `re-measure in ${options?.solvent} if the band shifts.`
    );
  }
  if (entry.source) notes.push(`Source: ${entry.source}`);

  return {
    bands: [...out, ...kept].sort((a, b) => a.lambdaMaxNm - b.lambdaMaxNm),
    notes,
    applied: true,
  };
}
