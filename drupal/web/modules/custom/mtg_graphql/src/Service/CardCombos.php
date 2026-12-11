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
    $cid = 'mtg_graphql:card_combos:' . hash('sha256', mb_strtolower($name));
    $cached = $this->cache->get($cid);
    if ($cached !== FALSE) {
      return ($cached->data['failed'] ?? FALSE) ? NULL : $cached->data;
    }

    try {
      $response = $this->httpClient->request('GET', self::API_URL, [
        'query' => [
          'q' => 'card="' . $name . '"',
          'ordering' => '-popularity',
          'limit' => self::LIMIT,
        ],
        'headers' => [
          'User-Agent' => self::USER_AGENT,
          'Accept' => 'application/json',
        ],
        'timeout' => 15,
      ]);
      $body = json_decode((string) $response->getBody(), TRUE, 512, JSON_THROW_ON_ERROR);
    }
    catch (GuzzleException | \JsonException $e) {
      $this->cache->set($cid, ['failed' => TRUE], $this->time->getRequestTime() + self::ERROR_TTL);
      return NULL;
    }

    $combos = [];
    foreach (is_array($body['results'] ?? NULL) ? $body['results'] : [] as $variant) {
      if (is_array($variant)) {
        $combos[] = $this->trim($variant);
      }
    }
    $data = ['hasMore' => !empty($body['next']), 'combos' => $combos];
    $this->cache->set($cid, $data, $this->time->getRequestTime() + self::CACHE_TTL);
    return $data;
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
    $requires = [];
    foreach (is_array($variant['requires'] ?? NULL) ? $variant['requires'] : [] as $req) {
      $template = $text($req['template']['name'] ?? NULL);
      if ($template !== '') {
        $requires[] = $template;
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
