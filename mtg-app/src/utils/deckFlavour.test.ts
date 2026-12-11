import { describe, expect, it } from 'vitest';
import { buildFlavourRequest, fallbackFlavour, mergeFlavour, weakCandidateNames } from './deckFlavour';
import type { GenCard, GeneratedCard, GeneratedDeck } from './deckGenerator';
import type { FlavourContext } from './deckFlavour';

function card(title: string, cmc = 2): GenCard {
  return {
    id: title,
    title,
    typeLine: 'Creature — Elf',
    oracleText: '',
    cmc,
    isManaProducer: false,
    manaCost: '{G}',
    colorIdentity: ['G'],
    available: 1,
  };
}

function pick(title: string, reason: GeneratedCard['reason'], fit: number, cmc = 2): GeneratedCard {
  return { card: card(title, cmc), roles: [], fit, reason, quantity: 1 };
}

const DECK: GeneratedDeck = {
  commander: { ...card("Atraxa, Praetors' Voice", 4), oracleText: 'Proliferate.' },
  cards: [
    pick('Cultivate', 'ramp', 0.1),
    pick('Harmonize', 'draw', 0),
    pick('Hardened Scales', 'synergy', 0.9),
    pick('Grizzly Bears', 'synergy', 0, 2),
    pick('Craw Wurm', 'synergy', 0, 6),
    pick('Llanowar Elves', 'synergy', 0.2, 1),
    pick('Ghalta, Primal Hunger', 'threat', 0.05, 12),
    pick('Walking Ballista', 'synergy', 0.8, 0),
    pick('Elvish Mystic', 'synergy', 0.3, 1),
  ],
  roleCounts: { ramp: 1, draw: 1, tutor: 0, removal: 0, wipe: 0, threat: 1, finisher: 0 },
  curve: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 },
  spellCost: 0,
  warnings: [],
};
const CTX: FlavourContext = {
  keyCard: DECK.commander!,
  isCommander: true,
  format: 'Commander',
  deckType: 'Any (balanced)',
};
const NAMES = DECK.cards.map(c => c.card.title);

describe('buildFlavourRequest', () => {
  it('sends the commander, themes and every card with a readable reason', () => {
    const req = buildFlavourRequest(DECK, ['+1/+1 counters'], CTX);
    expect(req.commander.name).toBe("Atraxa, Praetors' Voice");
    expect(req.themes).toEqual(['+1/+1 counters']);
    expect(req.cards).toHaveLength(DECK.cards.length);
    expect(req.cards[0]).toEqual({ name: 'Cultivate', cmc: 2, type: 'Creature — Elf', reason: 'Ramp', quantity: 1 });
    expect(req.keyRole).toBe('commander');
    expect(req.format).toBe('Commander');
    expect(req.cards[2]!.reason).toBe('synergy');
  });

  it('shortlists only synergy and threat picks, with their rules text', () => {
    const req = buildFlavourRequest(DECK, [], CTX);
    const names = weakCandidateNames(req);
    expect(names).not.toContain('Cultivate');
    expect(names).not.toContain('Harmonize');
    expect(names).toContain('Ghalta, Primal Hunger');
    expect(names).toHaveLength(7);
    expect(req.cards.find(c => c.name === 'Craw Wurm')!.oracle).toBe('');
    expect(req.cards.find(c => c.name === 'Cultivate')!.oracle).toBeUndefined();
  });
});

describe('fallbackFlavour', () => {
  it('names the deck after the commander and its top theme', () => {
    expect(fallbackFlavour(DECK, ['+1/+1 counters'], CTX).name).toBe('Atraxa +1/+1 counters');
    expect(fallbackFlavour(DECK, [], CTX).name).toBe('Atraxa Goodstuff');
  });

  it('only flags synergy/threat picks, lowest fit first, expensive first on ties', () => {
    const f = fallbackFlavour(DECK, [], CTX);
    expect(f.source).toBe('rules');
    expect(f.weakest.map(w => w.name)).toEqual([
      'Craw Wurm',
      'Grizzly Bears',
      'Ghalta, Primal Hunger',
      'Llanowar Elves',
      'Elvish Mystic',
    ]);
  });

  it('mentions role counts in the game plan', () => {
    expect(fallbackFlavour(DECK, [], CTX).gamePlan).toContain('1 ramp and 1 draw');
  });
});

describe('mergeFlavour', () => {
  const fallback = fallbackFlavour(DECK, ['+1/+1 counters'], CTX);

  it('returns the fallback when there is no AI answer', () => {
    expect(mergeFlavour(null, fallback, NAMES)).toBe(fallback);
    expect(mergeFlavour({}, fallback, NAMES)).toBe(fallback);
  });

  it('drops cards that are not in the deck and fixes name casing', () => {
    const merged = mergeFlavour({
      name: '"Counter Culture"',
      gamePlan: 'Grow   things.\nProliferate.',
      weakest: [
        { name: 'grizzly bears', why: 'Vanilla.' },
        { name: 'Black Lotus', why: 'Made up.' },
        'Craw Wurm',
        { name: 'Grizzly Bears', why: 'Duplicate.' },
        42,
      ],
    }, fallback, NAMES);
    expect(merged.source).toBe('ai');
    expect(merged.name).toBe('Counter Culture');
    expect(merged.gamePlan).toBe('Grow things. Proliferate.');
    expect(merged.weakest).toEqual([
      { name: 'Grizzly Bears', why: 'Vanilla.' },
      { name: 'Craw Wurm', why: '' },
    ]);
  });

  it('keeps fallback fields the AI got wrong', () => {
    const merged = mergeFlavour({ name: 'Grow', gamePlan: 7, weakest: ['Nope'] }, fallback, NAMES);
    expect(merged.name).toBe('Grow');
    expect(merged.gamePlan).toBe(fallback.gamePlan);
    expect(merged.weakest).toBe(fallback.weakest);
  });

  it('rejects weakest picks outside the allowed list', () => {
    const merged = mergeFlavour({ weakest: ['Cultivate', 'Craw Wurm'] }, fallback, ['Craw Wurm']);
    expect(merged.weakest.map(w => w.name)).toEqual(['Craw Wurm']);
  });

  it('drops text that drifted out of English', () => {
    const merged = mergeFlavour({
      name: 'Meren Rebirth',
      gamePlan: '复活低费生物并积累经验',
      weakest: [{ name: 'Craw Wurm', why: '费用较高' }],
    }, fallback, NAMES);
    expect(merged.name).toBe('Meren Rebirth');
    expect(merged.gamePlan).toBe(fallback.gamePlan);
    expect(merged.weakest).toEqual([{ name: 'Craw Wurm', why: '' }]);
  });

  it('caps the name length', () => {
    const merged = mergeFlavour({ name: 'x'.repeat(200) }, fallback, NAMES);
    expect(merged.name.length).toBeLessThanOrEqual(60);
  });
});
