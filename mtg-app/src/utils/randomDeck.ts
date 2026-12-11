/**
 * Builds a random deck from the user's options: format, deck type, an
 * optional commander, an optional pet card and an optional budget.
 *
 * Pure apart from the seeded random numbers, so the page only renders.
 *
 * - Commander formats: the commander is the chosen one or a random owned
 *   one; with a pet card, only commanders whose colours include it.
 * - 60-card formats: the deck is built around a key card: the pet card, or
 *   a random build-around card. Its colours (plus maybe one more) are the
 *   deck's colours.
 * - Budget: a per-card limit filters the pool; a deck limit is shared by
 *   the spells and the lands (expensive lands are swapped out until it fits).
 */

import { cardRoles } from './cardRoles';
import { isLegalCommanderCard, type MtgColor } from './deckAnalysis';
import {
  eligibleCommanders,
  fitsIdentity,
  generateDeck,
  identityColors,
  seededRandom,
  spellCopies,
  weightedPick,
  withinCardBudget,
  type Budget,
  type GenCard,
  type GeneratedDeck,
} from './deckGenerator';
import { buildTemplate, type DeckTemplate } from './deckTemplates';
import { RuleBasedFitScorer, seedThemes } from './fitScore';
import { planLandBase, type LandBasePlan, type LandOption } from './landBase';

export interface RandomDeckOptions {
  formatId: string;
  archetypeId: string;
  /** Commander title, or null for a random one (commander formats only). */
  commanderTitle: string | null;
  /** Card that must be in the deck, or null. */
  petTitle: string | null;
  chaos: number;
  /** Land count, or null for the template's default. */
  landCount: number | null;
  seed: number;
  /** Most one copy may cost, or null. */
  maxCardPrice: number | null;
  /** Most the whole deck may cost (commander and lands included), or null. */
  maxDeckPrice: number | null;
}

/** A land from the pool with its colour identity (for commander decks). */
export interface PoolLand {
  option: LandOption;
  colorIdentity: string[];
}

export interface RandomDeckPools {
  spells: GenCard[];
  lands: PoolLand[];
}

export interface RandomDeckResult {
  template: DeckTemplate;
  deck: GeneratedDeck;
  lands: LandBasePlan;
  /** The card the deck is built around: commander, pet card or random key card. */
  keyCard: GenCard;
  /** True when the deck has a pet card (spell or land). */
  hasPet: boolean;
  identity: MtgColor[];
  themes: string[];
  seed: number;
  landCost: number;
  /** Spells, commander and lands. */
  totalCost: number;
  warnings: string[];
}

/** Share of a deck budget kept back for lands while picking spells. */
const LAND_BUDGET_SHARE = 0.15;

const scorer = new RuleBasedFitScorer();

/** Commanders that fit the options, with how many cards they could use. */
export function commanderChoices(
  template: DeckTemplate,
  spells: GenCard[],
  pet: { colorIdentity: string[] } | null,
): { commander: GenCard; poolSize: number }[] {
  if (template.seed !== 'commander') {
    return [];
  }
  const candidates = spells.filter(c => isLegalCommanderCard(c.typeLine, c.cmc, c.oracleText, template.format))
    .filter(c => pet == null || fitsIdentity(pet.colorIdentity, c.colorIdentity));
  // Only cards the format allows count towards "enough cards" (Tiny Leaders).
  const playable = template.maxManaValue == null ? spells : spells.filter(c => c.cmc <= template.maxManaValue!);
  return eligibleCommanders(candidates, playable, template.minPool)
    .sort((a, b) => a.commander.title.localeCompare(b.commander.title));
}

/** Copies of the pet card to play: one in singleton, else up to a playset owned. */
export function petCopies(template: DeckTemplate, pet: GenCard): number {
  if (template.maxCopies <= 1) {
    return 1;
  }
  const owned = Math.max(1, pet.owned ?? pet.available);
  return Math.max(1, Math.min(template.maxCopies, pet.maxCopies ?? Infinity, owned));
}

/**
 * A random build-around card for a 60-card deck: one with a theme the rest
 * of the pool can support, favoured by the deck type.
 */
