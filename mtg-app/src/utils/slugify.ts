/**
 * Converts a card or deck title into a URL-safe slug.
 *
 * Rules:
 *  - Strip diacritics (NFD) so "Lim-Dûl's" -> "lim-duls", not "lim-d-ls".
 *  - Lowercase everything.
 *  - Strip apostrophes and curly-quote variants so possessives collapse
 *    cleanly (e.g. "Jace's" -> "jaces").
 *  - Replace any run of non-alphanumeric characters with a single dash.
 *  - Trim leading/trailing dashes.
 */
export function slugify(title: string): string {
  return title
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[''`\u2019\u2018]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/** Sentinel slot id for the deck-level commander printing. */
export const COMMANDER_SLOT = 'commander';

/** Sentinel slot id for the deck-level partner (second commander) printing. */
export const PARTNER_SLOT = 'partner';

/** Builds /collection/card/:slug; the mana value tells apart equal slugs. */
export function collectionCardPath(title: string, cmc?: number | null): string {
  return `/collection/card/${slugify(title)}${cmc != null ? `?cmc=${cmc}` : ''}`;
}

/** Builds /cards/:slug with optional printing / deck-slot context. */
export function cardPrintingsPath(
  title: string,
  opts?: {
    printing?: string;
    deckId?: string;
    slotId?: string;
    from?: string;
    foil?: boolean;
    /** Mana value; tells apart titles that slug alike. */
    cmc?: number | null;
  },
): string {
  const params = new URLSearchParams();
  if (opts?.cmc != null) {
    params.set('cmc', String(opts.cmc));
  }
  if (opts?.printing != null && opts.printing !== '') {
    params.set('printing', opts.printing);
  }
  if (opts?.deckId != null && opts.deckId !== '') {
    params.set('deck', opts.deckId);
  }
  if (opts?.slotId != null && opts.slotId !== '') {
    params.set('slot', opts.slotId);
  }
  if (opts?.from != null && opts.from !== '') {
    params.set('from', opts.from);
  }
  if (opts?.foil) {
    params.set('foil', '1');
  }
  const query = params.toString();
  return `/cards/${slugify(title)}${query !== '' ? `?${query}` : ''}`;
}
