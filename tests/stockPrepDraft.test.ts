import { describe, it, expect, beforeEach } from 'vitest';
import { loadStockPrepDraft, saveStockPrepDraft } from '../src/context/storage';

// The tests run in node, where there is no localStorage, so stand one up.
const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  (globalThis as any).localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
});

const KEY = 'rs.draftStockPrep1';

describe('the stock prep worksheet survives a refresh', () => {
  it('comes back exactly as it was saved', () => {
    const draft = {
      settings: { targetConcentrationMm: 25, targetVolumeUl: 800, solvent: 'DMSO' },
      bottles: [{ plateId: 3, containerId: 0, fillMl: 40 }],
      vialPlate: 1,
      selectedIds: ['l1', 'l5'],
      masses: { l1: '6.808', l5: '12.6' },
      assumedIds: ['l1'],
    };
    saveStockPrepDraft(draft);
    expect(loadStockPrepDraft()).toEqual(draft);
  });

  it('keeps a half-typed reading, since that is what a refresh interrupts', () => {
    saveStockPrepDraft({ masses: { l1: '6.' } });
    expect(loadStockPrepDraft()!.masses).toEqual({ l1: '6.' });
  });

  it('is empty before anything has been done', () => {
    expect(loadStockPrepDraft()).toBeNull();
  });
});

describe('a draft written by an older version', () => {
  it('leaves the missing parts undefined, so the view falls back on its defaults', () => {
    store.set(KEY, JSON.stringify({ vialPlate: 2 }));
    const d = loadStockPrepDraft()!;
    expect(d.vialPlate).toBe(2);
    expect(d.settings).toBeUndefined();
    expect(d.bottles).toBeUndefined();
    expect(d.masses).toBeUndefined();
  });

  it('drops a vial plate that is not a number rather than passing NaN to the deck', () => {
    store.set(KEY, JSON.stringify({ vialPlate: 'plate three' }));
    expect(loadStockPrepDraft()!.vialPlate).toBeUndefined();
  });

  it('drops ids that are not strings', () => {
    store.set(KEY, JSON.stringify({ selectedIds: ['l1', 7, null, 'l2'], assumedIds: [{}, 'l1'] }));
    const d = loadStockPrepDraft()!;
    expect(d.selectedIds).toEqual(['l1', 'l2']);
    expect(d.assumedIds).toEqual(['l1']);
  });

  it('refuses a bottle list that is not a list', () => {
    store.set(KEY, JSON.stringify({ bottles: 'two forty mL bottles' }));
    expect(loadStockPrepDraft()!.bottles).toBeUndefined();
  });
});

describe('when the saved draft is damaged', () => {
  it('gives nothing back instead of throwing', () => {
    store.set(KEY, '{not json');
    expect(loadStockPrepDraft()).toBeNull();
  });

  it('ignores a value that is not an object', () => {
    store.set(KEY, '"a string"');
    expect(loadStockPrepDraft()).toBeNull();
    store.set(KEY, 'null');
    expect(loadStockPrepDraft()).toBeNull();
  });

  it('does not throw when storage itself refuses to save', () => {
    (globalThis as any).localStorage.setItem = () => {
      throw new Error('quota exceeded');
    };
    expect(() => saveStockPrepDraft({ vialPlate: 0 })).not.toThrow();
  });
});
