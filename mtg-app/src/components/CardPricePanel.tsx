/**
 * Card page panel: this printing's price, its trend, and the cheapest and
 * most expensive printing of the card.
 *
 * The trend comes from the price history: one point per price import that
 * changed the printing's prices. A price holds until the next point, so the
 * chart steps instead of sloping.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { fetchCardPriceHistory, type PricePoint } from '../services/drupalApi';
import { useTheme } from '../context/ThemeContext';
import { formatPrice, priceFor, priceSourceLabel, type Currency } from '../utils/prices';
import type { MtgCard } from '../types/drupal';

export interface SeriesPoint {
  /** Unix time of the import. */
  t: number;
  v: number;
}

export interface PriceChange {
  from: number;
  to: number;
  pct: number;
  /** When the earlier price was imported. */
  since: number;
}

/** One finish in one currency, points without a price left out. */
export function seriesFor(points: PricePoint[], currency: Currency, foil: boolean): SeriesPoint[] {
  const key: keyof PricePoint = currency === 'EUR' ? (foil ? 'eurFoil' : 'eur') : foil ? 'usdFoil' : 'usd';
  const out: SeriesPoint[] = [];
  for (const p of points) {
    const v = p[key];
    if (v != null && v > 0) {
      out.push({ t: p.imported, v });
    }
  }
  return out;
}

/** Change between the last two points, or null with fewer than two. */
export function lastChange(series: SeriesPoint[]): PriceChange | null {
  if (series.length < 2) {
    return null;
  }
  const prev = series[series.length - 2];
  const last = series[series.length - 1];
  return { from: prev.v, to: last.v, pct: ((last.v - prev.v) / prev.v) * 100, since: prev.t };
}

/** Cheapest and most expensive printing in one currency, regular or foil. */
export function priceExtremes(
  printings: MtgCard[],
  currency: Currency,
): { cheapest: { card: MtgCard; price: number; foil: boolean } | null; priciest: { card: MtgCard; price: number; foil: boolean } | null; priced: number } {
  let cheapest: { card: MtgCard; price: number; foil: boolean } | null = null;
  let priciest: { card: MtgCard; price: number; foil: boolean } | null = null;
  let priced = 0;
  for (const card of printings) {
    const options = [false, true]
      .map(foil => ({ foil, price: priceFor(card.attributes, currency, foil) }))
      .filter((o): o is { foil: boolean; price: number } => o.price != null);
    if (options.length === 0) {
      continue;
    }
    priced++;
    for (const o of options) {
      if (cheapest == null || o.price < cheapest.price) cheapest = { card, ...o };
      if (priciest == null || o.price > priciest.price) priciest = { card, ...o };
    }
  }
  return { cheapest, priciest, priced };
}

function shortDate(t: number): string {
  return new Date(t * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: '2-digit' });
}

function ChangeText({ change, currency }: { change: PriceChange | null; currency: Currency }) {
  if (change == null) {
    return null;
  }
  const flat = Math.abs(change.pct) < 0.05;
  const arrow = flat ? '=' : change.pct > 0 ? '▲' : '▼';
  return (
    <span style={{ fontSize: 12, opacity: 0.85 }} title={`${formatPrice(change.from, currency)} on ${shortDate(change.since)}`}>
      {' '}
      {arrow} {change.pct > 0 ? '+' : ''}
      {change.pct.toFixed(1)}% since {shortDate(change.since)}
    </span>
  );
}

const CHART_H = 140;
const PAD = { top: 10, right: 12, bottom: 22, left: 52 };

