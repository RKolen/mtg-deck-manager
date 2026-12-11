import { describe, expect, it } from 'vitest';
import type { GenCard } from './deckGenerator';
import type { LandOption } from './landBase';
import {
  budgetPrecheck,
  buildRandomDeck,
  commanderChoices,
  type PoolLand,
  type RandomDeckOptions,
  type RandomDeckPools,
  type RandomDeckResult,
} from './randomDeck';
import { buildTemplate } from './deckTemplates';

let nextId = 0;
function card(title: string, overrides: Partial<GenCard> = {}): GenCard {
  nextId += 1;
  return {
    id: `id-${nextId}`,
    title,
    typeLine: 'Creature — Goblin',
    oracleText: '',
    cmc: 2,
    isManaProducer: false,
    power: '2',
    manaCost: '{1}{R}',
    colorIdentity: ['R'],
    available: 4,
    owned: 4,
    price: 0.5,
    ...overrides,
  };
}

/** Red and green cards of every role, four copies each. */
function spells(): GenCard[] {
  const out: GenCard[] = [];
  for (let i = 0; i < 12; i++) {
    const cmc = (i % 6) + 1;
    out.push(card(`Goblin ${i}`, { cmc, oracleText: i % 2 === 0 ? 'Haste' : '' }));
    out.push(card(`Bolt ${i}`, { typeLine: 'Instant', power: null, cmc: (i % 3) + 1, oracleText: 'Bolt deals 3 damage to any target.' }));
    out.push(card(`Elf ${i}`, { typeLine: 'Creature — Elf', colorIdentity: ['G'], manaCost: '{G}', cmc, power: '2' }));
    out.push(card(`Growth ${i}`, {
      typeLine: 'Sorcery', colorIdentity: ['G'], power: null, cmc: (i % 4) + 1,
      oracleText: 'Search your library for a basic land card, put it onto the battlefield tapped, then shuffle.',
    }));
    out.push(card(`Insight ${i}`, { typeLine: 'Sorcery', power: null, cmc: (i % 4) + 2, oracleText: 'Draw two cards.' }));
    out.push(card(`Seek ${i}`, { typeLine: 'Sorcery', power: null, cmc: 2, colorIdentity: ['G'], oracleText: 'Search your library for a creature card, reveal it, put it into your hand, then shuffle.' }));
    out.push(card(`Quake ${i}`, { typeLine: 'Sorcery', power: null, cmc: 4, oracleText: 'Quake deals 2 damage to each creature.' }));
    out.push(card(`Wurm ${i}`, { typeLine: 'Creature — Wurm', colorIdentity: ['G'], cmc: 6 + (i % 2), power: '6', price: 3 }));
  }
  out.push(card('Krenko, Goblin Lord', {
    typeLine: 'Legendary Creature — Goblin Warrior', cmc: 3, oracleText: 'Other Goblins you control get +1/+1.', available: 1, owned: 1,
  }));
  out.push(card('Gruul Boss', {
    typeLine: 'Legendary Creature — Ogre', cmc: 3, colorIdentity: ['R', 'G'], oracleText: 'Trample', available: 1, owned: 1, price: 2,
  }));
  out.push(card('Pricey Dragon', { typeLine: 'Creature — Dragon', cmc: 5, power: '5', price: 80 }));
  out.push(card('Black Lotus', {
    typeLine: 'Artifact', colorIdentity: [], power: null, cmc: 0, oracleText: '{T}, Sacrifice Black Lotus: Add three mana of any one color.',
    isManaProducer: true, maxCopies: 1, available: 4, owned: 4, price: 20,
  }));
  out.push(card('Blue Thing', { colorIdentity: ['U'], manaCost: '{U}' }));
  return out;
}

function land(title: string, identity: string[], oracleText: string, price: number, owned = 4): PoolLand {
  const option: LandOption = {
    land: { title, typeLine: 'Land', oracleText, producedMana: identity },
    cardId: `land-${title}`,
    available: owned,
    free: owned,
    owned,
    usedIn: [],
    price,
  };
  return { option, colorIdentity: identity };
}

