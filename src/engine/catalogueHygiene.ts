/**
 * Tidying a catalogue that two importers and a sync have been adding to.
 *
 * The same substance can end up in the list more than once with different ids: the catalogue
 * importer matches on name and makes short ids, the run-library importer makes `lib_...` ids, and
 * the lab PC sync keeps whatever it has. Matching on name alone would be too eager - two bottles
 * really can share a name - so a pair only counts as the same substance when it is the same
 * structure, or the same CAS, or the same name AND the same molar mass.
 */

export interface CatalogueEntryLike {
  id: string;
  name: string;
  smiles?: string;
  cas?: string;
  iupac?: string;
  density?: number;
  molarMass?: number;
}

const norm = (s: any): string => String(s ?? '').trim().toLowerCase();

/** A SMILES is only a safe key when it parses as one; a blank is not a match with another blank. */
const keysFor = (x: CatalogueEntryLike): string[] => {
  const out: string[] = [];
  if (norm(x.smiles)) out.push(`smiles:${norm(x.smiles)}`);
  if (norm(x.cas)) out.push(`cas:${norm(x.cas)}`);
  if (norm(x.name) && Number(x.molarMass) > 0) {
    // Molar mass to 2 decimals: the same substance looked up twice can differ in the third.
    out.push(`name:${norm(x.name)}@${Number(x.molarMass).toFixed(2)}`);
  }
  return out;
};

/**
 * How much a row is worth keeping. A filled-in entry should survive over a stub of the same
 * substance, whichever came first.
 */
export function entryRichness(x: CatalogueEntryLike): number {
  let n = 0;
  if (norm(x.smiles)) n++;
  if (norm(x.cas)) n++;
  if (norm(x.iupac)) n++;
  if (Number(x.density) > 0) n++;
  if (Number(x.molarMass) > 0) n++;
  return n;
}

export interface DuplicateGroup {
  /** The row to keep: the one carrying the most, and on a tie the one listed first. */
  keep: CatalogueEntryLike;
  /** The rest of the group, safe to remove. */
  drop: CatalogueEntryLike[];
}

/**
 * Groups the catalogue into sets that are the same substance. Only groups with something to drop
 * are returned, so an empty result means there is nothing to tidy.
 */
export function findDuplicates(items: CatalogueEntryLike[]): DuplicateGroup[] {
  // Union-find over the keys, so A-matches-B by CAS and B-matches-C by structure puts all three
  // together without needing every pair to share one key.
  const parent = new Map<string, string>();
  const find = (a: string): string => {
    let r = a;
    while (parent.get(r) !== r) r = parent.get(r) || r;
    let cur = a;
    while (parent.get(cur) !== r) {
      const next = parent.get(cur) || r;
      parent.set(cur, r);
      cur = next;
    }
    return r;
  };
  const union = (a: string, b: string) => {
    parent.set(find(a), find(b));
  };

  for (const x of items) {
    if (!parent.has(x.id)) parent.set(x.id, x.id);
  }
  const seenKey = new Map<string, string>();
  for (const x of items) {
    for (const k of keysFor(x)) {
      const owner = seenKey.get(k);
      if (owner) union(x.id, owner);
      else seenKey.set(k, x.id);
    }
  }

  const groups = new Map<string, CatalogueEntryLike[]>();
  for (const x of items) {
    const root = find(x.id);
    const g = groups.get(root) || [];
    g.push(x);
    groups.set(root, g);
  }

  const out: DuplicateGroup[] = [];
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    let keep = g[0];
    for (const x of g.slice(1)) {
      if (entryRichness(x) > entryRichness(keep)) keep = x;
    }
    out.push({ keep, drop: g.filter((x) => x.id !== keep.id) });
  }
  return out;
}

/** Just the ids worth removing, for ticking them in the table. */
export function duplicateIdsToDrop(items: CatalogueEntryLike[]): string[] {
  return findDuplicates(items).flatMap((g) => g.drop.map((x) => x.id));
}