/** Step chart of one price series with a hover crosshair. */
const PriceChart: React.FC<{ series: SeriesPoint[]; currency: Currency; label: string }> = ({ series, currency, label }) => {
  const wrap = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(320);
  const [hover, setHover] = useState<number | null>(null);
  // Read the clock once per mount: rendering must stay pure.
  const [mountedAt] = useState(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    const el = wrap.current;
    if (el == null) return undefined;
    const ro = new ResizeObserver(entries => setWidth(Math.max(200, entries[0].contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // The last price holds until now.
  const now = Math.max(mountedAt, series[series.length - 1].t);
  const t0 = series[0].t;
  const values = series.map(p => p.v);
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const span = hi - lo || hi * 0.1 || 1;
  const yMin = Math.max(0, lo - span * 0.15);
  const yMax = hi + span * 0.15;
  const plotW = width - PAD.left - PAD.right;
  const plotH = CHART_H - PAD.top - PAD.bottom;
  const x = (t: number) => PAD.left + ((t - t0) / Math.max(1, now - t0)) * plotW;
  const y = (v: number) => PAD.top + (1 - (v - yMin) / (yMax - yMin)) * plotH;

  let d = `M${x(series[0].t)},${y(series[0].v)}`;
  for (let i = 1; i < series.length; i++) {
    d += ` H${x(series[i].t)} V${y(series[i].v)}`;
  }
  d += ` H${x(now)}`;

  function onMove(e: React.MouseEvent<SVGRectElement>) {
    const box = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - box.left + PAD.left;
    // The point in force at the cursor: the last one at or before it.
    let idx = 0;
    for (let i = 0; i < series.length; i++) {
      if (x(series[i].t) <= px) idx = i;
    }
    setHover(idx);
  }

  const h = hover != null ? series[hover] : null;
  const hx = h != null ? x(h.t) : 0;

  return (
    <div ref={wrap} style={{ position: 'relative', width: '100%' }}>
      <svg width={width} height={CHART_H} role="img" aria-label={`${label} price history`} style={{ display: 'block' }}>
        {[yMin, yMax].map(v => (
          <g key={v}>
            <line x1={PAD.left} x2={width - PAD.right} y1={y(v)} y2={y(v)} stroke="var(--line)" strokeWidth={1} />
            <text x={PAD.left - 6} y={y(v) + 4} textAnchor="end" fontSize={10} fill="var(--ink)" opacity={0.7}>
              {formatPrice(v, currency)}
            </text>
          </g>
        ))}
        <text x={PAD.left} y={CHART_H - 6} fontSize={10} fill="var(--ink)" opacity={0.7}>
          {shortDate(t0)}
        </text>
        <text x={width - PAD.right} y={CHART_H - 6} textAnchor="end" fontSize={10} fill="var(--ink)" opacity={0.7}>
          now
        </text>
        <path d={d} fill="none" stroke="var(--accent)" strokeWidth={2} strokeLinejoin="round" />
        {series.map(p => (
          <circle key={p.t} cx={x(p.t)} cy={y(p.v)} r={4} fill="var(--accent)" stroke="var(--bg)" strokeWidth={2} />
        ))}
        {h != null && (
          <line x1={hx} x2={hx} y1={PAD.top} y2={PAD.top + plotH} stroke="var(--ink)" strokeOpacity={0.4} strokeDasharray="3 3" />
        )}
        <rect
          x={PAD.left}
          y={0}
          width={plotW}
          height={CHART_H}
          fill="transparent"
          onMouseMove={onMove}
          onMouseLeave={() => setHover(null)}
        />
      </svg>
      {h != null && (
        <div
          style={{
            position: 'absolute',
            left: Math.min(hx + 8, width - 130),
            top: 4,
            background: 'var(--bg-2)',
            border: '1px solid var(--line)',
            borderRadius: 4,
            padding: '3px 6px',
            fontSize: 11,
            pointerEvents: 'none',
            whiteSpace: 'nowrap',
          }}
        >
          {shortDate(h.t)}: <strong>{formatPrice(h.v, currency)}</strong>
        </div>
      )}
    </div>
  );
};

interface CardPricePanelProps {
  /** The printing shown on the page. */
  card: MtgCard;
  /** Every printing of the card. */
  printings: MtgCard[];
  /** Link to another printing, keeping the page's deck context. */
  hrefFor: (printingId: string) => string;
}

const CardPricePanel: React.FC<CardPricePanelProps> = ({ card, printings, hrefFor }) => {
  const { currency } = useTheme();
  const [foil, setFoil] = useState(false);

  const { data: points = [], isLoading } = useQuery({
    queryKey: ['cardPriceHistory', card.id],
    queryFn: () => fetchCardPriceHistory(card.id),
    staleTime: 10 * 60_000,
  });

  const regular = priceFor(card.attributes, currency);
  const foilPrice = priceFor(card.attributes, currency, true);
  const regularSeries = useMemo(() => seriesFor(points, currency, false), [points, currency]);
  const foilSeries = useMemo(() => seriesFor(points, currency, true), [points, currency]);
  // Fall back to the finish that has a history.
  const showFoil = foil ? foilSeries.length > 0 : regularSeries.length === 0 && foilSeries.length > 0;
  const series = showFoil ? foilSeries : regularSeries;
  const { cheapest, priciest, priced } = useMemo(() => priceExtremes(printings, currency), [printings, currency]);
  const label = showFoil ? 'Foil' : 'Regular';

  const printingLabel = (c: MtgCard) =>
    `${(c.attributes.field_set_code ?? '').toUpperCase()}${c.attributes.field_collector_number ? ` #${c.attributes.field_collector_number}` : ''}`;

  return (
    <section aria-label="Prices" style={{ fontSize: '0.875rem' }}>
      <h3 style={{ margin: '0 0 0.5rem', fontSize: '1rem' }}>
        Prices
        <span style={{ fontWeight: 400, fontSize: '0.75rem', marginLeft: 6, opacity: 0.7 }}>
          {priceSourceLabel(currency).toLowerCase()}
        </span>
      </h3>

      <table style={{ borderCollapse: 'collapse', marginBottom: 6 }}>
        <tbody>
          <tr>
            <td style={{ padding: '1px 10px 1px 0' }}>Regular</td>
            <td style={{ padding: '1px 0' }}>
              <strong>{formatPrice(regular, currency)}</strong>
              <ChangeText change={lastChange(regularSeries)} currency={currency} />
            </td>
          </tr>
          <tr>
            <td style={{ padding: '1px 10px 1px 0' }}>Foil</td>
            <td style={{ padding: '1px 0' }}>
              <strong>{formatPrice(foilPrice, currency)}</strong>
              <ChangeText change={lastChange(foilSeries)} currency={currency} />
            </td>
          </tr>
        </tbody>
      </table>

      {regularSeries.length > 0 && foilSeries.length > 0 && (
        <div role="group" aria-label="Price trend finish" style={{ display: 'flex', gap: 4, marginBottom: 4 }}>
          {[false, true].map(f => (
            <button
              key={String(f)}
              type="button"
              aria-pressed={showFoil === f}
              onClick={() => setFoil(f)}
              style={{
                fontSize: 12,
                padding: '2px 8px',
                borderRadius: 4,
                cursor: 'pointer',
                border: `1px solid ${showFoil === f ? 'var(--accent)' : 'var(--line)'}`,
                background: showFoil === f ? 'var(--bg-3)' : 'transparent',
                color: 'var(--ink)',
              }}
            >
              {f ? 'Foil' : 'Regular'} trend
            </button>
          ))}
        </div>
      )}

      {isLoading && <p style={{ margin: 0 }}>Loading price history...</p>}
      {!isLoading && series.length >= 2 && (
        <>
          <PriceChart series={series} currency={currency} label={label} />
          <details style={{ fontSize: 12, marginTop: 2 }}>
            <summary style={{ cursor: 'pointer', opacity: 0.8 }}>Show as table</summary>
            <table className="mono" style={{ borderCollapse: 'collapse', marginTop: 4 }}>
              <tbody>
                {[...series].reverse().map(p => (
                  <tr key={p.t}>
                    <td style={{ padding: '1px 10px 1px 0' }}>{shortDate(p.t)}</td>
                    <td style={{ padding: '1px 0' }}>{formatPrice(p.v, currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        </>
      )}
      {!isLoading && series.length < 2 && (
        <p style={{ margin: '0 0 4px', fontSize: 12, opacity: 0.8 }}>
          {series.length === 1
            ? `No price change recorded since ${shortDate(series[0].t)}. The trend fills in with each price import that changes this printing.`
            : 'No price history for this printing yet.'}
        </p>
      )}

      {priced > 1 && cheapest != null && priciest != null && (
        <table style={{ borderCollapse: 'collapse', marginTop: 8, fontSize: 12 }}>
          <tbody>
            {[
              { label: 'Cheapest', p: cheapest },
              { label: 'Most expensive', p: priciest },
            ].map(({ label: l, p }) => (
              <tr key={l}>
                <td style={{ padding: '1px 10px 1px 0', opacity: 0.85 }}>{l}</td>
                <td style={{ padding: '1px 0' }}>
                  <Link href={hrefFor(p.card.id)} style={{ color: 'var(--accent)' }}>
                    {p.card.attributes.field_set_name ?? printingLabel(p.card)}
                  </Link>{' '}
                  <span style={{ opacity: 0.8 }}>{printingLabel(p.card)}</span> {formatPrice(p.price, currency)}
                  {p.foil ? ' foil' : ''}
                  {p.card.id === card.id ? ' (this one)' : ''}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
};

export default CardPricePanel;
