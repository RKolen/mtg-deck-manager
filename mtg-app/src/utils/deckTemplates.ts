/**
 * Deck templates for the random deck generator.
 *
 * A template is a format (size, copies, legality, commander or not) combined
 * with a deck type (aggro, control, ...: role quotas, curve, land count and
 * which cards it favours). Both are plain data, so a new format or type is a
 * new entry, not a generator change.
 *
 * Role quotas are shares of the non-land slots, so the same type works for
 * a 99-card Commander deck, a 49-card Tiny Leaders deck and a 60-card deck,
 * and follows the land count the user picks.
 */

import type { CardRole, RoleCard } from './cardRoles';

/** Mana value buckets used for curve targets. 6 means 6 or more. */
export type CurveBucket = 1 | 2 | 3 | 4 | 5 | 6;

export const CURVE_BUCKETS: CurveBucket[] = [1, 2, 3, 4, 5, 6];

/** Commander-style singleton, or 60-card constructed with playsets. */
export type FormatFamily = 'singleton' | 'constructed';

export interface FormatProfile {
  id: string;
  label: string;
  /** Deck format label, as stored on the deck node. */
  format: string;
  /** Scryfall legality key for the card pool. */
  legalIn: string;
  family: FormatFamily;
  /** Main deck size, without the commander. */
  deckSize: number;
  /** True when the deck is built around a commander card. */
  usesCommander: boolean;
  /** Mana value cap for non-land cards, or null. */
  maxManaValue: number | null;
  /** Land count for a balanced deck. */
  baseLands: number;
  /** Fewest playable non-land cards in the deck's colours to try it. */
  minPool: number;
}

/** A role quota as shares (0-1) of the non-land slots. */
export interface RoleShare {
  min: number;
  max: number;
}

export interface ArchetypeRules {
  roles: Partial<Record<CardRole, RoleShare>>;
  /** Target share of non-land cards per mana value bucket (sums to 1). */
  curve: Record<CurveBucket, number>;
  /** Lands compared to the format's base, for a full-size deck. */
  landDelta: number;
}

export interface Archetype {
  id: string;
  label: string;
  description: string;
  singleton: ArchetypeRules;
  constructed: ArchetypeRules;
  /**
   * How much the type likes a card, from -0.3 to +0.3, added to its fit with
   * the commander or pet card.
   */
  prefer: (card: RoleCard, roles: CardRole[]) => number;
  /** Sharper synergy picks (Combo): multiplies the fit before weighting. */
  synergyWeight: number;
}

export interface DeckTemplate {
  id: string;
  label: string;
  formatProfile: FormatProfile;
  archetype: Archetype;
  /** Deck format label, as stored on the deck node. */
  format: string;
  legalIn: string;
  deckSize: number;
  /** Copies allowed of a non-basic card. */
  maxCopies: number;
  /** How the deck is anchored: a commander, or a key card and its colours. */
  seed: 'commander' | 'colors';
  /** Starting land count; the user can change it. */
  defaultLands: number;
  roles: Partial<Record<CardRole, RoleShare>>;
  curve: Record<CurveBucket, number>;
  maxManaValue: number | null;
  minPool: number;
}

// ---------------------------------------------------------------------------
// Formats
// ---------------------------------------------------------------------------

const singleton = (
  id: string,
  label: string,
  legalIn: string,
  deckSize: number,
  baseLands: number,
  minPool: number,
  maxManaValue: number | null = null,
): FormatProfile => ({
  id, label, format: label, legalIn, family: 'singleton', deckSize, usesCommander: true, maxManaValue, baseLands, minPool,
});

const constructed = (id: string, label: string, legalIn: string): FormatProfile => ({
  id, label, format: label, legalIn, family: 'constructed', deckSize: 60, usesCommander: false, maxManaValue: null,
  baseLands: 24, minPool: 40,
});

