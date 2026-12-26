import { describe, it, expect, beforeEach } from 'vitest';
import {
  DEFAULT_LIBRARY,
  LIB_TOMBSTONE_TTL_MS,
  loadLibTombstones,
  loadSavedLib,
  mergeLibraries,
  pruneLibTombstones,
  saveLibTombstones,
  saveSavedLib,
} from '../src/context/storage';
import type { LibraryReagent } from '../src/types';

const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  (globalThis as any).localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
});

const KEY = 'rs.lib';
const reagent = (id: string, name: string, updated?: number): LibraryReagent => ({
  id,
  name,
  molarMass: 100,
  ...(updated != null ? { updated } : {}),
});

describe('an emptied catalogue stays empty', () => {
  it('does not hand back the demo reagents after you delete them all', () => {
    saveSavedLib([]);
    expect(loadSavedLib()).toEqual([]);
  });

  it('still offers the demo reagents to a browser that has never used the app', () => {
    expect(loadSavedLib()).toEqual(DEFAULT_LIBRARY);
  });

  it('gives back exactly what was saved', () => {
    const mine = [reagent('a', 'vanillin'), reagent('b', 'cinnamaldehyde')];
    saveSavedLib(mine);
    expect(loadSavedLib()).toEqual(mine);
  });

  it('falls back when the saved value is damaged or not a list', () => {
    store.set(KEY, '{not json');
    expect(loadSavedLib()).toEqual(DEFAULT_LIBRARY);
    store.set(KEY, '{"a":1}');
    expect(loadSavedLib()).toEqual(DEFAULT_LIBRARY);
  });
});

describe('merging this browser with the lab PC', () => {
  it('keeps the edit made here over an older copy on the lab PC', () => {
    const { merged, toPush } = mergeLibraries(
      [reagent('a', 'old name', 100)],
      [reagent('a', 'corrected name', 200)]
    );
    expect(merged).toHaveLength(1);
    expect(merged[0].name).toBe('corrected name');
    expect(toPush.map((x) => x.id)).toEqual(['a']);
  });

  it('takes the lab PC copy when that one is newer', () => {
    const { merged, toPush } = mergeLibraries(
      [reagent('a', 'newer on the lab PC', 300)],
      [reagent('a', 'older here', 200)]
    );
    expect(merged[0].name).toBe('newer on the lab PC');
    expect(toPush).toHaveLength(0);
  });

  it('beats a copy saved before timestamps existed, which is the whole bug', () => {
    // The lab PC's copy has no `updated`; anything edited here since does.
    const { merged } = mergeLibraries([reagent('a', 'stale')], [reagent('a', 'mine', 1)]);
    expect(merged[0].name).toBe('mine');
  });

  it('keeps what only one side has', () => {
    const { merged, toPush } = mergeLibraries(
      [reagent('r', 'only on the lab PC', 1)],
      [reagent('l', 'only here', 1)]
    );
    expect(merged.map((x) => x.id).sort()).toEqual(['l', 'r']);
    expect(toPush.map((x) => x.id)).toEqual(['l']);
  });

  it('ignores entries with no id rather than losing the rest', () => {
    const { merged } = mergeLibraries(
      [{ name: 'nameless', molarMass: 1 } as any, reagent('r', 'fine', 1)],
      [reagent('l', 'also fine', 1)]
    );
    expect(merged.map((x) => x.id).sort()).toEqual(['l', 'r']);
  });

  it('copes with either side being empty', () => {
    expect(mergeLibraries([], [reagent('l', 'mine', 1)]).merged).toHaveLength(1);
    expect(mergeLibraries([reagent('r', 'theirs', 1)], []).merged).toHaveLength(1);
    expect(mergeLibraries([], []).merged).toEqual([]);
  });
});