function pools(): RandomDeckPools {
  return {
    spells: spells(),
    lands: [
      land('Taiga', ['R', 'G'], '({T}: Add {R} or {G}.)', 50),
      land('Rugged Highlands', ['R', 'G'], 'This land enters tapped.\n{T}: Add {R} or {G}.', 0.2),
      land('Mutavault', [], '{T}: Add {C}.\n{1}: This land becomes a 2/2 creature.', 6),
    ],
  };
}

function opts(overrides: Partial<RandomDeckOptions> = {}): RandomDeckOptions {
  return {
    formatId: 'modern',
    archetypeId: 'balanced',
    commanderTitle: null,
    petTitle: null,
    chaos: 0.3,
    landCount: null,
    seed: 11,
    maxCardPrice: null,
    maxDeckPrice: null,
    ...overrides,
  };
}

function build(o: Partial<RandomDeckOptions> = {}, p: RandomDeckPools = pools()): RandomDeckResult {
  const r = buildRandomDeck(opts(o), p);
  if ('error' in r) {
    throw new Error(r.error);
  }
  return r;
}

const copies = (r: RandomDeckResult): number =>
  r.deck.cards.reduce((s, c) => s + c.quantity, 0) + r.lands.picks.reduce((s, p) => s + p.quantity, 0);

const avgCmc = (r: RandomDeckResult): number => {
  const n = r.deck.cards.reduce((s, c) => s + c.quantity, 0);
  return r.deck.cards.reduce((s, c) => s + c.card.cmc * c.quantity, 0) / n;
};

describe('buildRandomDeck: 60-card formats', () => {
  it('builds 60 cards with playsets, around a pet card, inside its colours', () => {
    const r = build({ petTitle: 'Goblin 3' });
    expect(r.deck.commander).toBeNull();
    expect(copies(r)).toBe(60);
    expect(r.keyCard.title).toBe('Goblin 3');
    const pet = r.deck.cards.find(c => c.card.title === 'Goblin 3');
    expect(pet?.reason).toBe('pet');
    expect(pet?.quantity).toBe(4);
    for (const c of r.deck.cards) {
      expect(c.quantity).toBeLessThanOrEqual(4);
      expect(c.card.colorIdentity.every(col => r.identity.includes(col as never))).toBe(true);
    }
    expect(r.deck.cards.some(c => c.quantity > 1 && c.reason !== 'pet')).toBe(true);
  });

  it('builds around a random key card without a pet card, reproducibly', () => {
    const a = build();
    const b = build();
    expect(a.keyCard.title).toBe(b.keyCard.title);
    expect(a.deck.cards.map(c => `${c.quantity} ${c.card.title}`)).toEqual(b.deck.cards.map(c => `${c.quantity} ${c.card.title}`));
    expect(a.hasPet).toBe(false);
    expect(a.deck.cards.find(c => c.card.title === a.keyCard.title)?.reason).toBe('pet');
  });

  it('plays a restricted card only once', () => {
    for (let seed = 1; seed <= 8; seed++) {
      const r = build({ formatId: 'vintage', seed });
      const lotus = r.deck.cards.find(c => c.card.title === 'Black Lotus');
      expect(lotus?.quantity ?? 0).toBeLessThanOrEqual(1);
    }
    expect(build({ formatId: 'vintage', petTitle: 'Black Lotus' }).deck.cards.find(c => c.card.title === 'Black Lotus')?.quantity)
      .toBe(1);
  });

  it('keeps a pet land in the land base', () => {
    const r = build({ petTitle: 'Mutavault' });
    expect(r.hasPet).toBe(true);
    expect(r.lands.picks.find(p => p.option.land.title === 'Mutavault')?.quantity).toBe(4);
    expect(copies(r)).toBe(60);
  });
});

describe('buildRandomDeck: deck types', () => {
  it('gives aggro a lower curve and fewer lands than control', () => {
    let aggro = 0;
    let control = 0;
    for (let seed = 1; seed <= 5; seed++) {
      aggro += avgCmc(build({ archetypeId: 'aggro', petTitle: 'Goblin 0', seed }));
      control += avgCmc(build({ archetypeId: 'control', petTitle: 'Goblin 0', seed }));
    }
    expect(aggro).toBeLessThan(control);
    expect(buildTemplate('modern', 'aggro').defaultLands).toBeLessThan(buildTemplate('modern', 'control').defaultLands);
  });

  it('gives combo decks tutors', () => {
    const r = build({ archetypeId: 'combo', petTitle: 'Elf 2' });
    expect(r.deck.roleCounts.tutor).toBeGreaterThan(0);
  });
});

