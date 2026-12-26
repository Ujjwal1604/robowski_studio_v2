import { describe, it, expect } from 'vitest';
import {
  duplicateIdsToDrop,
  entryRichness,
  findDuplicates,
  type CatalogueEntryLike,
} from '../src/engine/catalogueHygiene';

const e = (x: Partial<CatalogueEntryLike> & { id: string }): CatalogueEntryLike => ({
  name: 'thing',
  ...x,
});

describe('the same substance arriving twice', () => {
  it('spots a pair that share a structure, whatever they are called', () => {
    const dup = findDuplicates([
      e({ id: 'a', name: 'p-toluic acid', smiles: 'Cc1ccc(cc1)C(O)=O' }),
      e({ id: 'lib_x', name: '4-methylbenzoic acid', smiles: 'Cc1ccc(cc1)C(O)=O' }),
    ]);
    expect(dup).toHaveLength(1);
    expect(dup[0].drop).toHaveLength(1);
  });

  it('spots a pair that share a CAS', () => {
    expect(
      duplicateIdsToDrop([
        e({ id: 'a', name: 'vanillin', cas: '121-33-5' }),
        e({ id: 'b', name: 'Vanillin (Sigma)', cas: '121-33-5' }),
      ])
    ).toEqual(['b']);
  });

  it('needs a molar mass as well as a name, since a name alone proves nothing', () => {
    // Two bottles labelled the same with different molar masses are different substances.
    expect(
      duplicateIdsToDrop([
        e({ id: 'a', name: 'amine', molarMass: 211.26 }),
        e({ id: 'b', name: 'amine', molarMass: 150.2 }),
      ])
    ).toEqual([]);
    expect(
      duplicateIdsToDrop([
        e({ id: 'a', name: 'amine', molarMass: 211.26 }),
        e({ id: 'b', name: 'amine', molarMass: 211.26 }),
      ])
    ).toEqual(['b']);
  });

  it('does not join two rows that merely both have nothing filled in', () => {
    expect(
      duplicateIdsToDrop([
        e({ id: 'a', name: 'one' }),
        e({ id: 'b', name: 'two' }),
        e({ id: 'c', name: 'three' }),
      ])
    ).toEqual([]);
  });

  it('joins a chain: a matches b by CAS, b matches c by structure', () => {
    const dup = findDuplicates([
      e({ id: 'a', cas: '121-33-5' }),
      e({ id: 'b', cas: '121-33-5', smiles: 'CCO' }),
      e({ id: 'c', smiles: 'CCO' }),
    ]);
    expect(dup).toHaveLength(1);
    expect(dup[0].drop).toHaveLength(2);
  });
});

describe('which copy survives', () => {
  it('keeps the one with the most filled in, not the one listed first', () => {
    const dup = findDuplicates([
      e({ id: 'stub', name: 'vanillin', cas: '121-33-5' }),
      e({ id: 'full', name: 'vanillin', cas: '121-33-5', smiles: 'COc1cc(C=O)ccc1O', density: 1.06, molarMass: 152.15 }),
    ]);
    expect(dup[0].keep.id).toBe('full');
    expect(dup[0].drop.map((x) => x.id)).toEqual(['stub']);
  });

  it('keeps the first when they carry the same amount', () => {
    const dup = findDuplicates([
      e({ id: 'first', cas: '121-33-5' }),
      e({ id: 'second', cas: '121-33-5' }),
    ]);
    expect(dup[0].keep.id).toBe('first');
  });

  it('counts what a row carries', () => {
    expect(entryRichness(e({ id: 'a' }))).toBe(0);
    expect(entryRichness(e({ id: 'a', smiles: 'CCO', molarMass: 46 }))).toBe(2);
    // Density 0 means unknown everywhere in this app, so it does not count.
    expect(entryRichness(e({ id: 'a', density: 0 }))).toBe(0);
  });
});

describe('a catalogue with nothing wrong with it', () => {
  it('reports no groups', () => {
    expect(
      findDuplicates([
        e({ id: 'a', name: 'vanillin', cas: '121-33-5' }),
        e({ id: 'b', name: 'iodine', cas: '7553-56-2' }),
      ])
    ).toEqual([]);
  });

  it('copes with an empty catalogue', () => {
    expect(findDuplicates([])).toEqual([]);
    expect(duplicateIdsToDrop([])).toEqual([]);
  });

  it('never drops every copy of a substance', () => {
    const items = [
      e({ id: 'a', cas: '1-1-1' }),
      e({ id: 'b', cas: '1-1-1' }),
      e({ id: 'c', cas: '1-1-1' }),
    ];
    const dropped = duplicateIdsToDrop(items);
    expect(dropped).toHaveLength(2);
    expect(dropped).not.toContain('a');
  });
});
