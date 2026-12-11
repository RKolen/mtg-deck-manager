/**
 * Random deck generator page.
 *
 * Builds a deck from the collection. Every option is optional: format,
 * deck type, commander (commander formats), a pet card that must be in the
 * deck, and a budget per card and per deck. The build itself is
 * utils/randomDeck.ts; this page only collects options and renders.
 * Nothing is saved until "Save as new deck".
 */

import React, { useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTheme } from '../../context/ThemeContext';
import { fetchDeckFlavour } from '../../services/deckFlavour';
import {
  createDeck,
  fetchDeckBuildPool,
  findCardsByName,
  importCardToDeck,
} from '../../services/drupalApi';
import { invalidateInventoryQueries } from '../../services/queryCache';
import { CARD_ROLE_LABEL, CARD_ROLES, type CardRole } from '../../utils/cardRoles';
import {
  buildFlavourRequest,
  fallbackFlavour,
  mergeFlavour,
  weakCandidateNames,
  type DeckFlavour,
  type FlavourContext,
} from '../../utils/deckFlavour';
import { fitsIdentity, newSeed, type GeneratedCard } from '../../utils/deckGenerator';
import { ARCHETYPES, CURVE_BUCKETS, FORMATS, buildTemplate, roleQuota } from '../../utils/deckTemplates';
import { toGenCard, toLandOption } from '../../utils/poolAdapters';
import { bestPrice, formatPrice } from '../../utils/prices';
import {
  budgetPrecheck,
  buildRandomDeck,
  commanderChoices,
  type PoolLand,
  type RandomDeckOptions,
  type RandomDeckResult,
} from '../../utils/randomDeck';
import { slugify } from '../../utils/slugify';

const CELL: React.CSSProperties = { padding: '0.25rem 0.6rem', color: 'var(--ink)' };
const HEAD: React.CSSProperties = { ...CELL, background: 'var(--bg-2)', textAlign: 'left' };
const ROW: React.CSSProperties = { borderTop: '1px solid var(--line)' };
const FIELD: React.CSSProperties = { display: 'block', width: '100%' };
const WARN: React.CSSProperties = { color: '#b36b00', margin: '0.25rem 0' };

type Reason = GeneratedCard['reason'];

interface Result extends RandomDeckResult {
  /** Name, plan and weakest picks: rule-based until the AI is asked. */
  flavour: DeckFlavour;
  flavourContext: FlavourContext;
}