export function pickKeyCard(template: DeckTemplate, spells: GenCard[], budget: Budget, rand: () => number): GenCard | null {
  const usable = spells.filter(c => c.available > 0 && withinCardBudget(c, budget)
    && (template.maxManaValue == null || c.cmc <= template.maxManaValue));
  const weight = (c: GenCard): number => {
    const themes = seedThemes(c).length;
    return themes > 0 ? themes * (1 + template.archetype.prefer(c, cardRoles(c))) : 0;
  };
  return weightedPick(usable, weight, rand) ?? weightedPick(usable, () => 1, rand);
}

/**
 * Colours for a 60-card deck: the key card's colours, plus one more for a
 * mono-coloured key card half of the time, or one or two for a colourless
 * one. Extra colours are picked by how many pool cards they add.
 */
export function chooseColors(key: { colorIdentity: string[] }, spells: GenCard[], rand: () => number): string[] {
  const colors = [...key.colorIdentity];
  let extra = 0;
  if (colors.length === 0) {
    extra = rand() < 0.5 ? 1 : 2;
  }
  else if (colors.length === 1) {
    extra = rand() < 0.5 ? 1 : 0;
  }
  for (let i = 0; i < extra; i++) {
    const options = (['W', 'U', 'B', 'R', 'G'] as const).filter(c => !colors.includes(c));
    const pick = weightedPick(
      [...options],
      c => spells.filter(s => s.available > 0 && s.colorIdentity.includes(c)
        && fitsIdentity(s.colorIdentity, [...colors, c])).length,
      rand,
    );
    if (pick != null) {
      colors.push(pick);
    }
  }
  return colors;
}

/** What one copy of a land costs for the budget (basics are free). */
function landUnitPrice(option: LandOption): number {
  return /\bbasic\b/i.test(option.land.typeLine) ? 0 : (option.price ?? 0);
}

function landPlanCost(plan: LandBasePlan): number {
  return plan.picks.reduce((s, p) => s + p.quantity * landUnitPrice(p.option), 0);
}

