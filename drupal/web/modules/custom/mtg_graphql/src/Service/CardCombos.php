<?php

declare(strict_types=1);

namespace Drupal\mtg_graphql\Service;

use Drupal\Component\Datetime\TimeInterface;
use Drupal\Core\Cache\CacheBackendInterface;
use Drupal\Core\Database\Connection;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\GuzzleException;

/**
 * Looks up combos for a card on Commander Spellbook.
 *
 * Only the card name is sent. Results are cached for a week, because combos
 * change slowly and the API is a free community service. Which pieces are
 * owned is worked out locally on every request, so it is never stale.
 */
final class CardCombos {

  /**
   * Commander Spellbook variants endpoint.
   */
  private const API_URL = 'https://backend.commanderspellbook.com/variants/';

  /**
   * Commander Spellbook find-my-combos endpoint, for a whole deck list.
   */
  private const FIND_URL = 'https://backend.commanderspellbook.com/find-my-combos';

  /**
   * Scryfall card search, for cards fitting a described combo piece.
   */
  private const SCRYFALL_SEARCH = 'https://api.scryfall.com/cards/search';

  /**
   * Most Scryfall result pages (175 cards each) read for one description.
   */
  private const SCRYFALL_MAX_PAGES = 6;

  /**
   * Scryfall legality keys by deck format, normalised to lowercase letters.
   *
   * Formats Scryfall does not track (Other, Old School, Canadian Highlander,
   * Peasant) are missing, so their cards are not checked. Scryfall's tlr
   * key already applies the Tiny Leaders mana value limit.
   */
  private const LEGALITY_KEYS = [
    'standard' => 'standard',
    'pioneer' => 'pioneer',
    'modern' => 'modern',
    'legacy' => 'legacy',
    'vintage' => 'vintage',
    'pauper' => 'pauper',
    'historic' => 'historic',
    'timeless' => 'timeless',
    'alchemy' => 'alchemy',
    'premodern' => 'premodern',
    'pennydreadful' => 'penny',
    'commander' => 'commander',
    'edh' => 'commander',
    'duelcommander' => 'duel',
    'brawl' => 'brawl',
    'historicbrawl' => 'brawl',
    'standardbrawl' => 'standardbrawl',
    'paupercommander' => 'paupercommander',
    'oathbreaker' => 'oathbreaker',
    'predh' => 'predh',
    'gladiator' => 'gladiator',
    'tinyleaders' => 'tlr',
    'tinyleader' => 'tlr',
    'tinyleadersreborn' => 'tlr',
    'tlr' => 'tlr',
  ];

  /**
   * Find-my-combos groups returned for a deck.
   */
  private const DECK_GROUPS = ['included', 'almostIncluded', 'almostIncludedByAddingColors'];

  /**
   * Public search page, for the full list of a card's combos.
   */
  private const SEARCH_URL = 'https://commanderspellbook.com/search/?q=';

  /**
   * Public page of one combo.
   */
  private const COMBO_URL = 'https://commanderspellbook.com/combo/';

  /**
   * Most popular combos fetched per card.
   */
  private const LIMIT = 100;

  /**
   * How long a card's combo list is cached, in seconds.
   */
  private const CACHE_TTL = 604800;

  /**
   * How long a failed lookup is cached, so the API is not hammered.
   */
  private const ERROR_TTL = 900;

  private const USER_AGENT = 'MTG Deck Manager (personal project, non-commercial)';

  public function __construct(
    private readonly ClientInterface $httpClient,
    private readonly CacheBackendInterface $cache,
    private readonly Connection $database,
    private readonly TimeInterface $time,
  ) {}

