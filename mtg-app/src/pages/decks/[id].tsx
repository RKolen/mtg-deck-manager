/**
 * Deck editor + analysis page — Phases 4 and 5.
 *
 * All card/deck data is fetched at runtime via GraphQL.
 * Tabs: Editor, Playstyle (notes and combos), Analysis, Lands, Suggestions,
 * Meta and Simulate.
 *
 * Route: /decks/:id  (Next.js dynamic route via [id].tsx)
 */

import React, { useState, useMemo, useRef, useEffect } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  Legend,
  ResponsiveContainer,
  PieChart,
  Pie,
  Cell,
  CartesianGrid,
} from 'recharts';

import {
  fetchDeckBySlug,
  fetchFormats,
  fetchDeckCardsWithCards,
  fetchDeckMaybeCards,
  moveDeckCard,
  fetchCollectionCards,
  collectionPrintingId,
  collectionOwnedQty,
  upsertCollectionCard,
  findCardsByName,
  addCardToDeck,
  setCardQuantityInDeck,
  setDeckCardFoil,
  setDeckCardSwapFor,
  removeCardFromDeck,
  restoreDeckSlot,
  updateDeck,
} from '../../services/drupalApi';
import CommanderPicker from '../../components/CommanderPicker';
import DeckTokensPanel from '../../components/DeckTokensPanel';
import CopyCardListButton from '../../components/CopyCardListButton';
import { countCards, formatCardList, missingEntries } from '../../utils/cardList';
import DeckValueList from '../../components/DeckValueList';
import LandBasePanel from '../../components/LandBasePanel';
import { invalidateInventoryQueries } from '../../services/queryCache';
import { ManaCost } from '../../components/design/Mana';
import DeckPlaystyle from '../../components/DeckPlaystyle';
import PrintingFilter, {
  EMPTY_PRINTING_FILTER,
  matchesPrintingFilter,
} from '../../components/PrintingFilter';
import { useTheme } from '../../context/ThemeContext';
import { cardImageSrc } from '../../utils/cardImage';
import { formatPrice, priceFor, slotUnitPrice } from '../../utils/prices';
import {
  chartAxisProps,
  chartTooltipProps,
  useChartTheme,
} from '../../utils/chartTheme';
import { fetchCardSuggestions, type CardSuggestion } from '../../services/deckSuggestions';
import { fetchDeckCoaching, type DeckCoachMetrics } from '../../services/deckCoach';
import {
  runSimulation,
  fetchSimulationHistory,
  type SimulationResult,
  type SimulationHistoryEntry,
  type SimDeckCard,
  type TopKiller,
  type GameLog,
} from '../../services/simulationApi';
import {
  fetchMetaDecks,
  fetchMatchupAdvice,
  classifyPlays,
  type MetaDeck,
  type MatchupAdvice,
  type ArchetypeProbability,
} from '../../services/metaApi';
import type { CollectionCard, DeckBoard, DeckCardWithCard, DeckCommander } from '../../types/drupal';
import { COMMANDER_SLOT, PARTNER_SLOT, cardPrintingsPath } from '../../utils/slugify';
import { allowsPartner, partnerLabel } from '../../utils/partnerRules';
import {
  ALL_COLORS,
  COLOR_LABEL,
  mainDeck,
  sideboard,
  isCompanionCard,
  totalCount,
  cardTypeDistribution,
  cmcHistogram,
  averageCmc,
  manaColorDistribution,
  manaRequirement,
  effectiveManaSources,
  totalManaSources,
  manaHandProbability,
  manaColoredCardRatio,
  maxCopiesForCard,
  deckListAllowance,
  isMainDeckSizeOk,
  isLegalManaValue,
  usesCommanderCard,
  isTinyLeadersFormat,
  isLand,
  getOracleText,
  canAddToMain,
  nonRulebreakerMainCount,
  evaluateDeckLegality,
  type MtgColor,
  groupDeckCardsByType,
} from '../../utils/deckAnalysis';
import { LegalityBadge } from '../../components/design/LegalityBadge';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Color constants
// ---------------------------------------------------------------------------

const RECHARTS_COLORS: Record<MtgColor, string> = {
  W: '#e8d9a8',
  U: '#4a90d9',
  B: '#6b7280',
  R: '#d9534f',
  G: '#5cb85c',
};

const TYPE_COLORS: Record<string, string> = {
  Land: '#a0c080',
  Creature: '#4a90d9',
  Artifact: '#9aa3ad',
  Enchantment: '#88cc88',
  Planeswalker: '#cc8844',
  Instant: '#5599cc',
  Sorcery: '#cc5555',
  Other: '#7a8490',
};

const PCT_FMT = (v: number): string => `${v.toFixed(1)}%`;

const SUMMARY_CARD: React.CSSProperties = {
  background: 'var(--bg-2)',
  border: '1px solid var(--line)',
  borderRadius: 4,
  padding: '0.5rem 0.75rem',
  color: 'var(--ink)',
};

const TABLE_HEAD: React.CSSProperties = {
  background: 'var(--bg-2)',
  color: 'var(--ink)',
};

const TABLE_ROW_BORDER: React.CSSProperties = {
  borderTop: '1px solid var(--line)',
};

// ---------------------------------------------------------------------------
// Editor tab
// ---------------------------------------------------------------------------

interface EditorProps {
  deckId: string;
  deckSlug: string;
  cards: DeckCardWithCard[];
  /** Maybeboard slots. Never counted toward size, legality or value. */
  maybeCards?: DeckCardWithCard[];
  format: string;
  deckIsFoil: boolean;
  commander?: DeckCommander | null;
  commanderFoil?: boolean;
  /** Second commander (Partner, Friends forever, Background, Doctor's companion). */
  partner?: DeckCommander | null;
  partnerFoil?: boolean;
}

type OwnedCounts = { owned: number; foil: number };

function ownedForFinish(counts: OwnedCounts | undefined, foil: boolean): number {
  if (counts == null) {
    return 0;
  }
  return foil ? counts.foil : counts.owned;
}

function ownedTotal(counts: OwnedCounts | undefined): number {
  if (counts == null) {
    return 0;
  }
  return counts.owned + counts.foil;
}

function titleMatchRank(title: string, needle: string): number {
  const t = title.toLowerCase();
  if (t === needle) {
    return 0;
  }
  if (needle !== '' && t.startsWith(needle)) {
    return 1;
  }
  return 2;
}

const ownedQtyInputStyle: React.CSSProperties = {
  width: 48,
  textAlign: 'center',
  padding: '2px 4px',
  color: 'var(--ink)',
  background: 'var(--bg)',
  border: '1px solid var(--line)',
};

function OwnedAmountControl({
  cardId,
  cardName,
  ownedQty,
  foil,
  onCommit,
}: {
  cardId: string;
  cardName: string;
  ownedQty: number;
  foil: boolean;
  onCommit: (
    cardId: string,
    cardName: string,
    quantity: number,
    foil: boolean,
  ) => void;
}): React.ReactElement {
  const [text, setText] = useState(String(ownedQty));
  const focused = useRef(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const metaRef = useRef({ cardId, cardName, ownedQty, foil });
  useEffect(() => {
    metaRef.current = { cardId, cardName, ownedQty, foil };
  });

  // Another card or finish: show its count (adjusted during render) and drop
  // a pending edit of the previous one.
  const slotKey = `${cardId}|${foil}`;
  const [textFor, setTextFor] = useState(slotKey);
  if (textFor !== slotKey) {
    setTextFor(slotKey);
    setText(String(ownedQty));
  }
  useEffect(() => {
    if (debounceRef.current != null) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    focused.current = false;
  }, [slotKey]);

  useEffect(() => {
    if (!focused.current) {
      setText(String(ownedQty));
    }
  }, [ownedQty]);

  function commit(raw: string): void {
    const next = Math.max(0, Number.parseInt(raw, 10) || 0);
    setText(String(next));
    const meta = metaRef.current;
    if (next !== meta.ownedQty) {
      onCommit(meta.cardId, meta.cardName, next, meta.foil);
    }
  }

  return (
    <label
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        margin: '0.35rem 0 0',
        fontSize: 13,
      }}
    >
      <span>In collection{foil ? ' (foil)' : ''}</span>
      <input
        type="number"
        min={0}
        value={text}
        onFocus={() => {
          focused.current = true;
        }}
        onBlur={() => {
          focused.current = false;
          if (debounceRef.current != null) {
            clearTimeout(debounceRef.current);
            debounceRef.current = null;
          }
          commit(text);
        }}
        onChange={e => {
          const value = e.target.value;
          setText(value);
          if (debounceRef.current != null) {
            clearTimeout(debounceRef.current);
          }
          debounceRef.current = setTimeout(() => {
            debounceRef.current = null;
            commit(value);
          }, 400);
        }}
        onKeyDown={e => {
          if (e.key === 'Enter') {
            (e.target as HTMLInputElement).blur();
          }
        }}
        style={ownedQtyInputStyle}
        aria-label="Collection owned amount"
      />
    </label>
  );
}

function FoilToggle({
  isFoil,
  disabled,
  onToggle,
  flush = false,
}: {
  isFoil: boolean;
  disabled?: boolean;
  onToggle: () => void;
  flush?: boolean;
}): React.ReactElement {
  return (
    <button
      type="button"
      aria-pressed={isFoil}
      disabled={disabled}
      onClick={e => {
        e.stopPropagation();
        onToggle();
      }}
      title={
        isFoil
          ? 'Foil. Click to use the regular finish.'
          : 'Regular finish. Click to mark this slot as foil.'
      }
      style={{
        marginLeft: flush ? 0 : 8,
        fontSize: 10,
        fontWeight: 700,
        letterSpacing: '0.06em',
        padding: '2px 7px',
        border: isFoil ? '1px solid var(--accent)' : '1px dashed var(--line-2)',
        background: isFoil ? 'var(--accent)' : 'transparent',
        color: isFoil ? 'var(--bg)' : 'var(--ink)',
        cursor: disabled ? 'wait' : 'pointer',
      }}
    >
      {isFoil ? 'FOIL' : 'REGULAR'}
    </button>
  );
}

