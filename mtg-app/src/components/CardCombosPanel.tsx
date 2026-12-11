/**
 * Card page panel: the most popular Commander Spellbook combos with the card.
 *
 * Works for any card: the combos are looked up by the card's title. Pieces
 * you own are marked, and the list can be narrowed to combos you can already
 * assemble or that miss one card.
 */

import React, { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { fetchCardCombos, type CardCombo } from '../services/drupalApi';
import { useTheme } from '../context/ThemeContext';
import { ManaCost, ColorIdentity } from './design/Mana';
import { HoverPreview } from './design/HoverPreview';

export type ComboFilter = 'all' | 'owned' | 'missingOne';

const FILTER_LABELS: Record<ComboFilter, string> = {
  all: 'All',
  owned: 'Own all pieces',
  missingOne: 'Missing one',
};

const ZONE_LABELS: Record<string, string> = {
  H: 'hand',
  B: 'battlefield',
  G: 'graveyard',
  L: 'library',
  E: 'exile',
  C: 'command zone',
};

/** Combos shown before "Show more". */
const PAGE = 8;

/** Named pieces of a combo you own no copy of. */
export function missingPieces(combo: CardCombo): number {
  return combo.pieces.filter(p => p.owned < 1).length;
}

/** Combos matching a filter, in the API's order (most popular first). */
export function filterCombos(combos: CardCombo[], filter: ComboFilter): CardCombo[] {
  if (filter === 'owned') {
    return combos.filter(c => missingPieces(c) === 0);
  }
  if (filter === 'missingOne') {
    return combos.filter(c => missingPieces(c) === 1);
  }
  return combos;
}

/** Human-readable zones, e.g. "hand or graveyard". */
export function zoneText(zones: string[]): string {
  return zones.map(z => ZONE_LABELS[z] ?? z).join(' or ');
}

interface Preview {
  name: string;
  imageUri: string | null;
  x: number;
  y: number;
}

const ComboRow: React.FC<{
  combo: CardCombo;
  cardTitle: string;
  onPreview: (p: Preview | null) => void;
}> = ({ combo, cardTitle, onPreview }) => {
  const { manaSymbolStyle } = useTheme();
  const [open, setOpen] = useState(false);
  const missing = missingPieces(combo);

  return (
    <li
      style={{
        border: '1px solid var(--line)',
        borderRadius: 6,
        background: 'var(--bg-2)',
        padding: '0.5rem 0.6rem',
        listStyle: 'none',
      }}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 4 }}>
        {combo.pieces.map(p => {
          const self = p.name === cardTitle;
          const owned = p.owned > 0;
          return (
            <span
              key={p.name}
              onMouseEnter={e => onPreview({ name: p.name, imageUri: p.imageUri, x: e.clientX, y: e.clientY })}
              onMouseMove={e => onPreview({ name: p.name, imageUri: p.imageUri, x: e.clientX, y: e.clientY })}
              onMouseLeave={() => onPreview(null)}
              title={`${owned ? `Owned: ${p.owned}` : 'Not owned'} · starts in ${zoneText(p.zones)}${
                p.mustBeCommander ? ' · must be your commander' : ''
              }`}
              style={{
                fontSize: 12,
                padding: '1px 6px',
                borderRadius: 4,
                border: `1px solid ${owned ? 'var(--accent)' : 'var(--line)'}`,
                fontWeight: self ? 700 : 400,
                opacity: owned ? 1 : 0.6,
                cursor: 'default',
              }}
            >
              {p.name}
              {p.mustBeCommander ? ' (commander)' : ''}
            </span>
          );
        })}
        {combo.requires.map(r => (
          <span
            key={r}
            title="Any card that fits"
            style={{ fontSize: 12, padding: '1px 6px', borderRadius: 4, border: '1px dashed var(--line)', fontStyle: 'italic' }}
          >
            {r}
          </span>
        ))}
      </div>

      <div style={{ fontSize: 12, lineHeight: 1.4 }}>{combo.results.join(' · ')}</div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4, fontSize: 11, opacity: 0.85 }}>
        <ColorIdentity colors={combo.identity.split('').filter(c => c !== 'C')} style={manaSymbolStyle} size={12} />
        {combo.manaNeeded !== '' && (
          <span>
            mana <ManaCost cost={combo.manaNeeded} style={manaSymbolStyle} size={12} />
          </span>
        )}
        <span style={{ color: missing === 0 ? 'var(--accent)' : undefined }}>
          {missing === 0 ? 'you own every piece' : `missing ${missing}`}
        </span>
        {combo.popularity != null && <span>{combo.popularity.toLocaleString()} decks</span>}
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
          <button
            type="button"
            onClick={() => setOpen(o => !o)}
            style={{ background: 'none', border: 'none', padding: 0, color: 'var(--accent)', cursor: 'pointer', fontSize: 11 }}
          >
            {open ? 'Hide steps' : 'Steps'}
          </button>
          <a href={combo.url} target="_blank" rel="noreferrer" style={{ color: 'var(--accent)' }}>
            Spellbook
          </a>
        </span>
      </div>

      {open && (
        <div style={{ marginTop: 6, fontSize: 12, lineHeight: 1.45, whiteSpace: 'pre-wrap' }}>
          {combo.prerequisites !== '' && (
            <p style={{ margin: '0 0 6px' }}>
              <strong>Setup:</strong>
              {'\n'}
              {combo.prerequisites}
            </p>
          )}
          <p style={{ margin: 0 }}>
            <strong>Steps:</strong>
            {'\n'}
            {combo.steps}
          </p>
        </div>
      )}
    </li>
  );
};

