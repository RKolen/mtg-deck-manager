import { describe, expect, it } from 'vitest';
import type { CardCombo, ComboPiece } from '../services/drupalApi';
import { byPopularity, filterAlmost, parseNotes } from './DeckPlaystyle';
import { pieceSource, piecesNotInDeck } from './CardCombosPanel';

function piece(name: string, inDeck: boolean, owned = 0, inMaybe = false): ComboPiece {
  return { name, zones: ['B'], mustBeCommander: false, imageUri: null, owned, inDeck, inMaybe };
}

function combo(id: string, pieces: ComboPiece[], popularity: number | null = null): CardCombo {
  return {
    id,
    url: '',
    pieces,
    requires: [],
    requirements: [],
    results: [],
    prerequisites: '',
    steps: '',
    manaNeeded: '',
    identity: '',
    popularity,
    commanderLegal: true,
  };
}

describe('parseNotes', () => {
  it('splits at ALL-CAPS labels and keeps following lines with the section', () => {
    const notes = 'Fast deck.\nPLAN: Ramp into Bruce.\nAttack with Hulk.\n\nENGINE: Enrage.\nWINCONS & BACKUP: Combat.';
    expect(parseNotes(notes)).toEqual([
      { heading: null, body: 'Fast deck.' },
      { heading: 'PLAN', body: 'Ramp into Bruce.\nAttack with Hulk.' },
      { heading: 'ENGINE', body: 'Enrage.' },
      { heading: 'WINCONS & BACKUP', body: 'Combat.' },
    ]);
  });

  it('does not treat mixed-case labels or times as headings', () => {
    expect(parseNotes('Note: keep 7.\nAt 10:30 attack.')).toEqual([
      { heading: null, body: 'Note: keep 7.\nAt 10:30 attack.' },
    ]);
  });

  it('returns nothing for empty notes', () => {
    expect(parseNotes('')).toEqual([]);
  });
});

describe('filterAlmost', () => {
  const owned = combo('owned', [piece('A', true), piece('B', false, 1)]);
  const maybe = combo('maybe', [piece('A', true), piece('C', false, 0, true)]);
  const neither = combo('neither', [piece('A', true), piece('D', false)]);
  // Every named piece is in the deck; only a described piece is missing.
  const described = {
    ...combo('described', [piece('A', true), piece('E', true)]),
    requirements: [{ name: 'Artifact castable for {0}', scryfallQuery: 't:artifact mv=0', deckMatches: [] }],
  };
  const all = [owned, maybe, neither, described];

  it('keeps everything for all', () => {
    expect(filterAlmost(all, 'all')).toHaveLength(4);
  });

  it('keeps combos whose missing card is owned', () => {
    expect(filterAlmost(all, 'owned').map(c => c.id)).toEqual(['owned']);
  });

  it('keeps combos whose missing card is on the maybeboard', () => {
    expect(filterAlmost(all, 'maybe').map(c => c.id)).toEqual(['maybe']);
  });

  it('keeps combos that only miss a described piece', () => {
    expect(filterAlmost(all, 'fits').map(c => c.id)).toEqual(['described']);
  });
});

describe('byPopularity', () => {
  it('sorts most popular first and unknown last', () => {
    const sorted = byPopularity([combo('a', [], 5), combo('b', [], null), combo('c', [], 50)]);
    expect(sorted.map(c => c.id)).toEqual(['c', 'a', 'b']);
  });
});

describe('deck pieces', () => {
  it('lists pieces not in the deck and where to get them', () => {
    const c = combo('x', [piece('A', true), piece('B', false, 2), piece('C', false, 1, true)]);
    expect(piecesNotInDeck(c).map(p => p.name)).toEqual(['B', 'C']);
    expect(pieceSource(piece('B', false, 2))).toBe('owned 2');
    expect(pieceSource(piece('C', false, 1, true))).toBe('on maybeboard, owned');
    expect(pieceSource(piece('D', false))).toBe('not owned');
  });
});