const DeckEditor: React.FC<EditorProps> = ({
  deckId,
  deckSlug,
  cards,
  maybeCards = [],
  format,
  deckIsFoil,
  commander,
  commanderFoil = false,
  partner = null,
  partnerFoil = false,
}) => {
  const { currency, usdToEur } = useTheme();
  const [search, setSearch] = useState('');
  const [searchResults, setSearchResults] = useState<
    {
      id: string;
      title: string;
      setCode: string;
      setName: string;
      collectorNumber: string;
      priceUsd: string | null;
      priceEur: string | null;
      cmc: number;
      typeLine: string;
      oracleText: string;
      fullArt: boolean;
      borderColor: string;
    }[]
  >([]);
  const [searching, setSearching] = useState(false);
  const [printingFilter, setPrintingFilter] = useState(EMPTY_PRINTING_FILTER);
  const lastSearchName = useRef('');
  const [addOwnedAmount, setAddOwnedAmount] = useState('');
  const [selectedSlotId, setSelectedSlotId] = useState<string | null>(null);
  const qc = useQueryClient();

  const { data: collectionCards = [] } = useQuery<CollectionCard[]>({
    queryKey: ['collectionCards'],
    queryFn: fetchCollectionCards,
    staleTime: 60_000,
  });

  // Owned copies per card name, any printing and finish (for buy lists).
  const ownedByName = useMemo(() => {
    const map = new Map<string, number>();
    for (const cc of collectionCards) {
      const name = (cc.attributes.field_card_title ?? '').toLowerCase();
      if (name !== '') {
        map.set(name, (map.get(name) ?? 0) + collectionOwnedQty(cc));
      }
    }
    return map;
  }, [collectionCards]);

  const ownedByCardId = useMemo(() => {
    const map = new Map<string, OwnedCounts>();
    for (const cc of collectionCards) {
      const cardId = collectionPrintingId(cc);
      if (cardId == null) {
        continue;
      }
      map.set(cardId, {
        owned: cc.attributes.field_quantity_owned ?? 0,
        foil: cc.attributes.field_quantity_foil ?? 0,
      });
    }
    return map;
  }, [collectionCards]);

  const selectedSlot =
    cards.find(c => c.id === selectedSlotId)
    ?? maybeCards.find(c => c.id === selectedSlotId)
    ?? null;

  function collectionEntry(cardId: string): CollectionCard | undefined {
    return collectionCards.find(cc => collectionPrintingId(cc) === cardId);
  }

  function patchCollectionOwned(
    list: CollectionCard[],
    cardId: string,
    cardName: string,
    quantityOwned: number,
    quantityFoil: number,
    existingId?: string,
  ): CollectionCard[] {
    const idx = list.findIndex(cc => collectionPrintingId(cc) === cardId);
    if (idx < 0) {
      return [
        ...list,
        {
          id: existingId ?? `optimistic-${cardId}`,
          type: 'node--collection_card',
          attributes: {
            field_quantity_owned: quantityOwned,
            field_quantity_foil: quantityFoil,
            field_card_title: cardName,
          },
          relationships: {
            field_card: {
              data: { id: cardId, type: 'node--mtg_card' },
            },
          },
        },
      ];
    }
    const prev = list[idx]!;
    const next = [...list];
    next[idx] = {
      ...prev,
      id: existingId ?? prev.id,
      attributes: {
        ...prev.attributes,
        field_quantity_owned: quantityOwned,
        field_quantity_foil: quantityFoil,
      },
    };
    return next;
  }

  const updateQty = useMutation({
    mutationFn: ({ slotId, qty }: { slotId: string; qty: number }) =>
      setCardQuantityInDeck(slotId, qty, deckId, cards),
    onSuccess: () => {
      // Deck slot edits never change the collection.
      void invalidateInventoryQueries(qc, { deckId, keepCollectionList: true });
    },
  });

  /** Last slot removed with "x", for Undo. */
  const [lastRemoved, setLastRemoved] = useState<DeckCardWithCard | null>(null);

  const remove = useMutation({
    mutationFn: ({ slotId }: { slotId: string }) =>
      removeCardFromDeck(slotId, deckId, cards),
    onSuccess: (_data, vars) => {
      if (selectedSlotId === vars.slotId) {
        setSelectedSlotId(null);
      }
      const slot = cards.find(c => c.id === vars.slotId) ?? maybeCards.find(c => c.id === vars.slotId);
      setLastRemoved(slot ?? null);
      // Deck slot edits never change the collection.
      void invalidateInventoryQueries(qc, { deckId, keepCollectionList: true });
    },
  });

  const undoRemove = useMutation({
    mutationFn: (slot: DeckCardWithCard) => restoreDeckSlot(deckId, slot),
    onSuccess: () => {
      setLastRemoved(null);
      void invalidateInventoryQueries(qc, { deckId, keepCollectionList: true });
    },
  });

  // The Undo offer goes away after a while.
  useEffect(() => {
    if (lastRemoved == null) {
      return undefined;
    }
    const timer = setTimeout(() => setLastRemoved(null), 15000);
    return () => clearTimeout(timer);
  }, [lastRemoved]);

  const setFoil = useMutation({
    mutationFn: ({ slotId, foil }: { slotId: string; foil: boolean }) =>
      setDeckCardFoil(deckId, slotId, foil),
    onSuccess: () => {
      // Deck slot edits never change the collection.
      void invalidateInventoryQueries(qc, { deckId, keepCollectionList: true });
    },
  });

  const setSwapFor = useMutation({
    mutationFn: ({ slotId, cardId }: { slotId: string; cardId: string | null }) =>
      setDeckCardSwapFor(deckId, slotId, cardId),
    onSuccess: () => {
      // Deck slot edits never change the collection.
      void invalidateInventoryQueries(qc, { deckId, keepCollectionList: true });
    },
  });

  const moveSlot = useMutation({
    mutationFn: ({ slotId, board }: { slotId: string; board: DeckBoard }) =>
      moveDeckCard(deckId, slotId, board),
    onSuccess: () => {
      // Deck slot edits never change the collection.
      void invalidateInventoryQueries(qc, { deckId, keepCollectionList: true });
    },
  });

  const setCommanderFoil = useMutation({
    mutationFn: (foil: boolean) => updateDeck(deckId, { commanderFoil: foil }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['deck'] });
    },
  });
  const setPartnerFoil = useMutation({
    mutationFn: (foil: boolean) => updateDeck(deckId, { partnerFoil: foil }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['deck'] });
    },
  });

  // Second commander: only for commanders with Partner, Friends forever,
  // Choose a Background, Doctor's companion (or a Time Lord Doctor).
  const commanderPair = commander != null
    ? { title: commander.title, typeLine: commander.field_type_line, oracleText: commander.field_oracle_text }
    : null;
  const canHavePartner = commanderPair != null && allowsPartner(commanderPair);
  const partnerSlotLabel = commanderPair != null ? partnerLabel(commanderPair) : 'Partner';
  const extraCommanders = partner != null ? 1 : 0;

  /** Sidebar card for the commander or the partner. */
  function renderCommanderCard(
    card: DeckCommander,
    foil: boolean,
    slotId: string,
    foilMutation: { isPending: boolean; mutate: (foil: boolean) => void },
  ): React.ReactNode {
    const href = cardPrintingsPath(card.title, { printing: card.id, cmc: card.field_cmc, deckId, slotId, from: deckSlug, foil });
    return (
      <div>
        <Link href={href}>
          <img
            src={cardImageSrc({ field_image_uri: card.field_image_uri })}
            alt={card.title}
            style={{ width: '100%', borderRadius: 8, display: 'block' }}
          />
        </Link>
        <p style={{ margin: '0.65rem 0 0.25rem', fontWeight: 700 }}>
          <Link href={href} style={{ color: 'inherit', textDecoration: 'none' }}>
            {card.title}
          </Link>
        </p>
        <p style={{ margin: '0 0 0.35rem', fontSize: 13, opacity: 0.9 }}>
          {(card.field_set_name || card.field_set_code || 'Unknown set')}
          {card.field_set_code !== '' ? ` (${card.field_set_code.toUpperCase()}` : ''}
          {card.field_collector_number ? ` #${card.field_collector_number}` : ''}
          {card.field_set_code !== '' ? ')' : ''}
        </p>
        <p style={{ margin: '0 0 0.5rem', fontSize: 13 }}>
          {formatPrice(priceFor(card, currency, false), currency)}
          {priceFor(card, currency, true) != null && (
            <>
              {' · foil '}
              {formatPrice(priceFor(card, currency, true), currency)}
            </>
          )}
        </p>
        <div style={{ margin: '0 0 0.35rem 0' }}>
          <FoilToggle
            flush
            isFoil={foil}
            disabled={foilMutation.isPending}
            onToggle={() => foilMutation.mutate(!foil)}
          />
        </div>
        <OwnedAmountControl
          cardId={card.id}
          cardName={card.title}
          ownedQty={ownedForFinish(ownedByCardId.get(card.id), foil)}
          foil={foil}
          onCommit={commitOwnedAmount}
        />
        <p style={{ margin: '0.5rem 0 0', fontSize: 12 }}>
          <Link href={href} style={{ color: 'var(--accent)' }}>
            Change printing
          </Link>
        </p>
      </div>
    );
  }

  const setOwned = useMutation({
    mutationFn: ({
      cardId,
      cardName,
      quantityOwned,
      quantityFoil,
      existingId,
    }: {
      cardId: string;
      cardName: string;
      quantityOwned: number;
      quantityFoil: number;
      existingId?: string;
    }) =>
      upsertCollectionCard(
        cardId,
        cardName,
        quantityOwned,
        quantityFoil,
        existingId,
      ),
    onMutate: async ({
      cardId,
      cardName,
      quantityOwned,
      quantityFoil,
      existingId,
    }) => {
      await qc.cancelQueries({ queryKey: ['collectionCards'] });
      const prev = qc.getQueryData<CollectionCard[]>(['collectionCards']);
      qc.setQueryData<CollectionCard[]>(['collectionCards'], old =>
        patchCollectionOwned(
          old ?? [],
          cardId,
          cardName,
          quantityOwned,
          quantityFoil,
          existingId,
        ),
      );
      return { prev };
    },
    onError: (_err, _vars, ctx) => {
      if (ctx?.prev != null) {
        qc.setQueryData(['collectionCards'], ctx.prev);
      }
    },
    onSuccess: (saved, { cardId, cardName, quantityOwned, quantityFoil }) => {
      qc.setQueryData<CollectionCard[]>(['collectionCards'], old => {
        const withoutTemp = (old ?? []).filter(
          cc =>
            !(
              cc.id.startsWith('optimistic-')
              && collectionPrintingId(cc) === cardId
            ),
        );
        return patchCollectionOwned(
          withoutTemp,
          cardId,
          cardName,
          quantityOwned,
          quantityFoil,
          saved.id,
        );
      });
      void qc.invalidateQueries({ queryKey: ['collectionValue'] });
    },
  });

  function commitOwnedAmount(
    cardId: string,
    cardName: string,
    quantity: number,
    foil: boolean,
  ): void {
    const qty = Math.max(0, Number(quantity) || 0);
    const counts = ownedByCardId.get(cardId);
    const existing = collectionEntry(cardId);
    const existingId =
      existing?.id != null && !existing.id.startsWith('optimistic-')
        ? existing.id
        : undefined;
    setOwned.mutate({
      cardId,
      cardName,
      quantityOwned: foil ? (counts?.owned ?? 0) : qty,
      quantityFoil: foil ? qty : (counts?.foil ?? 0),
      existingId,
    });
  }

  const addCard = useMutation({
    mutationFn: async ({
      cardId,
      cardName,
      isSideboard,
      foil,
      board,
    }: {
      cardId: string;
      cardName: string;
      isSideboard: boolean;
      foil?: boolean;
      board?: DeckBoard;
    }) => {
      await addCardToDeck(
        deckId,
        cardId,
        isSideboard,
        board === 'maybe' ? maybeCards : cards,
        cardName,
        foil ?? deckIsFoil,
        board,
      );
      const ownedRaw = addOwnedAmount.trim();
      if (ownedRaw !== '') {
        const ownedQty = Math.max(0, Number.parseInt(ownedRaw, 10) || 0);
        const finishFoil = foil ?? deckIsFoil;
        const counts = ownedByCardId.get(cardId);
        const existing = collectionEntry(cardId);
        const existingId =
          existing?.id != null && !existing.id.startsWith('optimistic-')
            ? existing.id
            : undefined;
        await upsertCollectionCard(
          cardId,
          cardName,
          finishFoil ? (counts?.owned ?? 0) : ownedQty,
          finishFoil ? ownedQty : (counts?.foil ?? 0),
          existingId,
        );
      }
    },
    onSuccess: () => {
      // Search results stay open: clearing them made the deck list jump up
      // under the mouse, so the next click could hit a row's remove button.
      void invalidateInventoryQueries(qc, { deckId });
    },
  });

  async function handleSearch(): Promise<void> {
    if (search.trim() === '') return;
    setSearching(true);
    try {
      const q = search.trim();
      const qLower = q.toLowerCase();
      if (qLower !== lastSearchName.current) {
        lastSearchName.current = qLower;
        setPrintingFilter(EMPTY_PRINTING_FILTER);
      }
      const results = await findCardsByName(q, { contains: true });
      const mapped = results.map(r => ({
        id: r.id,
        title: r.attributes.title,
        setCode: r.attributes.field_set_code ?? '',
        setName: r.attributes.field_set_name ?? '',
        collectorNumber: r.attributes.field_collector_number ?? '',
        priceUsd: r.attributes.field_price_usd ?? r.attributes.field_price_usd_foil ?? null,
        priceEur: r.attributes.field_price_eur ?? r.attributes.field_price_eur_foil ?? null,
        cmc: r.attributes.field_cmc ?? 0,
        typeLine: r.attributes.field_type_line ?? '',
        oracleText: getOracleText(r.attributes),
        fullArt: Boolean(r.attributes.field_full_art),
        borderColor: r.attributes.field_border_color ?? '',
      }));
      const seen = new Set(mapped.map(r => r.id));
      for (const cc of collectionCards) {
        if (collectionOwnedQty(cc) < 1) {
          continue;
        }
        const title = (cc.attributes.field_card_title ?? '').toLowerCase();
        if (title !== qLower && !title.includes(qLower)) {
          continue;
        }
        const id = collectionPrintingId(cc);
        if (id == null || seen.has(id)) {
          continue;
        }
        seen.add(id);
        mapped.push({
          id,
          title: cc.attributes.field_card_title ?? q,
          setCode: cc.attributes.field_set_code ?? '',
          setName: cc.attributes.field_set_name ?? '',
          collectorNumber: cc.attributes.field_collector_number ?? '',
          priceUsd: cc.attributes.field_price_usd ?? cc.attributes.field_price_usd_foil ?? null,
          priceEur: cc.attributes.field_price_eur ?? cc.attributes.field_price_eur_foil ?? null,
          cmc: cc.attributes.field_cmc ?? 0,
          typeLine: cc.attributes.field_type_line ?? '',
          oracleText: '',
          fullArt: Boolean(cc.attributes.field_full_art),
          borderColor: cc.attributes.field_border_color ?? '',
        });
      }
      mapped.sort((a, b) => {
        const oa = ownedTotal(ownedByCardId.get(a.id));
        const ob = ownedTotal(ownedByCardId.get(b.id));
        if ((oa > 0) !== (ob > 0)) {
          return oa > 0 ? -1 : 1;
        }
        const ra = titleMatchRank(a.title, qLower);
        const rb = titleMatchRank(b.title, qLower);
        if (ra !== rb) {
          return ra - rb;
        }
        if (a.title !== b.title) {
          return a.title.localeCompare(b.title);
        }
        const pa = Number.parseFloat((currency === 'EUR' ? a.priceEur : a.priceUsd) ?? '') || 0;
        const pb = Number.parseFloat((currency === 'EUR' ? b.priceEur : b.priceUsd) ?? '') || 0;
        return pb - pa;
      });
      setSearchResults(mapped);
    } finally {
      setSearching(false);
    }
  }

  const filteredSearchResults = useMemo(
    () =>
      searchResults.filter(r =>
        matchesPrintingFilter(
          {
            field_set_code: r.setCode,
            field_set_name: r.setName,
            field_collector_number: r.collectorNumber,
            field_full_art: r.fullArt,
            field_border_color: r.borderColor,
          },
          printingFilter,
        ),
      ),
    [searchResults, printingFilter],
  );

  const main = mainDeck(cards);
  const sb = sideboard(cards);
  const mainCount = totalCount(main);
  const sbCount = totalCount(sb);
  const maybeCount = totalCount(maybeCards);
  const maybeMissingCost = maybeCards.reduce((sum, dc) => {
    const owned = ownedForFinish(ownedByCardId.get(dc.card.id), dc.isFoil);
    const missing = Math.max(0, dc.quantity - owned);
    return sum + missing * slotUnitPrice(dc.card, currency, dc.isFoil, usdToEur);
  }, 0);
  const allowance = deckListAllowance(format, cards, extraCommanders);
  // A companion only counts from the sideboard; flag one left in the main.
  const mainCompanion = allowance.companion == null
    ? main.find(dc => isCompanionCard(dc.card))?.card ?? null
    : null;
  const showCommander = usesCommanderCard(format);
  const commanderLabel = isTinyLeadersFormat(format) ? 'Tiny Leader' : 'Commander';
  const nonRbMain = nonRulebreakerMainCount(cards);
  const mainOk = isMainDeckSizeOk(format, mainCount, {
    nonRulebreakerCount: nonRbMain,
    cards,
    extraCommanders,
  });
  const mainOver = allowance.mainHardMax && nonRbMain > allowance.mainTarget;
  const sbSoftMax = allowance.sideboardSoftMax;
  const sbOverSoft = sbSoftMax != null && sbCount > sbSoftMax;
  const maxMv = allowance.maxManaValue;
  const illegalMvCount = cards.filter(
    dc => !isLegalManaValue(dc.card.field_type_line ?? '', dc.card.field_cmc, format),
  ).length;
  const legality = evaluateDeckLegality(format, cards, commander ?? null, partner ?? null);
  const copiesByName = new Map<string, number>();
  for (const slot of cards) {
    copiesByName.set(
      slot.card.title,
      (copiesByName.get(slot.card.title) ?? 0) + slot.quantity,
    );
  }
  for (const c of [commander, partner]) {
    if (c != null) {
      copiesByName.set(c.title, (copiesByName.get(c.title) ?? 0) + 1);
    }
  }
  // Cards a maybeboard candidate can be marked to replace, one per name: the
  // main deck, or another maybeboard card it is an alternative to.
  const byTitle = (list: DeckCardWithCard[]): [string, string][] =>
    [...new Map(list.map(dc => [dc.card.title, dc.card.id])).entries()]
      .sort(([a], [b]) => a.localeCompare(b));
  const swapTargets = byTitle(main);
  const maybeSwapTargets = byTitle(maybeCards);

  /** The "swap for" line under a maybeboard card. */
  function renderSwapFor(dc: DeckCardWithCard): React.ReactNode {
    const target = dc.swapFor ?? null;
    const otherMaybe = maybeSwapTargets.filter(([title]) => title !== dc.card.title);
    const allTargets = [...swapTargets, ...otherMaybe];
    const known = target != null && allTargets.some(([title]) => title === target.title);
    const GONE = '__gone';
    const value = target == null ? '' : known ? target.title : GONE;
    return (
      <label
        style={{
          display: 'inline-flex',
          gap: 6,
          alignItems: 'center',
          opacity: target == null ? 0.7 : 1,
        }}
      >
        <span aria-hidden="true">↳</span>
        Swap for
        <select
          value={value}
          disabled={setSwapFor.isPending}
          onChange={e => {
            const title = e.target.value;
            if (title === GONE) return;
            const cardId = allTargets.find(([t]) => t === title)?.[1] ?? null;
            setSwapFor.mutate({ slotId: dc.id, cardId });
          }}
          style={{ fontSize: '0.8rem', maxWidth: 260 }}
        >
          <option value="">—</option>
          {target != null && !known && (
            <option value={GONE}>{target.title} (no longer in this deck)</option>
          )}
          <optgroup label="Main deck">
            {swapTargets.map(([title]) => (
              <option key={title} value={title}>{title}</option>
            ))}
          </optgroup>
          {otherMaybe.length > 0 && (
            <optgroup label="Maybe board">
              {otherMaybe.map(([title]) => (
                <option key={`maybe-${title}`} value={title}>{title}</option>
              ))}
            </optgroup>
          )}
        </select>
      </label>
    );
  }

  function renderTypeGroups(
    list: DeckCardWithCard[],
    keyPrefix: string,
    heading: 'h3' | 'h4' = 'h3',
  ): React.ReactNode {
    const Heading = heading;
    return groupDeckCardsByType(list).map(group => {
      const groupCount = totalCount(group.cards);
      return (
        <section key={`${keyPrefix}-${group.label}`} style={{ marginBottom: '1.25rem' }}>
          <Heading
            style={{
              margin: '0 0 0.4rem',
              borderBottom: heading === 'h3' ? '2px solid var(--line)' : '1px solid var(--line)',
              paddingBottom: '0.25rem',
              color: 'var(--ink)',
              fontSize: heading === 'h4' ? '1rem' : undefined,
            }}
          >
            {group.label}
            <span style={{ marginLeft: 8, color: 'var(--ink)', fontWeight: 'normal', fontSize: '0.9rem' }}>
              ({groupCount})
            </span>
          </Heading>
          <table style={{ width: '100%', borderCollapse: 'collapse', color: 'var(--ink)' }}>
            <thead>
              <tr style={{ borderBottom: '1px solid var(--line)' }}>
                <th style={{ textAlign: 'left', padding: '0.2rem 0.5rem', color: 'var(--ink)' }}>Card</th>
                <th style={{ padding: '0.2rem 0.5rem', color: 'var(--ink)' }}>Qty</th>
                <th style={{ padding: '0.2rem 0.5rem', color: 'var(--ink)' }}>Move</th>
                <th style={{ padding: '0.2rem 0.5rem', color: 'var(--ink)' }}>Del</th>
              </tr>
            </thead>
            <tbody>{group.cards.map(dc => renderRow(dc))}</tbody>
          </table>
        </section>
      );
    });
  }

  function renderRow(dc: DeckCardWithCard): React.ReactNode {
    const oracleText = getOracleText(dc.card);
    const maxCopies = maxCopiesForCard(
      dc.card.field_type_line ?? '',
      oracleText,
      format,
      dc.card.field_restricted_formats,
    );
    const isMaybe = dc.board === 'maybe';
    const namedQty = copiesByName.get(dc.card.title) ?? dc.quantity;
    const atMax = !isMaybe && namedQty >= maxCopies;
    const mainFull = !canAddToMain(format, nonRbMain, oracleText);
    const sizeBlocked = !isMaybe && !dc.isSideboard && mainFull;
    const moveBlocked = (isMaybe || dc.isSideboard) && mainFull;
    const moveTitle = moveBlocked
      ? `Main deck is limited to ${allowance.mainTarget} cards`
      : undefined;
    const mvLegal = isLegalManaValue(
      dc.card.field_type_line ?? '',
      dc.card.field_cmc,
      format,
    );
    const setCode = (dc.card.field_set_code ?? '').toUpperCase();
    const setName = dc.card.field_set_name ?? '';
    const setTitle = [setCode, setName].filter(Boolean).join(' — ');
    const ownedQty = ownedForFinish(ownedByCardId.get(dc.card.id), dc.isFoil);
    const notOwned = ownedQty < 1;
    const selected = selectedSlotId === dc.id;
    return (
      <React.Fragment key={dc.id}>
      <tr
        onClick={() => setSelectedSlotId(dc.id)}
        style={{
          background: selected ? 'var(--bg-2)' : undefined,
          outline: selected ? '1px solid var(--accent)' : undefined,
          cursor: 'pointer',
        }}
      >
        <td style={{ padding: '0.25rem 0.5rem' }}>
          <Link
            href={cardPrintingsPath(dc.card.title, {
              printing: dc.card.id,
              cmc: dc.card.field_cmc,
              deckId,
              slotId: dc.id,
              from: deckSlug,
              foil: dc.isFoil,
            })}
            onClick={e => e.stopPropagation()}
            style={{
              color: mvLegal ? 'inherit' : 'var(--neg)',
              textDecoration: 'none',
              fontWeight: 'bold',
            }}
            title={
              mvLegal
                ? undefined
                : `Mana value ${dc.card.field_cmc ?? 0} exceeds format max ${maxMv}`
            }
          >
            {dc.card.title}
          </Link>
          {setCode !== '' && (
            <span
              title={setTitle}
              style={{
                marginLeft: 8,
                fontSize: '0.75rem',
                color: 'var(--ink)',
                opacity: 0.85,
                fontFamily: 'var(--mono)',
              }}
            >
              [{setCode}]
            </span>
          )}
          <span style={{ marginLeft: 8, display: 'inline-flex', verticalAlign: 'middle' }}>
            <ManaCost cost={dc.card.field_mana_cost} size={14} />
          </span>
          <FoilToggle
            isFoil={dc.isFoil}
            disabled={setFoil.isPending}
            onToggle={() => setFoil.mutate({ slotId: dc.id, foil: !dc.isFoil })}
          />
          {notOwned ? (
            <span
              style={{
                marginLeft: 8,
                fontSize: 11,
                opacity: 0.65,
              }}
            >
              not owned
            </span>
          ) : (
            <span
              style={{
                marginLeft: 8,
                fontSize: 11,
                opacity: 0.65,
              }}
            >
              owned {ownedQty}
            </span>
          )}
        </td>
        <td
          style={{ padding: '0.25rem 0.5rem', textAlign: 'center', whiteSpace: 'nowrap' }}
          onClick={e => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={() => updateQty.mutate({ slotId: dc.id, qty: dc.quantity - 1 })}
            disabled={dc.quantity <= 1}
            style={{ width: 24 }}
          >
            -
          </button>
          <span style={{ margin: '0 0.5rem', color: 'var(--ink)' }}>{dc.quantity}</span>
          <button
            type="button"
            onClick={() => updateQty.mutate({ slotId: dc.id, qty: dc.quantity + 1 })}
            disabled={atMax || sizeBlocked}
            title={
              sizeBlocked
                ? `Main deck is limited to ${allowance.mainTarget} cards`
                : atMax
                  ? `Max ${maxCopies === Infinity ? 'unlimited' : maxCopies} copies`
                  : undefined
            }
            style={{ width: 24 }}
          >
            +
          </button>
        </td>
        <td
          style={{ padding: '0.25rem 0.5rem', textAlign: 'center', whiteSpace: 'nowrap' }}
          onClick={e => e.stopPropagation()}
        >
          {(isMaybe || dc.isSideboard) && (
            <button
              type="button"
              onClick={() => moveSlot.mutate({ slotId: dc.id, board: 'main' })}
              disabled={moveBlocked || moveSlot.isPending}
              style={{ fontSize: '0.75rem' }}
              title={moveTitle ?? 'Move to main'}
            >
              To main
            </button>
          )}
          {(isMaybe || !dc.isSideboard) && (
            <button
              type="button"
              onClick={() => moveSlot.mutate({ slotId: dc.id, board: 'side' })}
              disabled={moveSlot.isPending}
              style={{ fontSize: '0.75rem', marginLeft: isMaybe ? 4 : 0 }}
              title="Move to sideboard"
            >
              To SB
            </button>
          )}
          {!isMaybe && (
            <button
              type="button"
              onClick={() => moveSlot.mutate({ slotId: dc.id, board: 'maybe' })}
              disabled={moveSlot.isPending}
              style={{ fontSize: '0.75rem', marginLeft: 4 }}
              title="Move to the maybeboard (not counted in the deck)"
            >
              Maybe
            </button>
          )}
        </td>
        <td style={{ padding: '0.25rem 0.5rem', textAlign: 'center' }} onClick={e => e.stopPropagation()}>
          <button
            type="button"
            onClick={() => remove.mutate({ slotId: dc.id })}
            aria-label="Remove card"
          >
            x
          </button>
        </td>
      </tr>
      {isMaybe && (
        <tr style={{ background: selected ? 'var(--bg-2)' : undefined }}>
          <td
            colSpan={4}
            style={{ padding: '0 0.5rem 0.4rem 1.25rem', fontSize: '0.8rem' }}
            onClick={e => e.stopPropagation()}
          >
            {renderSwapFor(dc)}
          </td>
        </tr>
      )}
      </React.Fragment>
    );
  }

  return (
    <div style={{ display: 'flex', gap: 24, alignItems: 'flex-start' }}>
      <div style={{ flex: 1, minWidth: 0 }}>
      {/* Card count banner. Hard-cap formats omit +; constructed stays 60+. */}
      <p style={{ fontWeight: 'bold', margin: '0 0 0.75rem' }}>
        <span
          style={{
            color: mainOver
              ? 'var(--neg)'
              : mainOk
                ? 'var(--pos)'
                : 'var(--ink)',
          }}
        >
          Main: {mainCount} / {allowance.mainTarget}
          {allowance.mainHardMax ? '' : '+'}
          {allowance.companionBonus > 0 && (
            <span style={{ opacity: 0.7 }}> ({allowance.companion} companion)</span>
          )}
        </span>
        {'  |  '}
        <span
          style={{
            color: sbOverSoft
              ? 'var(--warn)'
              : sbCount > 0
                ? 'var(--pos)'
                : 'var(--ink)',
          }}
        >
          {sbSoftMax == null
            ? `Sideboard: ${sbCount}`
            : `Sideboard: ${sbCount} / ${sbSoftMax}`}
        </span>
        {showCommander && (
          <>
            {'  |  '}
            <span
              style={{ color: commander != null ? 'var(--pos)' : 'var(--ink)' }}
            >
              {commanderLabel}: {commander != null ? commander.title : 'none'}
              {partner != null ? ` + ${partner.title}` : ''}
            </span>
          </>
        )}
        {maxMv != null && (
          <>
            {'  |  '}
            <span
              style={{ color: illegalMvCount > 0 ? 'var(--neg)' : 'var(--pos)' }}
              title="Tiny Leaders / TLR: nonland cards must have mana value 3 or less"
            >
              MV ≤ {maxMv}
              {illegalMvCount > 0 ? ` (${illegalMvCount} over)` : ''}
            </span>
          </>
        )}
        <LegalityBadge legality={legality} />
      </p>
      {legality.issues.length > 0 && (
        <ul
          style={{
            margin: '0 0 0.75rem',
            paddingLeft: 18,
            color: 'var(--neg)',
            fontSize: '0.85rem',
            lineHeight: 1.45,
          }}
        >
          {legality.issues.map(issue => (
            <li key={`${issue.code}-${issue.message}`}>{issue.message}</li>
          ))}
        </ul>
      )}
      {mainCompanion != null && (
        <p style={{ margin: '0 0 0.75rem', color: 'var(--warn)', fontSize: '0.85rem' }}>
          {mainCompanion.title} is in the main deck, where it is a regular card.
          Move it to the sideboard to use it as your companion.
        </p>
      )}

      <div style={{ marginBottom: '0.75rem' }}>
        <CopyCardListButton
          build={includeOwned => {
            const mainEntries = [
              ...(showCommander && commander != null ? [{ name: commander.title, quantity: 1 }] : []),
              ...(showCommander && partner != null ? [{ name: partner.title, quantity: 1 }] : []),
              ...main.map(dc => ({ name: dc.card.title, quantity: dc.quantity })),
            ];
            const sideEntries = sb.map(dc => ({ name: dc.card.title, quantity: dc.quantity }));
            const list = missingEntries(mainEntries, sideEntries, ownedByName, includeOwned);
            return {
              text: formatCardList(list.main, list.side),
              count: countCards(list.main) + countCards(list.side),
            };
          }}
        />
      </div>

      {/* Search */}
      <div style={{ display: 'flex', gap: 8, marginBottom: '1rem' }}>
        <input
          type="search"
          value={search}
          onChange={e => setSearch(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter') void handleSearch();
          }}
          placeholder="Search card name..."
          style={{ flex: 1 }}
        />
        <button type="button" onClick={() => void handleSearch()} disabled={searching}>
          {searching ? 'Searching...' : 'Search'}
        </button>
      </div>

      {searchResults.length > 0 && (
        <>
          <PrintingFilter value={printingFilter} onChange={setPrintingFilter} />
          <label
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              margin: '0 0 0.5rem',
              fontSize: 13,
            }}
          >
            <span>In collection</span>
            <input
              type="number"
              min={0}
              value={addOwnedAmount}
              placeholder="amount"
              onChange={e => setAddOwnedAmount(e.target.value)}
              style={ownedQtyInputStyle}
              aria-label="Collection owned amount"
              title="Sets how many you own of this printing. Leave blank to leave collection unchanged. Independent of deck copies."
            />
            <span style={{ opacity: 0.65, fontSize: 12 }}>
              (blank = leave collection unchanged)
            </span>
          </label>
        <ul
          style={{
            listStyle: 'none',
            padding: 0,
            border: '1px solid var(--line)',
            borderRadius: 4,
            marginBottom: '1rem',
            maxHeight: 220,
            overflowY: 'auto',
          }}
        >
          {filteredSearchResults.map(r => {
            const setLabel = [
              r.setCode ? r.setCode.toUpperCase() : null,
              r.setName || null,
              r.collectorNumber ? `#${r.collectorNumber}` : null,
            ]
              .filter(Boolean)
              .join(' ');
            const shownPrice = currency === 'EUR' ? r.priceEur : r.priceUsd;
            const priceBits = shownPrice ? [formatPrice(Number.parseFloat(shownPrice), currency)] : [];
            const mvLegal = isLegalManaValue(r.typeLine, r.cmc, format);
            const inMain = cards.some(s => s.card.id === r.id && !s.isSideboard);
            const inSb = cards.some(s => s.card.id === r.id && s.isSideboard);
            const inMaybe = maybeCards.some(s => s.card.id === r.id);
            const ownedQty = ownedTotal(ownedByCardId.get(r.id));
            const meta = [
              setLabel || null,
              `CMC ${r.cmc}`,
              priceBits.join(' / ') || 'no price',
              ownedQty > 0 ? `owned ${ownedQty}` : null,
              inMain || inSb ? 'in deck' : null,
            ]
              .filter(Boolean)
              .join(' · ');
            const canMain = canAddToMain(format, nonRbMain, r.oracleText);
            const illegalTitle =
              maxMv != null && !mvLegal
                ? `Mana value ${r.cmc} exceeds format max ${maxMv}`
                : !canMain
                  ? `Main deck is limited to ${allowance.mainTarget} cards`
                  : undefined;
            return (
              <li
                key={r.id}
                style={{
                  display: 'flex',
                  gap: 8,
                  padding: '0.4rem 0.75rem',
                  borderBottom: '1px solid var(--line)',
                  alignItems: 'center',
                }}
              >
                <span style={{ flex: 1, color: mvLegal ? 'var(--ink)' : 'var(--neg)' }}>
                  <strong>{r.title}</strong>
                  <span style={{ marginLeft: 8, fontSize: '0.85rem' }}>
                    {meta}
                  </span>
                </span>
                <button
                  type="button"
                  disabled={!mvLegal || !canMain}
                  title={illegalTitle}
                  onClick={() => addCard.mutate({ cardId: r.id, cardName: r.title, isSideboard: false })}
                >
                  {inMain ? '+1 copy' : '+ Main'}
                </button>
                <button
                  type="button"
                  disabled={!mvLegal}
                  title={illegalTitle}
                  onClick={() => addCard.mutate({ cardId: r.id, cardName: r.title, isSideboard: true })}
                >
                  {inSb ? '+1 copy' : '+ SB'}
                </button>
                <button
                  type="button"
                  title="Add to the maybeboard (not counted in the deck)"
                  onClick={() =>
                    addCard.mutate({ cardId: r.id, cardName: r.title, isSideboard: false, board: 'maybe' })
                  }
                >
                  {inMaybe ? '+1 maybe' : '+ Maybe'}
                </button>
              </li>
            );
          })}
          {filteredSearchResults.length === 0 && (
            <li style={{ padding: '0.4rem 0.75rem', fontSize: 13, opacity: 0.8 }}>
              No printings match this filter.
            </li>
          )}
          <li style={{ padding: '0.25rem 0.75rem' }}>
            <button
              type="button"
              onClick={() => setSearchResults([])}
              style={{ fontSize: '0.8rem' }}
            >
              Clear results
            </button>
          </li>
        </ul>
        </>
      )}

      {showCommander && (
        <section style={{ marginBottom: '1.25rem' }}>
          <h3
            style={{
              margin: '0 0 0.4rem',
              borderBottom: '2px solid var(--line)',
              paddingBottom: '0.25rem',
              color: 'var(--ink)',
            }}
          >
            {commanderLabel}
            <span style={{ marginLeft: 8, color: 'var(--ink)', fontWeight: 'normal', fontSize: '0.9rem' }}>
              ({(commander != null ? 1 : 0) + (partner != null ? 1 : 0)})
            </span>
          </h3>
          {commander != null && (
            <table style={{ width: '100%', borderCollapse: 'collapse', color: 'var(--ink)', marginBottom: 8 }}>
              <tbody>
                <tr
                  onClick={() => setSelectedSlotId(COMMANDER_SLOT)}
                  style={{
                    background: selectedSlotId === COMMANDER_SLOT ? 'var(--bg-2)' : undefined,
                    outline: selectedSlotId === COMMANDER_SLOT ? '1px solid var(--accent)' : undefined,
                    cursor: 'pointer',
                  }}
                >
                  <td style={{ padding: '0.25rem 0.5rem' }}>
                    <Link
                      href={cardPrintingsPath(commander.title, {
                        printing: commander.id,
                        cmc: commander.field_cmc,
                        deckId,
                        slotId: COMMANDER_SLOT,
                        from: deckSlug,
                        foil: commanderFoil,
                      })}
                      onClick={e => e.stopPropagation()}
                      style={{ color: 'inherit', textDecoration: 'none', fontWeight: 'bold' }}
                    >
                      {commander.title}
                    </Link>
                    {commander.field_set_code !== '' && (
                      <span
                        style={{
                          marginLeft: 8,
                          fontSize: '0.75rem',
                          opacity: 0.85,
                          fontFamily: 'var(--mono)',
                        }}
                      >
                        [{commander.field_set_code.toUpperCase()}]
                      </span>
                    )}
                    <span style={{ marginLeft: 8, display: 'inline-flex', verticalAlign: 'middle' }}>
                      <ManaCost cost={commander.field_mana_cost} size={14} />
                    </span>
                    <FoilToggle
                      isFoil={commanderFoil}
                      disabled={setCommanderFoil.isPending}
                      onToggle={() => setCommanderFoil.mutate(!commanderFoil)}
                    />
                    <span style={{ marginLeft: 8, fontSize: 11, opacity: 0.65 }}>
                      {ownedForFinish(ownedByCardId.get(commander.id), commanderFoil) < 1
                        ? 'not owned'
                        : `owned ${ownedForFinish(ownedByCardId.get(commander.id), commanderFoil)}`}
                    </span>
                  </td>
                </tr>
              </tbody>
            </table>
          )}
          <CommanderPicker
            deckId={deckId}
            format={format}
            commander={commander}
          />
          {canHavePartner && (
            <div style={{ marginTop: 10 }}>
              <div className="mono uc dim" style={{ fontSize: 9, letterSpacing: '0.08em', marginBottom: 4 }}>
                {partnerSlotLabel} (optional)
              </div>
              {partner != null && (
                <table style={{ width: '100%', borderCollapse: 'collapse', color: 'var(--ink)', marginBottom: 8 }}>
                  <tbody>
                    <tr
                      onClick={() => setSelectedSlotId(PARTNER_SLOT)}
                      style={{
                        background: selectedSlotId === PARTNER_SLOT ? 'var(--bg-2)' : undefined,
                        outline: selectedSlotId === PARTNER_SLOT ? '1px solid var(--accent)' : undefined,
                        cursor: 'pointer',
                      }}
                    >
                      <td style={{ padding: '0.25rem 0.5rem' }}>
                        <Link
                          href={cardPrintingsPath(partner.title, {
                            printing: partner.id,
                            cmc: partner.field_cmc,
                            deckId,
                            slotId: PARTNER_SLOT,
                            from: deckSlug,
                            foil: partnerFoil,
                          })}
                          onClick={e => e.stopPropagation()}
                          style={{ color: 'inherit', textDecoration: 'none', fontWeight: 'bold' }}
                        >
                          {partner.title}
                        </Link>
                        {partner.field_set_code !== '' && (
                          <span style={{ marginLeft: 8, fontSize: '0.75rem', opacity: 0.85, fontFamily: 'var(--mono)' }}>
                            [{partner.field_set_code.toUpperCase()}]
                          </span>
                        )}
                        <span style={{ marginLeft: 8, display: 'inline-flex', verticalAlign: 'middle' }}>
                          <ManaCost cost={partner.field_mana_cost} size={14} />
                        </span>
                        <FoilToggle
                          isFoil={partnerFoil}
                          disabled={setPartnerFoil.isPending}
                          onToggle={() => setPartnerFoil.mutate(!partnerFoil)}
                        />
                        <span style={{ marginLeft: 8, fontSize: 11, opacity: 0.65 }}>
                          {ownedForFinish(ownedByCardId.get(partner.id), partnerFoil) < 1
                            ? 'not owned'
                            : `owned ${ownedForFinish(ownedByCardId.get(partner.id), partnerFoil)}`}
                        </span>
                      </td>
                    </tr>
                  </tbody>
                </table>
              )}
              <CommanderPicker
                deckId={deckId}
                format={format}
                commander={partner}
                role="partner"
                pairWith={commander}
              />
            </div>
          )}
        </section>
      )}

      {/* Main deck — grouped by type */}
      {main.length === 0 ? (
        <p style={{ color: 'var(--ink)' }}>No cards in main deck yet.</p>
      ) : (
        renderTypeGroups(main, 'main')
      )}

      {/* Sideboard */}
      <section style={{ marginTop: '1.5rem' }}>
        <h3
          style={{
            margin: '0 0 0.4rem',
            borderBottom: '2px solid var(--line)',
            paddingBottom: '0.25rem',
            color: 'var(--ink)',
          }}
        >
          Sideboard
          <span style={{ marginLeft: 8, color: 'var(--ink)', fontWeight: 'normal', fontSize: '0.9rem' }}>
            ({sbCount})
          </span>
        </h3>
        {sb.length > 0 ? (
          renderTypeGroups(sb, 'sb', 'h4')
        ) : (
          <p style={{ color: 'var(--ink)' }}>Sideboard is empty.</p>
        )}
      </section>

      {/* Maybeboard: candidates only, never part of the deck. */}
      <section style={{ marginTop: '1.5rem' }}>
        <h3
          style={{
            margin: '0 0 0.4rem',
            borderBottom: '2px solid var(--line)',
            paddingBottom: '0.25rem',
            color: 'var(--ink)',
          }}
        >
          Maybe
          <span style={{ marginLeft: 8, color: 'var(--ink)', fontWeight: 'normal', fontSize: '0.9rem' }}>
            ({maybeCount})
          </span>
          {maybeMissingCost > 0 && (
            <span
              style={{ marginLeft: 12, fontWeight: 'normal', fontSize: '0.8rem', opacity: 0.75 }}
              title="Price of the maybe copies you do not own yet"
            >
              to buy: {formatPrice(maybeMissingCost, currency)}
            </span>
          )}
        </h3>
        {maybeCards.length > 0 ? (
          renderTypeGroups(maybeCards, 'maybe', 'h4')
        ) : (
          <p style={{ color: 'var(--ink)', opacity: 0.75 }}>
            No maybe cards. Use + Maybe in search results to note candidates without
            counting them in the deck.
          </p>
        )}
      </section>

      <DeckTokensPanel deckId={deckId} />
      </div>
      {/* Selected card and commander sit in separate sticky columns, so each
          stays in view; stacked, they outgrew the viewport. */}
      <aside
        style={{
          width: 280,
          flexShrink: 0,
          position: 'sticky',
          top: 16,
          alignSelf: 'flex-start',
        }}
      >
        {selectedSlot == null ? (
          <p style={{ margin: 0, opacity: 0.7, fontSize: 13 }}>Select a card</p>
        ) : (
          <div>
            {showCommander && (
              <div className="mono uc dim" style={{ fontSize: 9, letterSpacing: '0.08em', marginBottom: 8 }}>
                Selected
              </div>
            )}
            <Link
              href={cardPrintingsPath(selectedSlot.card.title, {
                printing: selectedSlot.card.id,
                cmc: selectedSlot.card.field_cmc,
                deckId,
                slotId: selectedSlot.id,
                from: deckSlug,
                foil: selectedSlot.isFoil,
              })}
            >
              <img
                src={cardImageSrc(selectedSlot.card)}
                alt={selectedSlot.card.title}
                style={{ width: '100%', borderRadius: 8, display: 'block' }}
              />
            </Link>
            <p style={{ margin: '0.65rem 0 0.25rem', fontWeight: 700 }}>
              <Link
                href={cardPrintingsPath(selectedSlot.card.title, {
                  printing: selectedSlot.card.id,
                  cmc: selectedSlot.card.field_cmc,
                  deckId,
                  slotId: selectedSlot.id,
                  from: deckSlug,
                  foil: selectedSlot.isFoil,
                })}
                style={{ color: 'inherit', textDecoration: 'none' }}
              >
                {selectedSlot.card.title}
              </Link>
            </p>
            <p style={{ margin: '0 0 0.35rem', fontSize: 13, opacity: 0.9 }}>
              {(selectedSlot.card.field_set_name || selectedSlot.card.field_set_code || 'Unknown set')}
              {(selectedSlot.card.field_set_code ?? '') !== ''
                ? ` (${selectedSlot.card.field_set_code.toUpperCase()}`
                : ''}
              {selectedSlot.card.field_collector_number
                ? ` #${selectedSlot.card.field_collector_number}`
                : ''}
              {(selectedSlot.card.field_set_code ?? '') !== '' ? ')' : ''}
            </p>
            <p style={{ margin: '0 0 0.5rem', fontSize: 13 }}>
              {formatPrice(priceFor(selectedSlot.card, currency, false), currency)}
              {priceFor(selectedSlot.card, currency, true) != null && (
                <>
                  {' · foil '}
                  {formatPrice(priceFor(selectedSlot.card, currency, true), currency)}
                </>
              )}
            </p>
            <div style={{ margin: '0 0 0.35rem 0' }}>
              <FoilToggle
                flush
                isFoil={selectedSlot.isFoil}
                disabled={setFoil.isPending}
                onToggle={() =>
                  setFoil.mutate({
                    slotId: selectedSlot.id,
                    foil: !selectedSlot.isFoil,
                  })
                }
              />
            </div>
            <OwnedAmountControl
              cardId={selectedSlot.card.id}
              cardName={selectedSlot.card.title}
              ownedQty={ownedForFinish(
                ownedByCardId.get(selectedSlot.card.id),
                selectedSlot.isFoil,
              )}
              foil={selectedSlot.isFoil}
              onCommit={commitOwnedAmount}
            />
            <p style={{ margin: '0.5rem 0 0', fontSize: 12 }}>
              <Link
                href={cardPrintingsPath(selectedSlot.card.title, {
                  printing: selectedSlot.card.id,
                  cmc: selectedSlot.card.field_cmc,
                  deckId,
                  slotId: selectedSlot.id,
                  from: deckSlug,
                  foil: selectedSlot.isFoil,
                })}
                style={{ color: 'var(--accent)' }}
              >
                Change printing
              </Link>
            </p>
          </div>
        )}
      </aside>
      {showCommander && (
        <aside
          style={{
            width: 240,
            flexShrink: 0,
            position: 'sticky',
            top: 16,
            alignSelf: 'flex-start',
          }}
        >
          <div className="mono uc dim" style={{ fontSize: 9, letterSpacing: '0.08em', marginBottom: 8 }}>
            {commanderLabel}
          </div>
          {commander == null ? (
            <p style={{ margin: 0, opacity: 0.7, fontSize: 13 }}>
              No {commanderLabel.toLowerCase()} set.
            </p>
          ) : (
            <>
              {renderCommanderCard(commander, commanderFoil, COMMANDER_SLOT, setCommanderFoil)}
              {partner != null && (
                <>
                  <div className="mono uc dim" style={{ fontSize: 9, letterSpacing: '0.08em', margin: '16px 0 8px' }}>
                    {partnerSlotLabel}
                  </div>
                  {renderCommanderCard(partner, partnerFoil, PARTNER_SLOT, setPartnerFoil)}
                </>
              )}
            </>
          )}
        </aside>
      )}
      {lastRemoved != null && (
        // Fixed position: the notice must not shift the deck list itself.
        <div
          role="status"
          style={{
            position: 'fixed',
            right: 24,
            bottom: 96,
            zIndex: 50,
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            padding: '0.6rem 0.9rem',
            background: 'var(--bg-2)',
            border: '1px solid var(--accent)',
            color: 'var(--ink)',
            boxShadow: '0 4px 16px rgba(0, 0, 0, 0.35)',
            fontSize: 13,
          }}
        >
          <span>
            Removed {lastRemoved.quantity}x {lastRemoved.card.title} from the{' '}
            {lastRemoved.board === 'maybe' ? 'maybeboard' : lastRemoved.board === 'side' ? 'sideboard' : 'main deck'}.
          </span>
          <button
            type="button"
            className="btn-accent"
            disabled={undoRemove.isPending}
            onClick={() => undoRemove.mutate(lastRemoved)}
          >
            {undoRemove.isPending ? 'Restoring...' : 'Undo'}
          </button>
          <button type="button" aria-label="Dismiss" onClick={() => setLastRemoved(null)}>
            x
          </button>
        </div>
      )}
      <DeckValueList
        cards={cards}
        currency={currency}
        commander={commander}
        commanderFoil={commanderFoil}
        commanderLabel={commanderLabel}
        partner={partner}
        partnerFoil={partnerFoil}
        selectedSlotId={selectedSlotId}
        onSelect={setSelectedSlotId}
      />
    </div>
  );
};

