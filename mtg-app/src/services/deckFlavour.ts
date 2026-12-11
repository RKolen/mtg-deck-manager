/**
 * Client for the optional AI flavour pass (POST /api/deck-flavour).
 *
 * Returns null when the AI is not available, so callers keep the rule-based
 * fallback from utils/deckFlavour.ts.
 */

import type { FlavourRequest, FlavourResponse } from '../utils/deckFlavour';
import { createDrupalClient } from './httpClient';

const client = createDrupalClient('/api');

interface DeckFlavourApiResponse extends FlavourResponse {
  ai: boolean;
  error?: string;
}

export interface DeckFlavourResult {
  answer: FlavourResponse | null;
  /** Why there is no AI answer, when there is none. */
  error: string | null;
}

/** Asks Ollama (through Drupal) for a deck name, game plan and weakest picks. */
export async function fetchDeckFlavour(req: FlavourRequest): Promise<DeckFlavourResult> {
  const response = await client.post<DeckFlavourApiResponse>(
    '/deck-flavour',
    req,
    {
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      // A 7B model on a slow machine needs a minute or two.
      timeout: 10 * 60 * 1000,
    },
  );
  const data = response.data;
  if (!data.ai) {
    return { answer: null, error: data.error ?? 'The AI did not answer.' };
  }
  return { answer: data, error: null };
}