  /**
   * Returns the most popular combos with a card, pieces marked owned.
   *
   * @param string $name
   *   Card title as stored locally, e.g. "Bruce Banner // The Incredible Hulk".
   *
   * @return array{available: bool, searchUrl: string, hasMore: bool, combos: array<int, array<string, mixed>>}
   *   available is FALSE when Commander Spellbook could not be reached.
   */
  public function forCard(string $name): array {
    $name = trim($name);
    $result = [
      'available' => TRUE,
      'searchUrl' => self::SEARCH_URL . rawurlencode('card="' . $name . '"'),
      'hasMore' => FALSE,
      'combos' => [],
    ];
    if ($name === '') {
      return $result;
    }

    $fetched = $this->fetch($name);
    if ($fetched === NULL) {
      $result['available'] = FALSE;
      return $result;
    }
    $result['hasMore'] = $fetched['hasMore'];

    $owned = $this->ownedByTitle(array_merge(...array_map(
      fn(array $c): array => array_column($c['pieces'], 'name'),
      $fetched['combos'],
    )));
    foreach ($fetched['combos'] as $combo) {
      foreach ($combo['pieces'] as &$piece) {
        $piece['owned'] = $owned[mb_strtolower($piece['name'])] ?? 0;
      }
      unset($piece);
      $result['combos'][] = $combo;
    }
    return $result;
  }

  /**
   * Fetches and trims a card's combos, cached.
   *
   * @return array{hasMore: bool, combos: array<int, array<string, mixed>>}|null
   *   NULL when the API failed.
   */
  private function fetch(string $name): ?array {
    return $this->cached(
      'mtg_graphql:card_combos:v2:' . hash('sha256', mb_strtolower($name)),
      function () use ($name): ?array {
        $body = $this->call('GET', self::API_URL, [
          'query' => [
            'q' => 'card="' . $name . '"',
            'ordering' => '-popularity',
            'limit' => self::LIMIT,
          ],
        ]);
        return $body === NULL ? NULL : [
          'hasMore' => !empty($body['next']),
          'combos' => $this->trimAll($body['results'] ?? NULL),
        ];
      },
    );
  }