/** Parses an optional money input: empty or not a positive number is "no limit". */
function parseLimit(value: string): number | null {
  const n = Number.parseFloat(value.replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? n : null;
}

const GeneratePage: React.FC = () => {
  const router = useRouter();
  const qc = useQueryClient();
  const { currency, usdToEur } = useTheme();
  const money = (v: number): string => formatPrice(v, currency);

  const [formatId, setFormatId] = useState(FORMATS[0]!.id);
  const [archetypeId, setArchetypeId] = useState(ARCHETYPES[0]!.id);
  const template = useMemo(() => buildTemplate(formatId, archetypeId), [formatId, archetypeId]);
  const [commanderTitle, setCommanderTitle] = useState('');
  const [petTitle, setPetTitle] = useState('');
  const [maxCard, setMaxCard] = useState('');
  const [maxDeck, setMaxDeck] = useState('');
  const [includeUsed, setIncludeUsed] = useState(false);
  const [chaos, setChaos] = useState(0.3);
  const [landCount, setLandCount] = useState<number | null>(null);
  const [seed, setSeed] = useState(() => newSeed());
  const [result, setResult] = useState<Result | null>(null);
  const [buildError, setBuildError] = useState<string | null>(null);

  const spells = useQuery({
    queryKey: ['deckBuildPool', 'spells', 'COLLECTION', template.legalIn],
    queryFn: () => fetchDeckBuildPool({ source: 'COLLECTION', lands: false, legalIn: template.legalIn }),
    staleTime: 10 * 60 * 1000,
  });
  const lands = useQuery({
    queryKey: ['deckBuildPool', 'lands', 'COLLECTION', template.legalIn],
    queryFn: () => fetchDeckBuildPool({ source: 'COLLECTION', lands: true, legalIn: template.legalIn }),
    staleTime: 10 * 60 * 1000,
  });

  const pools = useMemo(() => ({
    spells: (spells.data ?? []).map(p => toGenCard(p, includeUsed, { format: template.format, currency, usdToEur })),
    lands: (lands.data ?? []).map((p): PoolLand => ({
      option: toLandOption(p, includeUsed, false, bestPrice(p.card.attributes, currency, false, usdToEur)),
      colorIdentity: p.card.attributes.field_color_identity ?? [],
    })),
  }), [spells.data, lands.data, includeUsed, template.format, currency, usdToEur]);

  const petIdentity = useMemo(() => {
    if (petTitle === '') {
      return null;
    }
    return pools.spells.find(c => c.title === petTitle)?.colorIdentity
      ?? pools.lands.find(l => l.option.land.title === petTitle)?.colorIdentity
      ?? null;
  }, [petTitle, pools]);

  const commanders = useMemo(
    () => commanderChoices(template, pools.spells, petIdentity != null ? { colorIdentity: petIdentity } : null),
    [template, pools.spells, petIdentity],
  );
  const chosenCommander = commanders.find(c => c.commander.title === commanderTitle)?.commander ?? null;

  /** Pet card choices: owned and legal, inside the chosen commander's colours. */
  const petOptions = useMemo(() => {
    const titles = [
      ...pools.spells.filter(c => c.title !== commanderTitle).map(c => ({ title: c.title, identity: c.colorIdentity })),
      ...pools.lands.map(l => ({ title: l.option.land.title, identity: l.colorIdentity })),
    ].filter(c => chosenCommander == null || fitsIdentity(c.identity, chosenCommander.colorIdentity))
      .map(c => c.title);
    return [...new Set(titles)].sort((a, b) => a.localeCompare(b));
  }, [pools, commanderTitle, chosenCommander]);

  const effectiveLands = landCount ?? template.defaultLands;
  const options: RandomDeckOptions = {
    formatId,
    archetypeId,
    commanderTitle: template.seed === 'commander' && commanderTitle !== '' ? commanderTitle : null,
    petTitle: petTitle !== '' ? petTitle : null,
    chaos,
    landCount: effectiveLands,
    seed,
    maxCardPrice: parseLimit(maxCard),
    maxDeckPrice: parseLimit(maxDeck),
  };
  const petUnknown = petTitle !== '' && petIdentity == null && !spells.isLoading && !lands.isLoading;
  const precheck = budgetPrecheck(options, pools, money);

  function resetChoices(): void {
    setResult(null);
    setBuildError(null);
    setLandCount(null);
  }

  function generate(useSeed: number): void {
    const built = buildRandomDeck({ ...options, seed: useSeed }, pools, money);
    flavourAi.reset();
    if ('error' in built) {
      setResult(null);
      setBuildError(built.error);
      return;
    }
    setBuildError(null);
    const flavourContext: FlavourContext = {
      keyCard: built.keyCard,
      isCommander: built.deck.commander != null,
      format: built.template.format,
      deckType: built.template.archetype.label,
    };
    setResult({ ...built, flavourContext, flavour: fallbackFlavour(built.deck, built.themes, flavourContext) });
  }

  const flavourAi = useMutation({
    mutationFn: async (r: Result) => {
      const request = buildFlavourRequest(r.deck, r.themes, r.flavourContext);
      const { answer, error } = await fetchDeckFlavour(request);
      if (answer == null) {
        throw new Error(error ?? 'The AI did not answer.');
      }
      return { seed: r.seed, flavour: mergeFlavour(answer, r.flavour, weakCandidateNames(request)) };
    },
    onSuccess: ({ seed: forSeed, flavour }) => {
      // Ignore a slow answer for a deck that has since been regenerated.
      setResult(prev => (prev != null && prev.seed === forSeed ? { ...prev, flavour } : prev));
    },
  });

  const save = useMutation({
    mutationFn: async (r: Result) => {
      const title = `${r.flavour.name} (random ${r.seed})`;
      const budgetLine = [
        options.maxCardPrice != null ? `max ${money(options.maxCardPrice)} per card` : '',
        options.maxDeckPrice != null ? `max ${money(options.maxDeckPrice)} for the deck` : '',
      ].filter(s => s !== '').join(', ');
      const notes = [
        `Random deck from the collection (${r.template.label}, seed ${r.seed}, chaos ${chaos}).`,
        `Game plan: ${r.flavour.gamePlan}`,
        r.hasPet ? `Pet card: ${options.petTitle}.` : '',
        r.themes.length > 0 ? `Themes: ${r.themes.join(', ')}.` : '',
        `Roles: ${Object.entries(r.deck.roleCounts).filter(([, v]) => v > 0).map(([k, v]) => `${k} ${v}`).join(', ')}.`,
        budgetLine !== '' ? `Budget: ${budgetLine}; cost when built ${money(r.totalCost)}.` : '',
        r.flavour.weakest.length > 0
          ? `Weakest picks (${r.flavour.source === 'ai' ? 'AI' : 'lowest synergy'}): ${r.flavour.weakest.map(w => w.name).join(', ')}.`
          : '',
      ].filter(s => s !== '').join('\n');
      const deck = await createDeck({
        title,
        field_format: r.template.format,
        field_notes: notes,
        commanderId: r.deck.commander?.id ?? null,
      });
      await importCardToDeck(deck.id, r.deck.cards.map(c => ({
        cardId: c.card.id,
        quantity: c.quantity,
        isSideboard: false,
        cardName: c.card.title,
      })));
      for (const pick of r.lands.picks) {
        let cardId = pick.option.cardId;
        if (cardId == null) {
          const found = await findCardsByName(pick.option.land.title);
          cardId = (found.find(c => c.attributes.title === pick.option.land.title) ?? found[0])?.id ?? null;
        }
        if (cardId != null) {
          await importCardToDeck(deck.id, [{
            cardId,
            quantity: pick.quantity,
            isSideboard: false,
            cardName: pick.option.land.title,
          }]);
        }
      }
      return title;
    },
    onSuccess: async (title: string) => {
      await invalidateInventoryQueries(qc);
      await qc.invalidateQueries({ queryKey: ['decks'] });
      void router.push(`/decks/${slugify(title)}`);
    },
  });

  const loading = spells.isLoading || lands.isLoading;
  const loadError = spells.error ?? lands.error;
  const canGenerate = !loading && loadError == null && !petUnknown;

  const reasonLabel = (reason: Reason, r: Result): string => {
    if (reason === 'pet') {
      return r.hasPet ? 'Pet card' : 'Key card (built around)';
    }
    return reason === 'synergy' ? 'Synergy and curve' : CARD_ROLE_LABEL[reason];
  };

  return (
    <main style={{ padding: '1.5rem', maxWidth: 1200, color: 'var(--ink)' }}>
      <p style={{ margin: '0 0 1rem' }}>
        <Link href="/decks" style={{ color: 'var(--accent)' }}>Back to decks</Link>
      </p>
      <h1 style={{ marginTop: 0 }}>Random deck from your collection</h1>
      <p style={{ fontSize: '0.9rem', maxWidth: 760 }}>
        Fills a deck with cards you own: a set number of ramp, card draw, removal and board wipes for the deck type,
        the rest chosen for synergy and a sensible mana curve. Commander decks are built around a commander you own;
        60-card decks around your pet card or a random build-around card. Lands come from the land base suggester.
        Every option is optional, and the same seed always gives the same deck.
      </p>

      {loading && <p>Loading your collection (this can take a few seconds)...</p>}
      {loadError != null && (
        <p style={{ color: '#c00' }}>
          Could not load the collection: {loadError instanceof Error ? loadError.message : 'unknown error'}
        </p>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.75rem 1.5rem', marginBottom: '1rem' }}>
        <label>
          Format
          <select
            value={formatId}
            onChange={e => {
              setFormatId(e.target.value);
              setCommanderTitle('');
              resetChoices();
            }}
            style={FIELD}
          >
            <optgroup label="Commander">
              {FORMATS.filter(f => f.usesCommander).map(f => <option key={f.id} value={f.id}>{f.label}</option>)}
            </optgroup>
            <optgroup label="60 cards">
              {FORMATS.filter(f => !f.usesCommander).map(f => <option key={f.id} value={f.id}>{f.label}</option>)}
            </optgroup>
          </select>
        </label>
        <label>
          Deck type
          <select
            value={archetypeId}
            onChange={e => {
              setArchetypeId(e.target.value);
              resetChoices();
            }}
            style={FIELD}
            title={ARCHETYPES.find(a => a.id === archetypeId)?.description}
          >
            {ARCHETYPES.map(a => <option key={a.id} value={a.id}>{a.label}</option>)}
          </select>
          <span className="dim" style={{ fontSize: '0.8rem' }}>
            {ARCHETYPES.find(a => a.id === archetypeId)?.description}
          </span>
        </label>
        {template.seed === 'commander' && (
          <label>
            Commander ({loading ? '...' : `${commanders.length} with enough cards`})
            <select value={commanderTitle} onChange={e => setCommanderTitle(e.target.value)} style={FIELD}>
              <option value="">Random</option>
              {commanders.map(c => (
                <option key={c.commander.title} value={c.commander.title}>
                  {c.commander.title} ({c.poolSize} cards)
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          Pet card (always in the deck)
          <input
            type="text"
            list="pet-card-options"
            value={petTitle}
            placeholder="None"
            onChange={e => setPetTitle(e.target.value)}
            style={FIELD}
          />
          <datalist id="pet-card-options">
            {petOptions.map(t => <option key={t} value={t} />)}
          </datalist>
          {petUnknown && (
            <span style={{ color: '#c00', fontSize: '0.8rem' }}>
              Not in your collection, or not legal in {template.format}.
            </span>
          )}
        </label>
        <label>
          Max price per card ({currency})
          <input
            type="number"
            min={0}
            step="0.5"
            value={maxCard}
            placeholder="No limit"
            onChange={e => setMaxCard(e.target.value)}
            style={FIELD}
          />
        </label>
        <label>
          Max price for the deck ({currency})
          <input
            type="number"
            min={0}
            step="5"
            value={maxDeck}
            placeholder="No limit"
            onChange={e => setMaxDeck(e.target.value)}
            style={FIELD}
          />
          <span className="dim" style={{ fontSize: '0.8rem' }}>Commander and lands included; basics count as free.</span>
        </label>
        <label>
          Randomness: {chaos.toFixed(2)}
          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={chaos}
            onChange={e => setChaos(Number(e.target.value))}
            style={FIELD}
          />
          <span className="dim" style={{ fontSize: '0.8rem' }}>Low: best synergy. High: anything goes.</span>
        </label>
        <label>
          Lands
          <input
            type="number"
            min={10}
            max={50}
            value={effectiveLands}
            onChange={e => setLandCount(Number(e.target.value) || null)}
            style={{ display: 'block', width: '6rem' }}
          />
        </label>
        <label>
          Seed
          <input
            type="number"
            value={seed}
            onChange={e => setSeed(Number(e.target.value) || 0)}
            style={{ display: 'block', width: '9rem' }}
          />
        </label>
        <label style={{ alignSelf: 'end' }}>
          <input type="checkbox" checked={includeUsed} onChange={e => setIncludeUsed(e.target.checked)} />{' '}
          Include cards used in other decks
        </label>
      </div>

      {precheck.length > 0 && (
        <div style={{ marginBottom: '0.75rem' }}>
          {precheck.map(w => <p key={w} style={WARN}>Budget check: {w}</p>)}
        </div>
      )}

      <div style={{ display: 'flex', gap: '0.75rem', marginBottom: '1.5rem', alignItems: 'center' }}>
        <button type="button" className="btn-accent" disabled={!canGenerate} onClick={() => generate(seed)}>
          Generate
        </button>
        <button
          type="button"
          disabled={!canGenerate}
          onClick={() => {
            const next = newSeed();
            setSeed(next);
            generate(next);
          }}
        >
          New random deck
        </button>
        {buildError != null && <span style={{ color: '#c00' }}>{buildError}</span>}
      </div>

      {result != null && (
        <section>
          <h2 style={{ marginBottom: '0.25rem' }}>{result.flavour.name}</h2>
          <p style={{ margin: '0 0 0.25rem', fontSize: '0.95rem' }}>
            <strong>{result.deck.commander != null ? result.deck.commander.title : result.keyCard.title}</strong>
            {result.deck.commander == null && <span className="dim"> ({result.hasPet ? 'pet card' : 'key card'})</span>}
            . {result.flavour.gamePlan}
          </p>
          <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center', margin: '0 0 0.75rem' }}>
            <button type="button" disabled={flavourAi.isPending} onClick={() => flavourAi.mutate(result)}>
              {flavourAi.isPending ? 'Asking the AI (can take a minute or two)...' : 'Ask AI for name and game plan'}
            </button>
            <span className="dim" style={{ fontSize: '0.8rem' }}>
              {result.flavour.source === 'ai' ? 'Name, plan and weakest picks from the AI.' : 'Rule-based name and plan.'}
            </span>
            {flavourAi.isError && (
              <span style={{ color: '#c00', fontSize: '0.85rem' }}>
                {flavourAi.error instanceof Error ? flavourAi.error.message : 'The AI did not answer.'}
              </span>
            )}
          </div>
          <p style={{ marginTop: 0, fontSize: '0.9rem' }}>
            {result.template.label}, colours {result.identity.length > 0 ? result.identity.join('') : 'colourless'}.
            Seed {result.seed}.
            {' '}{result.deck.cards.reduce((s, c) => s + c.quantity, 0) + result.lands.picks.reduce((s, p) => s + p.quantity, 0)} cards
            {result.deck.commander != null ? ' plus the commander' : ''}.
            {result.themes.length > 0 && <> Themes: {result.themes.join(', ')}.</>}
            {' '}Coloured spells castable on curve: {Math.round(result.lands.castableProposed * 100)}%.
            {' '}Cost: {money(result.totalCost)} (lands {money(result.landCost)}).
          </p>
          {result.warnings.map(w => <p key={w} style={{ color: '#c00', margin: '0.25rem 0' }}>{w}</p>)}

          <table style={{ borderCollapse: 'collapse', fontSize: '0.85rem', marginBottom: '1rem' }}>
            <thead>
              <tr>
                <th style={HEAD}>Role</th>
                <th style={HEAD}>Cards</th>
                <th style={HEAD}>Target</th>
              </tr>
            </thead>
            <tbody>
              {CARD_ROLES.map(role => {
                const spellCount = result.template.deckSize - result.lands.picks.reduce((s, p) => s + p.quantity, 0);
                const quota = roleQuota(result.template, role as CardRole, spellCount);
                if (quota == null && result.deck.roleCounts[role] === 0) {
                  return null;
                }
                return (
                  <tr key={role} style={ROW}>
                    <td style={CELL}>{CARD_ROLE_LABEL[role]}</td>
                    <td style={CELL} className="tnum">{result.deck.roleCounts[role]}</td>
                    <td style={CELL} className="tnum">{quota != null ? `${quota.min}-${quota.max}` : ''}</td>
                  </tr>
                );
              })}
              <tr style={ROW}>
                <td style={CELL}>Curve (1 to 6+)</td>
                <td style={CELL} colSpan={2} className="tnum">
                  {CURVE_BUCKETS.map(b => result.deck.curve[b]).join(' / ')}
                </td>
              </tr>
            </tbody>
          </table>

          {(['pet', 'ramp', 'draw', 'tutor', 'removal', 'wipe', 'finisher', 'threat', 'synergy'] as const).map(reason => {
            const group = result.deck.cards.filter(c => c.reason === reason);
            if (group.length === 0) {
              return null;
            }
            const copies = group.reduce((s, c) => s + c.quantity, 0);
            return (
              <div key={reason} style={{ marginBottom: '0.75rem' }}>
                <h3 style={{ margin: '0 0 0.25rem', fontSize: '1rem' }}>
                  {reasonLabel(reason, result)} ({copies})
                </h3>
                <p style={{ margin: 0, fontSize: '0.85rem', lineHeight: 1.6 }}>
                  {group.map((c, i) => (
                    <span key={c.card.title} title={c.roles.map(r => CARD_ROLE_LABEL[r]).join(', ')}>
                      {i > 0 ? ', ' : ''}
                      {c.quantity > 1 ? `${c.quantity} ` : ''}
                      {c.card.title}
                      {c.fit >= 0.5 && reason !== 'pet' && <span className="dim"> *</span>}
                    </span>
                  ))}
                </p>
              </div>
            );
          })}
          <p className="dim" style={{ fontSize: '0.8rem' }}>* strong synergy</p>

          {result.flavour.weakest.length > 0 && (
            <div style={{ marginBottom: '0.75rem' }}>
              <h3 style={{ margin: '0 0 0.25rem', fontSize: '1rem' }}>
                Weakest picks ({result.flavour.source === 'ai' ? 'AI opinion, check the cards yourself' : 'lowest synergy'})
              </h3>
              <ul style={{ margin: 0, paddingLeft: '1.25rem', fontSize: '0.85rem', lineHeight: 1.6 }}>
                {result.flavour.weakest.map(w => (
                  <li key={w.name}>
                    {w.name}
                    {w.why !== '' && <span className="dim"> - {w.why}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <h3 style={{ margin: '1rem 0 0.25rem', fontSize: '1rem' }}>
            Lands ({result.lands.picks.reduce((s, p) => s + p.quantity, 0)})
          </h3>
          <p style={{ margin: 0, fontSize: '0.85rem', lineHeight: 1.6 }}>
            {result.lands.picks.map(p => `${p.quantity > 1 ? `${p.quantity} ` : ''}${p.option.land.title}`).join(', ')}
          </p>

          <div style={{ display: 'flex', gap: '0.75rem', marginTop: '1.25rem' }}>
            <button
              type="button"
              className="btn-accent"
              disabled={save.isPending}
              onClick={() => save.mutate(result)}
            >
              {save.isPending ? 'Saving...' : 'Save as new deck'}
            </button>
            {save.isError && (
              <span style={{ color: '#c00' }}>
                {save.error instanceof Error ? save.error.message : 'Saving failed.'}
              </span>
            )}
          </div>
        </section>
      )}
    </main>
  );
};

export const getServerSideProps = async () => ({ props: {} });

export default GeneratePage;
