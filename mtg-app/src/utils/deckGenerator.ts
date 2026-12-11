/**
 * Random deck generator.
 *
 * Builds a deck from owned cards with code, not AI: a template sets role
 * quotas, a mana curve and copies per card, a FitScorer says how well each
 * card suits the commander or key card, and weighted random picks fill the
 * quotas. A seeded random number generator makes every result reproducible.
 */

import { ALL_COLORS, type MtgColor } from './deckAnalysis';
import { cardRoles, type CardRole, type RoleCard } from './cardRoles';
import { curveBucket, playsetSize, roleQuota, type CurveBucket, type DeckTemplate } from './deckTemplates';

/** A card the generator may use. */
export interface GenCard extends RoleCard {
  id: string;
  manaCost: string;
  colorIdentity: string[];
  /** Copies the generator may use. */
  available: number;
  /** Copies owned, ignoring other decks (a pet card may use these). */
  owned?: number;
  /** Format copy limit for this card (1 when restricted), if lower than the template's. */
  maxCopies?: number;
  /** Colours of mana it can produce (rocks and dorks). */
  producedMana?: string[];
  /** Other decks this card is played in. */
  playedIn?: number;
  /** Price of one copy in the chosen currency, or null when unknown. */
  price?: number | null;
}

/** Optional price limits; null means no limit. */
export interface Budget {
  /** Most one copy of a card may cost. */
  perCard: number | null;
  /** Most the non-land cards may cost in total (commander included). */
  spells: number | null;
}

export interface GeneratorInput {
  template: DeckTemplate;
  /** The commander, in commander formats. */
  commander: GenCard | null;
  /** A card that must be in the deck, or null. */
  pet?: GenCard | null;
  /** Copies of the pet card to play (1 in singleton formats). */
  petCopies?: number;
  /** Colour identity the deck may use. */
  identity: string[];
  /** Non-land cards to choose from (the commander may be among them). */
  pool: GenCard[];
  /** Fit scores (0-1) keyed by title; missing titles count as 0. */
  fit: Map<string, number>;
  /** Number of non-land cards to pick (copies, the commander not included). */
  spellCount: number;
  /** 0 = always the best fitting cards, 1 = close to uniform random. */
  chaos: number;
  seed: number;
  budget?: Budget | null;
}

export interface GeneratedCard {
  card: GenCard;
  roles: CardRole[];
  fit: number;
  /** Why it was picked: the pet card, a role quota, or the curve/synergy fill. */
  reason: CardRole | 'synergy' | 'pet';
  quantity: number;
}