/** Builds the deck, or explains why it cannot. */
export function buildRandomDeck(
  opts: RandomDeckOptions,
  pools: RandomDeckPools,
  money: (value: number) => string = v => v.toFixed(2),
): RandomDeckResult | { error: string } {
  const template = buildTemplate(opts.formatId, opts.archetypeId);
  const rand = seededRandom(opts.seed ^ 0x5bd1e995);
  const budget: Budget = { perCard: opts.maxCardPrice, spells: null };
  const warnings: string[] = [];

  const petSpell = opts.petTitle != null ? pools.spells.find(c => c.title === opts.petTitle) ?? null : null;
  const petLand = opts.petTitle != null && petSpell == null
    ? pools.lands.find(l => l.option.land.title === opts.petTitle) ?? null
    : null;
  if (opts.petTitle != null && petSpell == null && petLand == null) {
    return { error: `${opts.petTitle} is not in your collection or not legal in ${template.format}.` };
  }
  const petIdentity = petSpell?.colorIdentity ?? petLand?.colorIdentity ?? null;

  // 1. Commander or key card, and the deck's colours.
  let commander: GenCard | null = null;
  let keyCard: GenCard;
  let identity: string[];
  if (template.seed === 'commander') {
    const choices = commanderChoices(template, pools.spells, petIdentity != null ? { colorIdentity: petIdentity } : null);
    const picked = opts.commanderTitle != null
      ? choices.find(c => c.commander.title === opts.commanderTitle)
        ?? (() => {
          const own = pools.spells.find(c => c.title === opts.commanderTitle);
          return own != null ? { commander: own, poolSize: 0 } : null;
        })()
      : weightedPick(choices.filter(c => withinCardBudget(c.commander, budget)), () => 1, rand)
        ?? weightedPick(choices, () => 1, rand);
    if (picked == null) {
      return {
        error: petIdentity != null
          ? `No commander you own covers the pet card's colours with enough cards. Try including cards used in other decks.`
          : 'No commander has enough cards in its colours. Try including cards used in other decks.',
      };
    }
    commander = picked.commander;
    keyCard = commander;
    identity = commander.colorIdentity;
    if (petIdentity != null && !fitsIdentity(petIdentity, identity)) {
      return { error: `${opts.petTitle} is outside ${commander.title}'s colour identity.` };
    }
  }
  else {
    // A coloured pet land asks for a key card in its colours.
    const keyPool = petLand != null && petLand.colorIdentity.length > 0
      ? pools.spells.filter(c => fitsIdentity(c.colorIdentity, petLand.colorIdentity))
      : pools.spells;
    const key = petSpell ?? pickKeyCard(template, keyPool, budget, rand);
    if (key == null) {
      return { error: 'No cards to build around in this format.' };
    }
    keyCard = key;
    identity = chooseColors(petLand != null && petSpell == null ? { colorIdentity: petLand.colorIdentity } : key, pools.spells, rand);
    if (!fitsIdentity(key.colorIdentity, identity)) {
      identity = [...new Set([...identity, ...key.colorIdentity])];
    }
  }

  // 2. Synergy: with the commander or key card, and with the pet card.
  const fit = scorer.scoreSync(keyCard, pools.spells);
  if (petSpell != null && petSpell !== keyCard) {
    const petFit = scorer.scoreSync(petSpell, pools.spells);
    for (const [title, score] of petFit) {
      fit.set(title, Math.max(fit.get(title) ?? 0, score * 0.8));
    }
  }

  // 3. Spells. A random key card in a 60-card deck goes in like a pet card.
  const landCount = opts.landCount ?? template.defaultLands;
  const spellCount = Math.max(1, template.deckSize - landCount);
  const deckPet = petSpell ?? (template.seed === 'colors' ? keyCard : null);
  if (opts.maxDeckPrice != null) {
    budget.spells = opts.maxDeckPrice * (1 - LAND_BUDGET_SHARE);
  }
  const deck = generateDeck({
    template,
    commander,
    pet: deckPet,
    petCopies: deckPet != null ? petCopies(template, deckPet) : 0,
    identity,
    pool: pools.spells,
    fit,
    spellCount,
    chaos: opts.chaos,
    seed: opts.seed,
    budget,
  });
  warnings.push(...deck.warnings);

  // 4. Lands, within the card limit and what is left of the deck budget.
  const colors = identityColors(identity);
  const petLandCopies = petLand != null
    ? (template.maxCopies <= 1 ? 1 : Math.max(1, Math.min(template.maxCopies, petLand.option.owned)))
    : 0;
  let options = pools.lands
    .filter(l => fitsIdentity(l.colorIdentity, identity))
    .filter(l => l === petLand || withinCardBudget({ price: landUnitPrice(l.option) }, budget))
    .map(l => l.option);
  const landSlots = template.deckSize - spellCopies(deck);
  const plan = (): LandBasePlan => planLandBase({
    spells: deck.cards.map(c => ({ ...c.card, producedMana: c.card.producedMana ?? [], quantity: c.quantity })),
    commander: commander != null ? { ...commander, producedMana: commander.producedMana ?? [], quantity: 1 } : null,
    currentLands: petLand != null ? [{ land: petLand.option.land, quantity: petLandCopies }] : [],
    options,
    deckColors: colors,
    deckSize: template.deckSize,
    maxCopies: template.maxCopies,
    commanderFormat: template.seed === 'commander',
    landCountOverride: landSlots,
    settings: petLand != null ? { keepLands: [petLand.option.land.title] } : null,
    rebuild: true,
  });
  let lands = plan();
  if (opts.maxDeckPrice != null) {
    const left = opts.maxDeckPrice - deck.spellCost;
    for (let i = 0; i < 40 && landPlanCost(lands) > left; i++) {
      const priciest = lands.picks
        .filter(p => landUnitPrice(p.option) > 0 && p.option.land.title !== petLand?.option.land.title)
        .sort((a, b) => landUnitPrice(b.option) - landUnitPrice(a.option))[0];
      if (priciest == null) {
        break;
      }
      options = options.filter(o => o.land.title !== priciest.option.land.title);
      lands = plan();
    }
  }
  const landCost = landPlanCost(lands);
  const totalCost = deck.spellCost + landCost;
  if (opts.maxDeckPrice != null && totalCost > opts.maxDeckPrice + 0.005) {
    warnings.push(`The deck costs ${money(totalCost)}, over the budget of ${money(opts.maxDeckPrice)}.`);
  }

  return {
    template,
    deck,
    lands,
    keyCard,
    hasPet: petSpell != null || petLand != null,
    identity: colors,
    themes: seedThemes(keyCard).map(t => t.label),
    seed: opts.seed,
    landCost,
    totalCost,
    warnings,
  };
}

