import React from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { fetchPriceMovers, type PriceMover } from '../services/drupalApi';
import { cardPrintingsPath } from '../utils/slugify';
import { formatPrice, type Currency } from '../utils/prices';

interface PriceTickerProps {
  currency: Currency;
}

function TickerItem({ mover, currency, copy = false }: { mover: PriceMover; currency: Currency; copy?: boolean }) {
  const up = mover.changePct > 0;
  const a = mover.card.attributes;
  return (
    <Link
      href={cardPrintingsPath(a.title, { printing: mover.card.id, cmc: a.field_cmc })}
      title={`${a.title} (${a.field_set_name}): ${formatPrice(mover.previous, currency)} to ${formatPrice(mover.current, currency)}`}
      className="mono"
      tabIndex={copy ? -1 : undefined}
      style={{
        display: 'inline-flex',
        alignItems: 'baseline',
        gap: 6,
        padding: '0 1.5rem',
        borderRight: '1px solid var(--line)',
        color: 'var(--ink)',
        textDecoration: 'none',
        fontSize: 12,
      }}
    >
      <span style={{ fontWeight: 700 }}>{a.title}</span>
      <span className="dim">{a.field_set_code.toUpperCase()}</span>
      <span className="tnum">{formatPrice(mover.current, currency)}</span>
      <span className="tnum" style={{ color: up ? 'var(--pos)' : 'var(--neg)', fontWeight: 700 }}>
        {up ? '▲' : '▼'} {up ? '+' : ''}{mover.changePct.toFixed(1)}%
      </span>
    </Link>
  );
}

/**
 * Stock-market style strips: the cards whose price rose most and fell most (in
 * percent) since the previous price import. Any card, owned or not.
 * Pauses on hover; static and scrollable with reduced motion.
 */
/** One scrolling strip: the risers or the fallers. */
function TickerRow({
  label,
  title,
  movers,
  currency,
  reverse,
}: {
  label: string;
  title: string;
  movers: PriceMover[];
  currency: Currency;
  reverse: boolean;
}) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        borderTop: '1px solid var(--line)',
        background: 'var(--bg-2)',
        minHeight: 28,
      }}
    >
      <span
        className="mono uc"
        style={{
          flex: '0 0 150px',
          padding: '0 0.75rem',
          fontSize: 10,
          letterSpacing: '0.08em',
          color: 'var(--ink)',
          borderRight: '1px solid var(--line)',
        }}
        title={title}
      >
        {label}
      </span>
      {movers.length === 0 ? (
        <span className="mono dim" style={{ padding: '0 0.75rem', fontSize: 12 }}>
          No price changes yet. They appear after the next price import.
        </span>
      ) : (
        <div className="price-ticker" style={{ overflow: 'hidden', flex: 1 }}>
          <div className={`price-ticker-track${reverse ? ' price-ticker-track-reverse' : ''}`}>
            {movers.map(m => <TickerItem key={`a-${m.card.id}`} mover={m} currency={currency} />)}
            {/* Second copy for a seamless loop; hidden from screen readers. */}
            <span aria-hidden="true" style={{ display: 'inline-flex' }}>
              {movers.map(m => <TickerItem key={`b-${m.card.id}`} mover={m} currency={currency} copy />)}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

const PriceTicker: React.FC<PriceTickerProps> = ({ currency }) => {
  const { data } = useQuery({
    // 20 = the 10 biggest risers and the 10 biggest fallers.
    queryKey: ['priceMovers', currency, 20],
    queryFn: () => fetchPriceMovers(currency, 20, 1),
    staleTime: 30 * 60 * 1000,
  });

  if (data == null) {
    return null;
  }

  const since = data.since != null
    ? ` since ${new Date(data.since * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}`
    : '';
  const risers = data.movers.filter(m => m.changePct > 0);
  const fallers = data.movers.filter(m => m.changePct < 0);
  const hint = 'Biggest price changes since the previous price import (cards of 1 or more)';

  return (
    <div>
      <TickerRow label={`Up${since}`} title={hint} movers={risers} currency={currency} reverse={false} />
      <TickerRow label={`Down${since}`} title={hint} movers={fallers} currency={currency} reverse />
    </div>
  );
};

export default PriceTicker;