// ---------------------------------------------------------------------------
// Analysis tab
// ---------------------------------------------------------------------------

const DeckAnalysis: React.FC<{ cards: DeckCardWithCard[]; format: string; deckTitle: string }> = ({ cards, format, deckTitle }) => {
  const chart = useChartTheme();
  const axis = chartAxisProps(chart);
  const tip = chartTooltipProps(chart);
  const [selectedColor, setSelectedColor] = useState<MtgColor>('W');

  const main = mainDeck(cards);

  const typeDist = useMemo(() => cardTypeDistribution(cards), [cards]);
  const histogram = useMemo(() => cmcHistogram(cards), [cards]);
  const avgCmc = useMemo(() => averageCmc(cards), [cards]);
  const manaDist = useMemo(() => manaColorDistribution(cards), [cards]);
  const manaReq = useMemo(() => manaRequirement(cards), [cards]);
  const sources = useMemo(() => effectiveManaSources(cards), [cards]);
  const totalSources = useMemo(() => totalManaSources(cards), [cards]);
  // Cheap (21 probabilities), so no manual memo; the React Compiler could not
  // preserve one here.
  const handTable = manaHandProbability(cards, selectedColor);
  const ratio = useMemo(() => manaColoredCardRatio(cards), [cards]);
  const mainCount = totalCount(main);

  if (mainCount === 0) {
    return <p>Add cards to the main deck to see analysis.</p>;
  }

  // CMC histogram data.
  const cmcData = Array.from({ length: 8 }, (_, i) => ({
    cmc: i < 7 ? String(i) : '7+',
    count: histogram[i] ?? 0,
  }));

  // Type distribution data.
  const typeData = Object.entries(typeDist).map(([name, value]) => ({
    name,
    value,
  }));

  // Mana color distribution data.
  const manaDistData = ALL_COLORS.filter(
    c => manaDist.colorSourcePct[c] > 0 || manaDist.colorPipPct[c] > 0,
  ).map(c => ({
    color: c,
    name: COLOR_LABEL[c],
    sourcePct: Number(manaDist.colorSourcePct[c].toFixed(1)),
    pipPct: Number(manaDist.colorPipPct[c].toFixed(1)),
  }));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '2rem', color: 'var(--ink)' }}>
      {/* Summary stats */}
      <section>
        <h3 style={{ marginTop: 0, color: 'var(--ink)' }}>Summary</h3>
        <dl
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))',
            gap: '0.5rem',
          }}
        >
          {[
            ['Cards (main)', mainCount],
            ['Avg CMC', avgCmc.toFixed(2)],
            ['Mana sources', totalSources.toFixed(1)],
            ['Mana/colored ratio', ratio.toFixed(2)],
          ].map(([label, value]) => (
            <div key={String(label)} className="summary-card" style={SUMMARY_CARD}>
              <dt style={{ fontSize: '0.8rem', color: 'var(--ink)' }}>{label}</dt>
              <dd style={{ margin: 0, fontWeight: 'bold', fontSize: '1.25rem', color: 'var(--ink)' }}>
                {value}
              </dd>
            </div>
          ))}
        </dl>
      </section>

      {/* Mana curve */}
      <section>
        <h3 style={{ color: 'var(--ink)' }}>Mana curve (avg CMC {avgCmc.toFixed(2)})</h3>
        <ResponsiveContainer width="100%" height={200}>
          <BarChart data={cmcData}>
            <CartesianGrid strokeDasharray="3 3" stroke={chart.line} />
            <XAxis dataKey="cmc" tick={axis.tick} stroke={axis.stroke} />
            <YAxis allowDecimals={false} tick={axis.tick} stroke={axis.stroke} />
            <Tooltip {...tip} />
            <Bar dataKey="count" fill={chart.accent} />
          </BarChart>
        </ResponsiveContainer>
      </section>

      {/* Card type distribution */}
      <section>
        <h3 style={{ color: 'var(--ink)' }}>Card types</h3>
        <div style={{ display: 'flex', gap: '2rem', alignItems: 'center', flexWrap: 'wrap' }}>
          <ResponsiveContainer width={220} height={220}>
            <PieChart>
              <Pie
                data={typeData}
                dataKey="value"
                nameKey="name"
                cx="50%"
                cy="50%"
                outerRadius={80}
              >
                {typeData.map(entry => (
                  <Cell
                    key={entry.name}
                    fill={TYPE_COLORS[entry.name] ?? 'var(--ink-4)'}
                  />
                ))}
              </Pie>
              <Tooltip {...tip} />
            </PieChart>
          </ResponsiveContainer>
          <ul style={{ listStyle: 'none', padding: 0, margin: 0, color: 'var(--ink)' }}>
            {typeData.map(d => (
              <li key={d.name} style={{ display: 'flex', gap: 8, marginBottom: 4, color: 'var(--ink)' }}>
                <span
                  style={{
                    width: 14,
                    height: 14,
                    background: TYPE_COLORS[d.name] ?? 'var(--ink-4)',
                    display: 'inline-block',
                    borderRadius: 2,
                    marginTop: 2,
                  }}
                />
                {d.name}: {d.value}
              </li>
            ))}
          </ul>
        </div>
      </section>

      {/* Mana color distribution */}
      {manaDistData.length > 0 && (
        <section>
          <h3>Mana color distribution</h3>
          <p style={{ fontSize: '0.85rem', color: 'var(--ink)', margin: '0 0 0.5rem' }}>
            Source % = share of mana sources producing each colour.
            Pip % = share of coloured pips demanded by spells.
            Bars close together mean a well-fitted manabase.
          </p>
          <ResponsiveContainer width="100%" height={200}>
            <BarChart data={manaDistData}>
              <CartesianGrid strokeDasharray="3 3" stroke={chart.line} />
              <XAxis dataKey="name" tick={axis.tick} stroke={axis.stroke} />
              <YAxis tickFormatter={PCT_FMT} domain={[0, 100]} tick={axis.tick} stroke={axis.stroke} />
              <Tooltip formatter={(v: number) => PCT_FMT(v)} {...tip} />
              <Legend wrapperStyle={{ color: chart.ink }} />
              <Bar dataKey="sourcePct" name="Source %" fill={chart.pos} />
              <Bar dataKey="pipPct" name="Pip demand %" fill={chart.accent} />
            </BarChart>
          </ResponsiveContainer>

          <table
            style={{
              marginTop: '0.5rem',
              borderCollapse: 'collapse',
              fontSize: '0.85rem',
              color: 'var(--ink)',
            }}
          >
            <thead>
              <tr style={TABLE_HEAD}>
                <th style={{ padding: '0.25rem 0.75rem', textAlign: 'left', color: 'var(--ink)' }}>Color</th>
                <th style={{ padding: '0.25rem 0.75rem', color: 'var(--ink)' }}>Sources</th>
                <th style={{ padding: '0.25rem 0.75rem', color: 'var(--ink)' }}>Pip demand</th>
                <th style={{ padding: '0.25rem 0.75rem', color: 'var(--ink)' }}>Source %</th>
                <th style={{ padding: '0.25rem 0.75rem', color: 'var(--ink)' }}>Pip %</th>
              </tr>
            </thead>
            <tbody>
              {ALL_COLORS.filter(
                c => sources[c] > 0 || manaReq[c] > 0,
              ).map(c => (
                <tr key={c} style={TABLE_ROW_BORDER}>
                  <td style={{ padding: '0.25rem 0.75rem', color: 'var(--ink)' }}>
                    <span
                      style={{
                        display: 'inline-block',
                        width: 12,
                        height: 12,
                        background: RECHARTS_COLORS[c],
                        marginRight: 6,
                        border: '1px solid var(--line-2)',
                        borderRadius: 2,
                      }}
                    />
                    {COLOR_LABEL[c]}
                  </td>
                  <td style={{ padding: '0.25rem 0.75rem', textAlign: 'center' }}>
                    {sources[c].toFixed(1)}
                  </td>
                  <td style={{ padding: '0.25rem 0.75rem', textAlign: 'center' }}>
                    {manaReq[c].toFixed(1)}
                  </td>
                  <td style={{ padding: '0.25rem 0.75rem', textAlign: 'center' }}>
                    {PCT_FMT(manaDist.colorSourcePct[c])}
                  </td>
                  <td style={{ padding: '0.25rem 0.75rem', textAlign: 'center' }}>
                    {PCT_FMT(manaDist.colorPipPct[c])}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {/* Mana hand probability */}
      <section>
        <h3>Mana hand probability</h3>
        <p style={{ fontSize: '0.85rem', color: 'var(--ink)', margin: '0 0 0.5rem' }}>
          P(drawing at least k sources of colour C by turn T) from a 7-card
          opening hand. Assumes no mulligans.
        </p>
        <label htmlFor="color-select" style={{ marginRight: 8 }}>
          Colour:
        </label>
        <select
          id="color-select"
          value={selectedColor}
          onChange={e => setSelectedColor(e.target.value as MtgColor)}
          style={{ marginBottom: '0.75rem' }}
        >
          {ALL_COLORS.map(c => (
            <option key={c} value={c}>
              {COLOR_LABEL[c]} ({sources[c].toFixed(1)} sources)
            </option>
          ))}
        </select>

        <table
          style={{
            borderCollapse: 'collapse',
            fontSize: '0.85rem',
            width: '100%',
            color: 'var(--ink)',
          }}
        >
          <thead>
            <tr style={TABLE_HEAD}>
              <th style={{ padding: '0.4rem 0.75rem', textAlign: 'left', color: 'var(--ink)' }}>
                Turn
              </th>
              {handTable.sourcesNeeded.map(k => (
                <th key={k} style={{ padding: '0.4rem 0.75rem', color: 'var(--ink)' }}>
                  {'\u2265'}{k} source
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {handTable.turns.map((turn, ti) => (
              <tr key={turn} style={TABLE_ROW_BORDER}>
                <td style={{ padding: '0.3rem 0.75rem', color: 'var(--ink)' }}>Turn {turn}</td>
                {handTable.table[ti]!.map((prob, ki) => (
                  <td
                    key={ki}
                    style={{
                      padding: '0.3rem 0.75rem',
                      textAlign: 'center',
                      color: 'var(--ink)',
                      background: `color-mix(in srgb, var(--accent) ${Math.round(prob * 45)}%, transparent)`,
                    }}
                  >
                    {(prob * 100).toFixed(1)}%
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <CoachPanel cards={cards} format={format} deckTitle={deckTitle} />
    </div>
  );
};

// ---------------------------------------------------------------------------
// Simulate tab (Phase 10B)
// ---------------------------------------------------------------------------

interface DeckSimulateProps {
  deckNid: number;
  format: string;
  deckTitle: string;
}

const GAME_COUNT_OPTIONS = [1, 5, 50, 200] as const;
type GameCount = (typeof GAME_COUNT_OPTIONS)[number];

/** Single expandable game log panel */
const GameLogPanel: React.FC<{ log: GameLog; index: number }> = ({ log, index }) => {
  const [open, setOpen] = useState(false);
  const label = `Game ${index + 1}: ${log.onThePlay ? 'on the play' : 'on the draw'} - ${log.winner === 0 ? 'WIN' : 'LOSS'} on turn ${log.finalTurn}`;
  const labelColor = log.winner === 0 ? '#27ae60' : '#c0392b';

  return (
    <div style={{ border: '1px solid var(--line)', borderRadius: 4, marginBottom: 6 }}>
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        style={{
          width: '100%', textAlign: 'left', background: 'var(--bg-2)',
          padding: '0.5rem 0.75rem', border: 'none', cursor: 'pointer',
          fontSize: '0.88rem', fontWeight: 500, color: labelColor,
          display: 'flex', justifyContent: 'space-between',
        }}
      >
        <span>{label}</span>
        <span>{open ? '^' : 'v'}</span>
      </button>

      {open && (
        <div style={{ padding: '0.75rem', fontSize: '0.85rem' }}>
          {/* Opening hand */}
          <div style={{ marginBottom: '0.75rem' }}>
            <strong>Opening hand</strong>
            {log.playerMulligan > 0 && (
              <span style={{ color: 'var(--ink)', marginLeft: 8 }}>({log.playerMulligan} mulligan{log.playerMulligan > 1 ? 's' : ''})</span>
            )}
            <div style={{ marginTop: 4, display: 'flex', flexWrap: 'wrap', gap: 4 }}>
              {log.playerOpeningHand.map((card, i) => (
                <span key={i} style={{
                  background: 'var(--hl)', padding: '2px 6px', borderRadius: 3, fontSize: '0.8rem',
                }}>
                  {card}
                </span>
              ))}
            </div>
          </div>

          {(log.playerPilotNotes?.length || log.opponentPilotNotes?.length || log.pilotNotes?.length) ? (
            <div style={{ marginBottom: '0.75rem' }}>
              <strong>LLM pilot</strong>
              {log.playerPilotNotes && log.playerPilotNotes.length > 0 && (
                <div style={{ marginTop: 6 }}>
                  <div style={{ fontSize: '0.82rem', fontWeight: 600, color: '#2c5f8a' }}>Your deck</div>
                  <div style={{ marginTop: 4, fontSize: '0.82rem', color: 'var(--ink)' }}>
                    {log.playerPilotNotes.map((note, i) => (
                      <div key={`p-${i}`}>{note}</div>
                    ))}
                  </div>
                </div>
              )}
              {log.opponentPilotNotes && log.opponentPilotNotes.length > 0 && (
                <div style={{ marginTop: 8 }}>
                  <div style={{ fontSize: '0.82rem', fontWeight: 600, color: '#8a2c2c' }}>Opponent</div>
                  <div style={{ marginTop: 4, fontSize: '0.82rem', color: 'var(--ink)' }}>
                    {log.opponentPilotNotes.map((note, i) => (
                      <div key={`o-${i}`}>{note}</div>
                    ))}
                  </div>
                </div>
              )}
              {(!log.playerPilotNotes?.length && !log.opponentPilotNotes?.length && log.pilotNotes) && (
                <div style={{ marginTop: 4, fontSize: '0.82rem', color: 'var(--ink)' }}>
                  {log.pilotNotes.map((note, i) => (
                    <div key={i}>{note}</div>
                  ))}
                </div>
              )}
            </div>
          ) : null}

          {/* Turn-by-turn log */}
          <div>
            <strong>Turn log</strong>
            <div style={{ marginTop: 6, display: 'grid', gridTemplateColumns: '80px 1fr', gap: '2px 12px', alignItems: 'start' }}>
              {log.turns.map((ev, i) => {
                const isPlayer = ev.player === 0;
                const lifeStr = `${ev.lifeTotals[0]} vs ${ev.lifeTotals[1]}`;
                return (
                  <React.Fragment key={i}>
                    <div style={{ color: isPlayer ? '#2c5f8a' : '#8a2c2c', fontWeight: 500, paddingTop: 2, whiteSpace: 'nowrap' }}>
                      T{ev.turn} {isPlayer ? 'You' : 'Opp'}
                    </div>
                    <div style={{ paddingTop: 2 }}>
                      {ev.plays.length === 0 ? (
                        <span style={{ color: 'var(--ink)' }}>pass</span>
                      ) : (
                        ev.plays.map((p, j) => (
                          <span key={j} style={{ marginRight: 8, color: 'var(--ink)' }}>{p}</span>
                        ))
                      )}
                      {ev.damageDealt > 0 && (
                        <span style={{ color: '#b03030', marginLeft: 4 }}>
                          {ev.damageDealt} dmg
                        </span>
                      )}
                      <span style={{ color: 'var(--ink)', marginLeft: 8, fontSize: '0.78rem' }}>
                        life {lifeStr} | hand {ev.handSize}
                        {ev.handCards ? ` (${ev.handCards})` : ''} | board {ev.creaturesInPlay} (power {ev.boardPower})
                      </span>
                    </div>
                  </React.Fragment>
                );
              })}
            </div>
          </div>

          {/* Final state */}
          <div style={{ marginTop: 8, color: 'var(--ink)', fontSize: '0.82rem' }}>
            Final life: You {log.playerFinalLife} / Opp {log.opponentFinalLife}
            {log.winCondition && <span style={{ marginLeft: 8 }}>({log.winCondition})</span>}
          </div>
        </div>
      )}
    </div>
  );
};

const PCT_COLOR = (pct: number) =>
  pct >= 55 ? '#27ae60' : pct >= 45 ? '#e67e22' : '#e74c3c';

/** Renders a SimulationResult in the same rich format as a fresh simulation run. */
const SimResultPanel: React.FC<{ result: SimulationResult }> = ({ result }) => {
  const chart = useChartTheme();
  const axis = chartAxisProps(chart);
  const tip = chartTooltipProps(chart);
  const winPct = (result.winRate * 100).toFixed(1);
  const playPct = (result.onThePlay.winRate * 100).toFixed(1);
  const drawPct = (result.onTheDraw.winRate * 100).toFixed(1);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem', color: 'var(--ink)' }}>

      {result.pilotInfo && (
        <section style={{
          background: 'var(--bg-2)',
          border: `1px solid ${(result.pilotInfo.opponentPilotActive || result.pilotInfo.playerPilotActive)
            ? 'var(--pos)' : 'var(--warn)'}`,
          borderRadius: 4,
          padding: '0.75rem 1rem',
          fontSize: '0.85rem',
          color: 'var(--ink)',
        }}>
          <strong>Engine: {result.pilotInfo.engineUsed}</strong>
          {' — '}
          {result.pilotInfo.message}
          <div style={{ marginTop: 4, color: 'var(--ink)' }}>
            Opponent (archetype): {result.pilotInfo.opponentPilotActive ? 'LLM active' : 'Forge built-in AI'}
            {' '}({result.pilotInfo.opponentPilotSource}, {result.pilotInfo.opponentPromptChars} chars
            {result.pilotInfo.cavemanOpponentApplied && result.pilotInfo.opponentPromptOriginalChars
              ? `, caveman ${result.pilotInfo.opponentPromptOriginalChars}→${result.pilotInfo.opponentPromptChars}`
              : ''})
            {' | '}
            Your deck (field notes): {result.pilotInfo.playerPilotActive ? 'LLM active' : 'Forge built-in AI'}
            {' '}({result.pilotInfo.playerPilotSource}, {result.pilotInfo.playerPromptChars} chars
            {result.pilotInfo.cavemanPlayerApplied && result.pilotInfo.playerPromptOriginalChars
              ? `, caveman ${result.pilotInfo.playerPromptOriginalChars}→${result.pilotInfo.playerPromptChars}`
              : ''})
          </div>
          {(result.pilotInfo.playerPromptPreview || result.pilotInfo.opponentPromptPreview) && (
            <details style={{ marginTop: 8, fontSize: '0.82rem', color: 'var(--ink)' }}>
              <summary style={{ cursor: 'pointer', fontWeight: 600 }}>Pilot prompts sent to LLM</summary>
              {result.pilotInfo.playerPromptPreview && (
                <div style={{ marginTop: 6 }}>
                  <strong>Your deck</strong>
                  <pre style={{
                    margin: '4px 0 0', padding: 8, background: 'var(--bg-3)',
                    borderRadius: 4, whiteSpace: 'pre-wrap', fontSize: '0.8rem',
                  }}>
                    {result.pilotInfo.playerPromptPreview}
                  </pre>
                </div>
              )}
              {result.pilotInfo.opponentPromptPreview && (
                <div style={{ marginTop: 8 }}>
                  <strong>Opponent ({result.pilotInfo.opponentPilotSource})</strong>
                  <pre style={{
                    margin: '4px 0 0', padding: 8, background: 'var(--bg-3)',
                    borderRadius: 4, whiteSpace: 'pre-wrap', fontSize: '0.8rem',
                  }}>
                    {result.pilotInfo.opponentPromptPreview}
                  </pre>
                </div>
              )}
            </details>
          )}
        </section>
      )}

      {/* Win-rate summary */}
      <section className="summary-card" style={{ ...SUMMARY_CARD, padding: '1rem' }}>
        <h3 style={{ margin: '0 0 0.75rem', color: 'var(--ink)' }}>{result.playerDeck} vs {result.opponentArchetype} — {result.games} games</h3>
        <div style={{ display: 'flex', gap: '2rem', flexWrap: 'wrap' }}>
          {(
            [
              ['Overall', winPct, result.wins, result.losses],
              ['On the play', playPct, result.onThePlay.wins, result.onThePlay.games - result.onThePlay.wins],
              ['On the draw', drawPct, result.onTheDraw.wins, result.onTheDraw.games - result.onTheDraw.wins],
            ] as [string, string, number, number][]
          ).map(([label, pct, w, l]) => (
            <div key={label} style={{ textAlign: 'center' }}>
              <div style={{ fontSize: '2rem', fontWeight: 'bold', color: PCT_COLOR(parseFloat(pct)) }}>{pct}%</div>
              <div style={{ fontSize: '0.8rem', color: 'var(--ink)' }}>{label}</div>
              <div style={{ fontSize: '0.8rem', color: 'var(--ink)' }}>{w}W / {l}L</div>
            </div>
          ))}
          <div style={{ textAlign: 'center' }}>
            <div style={{ fontSize: '1.5rem', fontWeight: 'bold', color: 'var(--ink)' }}>{result.avgTurnWin !== null ? result.avgTurnWin : '—'}</div>
            <div style={{ fontSize: '0.8rem', color: 'var(--ink)' }}>Avg win turn</div>
          </div>
          <div style={{ textAlign: 'center' }}>
            <div style={{ fontSize: '1.5rem', fontWeight: 'bold', color: 'var(--ink)' }}>{result.avgTurnLoss !== null ? result.avgTurnLoss : '—'}</div>
            <div style={{ fontSize: '0.8rem', color: 'var(--ink)' }}>Avg loss turn</div>
          </div>
        </div>
      </section>

      {/* Aggregate game stats */}
      {result.mulliganStats && (
        <section style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 12 }}>
          {(
            [
              ['Avg mulligans', result.mulliganStats.avgPlayerMulligan.toFixed(2)],
              ['7-card keep rate', `${result.mulliganStats.keepRate}%`],
              ['Opp avg mulligans', result.mulliganStats.avgOpponentMulligan.toFixed(2)],
              ['Mana efficiency', `${result.manaEfficiency}%`],
            ] as [string, string][]
          ).map(([label, val]) => (
            <div key={label} className="summary-card" style={{ ...SUMMARY_CARD, padding: '0.6rem 0.8rem' }}>
              <div style={{ fontSize: '1.25rem', fontWeight: 600, color: 'var(--ink)' }}>{val}</div>
              <div style={{ fontSize: '0.78rem', color: 'var(--ink)' }}>{label}</div>
            </div>
          ))}
        </section>
      )}

      {/* Life progression chart */}
      {result.lifeProgression && result.lifeProgression.length > 0 && (
        <section>
          <h3 style={{ margin: '0 0 0.5rem', color: 'var(--ink)' }}>Average life totals by turn</h3>
          <ResponsiveContainer width="100%" height={200}>
            <BarChart data={result.lifeProgression} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke={chart.line} />
              <XAxis
                dataKey="turn"
                label={{ value: 'Turn', position: 'insideBottom', offset: -2, fill: chart.ink }}
                tick={axis.tick}
                stroke={axis.stroke}
              />
              <YAxis domain={[0, 20]} tick={axis.tick} stroke={axis.stroke} />
              <Tooltip {...tip} />
              <Legend wrapperStyle={{ color: chart.ink }} />
              <Bar dataKey="avgPlayerLife" name="You" fill="#2c7bb6" />
              <Bar dataKey="avgOppLife" name="Opponent" fill="#d7191c" />
            </BarChart>
          </ResponsiveContainer>
        </section>
      )}

      {/* Turn-by-turn board development */}
      {result.turnBreakdown && result.turnBreakdown.length > 0 && (
        <section>
          <h3 style={{ margin: '0 0 0.5rem', color: 'var(--ink)' }}>Board development (your side, avg per game)</h3>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ borderCollapse: 'collapse', fontSize: '0.85rem', minWidth: 500, color: 'var(--ink)' }}>
              <thead>
                <tr style={TABLE_HEAD}>
                  {['Turn', 'Avg creatures', 'Avg power', 'Avg hand', 'Avg dmg dealt'].map(h => (
                    <th key={h} style={{ padding: '0.3rem 0.6rem', textAlign: h === 'Turn' ? 'left' : 'right', color: 'var(--ink)' }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {result.turnBreakdown.map(row => (
                  <tr key={row.turn} style={TABLE_ROW_BORDER}>
                    <td style={{ padding: '0.3rem 0.6rem', color: 'var(--ink)' }}>{row.turn}</td>
                    <td style={{ padding: '0.3rem 0.6rem', textAlign: 'right', color: 'var(--ink)' }}>{row.avgCreatures}</td>
                    <td style={{ padding: '0.3rem 0.6rem', textAlign: 'right', color: 'var(--ink)' }}>{row.avgBoardPower}</td>
                    <td style={{ padding: '0.3rem 0.6rem', textAlign: 'right', color: 'var(--ink)' }}>{row.avgHandSize}</td>
                    <td style={{ padding: '0.3rem 0.6rem', textAlign: 'right', color: 'var(--ink)' }}>{row.avgDamageDealt}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Top killers */}
      {result.topKillers.length > 0 && (
        <section>
          <h3 style={{ margin: '0 0 0.5rem', color: 'var(--ink)' }}>Top opponent threats in losses</h3>
          <table style={{ borderCollapse: 'collapse', fontSize: '0.9rem', width: '100%', maxWidth: 500, color: 'var(--ink)' }}>
            <thead>
              <tr style={TABLE_HEAD}>
                <th style={{ padding: '0.3rem 0.5rem', textAlign: 'left', color: 'var(--ink)' }}>Card</th>
                <th style={{ padding: '0.3rem 0.5rem', textAlign: 'right', color: 'var(--ink)' }}>Games</th>
                <th style={{ padding: '0.3rem 0.5rem', textAlign: 'right', color: 'var(--ink)' }}>Loss contribution</th>
              </tr>
            </thead>
            <tbody>
              {result.topKillers.map((k: TopKiller) => (
                <tr key={k.card} style={TABLE_ROW_BORDER}>
                  <td style={{ padding: '0.3rem 0.5rem', color: 'var(--ink)' }}>{k.card}</td>
                  <td style={{ padding: '0.3rem 0.5rem', textAlign: 'right', color: 'var(--ink)' }}>{k.appearances}</td>
                  <td style={{ padding: '0.3rem 0.5rem', textAlign: 'right', color: 'var(--ink)' }}>{(k.lossContribution * 100).toFixed(0)}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {/* Key moments */}
      {result.keyMoments.length > 0 && (
        <section>
          <h3 style={{ margin: '0 0 0.5rem' }}>Key patterns</h3>
          <ul style={{ margin: 0, paddingLeft: '1.25rem', fontSize: '0.9rem' }}>
            {result.keyMoments.map((m, i) => <li key={i}>{m}</li>)}
          </ul>
        </section>
      )}

      {/* Sample game logs */}
      {result.gameLogs && result.gameLogs.length > 0 && (
        <section>
          <h3 style={{ margin: '0 0 0.5rem' }}>Sample game logs (first {result.gameLogs.length})</h3>
          {result.gameLogs.map((log, i) => (
            <GameLogPanel key={i} log={log} index={i} />
          ))}
        </section>
      )}
    </div>
  );
};

const DeckSimulate: React.FC<DeckSimulateProps> = ({ deckNid, format, deckTitle }) => {
  const queryClient = useQueryClient();
  const [selectedArchetype, setSelectedArchetype] = useState('');
  const [games, setGames] = useState<GameCount>(50);
  const [useLlm, setUseLlm] = useState(false);
  const [result, setResult] = useState<SimulationResult | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showLogId, setShowLogId] = useState<string | null>(null);

  const { data: metaDecks = [] } = useQuery({
    queryKey: ['metaDecks', format],
    queryFn: () => import('../../services/metaApi').then(m => m.fetchMetaDecks(format)),
    staleTime: 10 * 60 * 1000,
  });

  const historyKey = ['simHistory', deckNid];
  const { data: history = [] } = useQuery<SimulationHistoryEntry[]>({
    queryKey: historyKey,
    queryFn: () => fetchSimulationHistory(deckNid, 20),
    staleTime: 0,
  });

  async function handleRun(archetype = selectedArchetype): Promise<void> {
    if (!archetype) return;
    setSelectedArchetype(archetype);
    setRunning(true);
    setError(null);
    setResult(null);
    try {
      const r = await runSimulation({
        playerDeckId: deckNid,
        opponentArchetype: archetype,
        format,
        games,
        useLlm,
      });
      setResult(r);
      void queryClient.invalidateQueries({ queryKey: historyKey });
    } catch (e: unknown) {
      const axiosErr = e as { response?: { status: number; data?: unknown }; message?: string };
      const status = axiosErr?.response?.status;
      const detail = axiosErr?.response?.data
        ? JSON.stringify(axiosErr.response.data).slice(0, 200)
        : axiosErr?.message ?? 'unknown error';
      setError(`Simulation failed (${status ?? 'network error'}): ${detail}`);
    } finally {
      setRunning(false);
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem', color: 'var(--ink)' }}>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <p style={{ margin: 0, fontSize: '0.9rem', color: 'var(--ink)' }}>
          Simulate {deckTitle} against a meta archetype via the local Forge JAR.
          Requires <code>mtg-sim/sim/main.py</code> and <code>FORGE_JAR</code>
          (see <code>SIM_PORT</code> in repo <code>.env</code>).
        </p>
      </div>

      {/* Controls */}
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span style={{ fontSize: '0.85rem', fontWeight: 'bold' }}>Opponent archetype</span>
          <select value={selectedArchetype} onChange={e => setSelectedArchetype(e.target.value)} style={{ minWidth: 200 }}>
            <option value="">Select archetype…</option>
            {metaDecks.map(d => (
              <option key={d.id} value={d.attributes.title}>{d.attributes.title}</option>
            ))}
          </select>
          <span style={{ fontSize: '0.75rem', color: 'var(--ink)', maxWidth: 260 }}>
            LLM opponent strategy comes from this archetype. Your deck uses field notes when set.
          </span>
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span style={{ fontSize: '0.85rem', fontWeight: 'bold' }}>Games</span>
          <select value={games} onChange={e => setGames(Number(e.target.value) as GameCount)}>
            {GAME_COUNT_OPTIONS.map(n => (
              <option key={n} value={n}>{n === 1 ? '1 (single game)' : n}</option>
            ))}
          </select>
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.85rem' }}>
          <input type="checkbox" checked={useLlm} onChange={e => setUseLlm(e.target.checked)} />
          LLM key moments
        </label>
        <button
          type="button"
          className="btn-accent"
          onClick={() => void handleRun()}
          disabled={!selectedArchetype || running}
          style={{ padding: '0.4rem 1.25rem' }}
        >
          {running ? 'Simulating…' : 'Run simulation'}
        </button>
      </div>

      {running && (
        <p style={{ color: 'var(--ink)', fontStyle: 'italic' }}>
          Running {games} {games === 1 ? 'game' : 'games'} against {selectedArchetype}…
        </p>
      )}
      {error && <p style={{ color: '#c00', fontSize: '0.88rem' }}>{error}</p>}

      {result && <SimResultPanel result={result} />}

      {/* Simulation history */}
      {history.length > 0 && (
        <section>
          <h3 style={{ margin: '0 0 0.75rem', fontSize: '1rem' }}>Simulation history</h3>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.85rem' }}>
            <thead>
              <tr style={{ borderBottom: '2px solid var(--line)', textAlign: 'left' }}>
                <th style={{ padding: '0.3rem 0.5rem' }}>Opponent</th>
                <th style={{ padding: '0.3rem 0.5rem', textAlign: 'right' }}>Games</th>
                <th style={{ padding: '0.3rem 0.5rem', textAlign: 'right' }}>Win %</th>
                <th style={{ padding: '0.3rem 0.5rem', textAlign: 'right' }}>Play</th>
                <th style={{ padding: '0.3rem 0.5rem', textAlign: 'right' }}>Draw</th>
                <th style={{ padding: '0.3rem 0.5rem', textAlign: 'right' }}>Date</th>
                <th style={{ padding: '0.3rem 0.5rem' }} />
              </tr>
            </thead>
            <tbody>
              {history.map(h => {
                const parsed = (() => {
                  try { return JSON.parse(h.resultJson) as SimulationResult; }
                  catch { return null; }
                })();
                const wp = (h.winRate * 100).toFixed(1);
                const pp = parsed ? (parsed.onThePlay.winRate * 100).toFixed(1) : '—';
                const dp = parsed ? (parsed.onTheDraw.winRate * 100).toFixed(1) : '—';
                const date = new Date(h.created).toLocaleDateString();
                return (
                  <tr key={h.id} style={{ borderBottom: '1px solid var(--line)' }}>
                    <td style={{ padding: '0.4rem 0.5rem', fontWeight: 500 }}>{h.opponent}</td>
                    <td style={{ padding: '0.4rem 0.5rem', textAlign: 'right', color: 'var(--ink)' }}>{h.games}</td>
                    <td style={{ padding: '0.4rem 0.5rem', textAlign: 'right', fontWeight: 700, color: PCT_COLOR(parseFloat(wp)) }}>{wp}%</td>
                    <td style={{ padding: '0.4rem 0.5rem', textAlign: 'right', color: 'var(--ink)' }}>{pp !== '—' ? `${pp}%` : '—'}</td>
                    <td style={{ padding: '0.4rem 0.5rem', textAlign: 'right', color: 'var(--ink)' }}>{dp !== '—' ? `${dp}%` : '—'}</td>
                    <td style={{ padding: '0.4rem 0.5rem', textAlign: 'right', color: 'var(--ink)', fontSize: '0.8rem' }}>{date}</td>
                    <td style={{ padding: '0.4rem 0.5rem' }}>
                      <button
                        type="button"
                        onClick={() => setShowLogId(showLogId === h.id ? null : h.id)}
                        style={{ padding: '0.2rem 0.6rem', fontSize: '0.78rem', background: 'var(--bg-2)', border: '1px solid var(--line)', borderRadius: 3, cursor: 'pointer' }}
                      >
                        {showLogId === h.id ? 'Hide log' : 'Sim log'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {showLogId !== null && (() => {
            const entry = history.find(h => h.id === showLogId);
            if (!entry) return null;
            let parsed: SimulationResult | null = null;
            try { parsed = JSON.parse(entry.resultJson) as SimulationResult; }
            catch { /* malformed JSON — nothing to show */ }
            if (!parsed) return null;

            const mainDeck = entry.deckCards.filter((c: SimDeckCard) => !c.isSideboard);
            const sideboard = entry.deckCards.filter((c: SimDeckCard) => c.isSideboard);
            const byType = (cards: SimDeckCard[]) => {
              const groups: Record<string, SimDeckCard[]> = {};
              for (const c of cards) {
                const key = c.card.typeLine?.split(' — ')[0] ?? 'Other';
                groups[key] = [...(groups[key] ?? []), c];
              }
              return groups;
            };

            return (
              <div style={{ marginTop: '0.75rem', border: '1px solid var(--line)', borderRadius: 4, padding: '1rem', position: 'relative' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
                  <span style={{ fontSize: '0.9rem', fontWeight: 600, color: 'var(--ink)' }}>Sim log — {entry.opponent} ({new Date(entry.created).toLocaleDateString()})</span>
                  <button
                    type="button"
                    onClick={() => setShowLogId(null)}
                    style={{ background: 'none', border: 'none', color: 'var(--ink)', fontSize: '1.1rem', cursor: 'pointer', lineHeight: 1 }}
                  >
                    x
                  </button>
                </div>

                <SimResultPanel result={parsed} />

                {/* Deck snapshot */}
                <section style={{ marginTop: '1.5rem', borderTop: '1px solid var(--line)', paddingTop: '1rem' }}>
                  <h3 style={{ margin: '0 0 0.5rem', fontSize: '1rem' }}>Deck at time of sim — {entry.deckTitle}</h3>
                  {entry.deckNotes && (
                    <p style={{ margin: '0 0 0.75rem', fontSize: '0.88rem', color: 'var(--ink)', whiteSpace: 'pre-wrap' }}>{entry.deckNotes}</p>
                  )}
                  <div style={{ display: 'flex', gap: '2rem', flexWrap: 'wrap', fontSize: '0.85rem' }}>
                    <div style={{ flex: '1 1 220px' }}>
                      <strong style={{ display: 'block', marginBottom: 4 }}>Main ({mainDeck.reduce((s, c) => s + c.quantity, 0)})</strong>
                      {Object.entries(byType(mainDeck)).sort(([a], [b]) => a.localeCompare(b)).map(([type, cards]) => (
                        <div key={type} style={{ marginBottom: 6 }}>
                          <div style={{ fontWeight: 600, color: 'var(--ink)', fontSize: '0.78rem', textTransform: 'uppercase', marginBottom: 2 }}>{type}</div>
                          {cards.sort((a, b) => a.card.title.localeCompare(b.card.title)).map(c => (
                            <div key={c.id} style={{ display: 'flex', justifyContent: 'space-between', paddingLeft: 8 }}>
                              <span>{c.card.title}</span>
                              <span style={{ color: 'var(--ink)' }}>{c.quantity}x</span>
                            </div>
                          ))}
                        </div>
                      ))}
                    </div>
                    {sideboard.length > 0 && (
                      <div style={{ flex: '0 1 180px' }}>
                        <strong style={{ display: 'block', marginBottom: 4 }}>Sideboard ({sideboard.reduce((s, c) => s + c.quantity, 0)})</strong>
                        {sideboard.sort((a, b) => a.card.title.localeCompare(b.card.title)).map(c => (
                          <div key={c.id} style={{ display: 'flex', justifyContent: 'space-between' }}>
                            <span>{c.card.title}</span>
                            <span style={{ color: 'var(--ink)' }}>{c.quantity}x</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </section>
              </div>
            );
          })()}
        </section>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------
// Suggestions tab
// ---------------------------------------------------------------------------

const DeckSuggestions: React.FC<{ deckNid: number }> = ({ deckNid }) => {
  const [limit, setLimit] = useState(10);
  const [modalCard, setModalCard] = useState<{ name: string; imageUri: string } | null>(null);

  const { data: suggestions = [], isFetching, isError, isFetched, refetch } = useQuery<CardSuggestion[]>({
    queryKey: ['deckSuggestions', deckNid, limit],
    queryFn: () => fetchCardSuggestions(deckNid, limit),
    enabled: false,
    staleTime: 5 * 60 * 1000,
  });

  return (
    <div>
      {/* Card image modal */}
      {modalCard && (
        <div
          role="dialog"
          aria-label={modalCard.name}
          onClick={() => setModalCard(null)}
          style={{
            position: 'fixed', inset: 0, zIndex: 1000,
            background: 'rgba(0,0,0,0.75)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}
        >
          <div onClick={e => e.stopPropagation()} style={{ position: 'relative' }}>
            <img
              src={modalCard.imageUri}
              alt={modalCard.name}
              style={{ borderRadius: 12, maxHeight: '80vh', boxShadow: '0 8px 32px rgba(0,0,0,0.6)' }}
            />
            <button
              type="button"
              className="btn-accent"
              onClick={() => setModalCard(null)}
              style={{
                position: 'absolute',
                top: -12,
                right: -12,
                borderRadius: '50%',
                width: 28,
                height: 28,
                padding: 0,
                fontSize: '1rem',
                lineHeight: '28px',
                textAlign: 'center',
              }}
            >
              ×
            </button>
          </div>
        </div>
      )}

      <p style={{ margin: '0 0 1rem', color: 'var(--ink)' }}>
        AI-powered card suggestions based on the deck’s semantic profile.
        Results come from Milvus vector search and are ranked by Ollama.
      </p>

      <div
        style={{
          display: 'flex',
          gap: '0.75rem',
          alignItems: 'center',
          marginBottom: '1.25rem',
          color: 'var(--ink)',
        }}
      >
        <label htmlFor="sugg-limit" style={{ fontSize: '0.9rem', color: 'var(--ink)' }}>
          Suggestions:
        </label>
        <select
          id="sugg-limit"
          value={limit}
          onChange={e => setLimit(Number(e.target.value))}
          style={{
            padding: '0.25rem 0.5rem',
            fontSize: '0.9rem',
            color: 'var(--ink)',
            background: 'var(--bg-2)',
            border: '1px solid var(--line-2)',
            borderRadius: 4,
          }}
        >
          {[5, 10, 20, 30].map(n => (
            <option key={n} value={n}>{n}</option>
          ))}
        </select>
        <button
          type="button"
          className="btn-accent"
          onClick={() => void refetch()}
          disabled={isFetching}
          style={{ fontSize: '0.9rem' }}
        >
          {isFetching ? 'Thinking...' : 'Get Suggestions'}
        </button>
      </div>

      {isError && (
        <p style={{ color: '#c00' }}>
          Could not load suggestions. Check that the AI sidecar is running and Drupal can reach it.
        </p>
      )}
      {!isFetching && isFetched && suggestions.length === 0 && !isError && (
        <p style={{ color: 'var(--ink)', fontStyle: 'italic' }}>
          No suggestions returned. Make sure the Milvus index has cards and the sidecar can reach Ollama.
        </p>
      )}
      {!isFetched && !isFetching && !isError && (
        <p style={{ color: 'var(--ink)', fontStyle: 'italic' }}>Click ‘Get Suggestions’ to start.</p>
      )}

      {suggestions.length > 0 && (
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.9rem' }}>
          <thead>
            <tr style={{ borderBottom: '2px solid var(--line)' }}>
              <th style={{ textAlign: 'left', padding: '0.4rem 0.5rem' }}>#</th>
              <th style={{ textAlign: 'left', padding: '0.4rem 0.5rem' }}>Card</th>
              <th style={{ textAlign: 'left', padding: '0.4rem 0.5rem' }}>Why it fits</th>
              <th style={{ textAlign: 'right', padding: '0.4rem 0.5rem' }}>Score</th>
            </tr>
          </thead>
          <tbody>
            {suggestions.map((s, i) => {
              const hasImage = Boolean(s.card.image_uri);
              return (
                <tr
                  key={s.card.nid}
                  style={{ borderBottom: '1px solid var(--line)', cursor: hasImage ? 'pointer' : 'default' }}
                  onClick={() => {
                    if (hasImage) setModalCard({ name: s.card.name, imageUri: s.card.image_uri! });
                  }}
                  title={hasImage ? `Click to preview ${s.card.name}` : undefined}
                >
                  <td style={{ padding: '0.5rem 0.5rem', color: 'var(--ink)', width: 30 }}>{i + 1}</td>
                  <td style={{ padding: '0.5rem 0.5rem', fontWeight: 500 }}>
                    {s.card.name}
                    {hasImage && <span style={{ marginLeft: 6, color: 'var(--ink)', fontSize: '0.78rem' }}>(img)</span>}
                  </td>
                  <td style={{ padding: '0.5rem 0.5rem', color: 'var(--ink)' }}>{s.reason}</td>
                  <td style={{ padding: '0.5rem 0.5rem', textAlign: 'right', color: 'var(--ink)' }}>
                    {(s.score * 100).toFixed(1)}%
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------
// Meta Matchup tab (Phase 10A)
// ---------------------------------------------------------------------------

interface DeckMetaMatchupProps {
  deckNid: number;
  format: string;
}

const DeckMetaMatchup: React.FC<DeckMetaMatchupProps> = ({ deckNid, format }) => {
  const chart = useChartTheme();
  const axis = chartAxisProps(chart);
  const tip = chartTooltipProps(chart);

  // --- meta share chart ---
  const { data: metaDecks = [], isLoading: metaLoading } = useQuery<MetaDeck[]>({
    queryKey: ['metaDecks', format],
    queryFn: () => fetchMetaDecks(format),
    staleTime: 10 * 60 * 1000,
  });

  // --- matchup advisor ---
  const [selectedArchetype, setSelectedArchetype] = useState('');
  const [advice, setAdvice] = useState<MatchupAdvice | null>(null);
  const [adviceLoading, setAdviceLoading] = useState(false);
  const [adviceError, setAdviceError] = useState<string | null>(null);

  async function handleGetAdvice(): Promise<void> {
    if (!selectedArchetype) return;
    setAdviceLoading(true);
    setAdviceError(null);
    setAdvice(null);
    const confidence = classifierResults.find(r => r.name === selectedArchetype)?.probability ?? 1.0;
    try {
      const result = await fetchMatchupAdvice({ playerDeckId: deckNid, opponentArchetype: selectedArchetype, confidence, format });
      setAdvice(result);
    } catch {
      setAdviceError('Could not reach the matchup advisor. Make sure Ollama is running.');
    } finally {
      setAdviceLoading(false);
    }
  }

  // --- deck deduction ---
  const inputRef = useRef<HTMLInputElement>(null);
  const [observedInput, setObservedInput] = useState('');
  const [observedPlays, setObservedPlays] = useState<{ card_name: string }[]>([]);
  const [classifierResults, setClassifierResults] = useState<ArchetypeProbability[]>([]);
  const [classifierRunning, setClassifierRunning] = useState(false);

  function addPlay(): void {
    const name = observedInput.trim();
    if (!name) return;
    const next = [...observedPlays, { card_name: name }];
    setObservedPlays(next);
    setObservedInput('');
    inputRef.current?.focus();
    void runClassifier(next);
  }

  async function runClassifier(plays: { card_name: string }[]): Promise<void> {
    if (plays.length === 0) { setClassifierResults([]); return; }
    setClassifierRunning(true);
    const results = await classifyPlays(plays);
    setClassifierResults(results.slice(0, 5));
    setClassifierRunning(false);
  }

  const topArchetypes = metaDecks
    .filter(d => d.attributes.field_meta_share != null)
    .slice(0, 12);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '2rem', color: 'var(--ink)' }}>

      {/* Meta share bar chart */}
      <section>
        <h3 style={{ marginTop: 0, color: 'var(--ink)' }}>Current {format} meta</h3>
        {metaLoading && <p style={{ color: 'var(--ink)' }}>Loading meta data…</p>}
        {!metaLoading && topArchetypes.length === 0 && (
          <p style={{ color: 'var(--ink)', fontStyle: 'italic' }}>
            No meta_deck nodes found for {format}. Run the MTGGoldfish scraper script to populate them.
          </p>
        )}
        {topArchetypes.length > 0 && (
          <ResponsiveContainer width="100%" height={220}>
            <BarChart data={topArchetypes.map(d => ({
              name: d.attributes.title,
              share: parseFloat(d.attributes.field_meta_share ?? '0'),
            }))} layout="vertical" margin={{ left: 120 }}>
              <CartesianGrid strokeDasharray="3 3" stroke={chart.line} />
              <XAxis type="number" tickFormatter={v => `${v}%`} domain={[0, 'dataMax + 2']} tick={axis.tick} stroke={axis.stroke} />
              <YAxis type="category" dataKey="name" width={120} tick={{ ...axis.tick, fontSize: 12 }} stroke={axis.stroke} />
              <Tooltip formatter={(v: number) => `${v}%`} {...tip} />
              <Bar dataKey="share" name="Meta share" fill={chart.accent} />
            </BarChart>
          </ResponsiveContainer>
        )}
      </section>

      {/* Deck deduction */}
      <section>
        <h3>Deck deduction</h3>
        <p style={{ margin: '0 0 0.5rem', fontSize: '0.85rem', color: 'var(--ink)' }}>
          Enter cards you’ve seen the opponent play — the classifier updates P(archetype) live.
          {classifierResults.length === 0 && ' (Requires the Python classifier service — set NEXT_PUBLIC_CLASSIFIER_URL.)'}
        </p>
        <div style={{ display: 'flex', gap: 8, marginBottom: '0.75rem' }}>
          <input
            ref={inputRef}
            type="text"
            value={observedInput}
            onChange={e => setObservedInput(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') addPlay(); }}
            placeholder="Card name…"
            style={{ flex: 1 }}
          />
          <button type="button" onClick={addPlay}>Add play</button>
          <button type="button" onClick={() => { setObservedPlays([]); setClassifierResults([]); }}>
            Reset
          </button>
        </div>
        {observedPlays.length > 0 && (
          <p style={{ margin: '0 0 0.5rem', fontSize: '0.85rem', color: 'var(--ink)' }}>
            Observed: {observedPlays.map(p => p.card_name).join(', ')}
          </p>
        )}
        {classifierRunning && <p style={{ color: 'var(--ink)', fontStyle: 'italic' }}>Classifying…</p>}
        {classifierResults.length > 0 && (
          <table style={{ borderCollapse: 'collapse', fontSize: '0.85rem', width: '100%', maxWidth: 400 }}>
            <thead>
              <tr style={{ background: 'var(--bg-2)' }}>
                <th style={{ padding: '0.3rem 0.5rem', textAlign: 'left' }}>Archetype</th>
                <th style={{ padding: '0.3rem 0.5rem', textAlign: 'right' }}>P(match)</th>
              </tr>
            </thead>
            <tbody>
              {classifierResults.map(r => (
                <tr key={r.name} style={{ borderTop: '1px solid var(--line)' }}>
                  <td style={{ padding: '0.3rem 0.5rem' }}>
                    <button
                      type="button"
                      onClick={() => setSelectedArchetype(r.name)}
                      style={{ background: 'none', border: 'none', cursor: 'pointer', textDecoration: 'underline', padding: 0, color: 'var(--ink)' }}
                    >
                      {r.name}
                    </button>
                  </td>
                  <td style={{ padding: '0.3rem 0.5rem', textAlign: 'right' }}>
                    {(r.probability * 100).toFixed(1)}%
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {/* Matchup advisor */}
      <section>
        <h3>Matchup advice</h3>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: '0.75rem' }}>
          <select
            value={selectedArchetype}
            onChange={e => setSelectedArchetype(e.target.value)}
            style={{ flex: 1, minWidth: 160 }}
          >
            <option value="">Select opponent archetype…</option>
            {metaDecks.map(d => (
              <option key={d.id} value={d.attributes.title}>{d.attributes.title}</option>
            ))}
          </select>
          <button
            type="button"
            className="btn-accent"
            onClick={() => void handleGetAdvice()}
            disabled={!selectedArchetype || adviceLoading}
          >
            {adviceLoading ? 'Thinking…' : 'Get advice'}
          </button>
        </div>

        {adviceError && <p style={{ color: '#c00' }}>{adviceError}</p>}

        {advice && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <div style={{ background: 'var(--bg-2)', border: '1px solid var(--line)', borderRadius: 4, padding: '0.75rem 1rem', color: 'var(--ink)' }}>
              <strong>Matchup dynamic</strong>
              <p style={{ margin: '0.25rem 0 0', color: 'var(--ink)' }}>{advice.dynamic}</p>
            </div>

            {advice.threats.length > 0 && (
              <div style={{ background: 'var(--bg-2)', border: '1px solid var(--neg)', borderRadius: 4, padding: '0.75rem 1rem', color: 'var(--ink)' }}>
                <strong>Key threats</strong>
                <ul style={{ margin: '0.25rem 0 0', paddingLeft: '1.25rem' }}>
                  {advice.threats.map(t => <li key={t}>{t}</li>)}
                </ul>
              </div>
            )}

            {(advice.sideboard.in.length > 0 || advice.sideboard.out.length > 0) && (
              <div style={{ background: 'var(--bg-2)', border: '1px solid var(--line-2)', borderRadius: 4, padding: '0.75rem 1rem', color: 'var(--ink)' }}>
                <strong>Sideboard</strong>
                <div style={{ display: 'flex', gap: '2rem', marginTop: '0.25rem', flexWrap: 'wrap' }}>
                  {advice.sideboard.in.length > 0 && (
                    <div>
                      <em>IN:</em>
                      <ul style={{ margin: '0.25rem 0 0', paddingLeft: '1.25rem' }}>
                        {advice.sideboard.in.map(c => <li key={c}>{c}</li>)}
                      </ul>
                    </div>
                  )}
                  {advice.sideboard.out.length > 0 && (
                    <div>
                      <em>OUT:</em>
                      <ul style={{ margin: '0.25rem 0 0', paddingLeft: '1.25rem' }}>
                        {advice.sideboard.out.map(c => <li key={c}>{c}</li>)}
                      </ul>
                    </div>
                  )}
                </div>
              </div>
            )}

            {advice.keyPlay && (
              <div style={{ background: 'var(--bg-2)', border: '1px solid var(--pos)', borderRadius: 4, padding: '0.75rem 1rem', color: 'var(--ink)' }}>
                <strong>Key play pattern</strong>
                <p style={{ margin: '0.25rem 0 0' }}>{advice.keyPlay}</p>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
};

// ---------------------------------------------------------------------------
// Coach panel (Phase 8b)
// ---------------------------------------------------------------------------

interface CoachPanelProps {
  cards: DeckCardWithCard[];
  format: string;
  deckTitle: string;
}

const CoachPanel: React.FC<CoachPanelProps> = ({ cards, format, deckTitle }) => {
  const [open, setOpen] = React.useState(false);

  const buildMetrics = React.useCallback((): DeckCoachMetrics => {
    const main = mainDeck(cards);
    const dist = manaColorDistribution(main);
    const sources = effectiveManaSources(main);
    const histogram = cmcHistogram(main);

    // CMC histogram with string keys for the PHP endpoint.
    const histStr: Record<string, number> = {};
    for (const [k, v] of Object.entries(histogram)) {
      histStr[Number(k) >= 7 ? '7+' : k] = (histStr[Number(k) >= 7 ? '7+' : k] ?? 0) + v;
    }

    // P(≥1 source of colour C) at turns 2 and 3 for each colour with sources.
    const manaHandProb: Record<string, { turn2: number; turn3: number }> = {};
    for (const c of ALL_COLORS) {
      if (sources[c] > 0) {
        const table = manaHandProbability(main, c);
        // turns = [1,2,3,4,5,6,7]; turn2 index = 1, turn3 index = 2; sourcesNeeded[0] = 1
        manaHandProb[c] = {
          turn2: table.table[1]?.[0] ?? 0,
          turn3: table.table[2]?.[0] ?? 0,
        };
      }
    }

    // Non-land mana producers and their card types.
    const nonLandProducers = main.filter(
      dc => dc.card.field_is_mana_producer && !isLand(dc.card.field_type_line ?? ''),
    );
    const producerTypeSet = new Set<string>();
    for (const dc of nonLandProducers) {
      const tl = dc.card.field_type_line ?? '';
      if (/creature/i.test(tl)) producerTypeSet.add('creature');
      if (/artifact/i.test(tl)) producerTypeSet.add('artifact');
      if (/planeswalker/i.test(tl)) producerTypeSet.add('planeswalker');
      if (/enchantment/i.test(tl)) producerTypeSet.add('enchantment');
    }
    const landCount = main.filter(dc => isLand(dc.card.field_type_line ?? '')).reduce(
      (s, dc) => s + dc.quantity, 0,
    );

    return {
      avgCmc: averageCmc(main),
      landCount,
      totalManaSources: totalManaSources(main),
      colorSourcePct: Object.fromEntries(
        ALL_COLORS.map(c => [c, dist.colorSourcePct[c]]),
      ),
      colorPipPct: Object.fromEntries(
        ALL_COLORS.map(c => [c, dist.colorPipPct[c]]),
      ),
      cmcHistogram: histStr,
      manaHandProb,
      manaSources: {
        lands: landCount,
        nonLandProducers: nonLandProducers.reduce((s, dc) => s + dc.quantity, 0),
        producerTypes: [...producerTypeSet],
      },
    };
  }, [cards]);

  const cardSummaries = React.useMemo(() =>
    cards.map(dc => ({
      name: dc.card.title,
      type: dc.card.field_type_line ?? '',
      cmc: dc.card.field_cmc ?? 0,
      oracle: (typeof dc.card.field_oracle_text === 'object'
        ? dc.card.field_oracle_text?.value
        : dc.card.field_oracle_text) ?? '',
    })), [cards]);

  const coaching = useQuery({
    queryKey: ['deckCoach', deckTitle, format, cards.length],
    queryFn: () => fetchDeckCoaching({ format, deckTitle, metrics: buildMetrics(), cards: cardSummaries }),
    enabled: false,
    staleTime: 10 * 60 * 1000,
  });

  return (
    <section style={{ marginTop: '2rem', borderTop: '1px solid var(--line)', paddingTop: '1rem' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: open ? '0.75rem' : 0 }}>
        <h3 style={{ margin: 0 }}>Coach’s notes</h3>
        <button
          type="button"
          onClick={() => {
            setOpen(o => !o);
            if (!open && !coaching.data && !coaching.isFetching) void coaching.refetch();
          }}
          style={{ fontSize: '0.85rem', padding: '0.2rem 0.6rem' }}
        >
          {open ? 'Hide' : 'Show'}
        </button>
        {!open && !coaching.data && (
          <button
            type="button"
            className="btn-accent"
            onClick={() => { setOpen(true); void coaching.refetch(); }}
            disabled={coaching.isFetching}
            style={{ fontSize: '0.85rem', padding: '0.2rem 0.6rem' }}
          >
            {coaching.isFetching ? 'Analysing…' : 'Ask coach'}
          </button>
        )}
      </div>

      {open && (
        <div>
          {coaching.isFetching && (
            <p style={{ color: 'var(--ink)', fontStyle: 'italic' }}>Ollama is thinking…</p>
          )}
          {coaching.isError && (
            <p style={{ color: '#c00' }}>Could not reach the coach. Make sure Ollama is running.</p>
          )}
          {coaching.data != null && (
            <div
              style={{
                background: 'var(--bg-2)',
                border: '1px solid var(--line)',
                borderRadius: 4,
                padding: '0.75rem 1rem',
                lineHeight: 1.6,
                fontSize: '0.9rem',
                whiteSpace: 'pre-wrap',
                color: 'var(--ink)',
              }}
            >
              {coaching.data}
            </div>
          )}
          {coaching.data != null && (
            <button
              type="button"
              onClick={() => void coaching.refetch()}
              disabled={coaching.isFetching}
              style={{ marginTop: '0.5rem', fontSize: '0.8rem' }}
            >
              Re-analyse
            </button>
          )}
        </div>
      )}
    </section>
  );
};

// ---------------------------------------------------------------------------
// Deck header (editable title / format)
// ---------------------------------------------------------------------------

interface DeckHeaderProps {
  deckId: string;
  title: string;
  format: string;
}

const DeckHeader: React.FC<DeckHeaderProps> = ({ deckId, title, format }) => {
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState(title);
  const [draftFormat, setDraftFormat] = useState(format);
  const { data: formats = [] } = useQuery({
    queryKey: ['formats'],
    queryFn: fetchFormats,
  });

  const save = useMutation({
    mutationFn: () =>
      updateDeck(deckId, {
        title: draftTitle,
        field_format: draftFormat,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['deck'] });
      setEditing(false);
    },
  });

  if (editing) {
    return (
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <input
          type="text"
          value={draftTitle}
          onChange={e => setDraftTitle(e.target.value)}
          style={{ fontSize: '1.25rem', fontWeight: 'bold' }}
          autoFocus
        />
        <select
          value={draftFormat}
          onChange={e => setDraftFormat(e.target.value)}
        >
          {formats.map(f => (
            <option key={f.name} value={f.name}>
              {f.name}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={() => save.mutate()}
          disabled={save.isPending}
        >
          Save
        </button>
        <button
          type="button"
          onClick={() => {
            setDraftTitle(title);
            setDraftFormat(format);
            setEditing(false);
          }}
        >
          Cancel
        </button>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', gap: 12, alignItems: 'baseline' }}>
      <h1 style={{ margin: 0 }}>{title}</h1>
      <span style={{ color: 'var(--ink)' }}>{format}</span>
      <button type="button" onClick={() => setEditing(true)} style={{ fontSize: '0.8rem' }}>
        Edit
      </button>
    </div>
  );
};

// ---------------------------------------------------------------------------
// Page component
// ---------------------------------------------------------------------------

const DeckPage: React.FC = () => {
  const router = useRouter();
  const slug = typeof router.query.id === 'string' ? router.query.id : '';
  const [tab, setTab] = useState<'editor' | 'playstyle' | 'analysis' | 'lands' | 'suggestions' | 'meta' | 'simulate'>('editor');

  const { data: deck, isLoading: deckLoading } = useQuery({
    queryKey: ['deck', slug],
    queryFn: () => fetchDeckBySlug(slug),
    enabled: router.isReady && slug !== '',
  });

  const deckId = deck?.id;

  const {
    data: deckCards = [],
    isLoading: cardsLoading,
    isError: cardsError,
    error: cardsErrorDetail,
  } = useQuery<DeckCardWithCard[]>({
    queryKey: ['deckCards', deckId],
    queryFn: () => fetchDeckCardsWithCards(deckId!),
    enabled: deckId != null,
  });

  const { data: maybeCards = [] } = useQuery<DeckCardWithCard[]>({
    queryKey: ['deckCards', deckId, 'maybe'],
    queryFn: () => fetchDeckMaybeCards(deckId!),
    enabled: deckId != null && tab === 'editor',
  });

  if (deckLoading) {
    return <main style={{ padding: '1.5rem', color: 'var(--ink)' }}>Loading deck...</main>;
  }
  if (deck == null) {
    return <main style={{ padding: '1.5rem', color: 'var(--ink)' }}>Deck not found.</main>;
  }

  const tabStyle = (active: boolean): React.CSSProperties => ({
    padding: '0.5rem 1.25rem',
    cursor: 'pointer',
    border: 'none',
    borderBottom: active ? '2px solid var(--ink)' : '2px solid transparent',
    background: 'none',
    color: 'var(--ink)',
    fontWeight: active ? 'bold' : 'normal',
    fontSize: '1rem',
  });

  return (
    <main style={{ padding: '1.5rem', maxWidth: 1520, color: 'var(--ink)' }}>
      <p style={{ margin: '0 0 1rem' }}>
        <Link href="/decks" style={{ color: 'var(--accent)' }}>
          Back to decks
        </Link>
      </p>

      <DeckHeader
        deckId={deckId!}
        title={deck.attributes.title}
        format={deck.attributes.field_format}
      />

      {/* Tab bar */}
      <div
        style={{
          display: 'flex',
          borderBottom: '1px solid var(--line)',
          margin: '1.25rem 0 1.5rem',
        }}
      >
        <button
          type="button"
          style={tabStyle(tab === 'editor')}
          onClick={() => setTab('editor')}
        >
          Editor
        </button>
        <button
          type="button"
          style={tabStyle(tab === 'playstyle')}
          onClick={() => setTab('playstyle')}
        >
          Playstyle
        </button>
        <button
          type="button"
          style={tabStyle(tab === 'analysis')}
          onClick={() => setTab('analysis')}
        >
          Analysis
        </button>
        <button
          type="button"
          style={tabStyle(tab === 'lands')}
          onClick={() => setTab('lands')}
        >
          Lands
        </button>
        <button
          type="button"
          style={tabStyle(tab === 'suggestions')}
          onClick={() => setTab('suggestions')}
        >
          Suggestions
        </button>
        <button
          type="button"
          style={tabStyle(tab === 'meta')}
          onClick={() => setTab('meta')}
        >
          Meta
        </button>
        <button
          type="button"
          style={tabStyle(tab === 'simulate')}
          onClick={() => setTab('simulate')}
        >
          Simulate
        </button>
      </div>

      {cardsError ? (
        <p style={{ color: '#c00' }}>
          Failed to load deck cards:{' '}
          {cardsErrorDetail instanceof Error ? cardsErrorDetail.message : 'Unknown error'}
        </p>
      ) : cardsLoading && tab === 'editor' ? (
        <p>Loading cards...</p>
      ) : tab === 'editor' ? (
        <DeckEditor
          deckId={deckId!}
          deckSlug={slug}
          cards={deckCards}
          maybeCards={maybeCards}
          format={deck.attributes.field_format}
          deckIsFoil={Boolean(deck.attributes.field_is_foil)}
          commander={deck.attributes.field_commander}
          commanderFoil={Boolean(deck.attributes.field_commander_foil)}
          partner={deck.attributes.field_partner ?? null}
          partnerFoil={Boolean(deck.attributes.field_partner_foil)}
        />
      ) : tab === 'playstyle' ? (
        <DeckPlaystyle deckId={deckId!} notes={deck.attributes.field_notes ?? null} />
      ) : tab === 'analysis' ? (
        <DeckAnalysis cards={deckCards} format={deck.attributes.field_format} deckTitle={deck.attributes.title} />
      ) : tab === 'lands' ? (
        <LandBasePanel
          deckId={deckId!}
          cards={deckCards}
          format={deck.attributes.field_format}
          commander={deck.attributes.field_commander}
          partner={deck.attributes.field_partner ?? null}
          manaSettings={deck.attributes.field_mana_settings ?? null}
        />
      ) : tab === 'suggestions' ? (
        <DeckSuggestions deckNid={deck.attributes.drupal_internal__nid} />
      ) : tab === 'meta' ? (
        <DeckMetaMatchup deckNid={deck.attributes.drupal_internal__nid} format={deck.attributes.field_format} />
      ) : (
        <DeckSimulate deckNid={deck.attributes.drupal_internal__nid} format={deck.attributes.field_format} deckTitle={deck.attributes.title} />
      )}
    </main>
  );
};

export const getServerSideProps = async () => ({ props: {} });

export default DeckPage;
