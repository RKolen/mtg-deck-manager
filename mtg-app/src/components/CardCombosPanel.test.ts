import { describe, expect, it } from 'vitest';
import type { CardCombo } from '../services/drupalApi';
import { filterCombos, missingPieces, zoneText } from './CardCombosPanel';

function combo(id: string, owned: number[]): CardCombo {
  return {
    id,
    url: `https://commanderspellbook.com/combo/${id}`,
    pieces: owned.map((n, i) => ({
      name: `Card ${i}`,
      zones: ['B'],
      mustBeCommander: false,
      imageUri: null,
      owned: n,
    })),
    requires: [],
    results: ['Infinite mana'],
    prerequisites: '',
    steps: '',
    manaNeeded: '',
    identity: 'G',
    popularity: null,
    commanderLegal: true,
  };
}

describe('missingPieces', () => {
  it('counts named pieces with no owned copy', () => {
    expect(missingPieces(combo('a', [1, 0, 0]))).toBe(2);
    expect(missingPieces(combo('b', [4, 1]))).toBe(0);
  });
});

describe('filterCombos', () => {
  const combos = [combo('all', [1, 2]), combo('one', [1, 0]), combo('two', [0, 0])];

  it('keeps every combo in order for all', () => {
    expect(filterCombos(combos, 'all').map(c => c.id)).toEqual(['all', 'one', 'two']);
  });

  it('keeps combos you own every piece of', () => {
    expect(filterCombos(combos, 'owned').map(c => c.id)).toEqual(['all']);
  });

  it('keeps combos missing exactly one piece', () => {
    expect(filterCombos(combos, 'missingOne').map(c => c.id)).toEqual(['one']);
  });
});

describe('zoneText', () => {
  it('names zones and keeps unknown codes', () => {
    expect(zoneText(['H', 'G'])).toBe('hand or graveyard');
    expect(zoneText(['Q'])).toBe('Q');
  });
});