  /**
   * Combos in a deck and combos it misses one card of.
   *
   * Sends the commanders and main deck (not the sideboard or maybeboard) to
   * Commander Spellbook's find-my-combos. Combos not legal in the deck's
   * format are left out when Commander Spellbook knows the format.
   *
   * @param string $deckUuid
   *   Deck node UUID.
   *
   * @return array{available: bool, identity: string, included: array<int, array<string, mixed>>, almostIncluded: array<int, array<string, mixed>>, almostIncludedByAddingColors: array<int, array<string, mixed>>}
   *   Pieces carry inDeck, inMaybe and owned. available is FALSE when
   *   Commander Spellbook could not be reached.
   */
  public function forDeck(string $deckUuid): array {
    $result = [
      'available' => TRUE,
      'identity' => '',
      'included' => [],
      'almostIncluded' => [],
      'almostIncludedByAddingColors' => [],
    ];
    $deck = $this->deckCards($deckUuid);
    if ($deck === NULL || ($deck['main'] === [] && $deck['commanders'] === [])) {
      return $result;
    }

    $payload = [
      'commanders' => array_map(fn(string $n) => ['card' => $n, 'quantity' => 1], $deck['commanders']),
      'main' => array_map(fn(string $n) => ['card' => $n, 'quantity' => 1], $deck['main']),
    ];
    $list = implode("\n", array_merge($deck['commanders'], ['|'], $deck['main']));
    $found = $this->cached(
      'mtg_graphql:deck_combos:v2:' . hash('sha256', mb_strtolower($list)),
      function () use ($payload): ?array {
        $body = $this->call('POST', self::FIND_URL, ['json' => $payload]);
        if ($body === NULL) {
          return NULL;
        }
        $results = is_array($body['results'] ?? NULL) ? $body['results'] : [];
        $data = ['identity' => is_string($results['identity'] ?? NULL) ? $results['identity'] : ''];
        foreach (self::DECK_GROUPS as $group) {
          $data[$group] = $this->trimAll($results[$group] ?? NULL);
        }
        return $data;
      },
    );
    if ($found === NULL) {
      $result['available'] = FALSE;
      return $result;
    }
    $result['identity'] = $found['identity'];

    $legalKey = self::legalityKey($deck['format']);
    $inDeck = array_fill_keys(array_map('mb_strtolower', array_merge($deck['commanders'], $deck['main'])), TRUE);
    $inMaybe = array_fill_keys(array_map('mb_strtolower', $deck['maybe']), TRUE);
    // Commander Spellbook only knows a few formats, so every named piece is
    // also checked against the card's own legality.
    $legality = $legalKey === NULL ? [] : $this->cardLegality(array_merge(...array_map(
      fn(array $c): array => array_column($c['pieces'], 'name'),
      array_merge(...array_map(fn(string $g): array => $found[$g], self::DECK_GROUPS)),
    )));
    $isLegal = function (array $combo) use ($legalKey, $legality): bool {
      if ($legalKey === NULL) {
        return TRUE;
      }
      if (in_array($legalKey, $combo['knownFormats'], TRUE) && !in_array($legalKey, $combo['legalIn'], TRUE)) {
        return FALSE;
      }
      foreach ($combo['pieces'] as $piece) {
        $legal = $legality[mb_strtolower($piece['name'])] ?? NULL;
        // A card missing from the database is not judged.
        if ($legal !== NULL && !in_array($legalKey, $legal, TRUE)) {
          return FALSE;
        }
      }
      return TRUE;
    };
    $groups = [];
    foreach (self::DECK_GROUPS as $group) {
      $groups[$group] = array_values(array_filter($found[$group], $isLegal));
    }
    $owned = $this->ownedByTitle(array_merge(...array_map(
      fn(array $c): array => array_column($c['pieces'], 'name'),
      array_merge(...array_values($groups)),
    )));
    foreach ($groups as $group => $combos) {
      foreach ($combos as &$combo) {
        foreach ($combo['pieces'] as &$piece) {
          $key = mb_strtolower($piece['name']);
          $piece['owned'] = $owned[$key] ?? 0;
          $piece['inDeck'] = isset($inDeck[$key]);
          $piece['inMaybe'] = isset($inMaybe[$key]);
        }
        unset($piece);
      }
      unset($combo);
      $result[$group] = $combos;
    }

    // Commander Spellbook cannot tell whether a deck card fits a described
    // piece, so a combo whose named pieces are all in the deck still counts
    // as one card away. Check the descriptions against the deck: when every
    // one is met, the combo is complete.
    $deckNames = array_merge($deck['commanders'], $deck['main']);
    $identity = str_split($result['identity'] === '' ? 'C' : $result['identity']);
    $ownedCards = NULL;
    $deckColors = NULL;
    foreach (['included', 'almostIncluded'] as $group) {
      $keep = [];
      foreach ($result[$group] as $combo) {
        foreach ($combo['requires'] as &$req) {
          $fits = $this->templateNames($req['scryfallQuery']);
          if ($fits === NULL) {
            continue;
          }
          $req['deckMatches'] = array_values(array_filter(
            $deckNames,
            fn(string $n): bool => isset($fits[mb_strtolower($n)]),
          ));
          $ownedCards ??= $this->ownedCardColors();
          $deckColors ??= $this->cardColors($deckNames);
          $req['deckMatchCards'] = array_map(fn(string $n): array => [
            'name' => $n,
            'owned' => $ownedCards[mb_strtolower($n)]['owned'] ?? 0,
            'producedMana' => $deckColors[mb_strtolower($n)] ?? [],
          ], $req['deckMatches']);
          // Owned cards outside the deck that could fill the slot.
          $req['ownedMatches'] = $this->ownedFitting(
            array_diff_key($fits, array_change_key_case(array_flip($req['deckMatches']))),
            $ownedCards,
            $identity,
            $legalKey,
          );
        }
        unset($req);
        $namedInDeck = array_filter($combo['pieces'], fn(array $p): bool => !$p['inDeck']) === [];
        $met = $combo['requires'] !== [] && array_filter(
          $combo['requires'],
          fn(array $r): bool => $r['deckMatches'] === NULL || $r['deckMatches'] === [],
        ) === [];
        if ($group === 'almostIncluded' && $namedInDeck && $met) {
          $result['included'][] = $combo;
          continue;
        }
        $keep[] = $combo;
      }
      // Included is handled first, so moved combos are appended after it.
      $result[$group] = $keep;
    }
    return $result;
  }

  /**
   * Every card fitting a Commander Spellbook description.
   *
   * @param string $query
   *   The description's Scryfall search.
   *
   * @return array<string, true>|null
   *   Lowercased card names as keys, or NULL when unknown (no search,
   *   Scryfall failed or too many cards fit to list).
   */
  private function templateNames(string $query): ?array {
    if ($query === '') {
      return NULL;
    }
    $fits = $this->cached(
      'mtg_graphql:scryfall_template:' . hash('sha256', $query),
      fn(): ?array => $this->scryfallNames($query),
    );
    if ($fits === NULL || !empty($fits['tooMany'])) {
      return NULL;
    }
    return array_fill_keys($fits['names'], TRUE);
  }

