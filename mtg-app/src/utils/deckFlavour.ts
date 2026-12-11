/**
 * Name, game plan and weakest picks for a generated deck.
 *
 * The Ollama pass (POST /api/deck-flavour) is optional: everything here has a
 * rule-based fallback so the generator works without AI. AI output is never
 * trusted blindly: "weakest" names must be cards that are in the deck.
 */

import { CARD_ROLE_LABEL } from './cardRoles';
import type { GeneratedDeck } from './deckGenerator';

export interface WeakPick {
  name: string;
  why: string;
}

export interface DeckFlavour {
  name: string;
  gamePlan: string;
  weakest: WeakPick[];
  /** Where it came from: the AI, or the rule-based fallback. */
  source: 'ai' | 'rules';
}

/** Card line sent to the AI: enough to judge it, small enough for a 7B model. */
export interface FlavourCard {
  name: string;
  cmc: number;
  type: string;
  reason: string;
  quantity: number;
  /** On the shortlist the AI may pick "weakest" cards from. */
  candidate?: boolean;
  /** Rules text, sent for shortlist cards only to keep the prompt small. */
  oracle?: string;
}

export interface FlavourRequest {
  /** The commander, or the key card of a 60-card deck. */
  commander: { name: string; type: string; oracle: string };
  /** 'commander' or 'key card'. */
  keyRole: 'commander' | 'key card';
  format: string;
  /** Deck type label, e.g. "Aggro". */
  deckType: string;
  themes: string[];
  cards: FlavourCard[];
}

/** What the deck is built around, and for which format. */
export interface FlavourContext {
  keyCard: { title: string; typeLine: string; oracleText: string };
  isCommander: boolean;
  format: string;
  deckType: string;
}

/** Raw AI answer; any field may be missing or malformed. */
export interface FlavourResponse {
  name?: unknown;
  gamePlan?: unknown;
  weakest?: unknown;
}

const WEAKEST_COUNT = 5;
/** Cards the AI may choose the weakest from. */
const SHORTLIST_SIZE = 12;
const MAX_ORACLE_LENGTH = 200;
const MAX_NAME_LENGTH = 60;
const MAX_PLAN_LENGTH = 400;

/**
 * Cards that may be called weak, lowest fit first.
 *
 * Only synergy/curve fill and threats: ramp, draw and removal were picked to
 * meet a quota, so cutting them would break the deck's structure.
 */
function weakCandidates(deck: GeneratedDeck): GeneratedDeck['cards'] {
  return deck.cards
    .filter(c => c.reason === 'synergy' || c.reason === 'threat')
    .slice()
    .sort((a, b) => a.fit - b.fit || b.card.cmc - a.card.cmc || a.card.title.localeCompare(b.card.title));
}