export interface GeneratedDeck {
  commander: GenCard | null;
  cards: GeneratedCard[];
  /** Copies per role. */
  roleCounts: Record<CardRole, number>;
  curve: Record<CurveBucket, number>;
  /** Total price of the non-land cards and the commander. */
  spellCost: number;
  /** Problems worth showing, e.g. too few cards for a quota. */
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Random numbers
// ---------------------------------------------------------------------------

/** Mulberry32: small, fast, seedable. Returns floats in [0, 1). */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A fresh seed for a new random deck. */
export function newSeed(): number {
  return Math.floor(Math.random() * 2 ** 31);
}

/** Picks one item with probability proportional to its weight. */
export function weightedPick<T>(items: T[], weight: (item: T) => number, rand: () => number): T | null {
  let total = 0;
  const weights = items.map(item => {
    const w = Math.max(0, weight(item));
    total += w;
    return w;
  });
  if (total <= 0) {
    return null;
  }
  let r = rand() * total;
  for (let i = 0; i < items.length; i++) {
    r -= weights[i]!;
    if (r < 0) {
      return items[i]!;
    }
  }
  return items[items.length - 1] ?? null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** True when every colour of the card's identity is in the allowed colours. */
export function fitsIdentity(cardIdentity: string[], allowed: string[]): boolean {
  return cardIdentity.every(c => allowed.includes(c));
}

/** True when the card is within the per-card price limit (unknown prices pass). */
export function withinCardBudget(card: { price?: number | null }, budget: Budget | null | undefined): boolean {
  return budget?.perCard == null || card.price == null || card.price <= budget.perCard;
}

/**
 * Commanders the generator can build around: legal commanders with enough
 * playable cards in their colours.
 */
export function eligibleCommanders(
  candidates: GenCard[],
  pool: GenCard[],
  minPool: number,
): { commander: GenCard; poolSize: number }[] {
  return candidates
    .filter(c => c.available > 0)
    .map(commander => ({
      commander,
      poolSize: pool.filter(p => p.title !== commander.title && fitsIdentity(p.colorIdentity, commander.colorIdentity))
        .length,
    }))
    .filter(e => e.poolSize >= minPool);
}

/**
 * Weight for a card's fit. Chaos 0 strongly prefers the best fits; chaos 1
 * makes every card about equally likely.
 */
function fitWeight(fit: number, chaos: number): number {
  // Chaos 0.3: a full-fit card is about 25x as likely as an unrelated one;
  // chaos 1: about 1.9x.
  const c = Math.max(0, Math.min(1, chaos));
  const temperature = 0.05 + 1.5 * c * c;
  return Math.exp(fit / temperature);
}

/** Fit bonus for cards already played in other decks: a sign they are good. */
const PLAYED_BONUS = 0.2;

function emptyRoles(): Record<CardRole, number> {
  return { ramp: 0, draw: 0, tutor: 0, removal: 0, wipe: 0, threat: 0, finisher: 0 };
}

function emptyCurve(): Record<CurveBucket, number> {
  return { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 };
}

// ---------------------------------------------------------------------------
// Generator
// ---------------------------------------------------------------------------

/** Generates a deck. Pure apart from the seeded random numbers. */
export function generateDeck(input: GeneratorInput): GeneratedDeck {
  const { template, commander, fit, chaos } = input;
  const arch = template.archetype;
  const rand = seededRandom(input.seed);
  const budget = input.budget ?? null;
  const pet = input.pet ?? null;
  const warnings: string[] = [];

  const candidates = input.pool
    .filter(c => c.title !== commander?.title && c.title !== pet?.title)
    .filter(c => c.available > 0)
    .filter(c => fitsIdentity(c.colorIdentity, input.identity))
    .filter(c => template.maxManaValue == null || c.cmc <= template.maxManaValue)
    .filter(c => withinCardBudget(c, budget))
    .map(card => {
      const roles = cardRoles(card);
      const base = (fit.get(card.title) ?? 0) * arch.synergyWeight + ((card.playedIn ?? 0) > 0 ? PLAYED_BONUS : 0);
      return { card, roles, fit: Math.max(0, Math.min(1, base + arch.prefer(card, roles))) };
    });

  const quotas = new Map<CardRole, { min: number; max: number }>();
  for (const role of Object.keys(template.roles) as CardRole[]) {
    const q = roleQuota(template, role, input.spellCount);
    if (q != null) {
      quotas.set(role, q);
    }
  }

  const chosen = new Map<string, GeneratedCard>();
  const roleCounts = emptyRoles();
  const curve = emptyCurve();
  let picked = 0;
  let spent = (commander?.price ?? 0);

  // Cheapest card price, used to keep enough budget for the remaining slots.
  const floorPrice = candidates.reduce((m, c) => Math.min(m, c.card.price ?? 0), Infinity);
  const reserveFor = (slots: number): number => (Number.isFinite(floorPrice) ? floorPrice * Math.max(0, slots) : 0);

  const copyLimit = (card: GenCard): number =>
    Math.min(card.available, template.maxCopies, card.maxCopies ?? Infinity);

  const canTakeOne = (c: (typeof candidates)[number]): boolean => {
    if ((chosen.get(c.card.title)?.quantity ?? 0) >= copyLimit(c.card) || picked >= input.spellCount) {
      return false;
    }
    if (budget?.spells != null
      && spent + (c.card.price ?? 0) + reserveFor(input.spellCount - picked - 1) > budget.spells) {
      return false;
    }
    // Do not overshoot a role's maximum (a fifth board wipe).
    return c.roles.every(r => {
      const quota = quotas.get(r);
      return quota == null || roleCounts[r] < quota.max;
    });
  };

  const addCopy = (card: GenCard, roles: CardRole[], cardFit: number, reason: GeneratedCard['reason']): void => {
    const entry = chosen.get(card.title);
    if (entry != null) {
      entry.quantity += 1;
    }
    else {
      chosen.set(card.title, { card, roles, fit: cardFit, reason, quantity: 1 });
    }
    for (const r of roles) {
      roleCounts[r] += 1;
    }
    curve[curveBucket(card.cmc)] += 1;
    spent += card.price ?? 0;
    picked += 1;
  };

  /** Takes a playset (or one copy in singleton) of a picked card. */
  const take = (c: (typeof candidates)[number], reason: CardRole | 'synergy'): void => {
    const want = playsetSize(template, c.card.cmc);
    addCopy(c.card, c.roles, c.fit, reason);
    for (let i = 1; i < want && canTakeOne(c); i++) {
      addCopy(c.card, c.roles, c.fit, reason);
    }
  };

  // 0. The pet card always goes in, whatever its price or role counts.
  if (pet != null) {
    const roles = cardRoles(pet);
    const copies = Math.max(1, Math.min(input.petCopies ?? 1, template.maxCopies, pet.maxCopies ?? Infinity));
    for (let i = 0; i < copies && picked < input.spellCount; i++) {
      addCopy(pet, roles, 1, 'pet');
    }
  }

  /** Prefers mana values the curve still needs. */
  const curveFactor = (cmc: number): number => {
    const bucket = curveBucket(cmc);
    const wanted = template.curve[bucket] * input.spellCount;
    if (wanted <= 0) {
      return 0.2;
    }
    const filled = curve[bucket] / wanted;
    return Math.max(0.15, Math.min(2, 1.5 - filled));
  };

  const weight = (c: (typeof candidates)[number]): number => fitWeight(c.fit, chaos) * curveFactor(c.card.cmc);

  // 1. Role quotas, scarcest roles first so they get first pick.
  const quotaRoles = [...quotas.keys()]
    .sort((a, b) =>
      candidates.filter(c => c.roles.includes(a)).length - candidates.filter(c => c.roles.includes(b)).length);
  for (const role of quotaRoles) {
    const quota = quotas.get(role)!;
    while (roleCounts[role] < quota.min && picked < input.spellCount) {
      const pick = weightedPick(candidates.filter(c => c.roles.includes(role) && canTakeOne(c)), weight, rand);
      if (pick == null) {
        warnings.push(`Only ${roleCounts[role]} ${role} cards available (wanted ${quota.min}).`);
        break;
      }
      take(pick, role);
    }
  }

  // 2. Fill the rest by fit and curve.
  while (picked < input.spellCount) {
    const pick = weightedPick(candidates.filter(canTakeOne), weight, rand);
    if (pick == null) {
      warnings.push(budget?.spells != null
        ? `Ran out of cards within the budget: ${picked} of ${input.spellCount} non-land cards picked.`
        : `Ran out of cards: ${picked} of ${input.spellCount} non-land cards picked.`);
      break;
    }
    take(pick, 'synergy');
  }

  const order: Record<string, number> = {
    pet: -1, ramp: 0, draw: 1, tutor: 2, removal: 3, wipe: 4, finisher: 5, threat: 6, synergy: 7,
  };
  const cards = [...chosen.values()].sort((a, b) => (order[a.reason] ?? 9) - (order[b.reason] ?? 9)
    || a.card.cmc - b.card.cmc || a.card.title.localeCompare(b.card.title));

  return { commander, cards, roleCounts, curve, spellCost: spent, warnings };
}

/** Copies in a generated deck's non-land part. */
export function spellCopies(deck: GeneratedDeck): number {
  return deck.cards.reduce((s, c) => s + c.quantity, 0);
}

/** Colours of an identity in WUBRG order. */
export function identityColors(identity: string[]): MtgColor[] {
  return ALL_COLORS.filter(c => identity.includes(c));
}