export const FORMATS: FormatProfile[] = [
  singleton('commander', 'Commander', 'commander', 99, 37, 80),
  singleton('duel', 'Duel Commander', 'duel', 99, 37, 80),
  singleton('brawl', 'Brawl', 'brawl', 99, 37, 80),
  singleton('standardbrawl', 'Standard Brawl', 'standardbrawl', 59, 24, 45),
  singleton('tlr', 'Tiny Leaders', 'tlr', 49, 18, 40, 3),
  constructed('standard', 'Standard', 'standard'),
  constructed('pioneer', 'Pioneer', 'pioneer'),
  constructed('modern', 'Modern', 'modern'),
  constructed('legacy', 'Legacy', 'legacy'),
  constructed('vintage', 'Vintage', 'vintage'),
  constructed('pauper', 'Pauper', 'pauper'),
  constructed('premodern', 'Premodern', 'premodern'),
];

// ---------------------------------------------------------------------------
// Deck types
// ---------------------------------------------------------------------------

const BALANCED_CURVE: Record<CurveBucket, number> = { 1: 0.1, 2: 0.22, 3: 0.24, 4: 0.2, 5: 0.12, 6: 0.12 };

function isCreature(card: RoleCard): boolean {
  return /\bcreature\b/i.test(card.typeLine);
}

function text(card: RoleCard): string {
  return card.oracleText.toLowerCase();
}