interface CardCombosPanelProps {
  cardTitle: string;
}

const CardCombosPanel: React.FC<CardCombosPanelProps> = ({ cardTitle }) => {
  const [filter, setFilter] = useState<ComboFilter>('all');
  const [shown, setShown] = useState(PAGE);
  const [preview, setPreview] = useState<Preview | null>(null);

  const { data, isLoading, isError } = useQuery({
    queryKey: ['cardCombos', cardTitle],
    queryFn: () => fetchCardCombos(cardTitle),
    enabled: cardTitle !== '',
    staleTime: 10 * 60_000,
  });

  const combos = useMemo(() => data?.combos ?? [], [data]);
  const filtered = useMemo(() => filterCombos(combos, filter), [combos, filter]);
  const counts = useMemo(
    () => ({
      all: combos.length,
      owned: filterCombos(combos, 'owned').length,
      missingOne: filterCombos(combos, 'missingOne').length,
    }),
    [combos],
  );

  return (
    <section aria-label="Combos" style={{ fontSize: '0.875rem' }}>
      <h3 style={{ margin: '0 0 0.5rem', fontSize: '1rem' }}>
        Combos
        {data != null && combos.length > 0 && (
          <span style={{ fontWeight: 400, fontSize: '0.85rem', marginLeft: 6, opacity: 0.8 }}>
            ({combos.length}
            {data.hasMore ? '+' : ''})
          </span>
        )}
      </h3>
      {isLoading && <p style={{ margin: 0 }}>Loading combos...</p>}
      {(isError || data?.available === false) && (
        <p style={{ margin: 0, color: 'var(--warn)' }}>Commander Spellbook could not be reached. Try again later.</p>
      )}
      {data != null && data.available && combos.length === 0 && (
        <p style={{ margin: 0, opacity: 0.8 }}>No known combos on Commander Spellbook.</p>
      )}
      {combos.length > 0 && (
        <>
          <div role="group" aria-label="Filter combos" style={{ display: 'flex', gap: 4, marginBottom: 8, flexWrap: 'wrap' }}>
            {(Object.keys(FILTER_LABELS) as ComboFilter[]).map(f => (
              <button
                key={f}
                type="button"
                aria-pressed={filter === f}
                onClick={() => {
                  setFilter(f);
                  setShown(PAGE);
                }}
                style={{
                  fontSize: 12,
                  padding: '2px 8px',
                  borderRadius: 4,
                  cursor: 'pointer',
                  border: `1px solid ${filter === f ? 'var(--accent)' : 'var(--line)'}`,
                  background: filter === f ? 'var(--bg-3)' : 'transparent',
                  color: 'var(--ink)',
                }}
              >
                {FILTER_LABELS[f]} ({counts[f]})
              </button>
            ))}
          </div>
          {filtered.length === 0 ? (
            <p style={{ margin: 0, opacity: 0.8 }}>No combos match.</p>
          ) : (
            <ul style={{ margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
              {filtered.slice(0, shown).map(c => (
                <ComboRow key={c.id} combo={c} cardTitle={cardTitle} onPreview={setPreview} />
              ))}
            </ul>
          )}
          <div style={{ display: 'flex', gap: 12, marginTop: 8, fontSize: 12 }}>
            {filtered.length > shown && (
              <button
                type="button"
                onClick={() => setShown(s => s + PAGE)}
                style={{ background: 'none', border: 'none', padding: 0, color: 'var(--accent)', cursor: 'pointer', fontSize: 12 }}
              >
                Show more ({filtered.length - shown} left)
              </button>
            )}
            <a href={data?.searchUrl} target="_blank" rel="noreferrer" style={{ color: 'var(--accent)', marginLeft: 'auto' }}>
              {data?.hasMore ? 'All combos on Commander Spellbook' : 'On Commander Spellbook'}
            </a>
          </div>
        </>
      )}
      {preview != null && preview.imageUri != null && (
        <HoverPreview name={preview.name} imageUri={preview.imageUri} x={preview.x} y={preview.y} />
      )}
    </section>
  );
};

export default CardCombosPanel;
