/**
 * Deck page tab: how the deck plays. The deck notes (editable) and the
 * Commander Spellbook combos its cards make, plus the ones it misses one
 * card of.
 */

import React, { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchDeckCombos, updateDeck, type CardCombo } from '../services/drupalApi';
import { ComboRow, piecesNotInDeck, type Preview } from './CardCombosPanel';
import { HoverPreview } from './design/HoverPreview';

export interface NotesSection {
  /** Section name, e.g. "PLAN"; null for text before the first heading. */
  heading: string | null;
  body: string;
}

/** A line that starts a section: an ALL-CAPS label and a colon, e.g. "PLAN: Hulk Smash." */
const HEADING = /^([A-Z][A-Z0-9 &/'()+-]{1,40}):\s*(.*)$/;

/** Splits notes into sections at ALL-CAPS "LABEL:" lines. */
export function parseNotes(notes: string): NotesSection[] {
  const sections: NotesSection[] = [];
  let current: NotesSection | null = null;
  for (const line of notes.replace(/\r\n/g, '\n').split('\n')) {
    const m = HEADING.exec(line);
    if (m != null) {
      current = { heading: m[1].trim(), body: m[2] };
      sections.push(current);
    } else if (current == null) {
      current = { heading: null, body: line };
      sections.push(current);
    } else {
      current.body += `\n${line}`;
    }
  }
  return sections
    .map(s => ({ ...s, body: s.body.trim() }))
    .filter(s => s.heading != null || s.body !== '');
}

export type AlmostFilter = 'all' | 'owned' | 'maybe' | 'fits';

/**
 * One-card-away combos by what is missing: a named card you own or have on
 * the maybeboard, or only a described piece no deck card fits.
 */
export function filterAlmost(combos: CardCombo[], filter: AlmostFilter): CardCombo[] {
  if (filter === 'all') {
    return combos;
  }
  return combos.filter(c => {
    const missing = piecesNotInDeck(c);
    if (filter === 'fits') {
      return missing.length === 0;
    }
    return missing.length > 0 && missing.every(p => (filter === 'owned' ? p.owned > 0 : p.inMaybe === true));
  });
}

/** Most popular first; unknown popularity last. */
export function byPopularity(combos: CardCombo[]): CardCombo[] {
  return [...combos].sort((a, b) => (b.popularity ?? -1) - (a.popularity ?? -1));
}

const PAGE = 10;

const chipStyle = (active: boolean): React.CSSProperties => ({
  fontSize: 12,
  padding: '2px 8px',
  borderRadius: 4,
  cursor: 'pointer',
  border: `1px solid ${active ? 'var(--accent)' : 'var(--line)'}`,
  background: active ? 'var(--bg-3)' : 'transparent',
  color: 'var(--ink)',
});

const linkButton: React.CSSProperties = {
  background: 'none',
  border: 'none',
  padding: 0,
  color: 'var(--accent)',
  cursor: 'pointer',
  fontSize: 12,
};

const ComboList: React.FC<{ combos: CardCombo[]; onPreview: (p: Preview | null) => void; empty: string }> = ({
  combos,
  onPreview,
  empty,
}) => {
  const [shown, setShown] = useState(PAGE);
  if (combos.length === 0) {
    return <p style={{ margin: 0, opacity: 0.8, fontSize: 13 }}>{empty}</p>;
  }
  return (
    <>
      <ul style={{ margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
        {combos.slice(0, shown).map(c => (
          <ComboRow key={c.id} combo={c} onPreview={onPreview} />
        ))}
      </ul>
      {combos.length > shown && (
        <button type="button" onClick={() => setShown(s => s + PAGE)} style={{ ...linkButton, marginTop: 6 }}>
          Show more ({combos.length - shown} left)
        </button>
      )}
    </>
  );
};

const DeckNotes: React.FC<{ deckId: string; notes: string | null }> = ({ deckId, notes }) => {
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(notes ?? '');
  const sections = useMemo(() => parseNotes(notes ?? ''), [notes]);

  const save = useMutation({
    mutationFn: (text: string) => updateDeck(deckId, { field_notes: text.trim() === '' ? null : text }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['deck'] });
      setEditing(false);
    },
  });

  return (
    <section aria-label="Deck notes" style={{ flex: '1 1 380px', minWidth: 300, maxWidth: 720 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, marginBottom: '0.5rem' }}>
        <h2 style={{ margin: 0, fontSize: '1.1rem' }}>Notes</h2>
        {!editing && (
          <button
            type="button"
            onClick={() => {
              setDraft(notes ?? '');
              setEditing(true);
            }}
            style={{ fontSize: '0.8rem' }}
          >
            {sections.length === 0 ? 'Add notes' : 'Edit'}
          </button>
        )}
      </div>

      {editing ? (
        <div>
          <textarea
            value={draft}
            onChange={e => setDraft(e.target.value)}
            rows={Math.min(30, Math.max(10, draft.split('\n').length + 2))}
            style={{
              width: '100%',
              fontFamily: 'inherit',
              fontSize: 13,
              lineHeight: 1.5,
              background: 'var(--bg-2)',
              color: 'var(--ink)',
              border: '1px solid var(--line)',
              borderRadius: 4,
              padding: '0.5rem',
              boxSizing: 'border-box',
            }}
          />
          <p style={{ margin: '4px 0 8px', fontSize: 12, opacity: 0.75 }}>
            Start a line with an ALL-CAPS label and a colon (PLAN:, ENGINE:, WINCONS:) to make it a section.
          </p>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <button type="button" className="btn-accent" onClick={() => save.mutate(draft)} disabled={save.isPending}>
              {save.isPending ? 'Saving…' : 'Save'}
            </button>
            <button type="button" onClick={() => setEditing(false)} disabled={save.isPending}>
              Cancel
            </button>
            {save.isError && <span style={{ color: '#c00', fontSize: 13 }}>Could not save the notes.</span>}
          </div>
        </div>
      ) : sections.length === 0 ? (
        <p style={{ margin: 0, opacity: 0.8, fontSize: 13 }}>No notes yet: describe the plan, engine and win conditions.</p>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {sections.map((s, i) => (
            <div key={`${s.heading ?? ''}-${i}`}>
              {s.heading != null && (
                <h3
                  style={{
                    margin: '0 0 2px',
                    fontSize: '0.75rem',
                    letterSpacing: '0.06em',
                    textTransform: 'uppercase',
                    opacity: 0.8,
                  }}
                >
                  {s.heading.toLowerCase()}
                </h3>
              )}
              <p style={{ margin: 0, whiteSpace: 'pre-wrap', fontSize: 14, lineHeight: 1.5 }}>{s.body}</p>
            </div>
          ))}
        </div>
      )}
    </section>
  );
};

const DeckCombosSection: React.FC<{ deckId: string }> = ({ deckId }) => {
  const [filter, setFilter] = useState<AlmostFilter>('all');
  const [preview, setPreview] = useState<Preview | null>(null);

  const { data, isLoading, isError } = useQuery({
    queryKey: ['deckCombos', deckId],
    queryFn: () => fetchDeckCombos(deckId),
  });

  const included = useMemo(() => byPopularity(data?.included ?? []), [data]);
  const almost = useMemo(() => byPopularity(data?.almostIncluded ?? []), [data]);
  const otherColors = useMemo(() => byPopularity(data?.almostIncludedByAddingColors ?? []), [data]);
  const almostShown = useMemo(() => filterAlmost(almost, filter), [almost, filter]);
  const counts: Record<AlmostFilter, number> = useMemo(
    () => ({
      all: almost.length,
      owned: filterAlmost(almost, 'owned').length,
      maybe: filterAlmost(almost, 'maybe').length,
      fits: filterAlmost(almost, 'fits').length,
    }),
    [almost],
  );
  const labels: Record<AlmostFilter, string> = {
    all: 'All',
    owned: 'You own the card',
    maybe: 'On maybeboard',
    fits: 'Needs a card that fits',
  };

  return (
    <section aria-label="Deck combos" style={{ flex: '1 1 480px', minWidth: 320, fontSize: '0.875rem' }}>
      <h2 style={{ margin: '0 0 0.25rem', fontSize: '1.1rem' }}>Combos</h2>
      <p style={{ margin: '0 0 0.75rem', fontSize: 12, opacity: 0.75 }}>
        From Commander Spellbook, using the commanders and main deck. Most popular first.
      </p>
      {isLoading && <p style={{ margin: 0 }}>Looking up combos…</p>}
      {(isError || data?.available === false) && (
        <p style={{ margin: 0, color: 'var(--warn)' }}>Commander Spellbook could not be reached. Try again later.</p>
      )}
      {data != null && data.available && (
        <>
          <h3 style={{ margin: '0 0 0.5rem', fontSize: '1rem' }}>In the deck ({included.length})</h3>
          <ComboList combos={included} onPreview={setPreview} empty="No known combos are complete in this deck." />

          <h3 style={{ margin: '1.25rem 0 0.5rem', fontSize: '1rem' }}>One card away ({almost.length})</h3>
          {almost.length > 0 && (
            <div role="group" aria-label="Filter one-card-away combos" style={{ display: 'flex', gap: 4, marginBottom: 8, flexWrap: 'wrap' }}>
              {(Object.keys(labels) as AlmostFilter[]).filter(f => f !== 'fits' || counts.fits > 0).map(f => (
                <button key={f} type="button" aria-pressed={filter === f} onClick={() => setFilter(f)} style={chipStyle(filter === f)}>
                  {labels[f]} ({counts[f]})
                </button>
              ))}
            </div>
          )}
          <ComboList
            key={filter}
            combos={almostShown}
            onPreview={setPreview}
            empty={almost.length === 0 ? 'No known combos are one card away.' : 'No combos match.'}
          />

          {otherColors.length > 0 && (
            <details style={{ marginTop: '1.25rem' }}>
              <summary style={{ cursor: 'pointer', fontWeight: 600 }}>
                One card away, outside the deck&apos;s colors ({otherColors.length})
              </summary>
              <div style={{ marginTop: 8 }}>
                <ComboList combos={otherColors} onPreview={setPreview} empty="" />
              </div>
            </details>
          )}
        </>
      )}
      {preview != null && preview.imageUri != null && (
        <HoverPreview name={preview.name} imageUri={preview.imageUri} x={preview.x} y={preview.y} />
      )}
    </section>
  );
};

interface DeckPlaystyleProps {
  deckId: string;
  notes: string | null;
}

const DeckPlaystyle: React.FC<DeckPlaystyleProps> = ({ deckId, notes }) => (
  <div style={{ display: 'flex', gap: '2.5rem', flexWrap: 'wrap', alignItems: 'flex-start' }}>
    <DeckNotes key={notes ?? ''} deckId={deckId} notes={notes} />
    <DeckCombosSection deckId={deckId} />
  </div>
);

export default DeckPlaystyle;