  /**
   * Owned cards fitting a description, within the deck's colors and format.
   *
   * @param array<string, true> $fits
   *   Lowercased names of cards that fit.
   * @param array<string, array{name: string, owned: int, producedMana: string[], identity: string[], legal: string[]}> $ownedCards
   *   From ownedCardColors().
   * @param string[] $identity
   *   The deck's color letters; C for colorless.
   * @param string|null $format
   *   The deck's Scryfall legality key, e.g. pauper; NULL for formats
   *   Scryfall does not track, which are not checked.
   *
   * @return array<int, array{name: string, owned: int, producedMana: string[]}>
   *   Sorted by name.
   */
  private function ownedFitting(array $fits, array $ownedCards, array $identity, ?string $format): array {
    $matches = [];
    foreach (array_intersect_key($ownedCards, $fits) as $card) {
      if ($format !== NULL && !in_array($format, $card['legal'], TRUE)) {
        continue;
      }
      if (array_diff($card['identity'], $identity) === []) {
        $matches[] = [
          'name' => $card['name'],
          'owned' => $card['owned'],
          'producedMana' => $card['producedMana'],
        ];
      }
    }
    usort($matches, fn(array $a, array $b): int => strcasecmp($a['name'], $b['name']));
    return $matches;
  }

  /**
   * The Scryfall legality key for a deck format.
   *
   * @param string $format
   *   The deck's format name, e.g. Tiny Leaders.
   *
   * @return string|null
   *   The key, e.g. tlr; NULL when Scryfall does not track the format.
   */
  public static function legalityKey(string $format): ?string {
    $normalized = preg_replace('/[^a-z]/', '', mb_strtolower($format)) ?? '';
    return self::LEGALITY_KEYS[$normalized] ?? NULL;
  }

  /**
   * The formats some cards are legal in.
   *
   * @param string[] $titles
   *   Card titles.
   *
   * @return array<string, string[]>
   *   Legality keys by lowercased title, joined over every printing so a
   *   printing without legality data does not hide the others. Cards with
   *   no legality at all are left out.
   */
  private function cardLegality(array $titles): array {
    $titles = array_values(array_unique($titles));
    if ($titles === []) {
      return [];
    }
    $legal = [];
    $rows = $this->database->query(
      "SELECT DISTINCT c.title, v.field_legal_formats_value AS value
       FROM {node__field_legal_formats} v
       INNER JOIN {node_field_data} c ON c.nid = v.entity_id AND c.type = 'mtg_card'
       WHERE c.title IN (:titles[])",
      [':titles[]' => $titles],
    );
    foreach ($rows as $row) {
      $legal[mb_strtolower((string) $row->title)][] = (string) $row->value;
    }
    return $legal;
  }

  /**
   * The mana some cards make.
   *
   * @param string[] $titles
   *   Card titles.
   *
   * @return array<string, string[]>
   *   Color letters keyed by lowercased title; cards making none are left out.
   */
  private function cardColors(array $titles): array {
    if ($titles === []) {
      return [];
    }
    $colors = [];
    $rows = $this->database->query(
      "SELECT DISTINCT c.title, v.field_produced_mana_value AS value
       FROM {node__field_produced_mana} v
       INNER JOIN {node_field_data} c ON c.nid = v.entity_id AND c.type = 'mtg_card'
       WHERE c.title IN (:titles[])",
      [':titles[]' => $titles],
    );
    foreach ($rows as $row) {
      $title = mb_strtolower((string) $row->title);
      if (!in_array($row->value, $colors[$title] ?? [], TRUE)) {
        $colors[$title][] = (string) $row->value;
      }
    }
    return $colors;
  }