function shorten(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** Builds the request body for the AI pass from a generated deck. */
export function buildFlavourRequest(deck: GeneratedDeck, themes: string[], ctx: FlavourContext): FlavourRequest {
  const shortlist = new Set(weakCandidates(deck).slice(0, SHORTLIST_SIZE).map(c => c.card.title));
  return {
    commander: {
      name: ctx.keyCard.title,
      type: ctx.keyCard.typeLine,
      oracle: ctx.keyCard.oracleText,
    },
    keyRole: ctx.isCommander ? 'commander' : 'key card',
    format: ctx.format,
    deckType: ctx.deckType,
    themes,
    cards: deck.cards.map(c => ({
      name: c.card.title,
      cmc: c.card.cmc,
      type: c.card.typeLine,
      reason: c.reason === 'synergy' || c.reason === 'pet' ? c.reason : CARD_ROLE_LABEL[c.reason],
      quantity: c.quantity,
      ...(shortlist.has(c.card.title)
        ? { candidate: true, oracle: shorten(c.card.oracleText, MAX_ORACLE_LENGTH) }
        : {}),
    })),
  };
}

/** Names the AI may return as weakest: the shortlist from the request. */
export function weakCandidateNames(request: FlavourRequest): string[] {
  return request.cards.filter(c => c.candidate === true).map(c => c.name);
}

/** Commander name without the epithet: "Atraxa, Praetors' Voice" -> "Atraxa". */
function shortName(title: string): string {
  const front = title.split(' // ')[0] ?? title;
  return (front.split(',')[0] ?? front).trim();
}

/**
 * Rule-based flavour: name from commander and top theme, plan from the
 * themes and role counts, weakest = lowest-fit cards picked only for synergy
 * or curve (quota picks are there for a reason).
 */
export function fallbackFlavour(deck: GeneratedDeck, themes: string[], ctx: FlavourContext): DeckFlavour {
  const key = ctx.keyCard.title;
  const who = shortName(key);
  const typeWord = ctx.deckType === 'Any (balanced)' ? '' : ` ${ctx.deckType}`;
  const name = themes.length > 0 ? `${who} ${themes[0]}${typeWord}` : `${who}${typeWord || ' Goodstuff'}`;

  const plan: string[] = [];
  plan.push(
    themes.length > 0
      ? `Build around ${key} with ${themes.map(t => t.toLowerCase()).join(', ')}.`
      : `Play good cards in ${key}'s colours and win with the best threats.`,
  );
  const ramp = deck.roleCounts.ramp ?? 0;
  const draw = deck.roleCounts.draw ?? 0;
  const removal = (deck.roleCounts.removal ?? 0) + (deck.roleCounts.wipe ?? 0);
  plan.push(`${ramp} ramp and ${draw} draw spells keep it going; ${removal} removal spells and wipes buy time.`);

  const weakest = weakCandidates(deck)
    .slice(0, WEAKEST_COUNT)
    .map(c => ({ name: c.card.title, why: `Low synergy with the ${ctx.isCommander ? 'commander' : 'key card'}.` }));

  return { name, gamePlan: plan.join(' '), weakest, source: 'rules' };
}

/** True when text is mostly non-Latin script (qwen can drift into Chinese). */
function notEnglish(text: string): boolean {
  const letters = text.match(/\p{L}/gu) ?? [];
  const latin = text.match(/\p{Script=Latin}/gu) ?? [];
  return letters.length > 0 && latin.length / letters.length < 0.8;
}

function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') {
    return '';
  }
  const text = value.replace(/\s+/g, ' ').trim().replace(/^["']|["']$/g, '');
  if (notEnglish(text)) {
    return '';
  }
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/**
 * Merges an AI answer over the fallback, field by field.
 *
 * Bad, missing or non-English fields keep the fallback value. Weakest picks
 * are matched to the allowed names (case-insensitive) and other names are
 * dropped, so the AI cannot invent cards or flag quota picks. If no AI field
 * survives, the result is the fallback.
 */
export function mergeFlavour(
  ai: FlavourResponse | null,
  fallback: DeckFlavour,
  allowedWeakNames: string[],
): DeckFlavour {
  if (ai == null) {
    return fallback;
  }
  const byLower = new Map(allowedWeakNames.map(n => [n.toLowerCase(), n]));

  const name = cleanText(ai.name, MAX_NAME_LENGTH);
  const gamePlan = cleanText(ai.gamePlan, MAX_PLAN_LENGTH);

  const weakest: WeakPick[] = [];
  const seen = new Set<string>();
  if (Array.isArray(ai.weakest)) {
    for (const entry of ai.weakest) {
      const raw = typeof entry === 'string'
        ? { name: entry, why: '' }
        : (entry != null && typeof entry === 'object' ? entry as Record<string, unknown> : null);
      if (raw == null) {
        continue;
      }
      const real = byLower.get(cleanText(raw.name, 200).toLowerCase());
      if (real == null || seen.has(real)) {
        continue;
      }
      seen.add(real);
      weakest.push({ name: real, why: cleanText(raw.why, 160) });
      if (weakest.length >= WEAKEST_COUNT) {
        break;
      }
    }
  }

  if (name === '' && gamePlan === '' && weakest.length === 0) {
    return fallback;
  }
  return {
    name: name !== '' ? name : fallback.name,
    gamePlan: gamePlan !== '' ? gamePlan : fallback.gamePlan,
    weakest: weakest.length > 0 ? weakest : fallback.weakest,
    source: 'ai',
  };
}
