import { describe, expect, it } from 'vitest';
import type { PricePoint } from '../services/drupalApi';
import type { MtgCard } from '../types/drupal';
import { lastChange, priceExtremes, seriesFor } from './CardPricePanel';

function point(imported: number, eur: number | null, eurFoil: number | null = null): PricePoint {
  return { imported, eur, eurFoil, usd: null, usdFoil: null };
}

function printing(id: string, eur: string | null, eurFoil: string | null): MtgCard {
  return {
    id,
    type: 'node--mtg_card',
    attributes: {
      title: 'Sol Ring',
      field_set_code: id,
      field_price_eur: eur,
      field_price_eur_foil: eurFoil,
      field_price_usd: null,
      field_price_usd_foil: null,
    },
  } as unknown as MtgCard;
}

describe('seriesFor', () => {
  it('keeps one finish and drops points without a price', () => {
    const points = [point(1, 2, 5), point(2, null, 6), point(3, 3, null)];
    expect(seriesFor(points, 'EUR', false)).toEqual([
      { t: 1, v: 2 },
      { t: 3, v: 3 },
    ]);
    expect(seriesFor(points, 'EUR', true)).toEqual([
      { t: 1, v: 5 },
      { t: 2, v: 6 },
    ]);
    expect(seriesFor(points, 'USD', false)).toEqual([]);
  });
});

describe('lastChange', () => {
  it('compares the last two points', () => {
    const change = lastChange([
      { t: 1, v: 1 },
      { t: 2, v: 2 },
      { t: 3, v: 3 },
    ]);
    expect(change).toEqual({ from: 2, to: 3, pct: 50, since: 2 });
  });

  it('is null with one point', () => {
    expect(lastChange([{ t: 1, v: 1 }])).toBeNull();
  });
});

describe('priceExtremes', () => {
  it('finds the cheapest and most expensive finish across printings', () => {
    const result = priceExtremes(
      [printing('a', '1.50', '4.00'), printing('b', '0.80', null), printing('c', null, null)],
      'EUR',
    );
    expect(result.priced).toBe(2);
    expect(result.cheapest).toMatchObject({ price: 0.8, foil: false });
    expect(result.cheapest?.card.id).toBe('b');
    expect(result.priciest).toMatchObject({ price: 4, foil: true });
    expect(result.priciest?.card.id).toBe('a');
  });
});