export const ARCHETYPES: Archetype[] = [
  {
    id: 'balanced',
    label: 'Any (balanced)',
    description: 'A standard mix of ramp, card draw, removal and threats.',
    singleton: {
      roles: {
        ramp: { min: 0.16, max: 0.24 },
        draw: { min: 0.145, max: 0.225 },
        removal: { min: 0.13, max: 0.19 },
        wipe: { min: 0.03, max: 0.065 },
        finisher: { min: 0.03, max: 0.1 },
      },
      curve: BALANCED_CURVE,
      landDelta: 0,
    },
    constructed: {
      roles: {
        ramp: { min: 0, max: 0.12 },
        draw: { min: 0.08, max: 0.16 },
        removal: { min: 0.14, max: 0.24 },
        wipe: { min: 0, max: 0.06 },
        threat: { min: 0.3, max: 0.6 },
      },
      curve: { 1: 0.14, 2: 0.28, 3: 0.26, 4: 0.18, 5: 0.08, 6: 0.06 },
      landDelta: 0,
    },
    prefer: () => 0,
    synergyWeight: 1,
  },
  {
    id: 'aggro',
    label: 'Aggro',
    description: 'Cheap creatures and burn; wins fast before the opponents set up.',
    singleton: {
      roles: {
        ramp: { min: 0.1, max: 0.15 },
        draw: { min: 0.1, max: 0.16 },
        removal: { min: 0.1, max: 0.15 },
        wipe: { min: 0, max: 0.016 },
        threat: { min: 0.4, max: 0.7 },
        finisher: { min: 0.05, max: 0.1 },
      },
      curve: { 1: 0.18, 2: 0.28, 3: 0.24, 4: 0.15, 5: 0.08, 6: 0.07 },
      landDelta: -4,
    },
    constructed: {
      roles: {
        ramp: { min: 0, max: 0.06 },
        draw: { min: 0, max: 0.08 },
        removal: { min: 0.08, max: 0.2 },
        wipe: { min: 0, max: 0 },
        threat: { min: 0.55, max: 0.85 },
      },
      curve: { 1: 0.3, 2: 0.35, 3: 0.25, 4: 0.1, 5: 0, 6: 0 },
      landDelta: -4,
    },
    prefer: (card, roles) => {
      const t = text(card);
      let p = 0;
      if (roles.includes('threat') && card.cmc <= 3) {
        p += 0.2;
      }
      if (/\bhaste\b|prowess|double strike|can't block|first strike/.test(t)) {
        p += 0.1;
      }
      if (/deals? \d+ damage to (?:any target|target player|each opponent)/.test(t)) {
        p += 0.1;
      }
      if (card.cmc >= 5) {
        p -= 0.3;
      }
      return Math.max(-0.3, Math.min(0.3, p));
    },
    synergyWeight: 1,
  },
  {
    id: 'midrange',
    label: 'Midrange',
    description: 'Efficient threats backed by removal; trades early and wins with card quality.',
    singleton: {
      roles: {
        ramp: { min: 0.14, max: 0.2 },
        draw: { min: 0.12, max: 0.18 },
        removal: { min: 0.15, max: 0.21 },
        wipe: { min: 0.02, max: 0.05 },
        threat: { min: 0.25, max: 0.5 },
        finisher: { min: 0.03, max: 0.08 },
      },
      curve: { 1: 0.08, 2: 0.22, 3: 0.26, 4: 0.22, 5: 0.12, 6: 0.1 },
      landDelta: -1,
    },
    constructed: {
      roles: {
        ramp: { min: 0, max: 0.1 },
        draw: { min: 0.06, max: 0.14 },
        removal: { min: 0.16, max: 0.26 },
        wipe: { min: 0, max: 0.03 },
        threat: { min: 0.35, max: 0.55 },
      },
      curve: { 1: 0.12, 2: 0.3, 3: 0.3, 4: 0.18, 5: 0.07, 6: 0.03 },
      landDelta: 0,
    },
    prefer: (card, roles) => {
      let p = 0;
      if (roles.includes('threat') && card.cmc >= 2 && card.cmc <= 4) {
        p += 0.1;
      }
      if (roles.length >= 2) {
        // Value cards: a creature that also draws or removes.
        p += 0.1;
      }
      return p;
    },
    synergyWeight: 1,
  },
  {
    id: 'control',
    label: 'Control',
    description: 'Counters, removal and board wipes; wins late with a few big threats.',
    singleton: {
      roles: {
        ramp: { min: 0.14, max: 0.2 },
        draw: { min: 0.16, max: 0.24 },
        removal: { min: 0.18, max: 0.26 },
        wipe: { min: 0.06, max: 0.1 },
        threat: { min: 0, max: 0.2 },
        finisher: { min: 0.03, max: 0.08 },
      },
      curve: { 1: 0.08, 2: 0.2, 3: 0.22, 4: 0.2, 5: 0.15, 6: 0.15 },
      landDelta: 0,
    },
    constructed: {
      roles: {
        draw: { min: 0.14, max: 0.24 },
        removal: { min: 0.25, max: 0.4 },
        wipe: { min: 0.06, max: 0.12 },
        threat: { min: 0, max: 0.2 },
        finisher: { min: 0.06, max: 0.14 },
      },
      curve: { 1: 0.12, 2: 0.28, 3: 0.25, 4: 0.18, 5: 0.1, 6: 0.07 },
      landDelta: 2,
    },
    prefer: (card, roles) => {
      const t = text(card);
      let p = 0;
      if (/\bcounter target\b/.test(t)) {
        p += 0.2;
      }
      if (/\binstant\b/i.test(card.typeLine) || /\bflash\b/.test(t)) {
        p += 0.1;
      }
      if (isCreature(card) && !roles.includes('finisher') && roles.length <= 1) {
        p -= 0.2;
      }
      return Math.max(-0.3, Math.min(0.3, p));
    },
    synergyWeight: 1,
  },
  {
    id: 'combo',
    label: 'Combo',
    description: 'Tutors and card draw to find the key pieces; picks lean hard on synergy with the commander or pet card.',
    singleton: {
      roles: {
        ramp: { min: 0.16, max: 0.22 },
        draw: { min: 0.18, max: 0.26 },
        tutor: { min: 0.06, max: 0.12 },
        removal: { min: 0.08, max: 0.13 },
        wipe: { min: 0, max: 0.03 },
        threat: { min: 0, max: 0.3 },
      },
      curve: { 1: 0.14, 2: 0.26, 3: 0.24, 4: 0.18, 5: 0.1, 6: 0.08 },
      landDelta: -2,
    },
    constructed: {
      roles: {
        draw: { min: 0.16, max: 0.3 },
        tutor: { min: 0.06, max: 0.15 },
        removal: { min: 0.06, max: 0.16 },
        wipe: { min: 0, max: 0.03 },
        threat: { min: 0, max: 0.25 },
      },
      curve: { 1: 0.3, 2: 0.3, 3: 0.22, 4: 0.12, 5: 0.04, 6: 0.02 },
      landDelta: -2,
    },
    prefer: (card, roles) => {
      const t = text(card);
      let p = 0;
      if (roles.includes('tutor') || /\buntap\b|\bcopy\b|whenever you cast|hexproof|indestructible/.test(t)) {
        p += 0.1;
      }
      if (roles.includes('draw') && card.cmc <= 2) {
        p += 0.1;
      }
      return p;
    },
    synergyWeight: 1.6,
  },
  {
    id: 'ramp',
    label: 'Ramp',
    description: 'Lots of mana acceleration into big threats.',
    singleton: {
      roles: {
        ramp: { min: 0.22, max: 0.3 },
        draw: { min: 0.12, max: 0.18 },
        removal: { min: 0.1, max: 0.15 },
        wipe: { min: 0.03, max: 0.06 },
        finisher: { min: 0.1, max: 0.18 },
      },
      curve: { 1: 0.08, 2: 0.22, 3: 0.22, 4: 0.16, 5: 0.14, 6: 0.18 },
      landDelta: 1,
    },
    constructed: {
      roles: {
        ramp: { min: 0.2, max: 0.32 },
        draw: { min: 0.06, max: 0.14 },
        removal: { min: 0.08, max: 0.16 },
        finisher: { min: 0.12, max: 0.22 },
      },
      curve: { 1: 0.1, 2: 0.25, 3: 0.2, 4: 0.15, 5: 0.15, 6: 0.15 },
      landDelta: 1,
    },
    prefer: (card, roles) => {
      let p = 0;
      if (roles.includes('ramp')) {
        p += 0.1;
      }
      if (card.cmc >= 6 && (roles.includes('finisher') || roles.includes('threat'))) {
        p += 0.2;
      }
      return Math.min(0.3, p);
    },
    synergyWeight: 1,
  },
];

