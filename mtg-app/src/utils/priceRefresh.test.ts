import { describe, expect, it } from 'vitest';
import type { PriceRefreshStatus } from '../services/drupalApi';
import { formatUnixTime, priceRefreshSummary } from './priceRefresh';

const base: PriceRefreshStatus = {
  status: 'idle',
  startedAt: null,
  finishedAt: null,
  changed: null,
  updated: null,
  error: null,
  pricesUpdatedAt: null,
};

describe('priceRefreshSummary', () => {
  it('has no run line before the first refresh', () => {
    expect(priceRefreshSummary(base, 'en-GB')).toEqual({ lastUpdated: 'unknown', run: null, failed: false });
  });

  it('reports a finished run with its duration and changed prices', () => {
    const s = { ...base, status: 'finished' as const, startedAt: 1000, finishedAt: 1600, changed: 79429, pricesUpdatedAt: 1600 };
    const summary = priceRefreshSummary(s, 'en-GB');
    expect(summary.run).toBe('Last refresh finished in 10 min: 79,429 prices changed.');
    expect(summary.lastUpdated).toBe(formatUnixTime(1600, 'en-GB'));
    expect(summary.failed).toBe(false);
  });

  it('says so when no price changed', () => {
    const s = { ...base, status: 'finished' as const, startedAt: 1000, finishedAt: 1010, changed: 0 };
    expect(priceRefreshSummary(s, 'en-GB').run).toBe('Last refresh finished in 1 min: no price changed.');
  });

  it('flags a failed run with its error', () => {
    const s = { ...base, status: 'failed' as const, error: 'Download timed out' };
    expect(priceRefreshSummary(s, 'en-GB')).toMatchObject({ run: 'Last refresh failed: Download timed out', failed: true });
  });

  it('shows a running refresh', () => {
    const s = { ...base, status: 'running' as const, startedAt: 1000 };
    expect(priceRefreshSummary(s, 'en-GB').run).toBe(`Refresh running since ${formatUnixTime(1000, 'en-GB')}.`);
  });
});
