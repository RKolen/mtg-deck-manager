import { describe, expect, it } from 'vitest';
import { formatPriceChange } from './prices';

describe('formatPriceChange', () => {
  it('puts the sign before the currency', () => {
    expect(formatPriceChange(3.44, 'EUR')).toBe('+EUR 3.44');
    expect(formatPriceChange(-0.62, 'USD')).toBe('-$0.62');
    expect(formatPriceChange(0, 'EUR')).toBe('+EUR 0.00');
  });

  it('shows -- for a missing value', () => {
    expect(formatPriceChange(null, 'EUR')).toBe('--');
    expect(formatPriceChange(Number.NaN, 'EUR')).toBe('--');
  });
});