// ---------------------------------------------------------------------------
// Lookups
// ---------------------------------------------------------------------------

export function formatById(id: string): FormatProfile {
  const found = FORMATS.find(f => f.id === id);
  if (found == null) {
    throw new Error(`Unknown format: ${id}`);
  }
  return found;
}

export function archetypeById(id: string): Archetype {
  const found = ARCHETYPES.find(a => a.id === id);
  if (found == null) {
    throw new Error(`Unknown deck type: ${id}`);
  }
  return found;
}

/** Combines a format and a deck type into a template for the generator. */
export function buildTemplate(formatId: string, archetypeId: string): DeckTemplate {
  const fmt = formatById(formatId);
  const arch = archetypeById(archetypeId);
  const rules = fmt.family === 'singleton' ? arch.singleton : arch.constructed;
  const fullSize = fmt.family === 'singleton' ? 99 : 60;
  return {
    id: `${fmt.id}-${arch.id}`,
    label: `${fmt.label} (${arch.label})`,
    formatProfile: fmt,
    archetype: arch,
    format: fmt.format,
    legalIn: fmt.legalIn,
    deckSize: fmt.deckSize,
    maxCopies: fmt.family === 'singleton' ? 1 : 4,
    seed: fmt.usesCommander ? 'commander' : 'colors',
    defaultLands: Math.round(fmt.baseLands + rules.landDelta * (fmt.deckSize / fullSize)),
    roles: rules.roles,
    curve: rules.curve,
    maxManaValue: fmt.maxManaValue,
    minPool: fmt.minPool,
  };
}

/** A role quota in cards for a given number of non-land slots. */
export function roleQuota(template: DeckTemplate, role: CardRole, spellCount: number): { min: number; max: number } | null {
  const share = template.roles[role];
  if (share == null) {
    return null;
  }
  const min = Math.round(share.min * spellCount);
  return { min, max: Math.max(min, Math.round(share.max * spellCount)) };
}

/**
 * Copies to play of a card picked for a constructed deck: four of the cheap
 * cards, fewer of the expensive ones. Singleton formats always get one.
 */
export function playsetSize(template: DeckTemplate, cmc: number): number {
  if (template.maxCopies <= 1) {
    return 1;
  }
  if (cmc <= 3) {
    return Math.min(4, template.maxCopies);
  }
  return Math.min(cmc >= 5 ? 2 : 3, template.maxCopies);
}

export function curveBucket(cmc: number): CurveBucket {
  return Math.min(6, Math.max(1, Math.round(cmc))) as CurveBucket;
}