describe('buildRandomDeck: commander formats', () => {
  it('only offers commanders whose colours include the pet card', () => {
    const template = buildTemplate('commander', 'balanced');
    const all = spells().map(c => ({ ...c, available: 1 }));
    const withPet = commanderChoices({ ...template, minPool: 10 }, all, { colorIdentity: ['G'] });
    expect(withPet.map(c => c.commander.title)).toEqual(['Gruul Boss']);
  });

  it('puts the pet card in a commander deck', () => {
    const p = pools();
    p.spells = p.spells.map(c => ({ ...c, available: 1 }));
    const r = buildRandomDeck(opts({ formatId: 'tlr', petTitle: 'Elf 1' }), p);
    if ('error' in r) {
      throw new Error(r.error);
    }
    expect(r.deck.commander?.title).toBe('Gruul Boss');
    expect(r.deck.cards.find(c => c.card.title === 'Elf 1')?.reason).toBe('pet');
    expect(r.deck.cards.every(c => c.card.cmc <= 3)).toBe(true);
  });

  it('explains when the pet card does not fit the chosen commander', () => {
    const p = pools();
    p.spells = p.spells.map(c => ({ ...c, available: 1 }));
    const r = buildRandomDeck(opts({ formatId: 'tlr', commanderTitle: 'Krenko, Goblin Lord', petTitle: 'Elf 1' }), p);
    expect('error' in r).toBe(true);
  });
});

describe('buildRandomDeck: budget', () => {
  it('leaves out cards above the card limit, except the pet card', () => {
    const r = build({ maxCardPrice: 1, petTitle: 'Pricey Dragon' });
    for (const c of r.deck.cards) {
      if (c.reason !== 'pet') {
        expect(c.card.price ?? 0).toBeLessThanOrEqual(1);
      }
    }
    expect(r.deck.cards.find(c => c.card.title === 'Pricey Dragon')?.quantity).toBeGreaterThan(0);
    expect(r.lands.picks.some(p => p.option.land.title === 'Taiga')).toBe(false);
  });

  it('keeps the deck under the deck limit, swapping out expensive lands', () => {
    const r = build({ maxDeckPrice: 30, petTitle: 'Goblin 1' });
    expect(r.totalCost).toBeLessThanOrEqual(30);
    expect(r.lands.picks.some(p => p.option.land.title === 'Taiga')).toBe(false);
    expect(r.warnings.filter(w => w.includes('budget'))).toEqual([]);
  });

  it('warns when the deck limit cannot be met', () => {
    const r = build({ maxDeckPrice: 2, petTitle: 'Goblin 1' });
    expect(r.warnings.some(w => w.includes('budget'))).toBe(true);
  });
});

describe('budgetPrecheck', () => {
  const money = (v: number): string => `EUR ${v.toFixed(2)}`;

  it('is quiet without a budget', () => {
    expect(budgetPrecheck(opts(), pools(), money)).toEqual([]);
  });

  it('warns when the card limit is above the deck limit', () => {
    const w = budgetPrecheck(opts({ maxCardPrice: 100, maxDeckPrice: 60 }), pools(), money);
    expect(w.some(x => x.includes('card limit (EUR 100.00) is above the deck limit (EUR 60.00)'))).toBe(true);
  });

  it('warns about a pet card above the limits', () => {
    const w = budgetPrecheck(opts({ petTitle: 'Pricey Dragon', maxCardPrice: 10, maxDeckPrice: 100 }), pools(), money);
    expect(w.some(x => x.includes('Pricey Dragon costs EUR 80.00, above the card limit'))).toBe(true);
    expect(w.some(x => x.includes('alone cost EUR 320.00'))).toBe(true);
  });

  it('warns when even the cheapest cards do not fit', () => {
    const w = budgetPrecheck(opts({ petTitle: 'Goblin 1', maxDeckPrice: 5 }), pools(), money);
    expect(w.some(x => x.startsWith('Even the'))).toBe(true);
  });
});
