/**
 * Text for the price refresh panel.
 */
import type { PriceRefreshStatus } from '../services/drupalApi';

/** A Unix time as a local date and time, or "unknown". */
export function formatUnixTime(seconds: number | null, locale?: string): string {
  if (seconds == null) {
    return 'unknown';
  }
  return new Date(seconds * 1000).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
}

/** Whole minutes between two Unix times, at least 1. */
function minutes(from: number, to: number): number {
  return Math.max(1, Math.round((to - from) / 60));
}

/**
 * When prices were last updated, and a line about the last run (null when
 * there has been none).
 */
export function priceRefreshSummary(
  s: PriceRefreshStatus,
  locale?: string,
): { lastUpdated: string; run: string | null; failed: boolean } {
  const lastUpdated = formatUnixTime(s.pricesUpdatedAt, locale);
  switch (s.status) {
    case 'running':
      return { lastUpdated, run: `Refresh running since ${formatUnixTime(s.startedAt, locale)}.`, failed: false };
    case 'finished': {
      const took = s.startedAt != null && s.finishedAt != null ? ` in ${minutes(s.startedAt, s.finishedAt)} min` : '';
      const changed = s.changed ?? 0;
      return {
        lastUpdated,
        run: changed > 0
          ? `Last refresh finished${took}: ${changed.toLocaleString(locale)} prices changed.`
          : `Last refresh finished${took}: no price changed.`,
        failed: false,
      };
    }
    case 'failed':
      return { lastUpdated, run: `Last refresh failed: ${s.error ?? 'unknown error'}`, failed: true };
    default:
      return { lastUpdated, run: null, failed: false };
  }
}