  /**
   * Every owned card with the mana it makes, color identity and legality.
   *
   * @return array<string, array{name: string, owned: int, producedMana: string[], identity: string[], legal: string[]}>
   *   Keyed by lowercased title.
   */
  private function ownedCardColors(): array {
    $cards = [];
    $rows = $this->database->query(
      "SELECT c.title, SUM(COALESCE(q.field_quantity_owned_value, 0) + COALESCE(f.field_quantity_foil_value, 0)) AS owned
       FROM {node__field_card} fc
       INNER JOIN {node_field_data} cc ON cc.nid = fc.entity_id AND cc.type = 'collection_card'
       INNER JOIN {node_field_data} c ON c.nid = fc.field_card_target_id
       LEFT JOIN {node__field_quantity_owned} q ON q.entity_id = cc.nid
       LEFT JOIN {node__field_quantity_foil} f ON f.entity_id = cc.nid
       GROUP BY c.title
       HAVING owned > 0",
    );
    foreach ($rows as $row) {
      $cards[mb_strtolower((string) $row->title)] = [
        'name' => (string) $row->title,
        'owned' => (int) $row->owned,
        'producedMana' => [],
        'identity' => [],
        'legal' => [],
      ];
    }
    // Colors and legality are the same on every printing, so any will do.
    $fields = [
      'field_produced_mana' => 'producedMana',
      'field_color_identity' => 'identity',
      'field_legal_formats' => 'legal',
    ];
    foreach ($fields as $field => $key) {
      $rows = $this->database->query(
        "SELECT DISTINCT c.title, v.{$field}_value AS value
         FROM {node__{$field}} v
         INNER JOIN {node_field_data} c ON c.nid = v.entity_id AND c.type = 'mtg_card'
         INNER JOIN {node__field_card} fc ON fc.field_card_target_id = c.nid",
      );
      foreach ($rows as $row) {
        $title = mb_strtolower((string) $row->title);
        if (isset($cards[$title]) && !in_array($row->value, $cards[$title][$key], TRUE)) {
          $cards[$title][$key][] = (string) $row->value;
        }
      }
    }
    return $cards;
  }

  /**
   * Names of every card a Scryfall search finds.
   *
   * @return array{names?: string[], tooMany?: bool}|null
   *   Lowercased names; tooMany when there are more than SCRYFALL_MAX_PAGES
   *   pages; NULL when Scryfall failed.
   */
  private function scryfallNames(string $query): ?array {
    $url = self::SCRYFALL_SEARCH . '?' . http_build_query(['q' => $query, 'unique' => 'cards']);
    $names = [];
    for ($page = 0; $page < self::SCRYFALL_MAX_PAGES; $page++) {
      try {
        $response = $this->httpClient->request('GET', $url, [
          'headers' => [
            'User-Agent' => self::USER_AGENT,
            'Accept' => 'application/json',
          ],
          'timeout' => 20,
          'http_errors' => FALSE,
        ]);
        // Scryfall answers 404 when nothing fits.
        if ($response->getStatusCode() === 404) {
          return ['names' => []];
        }
        if ($response->getStatusCode() !== 200) {
          return NULL;
        }
        $body = json_decode((string) $response->getBody(), TRUE, 512, JSON_THROW_ON_ERROR);
      }
      catch (GuzzleException | \JsonException $e) {
        return NULL;
      }
      foreach (is_array($body['data'] ?? NULL) ? $body['data'] : [] as $card) {
        if (is_string($card['name'] ?? NULL)) {
          $names[] = mb_strtolower($card['name']);
        }
      }
      if (empty($body['has_more']) || !is_string($body['next_page'] ?? NULL)) {
        return ['names' => $names];
      }
      $url = $body['next_page'];
      // Scryfall asks for 50-100 ms between requests.
      usleep(100_000);
    }
    return ['tooMany' => TRUE];
  }

  /**
   * Returns cached data, or loads and caches it.
   *
   * @param string $cid
   *   Cache ID.
   * @param callable(): (array<string, mixed>|null) $load
   *   Loads the data; NULL when Commander Spellbook failed.
   *
   * @return array<string, mixed>|null
   *   The data, or NULL on failure. Failures are cached briefly too, so a
   *   down API is not asked on every page view.
   */
  private function cached(string $cid, callable $load): ?array {
    $cached = $this->cache->get($cid);
    if ($cached !== FALSE) {
      return ($cached->data['failed'] ?? FALSE) ? NULL : $cached->data;
    }
    $data = $load();
    if ($data === NULL) {
      $this->cache->set($cid, ['failed' => TRUE], $this->time->getRequestTime() + self::ERROR_TTL);
      return NULL;
    }
    $this->cache->set($cid, $data, $this->time->getRequestTime() + self::CACHE_TTL);
    return $data;
  }