/**
 * Budget problems that can be seen before building, so the user can fix
 * the options first. Amounts are formatted by the caller.
 */
export function budgetPrecheck(
  opts: RandomDeckOptions,
  pools: RandomDeckPools,
  money: (value: number) => string,
): string[] {
  const out: string[] = [];
  const { maxCardPrice: perCard, maxDeckPrice: deckMax } = opts;
  if (perCard == null && deckMax == null) {
    return out;
  }
  const template = buildTemplate(opts.formatId, opts.archetypeId);
  if (perCard != null && deckMax != null && perCard > deckMax) {
    out.push(`The card limit (${money(perCard)}) is above the deck limit (${money(deckMax)}); `
      + `one card at the limit would use up the whole budget.`);
  }

  const fixed: { label: string; card: { title: string; price?: number | null }; copies: number }[] = [];
  const petSpell = opts.petTitle != null ? pools.spells.find(c => c.title === opts.petTitle) : undefined;
  const petLand = opts.petTitle != null ? pools.lands.find(l => l.option.land.title === opts.petTitle) : undefined;
  if (petSpell != null) {
    fixed.push({ label: 'Pet card', card: petSpell, copies: petCopies(template, petSpell) });
  }
  else if (petLand != null) {
    fixed.push({
      label: 'Pet card',
      card: { title: petLand.option.land.title, price: landUnitPrice(petLand.option) },
      copies: template.maxCopies <= 1 ? 1 : Math.max(1, Math.min(template.maxCopies, petLand.option.owned)),
    });
  }
  const commander = template.seed === 'commander' && opts.commanderTitle != null
    ? pools.spells.find(c => c.title === opts.commanderTitle)
    : undefined;
  if (commander != null) {
    fixed.push({ label: 'Commander', card: commander, copies: 1 });
  }

  let fixedCost = 0;
  for (const f of fixed) {
    const price = f.card.price ?? null;
    if (price == null) {
      continue;
    }
    fixedCost += price * f.copies;
    if (perCard != null && price > perCard) {
      out.push(`${f.label} ${f.card.title} costs ${money(price)}, above the card limit of ${money(perCard)}. `
        + `It is included anyway.`);
    }
  }
  if (deckMax != null && fixedCost > deckMax) {
    out.push(`The pet card and commander alone cost ${money(fixedCost)}, more than the deck limit of ${money(deckMax)}.`);
  }

  // With the colours known, even the cheapest legal cards may not fit.
  const identity = commander?.colorIdentity ?? (template.seed === 'commander' ? null : petSpell?.colorIdentity ?? null);
  if (deckMax != null && identity != null && fixedCost <= deckMax) {
    const landCount = opts.landCount ?? template.defaultLands;
    const slots = Math.max(0, template.deckSize - landCount - (fixed.find(f => f.label === 'Pet card')?.copies ?? 0));
    const prices = pools.spells
      .filter(c => c.available > 0 && c.title !== commander?.title && c.title !== petSpell?.title)
      .filter(c => fitsIdentity(c.colorIdentity, identity) && withinCardBudget(c, { perCard, spells: null }))
      .flatMap(c => Array.from({ length: Math.min(c.available, template.maxCopies) }, () => c.price ?? 0))
      .sort((a, b) => a - b)
      .slice(0, slots);
    const cheapest = prices.reduce((s, p) => s + p, 0);
    if (fixedCost + cheapest > deckMax) {
      out.push(`Even the ${slots} cheapest cards that fit cost ${money(cheapest)}`
        + `${fixedCost > 0 ? ` (plus ${money(fixedCost)} for the pet card and commander)` : ''}, `
        + `over the deck limit of ${money(deckMax)}.`);
    }
  }
  return out;
}
