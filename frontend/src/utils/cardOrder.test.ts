import { describe, it, expect } from 'vitest';
import { applyCardOrder, moveCardId, loadCardOrder, saveCardOrder, CARD_ORDER_STORAGE_KEY } from './cardOrder';

const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  };
}

describe('applyCardOrder', () => {
  it('keeps the default order when nothing is saved', () => {
    expect(applyCardOrder(items, []).map((i) => i.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('puts saved ids first, in saved order, and appends new items in their current order', () => {
    expect(applyCardOrder(items, ['c', 'a']).map((i) => i.id)).toEqual(['c', 'a', 'b', 'd']);
  });

  it('ignores saved ids that no longer exist', () => {
    expect(applyCardOrder(items, ['zz', 'b']).map((i) => i.id)).toEqual(['b', 'a', 'c', 'd']);
  });
});

describe('moveCardId', () => {
  it('moves an item to the position of the target', () => {
    expect(moveCardId(['a', 'b', 'c'], 'c', 'a')).toEqual(['c', 'a', 'b']);
    expect(moveCardId(['a', 'b', 'c'], 'a', 'c')).toEqual(['b', 'c', 'a']);
  });

  it('returns the same order for unknown ids or a drop onto itself', () => {
    const ids = ['a', 'b'];
    expect(moveCardId(ids, 'x', 'a')).toBe(ids);
    expect(moveCardId(ids, 'a', 'a')).toBe(ids);
  });
});

describe('persistence', () => {
  it('round-trips the saved order through storage', () => {
    const storage = memoryStorage();
    saveCardOrder(['b', 'a'], storage);
    expect(loadCardOrder(storage)).toEqual(['b', 'a']);
  });

  it('falls back to an empty order for corrupt or missing data', () => {
    expect(loadCardOrder(memoryStorage({ [CARD_ORDER_STORAGE_KEY]: '{not json' }))).toEqual([]);
    expect(loadCardOrder(memoryStorage({ [CARD_ORDER_STORAGE_KEY]: '{"a":1}' }))).toEqual([]);
    expect(loadCardOrder(undefined)).toEqual([]);
  });

  it('does not throw when storage refuses writes', () => {
    const storage = { setItem: () => { throw new Error('quota'); } };
    expect(() => saveCardOrder(['a'], storage)).not.toThrow();
  });
});