  /**
   * Calls Commander Spellbook.
   *
   * @param string $method
   *   HTTP method.
   * @param string $url
   *   Endpoint.
   * @param array<string, mixed> $options
   *   Guzzle options (query or json).
   *
   * @return array<string, mixed>|null
   *   Decoded body, or NULL when the call failed.
   */
  private function call(string $method, string $url, array $options): ?array {
    try {
      $response = $this->httpClient->request($method, $url, $options + [
        'headers' => [
          'User-Agent' => self::USER_AGENT,
          'Accept' => 'application/json',
        ],
        'timeout' => 20,
      ]);
      $body = json_decode((string) $response->getBody(), TRUE, 512, JSON_THROW_ON_ERROR);
    }
    catch (GuzzleException | \JsonException $e) {
      return NULL;
    }
    return is_array($body) ? $body : [];
  }

  /**
   * Trims a list of variants.
   *
   * @return array<int, array<string, mixed>>
   *   Trimmed combos.
   */
  private function trimAll(mixed $variants): array {
    $combos = [];
    foreach (is_array($variants) ? $variants : [] as $variant) {
      if (is_array($variant)) {
        $combos[] = $this->trim($variant);
      }
    }
    return $combos;
  }

  /**
   * Card names in a deck, by board.
   *
   * @return array{format: string, commanders: string[], main: string[], maybe: string[]}|null
   *   NULL when the deck does not exist. Names are sorted and unique.
   */
  private function deckCards(string $deckUuid): ?array {
    $nid = $this->database->query(
      "SELECT n.nid FROM {node} n WHERE n.uuid = :uuid AND n.type = 'deck'",
      [':uuid' => $deckUuid],
    )->fetchField();
    if ($nid === FALSE) {
      return NULL;
    }
    $format = (string) $this->database->query(
      'SELECT field_format_value FROM {node__field_format} WHERE entity_id = :nid',
      [':nid' => $nid],
    )->fetchField();

    $board = function (string $field, bool $mainOnly) use ($nid): array {
      if (!$this->database->schema()->tableExists('node__' . $field)) {
        return [];
      }
      $side = $mainOnly ? 'AND COALESCE(s.field_is_sideboard_value, 0) = 0' : '';
      return $this->database->query(
        "SELECT DISTINCT c.title
         FROM {node__{$field}} b
         INNER JOIN {paragraph__field_card} pc ON pc.entity_id = b.{$field}_target_id
         INNER JOIN {node_field_data} c ON c.nid = pc.field_card_target_id
         LEFT JOIN {paragraph__field_is_sideboard} s ON s.entity_id = pc.entity_id
         WHERE b.entity_id = :nid {$side}",
        [':nid' => $nid],
      )->fetchCol();
    };
    $commanders = [];
    foreach (['field_commander', 'field_partner'] as $field) {
      if (!$this->database->schema()->tableExists('node__' . $field)) {
        continue;
      }
      $title = $this->database->query(
        "SELECT c.title FROM {node__{$field}} f
         INNER JOIN {node_field_data} c ON c.nid = f.{$field}_target_id
         WHERE f.entity_id = :nid",
        [':nid' => $nid],
      )->fetchField();
      if (is_string($title) && $title !== '') {
        $commanders[] = $title;
      }
    }
    $clean = static function (array $names): array {
      $names = array_values(array_unique(array_filter(array_map('strval', $names))));
      sort($names);
      return $names;
    };
    return [
      'format' => $format,
      'commanders' => $clean($commanders),
      'main' => $clean(array_diff($board('field_deck_cards', TRUE), $commanders)),
      'maybe' => $clean($board('field_maybe_cards', FALSE)),
    ];
  }