describe('a reagent deleted while the lab PC was unreachable', () => {
  it('stays deleted, and the lab PC is told to drop it', () => {
    const { merged, toDelete } = mergeLibraries(
      [reagent('a', 'still on the lab PC', 100), reagent('b', 'keep me', 100)],
      [reagent('b', 'keep me', 100)],
      { a: 200 }
    );
    expect(merged.map((x) => x.id)).toEqual(['b']);
    expect(toDelete).toEqual(['a']);
  });

  it('comes back if somebody changed it on the lab PC after the deletion', () => {
    // Deleted here at 200, but edited there at 300: the later work wins.
    const { merged, toDelete } = mergeLibraries([reagent('a', 'edited later', 300)], [], { a: 200 });
    expect(merged.map((x) => x.id)).toEqual(['a']);
    expect(toDelete).toEqual([]);
  });

  it('ignores a record of a deletion for something that is here again', () => {
    const { merged, toDelete } = mergeLibraries(
      [reagent('a', 'theirs', 100)],
      [reagent('a', 'put back', 400)],
      { a: 200 }
    );
    expect(merged[0].name).toBe('put back');
    expect(toDelete).toEqual([]);
  });

  it('says nothing about a reagent the lab PC has not got either', () => {
    const { merged, toDelete } = mergeLibraries([], [], { gone: 200 });
    expect(merged).toEqual([]);
    expect(toDelete).toEqual([]);
  });

  it('behaves as before when there are no deletions to honour', () => {
    const { merged, toDelete } = mergeLibraries([reagent('a', 'theirs', 100)], []);
    expect(merged).toHaveLength(1);
    expect(toDelete).toEqual([]);
  });
});

describe('records of deletions do not pile up', () => {
  it('forgets one older than the retention window', () => {
    const now = Date.now();
    const kept = pruneLibTombstones(
      { old: now - LIB_TOMBSTONE_TTL_MS - 1, recent: now - 1000 },
      now
    );
    expect(Object.keys(kept)).toEqual(['recent']);
  });

  it('round-trips through storage', () => {
    saveLibTombstones({ a: 123 });
    expect(loadLibTombstones()).toEqual({ a: 123 });
  });

  it('gives an empty set when the saved value is damaged', () => {
    store.set('rs.libDeleted1', '[1,2,3]');
    expect(loadLibTombstones()).toEqual({});
    store.set('rs.libDeleted1', 'not json');
    expect(loadLibTombstones()).toEqual({});
  });

  it('drops entries whose time is not a number', () => {
    store.set('rs.libDeleted1', JSON.stringify({ a: 'yesterday', b: 5 }));
    expect(loadLibTombstones()).toEqual({ b: 5 });
  });
});

describe('what happens to a catalogue that predates the timestamps', () => {
  // Nothing in either library has an `updated`, which is every reagent saved before that field
  // existed. This is the case the first fix missed.
  it('keeps this browser\'s copy when neither side has a timestamp', () => {
    const { merged, toPush } = mergeLibraries(
      [reagent('a', 'the lab PC version')],
      [reagent('a', 'what I see on screen')]
    );
    expect(merged[0].name).toBe('what I see on screen');
    expect(toPush.map((x) => x.id)).toEqual(['a']);
  });

  it('still gives way to a lab PC copy that is genuinely newer', () => {
    const { merged, toPush } = mergeLibraries(
      [reagent('a', 'edited on the lab PC', 500)],
      [reagent('a', 'older here', 100)]
    );
    expect(merged[0].name).toBe('edited on the lab PC');
    expect(toPush).toEqual([]);
  });

  it('does not reshuffle the catalogue', () => {
    const { merged } = mergeLibraries(
      [reagent('c', 'c'), reagent('b', 'b'), reagent('a', 'a'), reagent('d', 'only theirs')],
      [reagent('a', 'a'), reagent('b', 'b'), reagent('c', 'c')]
    );
    // My order, then anything only they have.
    expect(merged.map((x) => x.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('keeps the order even when the lab PC wins a row', () => {
    const { merged } = mergeLibraries(
      [reagent('b', 'theirs is newer', 900)],
      [reagent('a', 'a', 1), reagent('b', 'mine is older', 1), reagent('c', 'c', 1)]
    );
    expect(merged.map((x) => x.id)).toEqual(['a', 'b', 'c']);
    expect(merged[1].name).toBe('theirs is newer');
  });
});