  /**
   * Keeps the parts of a Commander Spellbook variant the card page shows.
   *
   * @param array<string, mixed> $variant
   *   One variant from the API.
   *
   * @return array<string, mixed>
   *   The combo.
   */
  private function trim(array $variant): array {
    $text = static fn(mixed $value): string => is_string($value) ? trim($value) : '';
    $pieces = [];
    foreach (is_array($variant['uses'] ?? NULL) ? $variant['uses'] : [] as $use) {
      $card = is_array($use['card'] ?? NULL) ? $use['card'] : [];
      $pieces[] = [
        'name' => $text($card['name'] ?? NULL),
        'zones' => array_values(array_filter((array) ($use['zoneLocations'] ?? []), 'is_string')),
        'mustBeCommander' => !empty($use['mustBeCommander']),
        'imageUri' => $text($card['imageUriFrontNormal'] ?? NULL) ?: NULL,
      ];
    }
    // Pieces described rather than named, e.g. "Artifact castable for {0}",
    // with the Scryfall search that finds cards fitting the description.
    $requires = [];
    foreach (is_array($variant['requires'] ?? NULL) ? $variant['requires'] : [] as $req) {
      $template = $text($req['template']['name'] ?? NULL);
      if ($template !== '') {
        $requires[] = [
          'name' => $template,
          'scryfallQuery' => $text($req['template']['scryfallQuery'] ?? NULL),
          'deckMatches' => NULL,
          'deckMatchCards' => NULL,
          'ownedMatches' => NULL,
        ];
      }
    }
    $results = [];
    foreach (is_array($variant['produces'] ?? NULL) ? $variant['produces'] : [] as $produce) {
      $feature = $text($produce['feature']['name'] ?? NULL);
      if ($feature !== '') {
        $results[] = $feature;
      }
    }
    $prerequisites = array_filter([
      $text($variant['easyPrerequisites'] ?? NULL),
      $text($variant['notablePrerequisites'] ?? NULL),
    ]);
    $id = $text($variant['id'] ?? NULL);
    // Format keys are lowercased without spaces, e.g. commander, modern.
    $legalities = [];
    foreach (is_array($variant['legalities'] ?? NULL) ? $variant['legalities'] : [] as $format => $legal) {
      $legalities[mb_strtolower((string) $format)] = (bool) $legal;
    }
    return [
      'id' => $id,
      'url' => self::COMBO_URL . rawurlencode($id),
      'pieces' => $pieces,
      'requires' => $requires,
      'results' => $results,
      'prerequisites' => implode("\n", $prerequisites),
      'steps' => $text($variant['description'] ?? NULL),
      'manaNeeded' => $text($variant['manaNeeded'] ?? NULL),
      'identity' => $text($variant['identity'] ?? NULL),
      'popularity' => is_int($variant['popularity'] ?? NULL) ? $variant['popularity'] : NULL,
      'commanderLegal' => !empty($variant['legalities']['commander']),
      'legalIn' => array_keys(array_filter($legalities)),
      'knownFormats' => array_keys($legalities),
    ];
  }

  /**
   * Counts owned copies per card title, any printing and finish.
   *
   * @param string[] $titles
   *   Card titles.
   *
   * @return array<string, int>
   *   Copies owned keyed by lowercased title; unowned titles are left out.
   */
  private function ownedByTitle(array $titles): array {
    $titles = array_values(array_unique(array_filter($titles)));
    if ($titles === []) {
      return [];
    }
    $rows = $this->database->query(
      "SELECT c.title, SUM(COALESCE(q.field_quantity_owned_value, 0) + COALESCE(f.field_quantity_foil_value, 0)) AS owned
       FROM {node__field_card} fc
       INNER JOIN {node_field_data} cc ON cc.nid = fc.entity_id AND cc.type = 'collection_card'
       INNER JOIN {node_field_data} c ON c.nid = fc.field_card_target_id
       LEFT JOIN {node__field_quantity_owned} q ON q.entity_id = cc.nid
       LEFT JOIN {node__field_quantity_foil} f ON f.entity_id = cc.nid
       WHERE c.title IN (:titles[])
       GROUP BY c.title",
      [':titles[]' => $titles],
    );
    $owned = [];
    foreach ($rows as $row) {
      if ((int) $row->owned > 0) {
        $owned[mb_strtolower((string) $row->title)] = (int) $row->owned;
      }
    }
    return $owned;
  }

}
