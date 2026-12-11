<?php

declare(strict_types=1);

namespace Drupal\mtg_scryfall_sync;

use Drupal\Component\Datetime\TimeInterface;
use Drupal\Core\Cache\CacheBackendInterface;
use Drupal\Core\Cache\CacheTagsInvalidatorInterface;
use Drupal\Core\Database\Connection;
use Drupal\Core\Entity\EntityTypeManagerInterface;
use Drupal\Core\Logger\LoggerChannelFactoryInterface;
use Drupal\Core\State\StateInterface;
use Drupal\mtg_scryfall_sync\Service\CardFaces;
use Drupal\mtg_scryfall_sync\Service\CardParts;
use Drupal\mtg_scryfall_sync\Service\PriceHistory;
use Drupal\mtg_scryfall_sync\Service\SetTaxonomy;
use Drupal\node\NodeInterface;
use GuzzleHttp\ClientInterface;

/**
 * Imports Scryfall bulk card data into mtg_card nodes.
 *
 * Design goals
 * ------------
 * - Memory-efficient: streams the file line by line; never loads the full
 *   300 MB JSON array into PHP memory.
 * - Resumable: the current file-line offset is stored in Drupal State so an
 *   interrupted import can continue from where it left off.
 * - Safe to re-run: upserts by scryfall_id, so duplicate runs are idempotent.
 *
 * Usage flow
 * ----------
 *   1. downloadBulkData()         - fetches the bulk JSON once.
 *   2. resetProgress()            - (optional) restart from the beginning.
 *   3. importNextBatch()          - call repeatedly (or via cron) until it
 *                                   returns FALSE, indicating completion.
 *   4. finalise()                 - records the last-sync timestamp.
 *
 * The Scryfall bulk endpoint is documented at:
 * https://scryfall.com/docs/api/bulk-data
 *
 * File format assumption
 * ----------------------
 * The Scryfall default_cards JSON is a top-level array with one card object
 * per line, e.g.:
 *   [
 *   {"id":"...","name":"..."},
 *   {"id":"...","name":"..."}
 *   ]
 * Lines starting with "[" or "]" are skipped; every other line is a card.
 * Scryfall now also serves the data as gzipped JSON Lines (one card object
 * per line, no array brackets), which is decompressed on download and read
 * by the same line reader.
 */
class ScryfallImporter {

  /**
   * Scryfall bulk-data API endpoint.
   */
  private const BULK_DATA_URL = 'https://api.scryfall.com/bulk-data';

  /**
   * Bulk data type to use.
   */
  private const BULK_TYPE = 'default_cards';

  /**
   * Local path for the downloaded JSON file.
   */
  private const DATA_FILE = __DIR__ . '/../data/default_cards.json';

  /**
   * Number of card lines to process per importNextBatch() call.
   */
  private const BATCH_SIZE = 200;

  /**
   * State key tracking how many card lines have been processed so far.
   */
  private const STATE_OFFSET = 'mtg_scryfall_sync.import_offset';

  /**
   * State key for the total number of card lines in the current data file.
   */
  private const STATE_TOTAL = 'mtg_scryfall_sync.import_total';

  /**
   * State key storing the file byte position after the last processed batch.
   *
   * Enables O(1) seeking via fseek() instead of re-reading from line 1 each
   * batch, which would otherwise be O(n) per batch and O(n^2) overall for a
   * full 114k-card import.
   */
  private const STATE_BYTE_OFFSET = 'mtg_scryfall_sync.import_byte_offset';

  /**
   * Cards whose legality rows are written per batch, to limit memory.
   */
  private const LEGALITY_BATCH = 2000;

  /**
   * Layouts that should be skipped during import.
   *
   * Art Series cards are art prints, not game pieces.
   *
   * @var string[]
   */
  private const SKIP_LAYOUTS = [
    'art_series',
  ];

  /**
   * Scryfall set types whose printings are not tournament legal.
   *
   * Memorabilia covers Collectors' Edition, 30th Anniversary Edition, World
   * Championship decks, prize cards and art cards: real cardboard, but never
   * playable, so it would only skew prices and printing lists.
   *
   * @var string[]
   */
  private const UNPLAYABLE_SET_TYPES = [
    'memorabilia',
  ];

  /**
   * Sets skipped by code although their printings are legal.
   *
   * Summer Magic (a recalled Revised print run) almost never sells, so its
   * few price listings are unrealistic and undercut every real printing.
   *
   * @var string[]
   */
  private const SKIPPED_SETS = [
    'sum',
  ];

  /**
   * Layouts imported as tokens and emblems (collectable, never deck cards).
   *
   * @var string[]
   */
  private const TOKEN_LAYOUTS = [
    'token',
    'emblem',
    'double_faced_token',
  ];

  /**
   * Price fields refreshed from the bulk file, keyed by Scryfall price key.
   *
   * @var array<string, string>
   */
  private const PRICE_FIELDS = [
    'usd' => 'field_price_usd',
    'usd_foil' => 'field_price_usd_foil',
    'eur' => 'field_price_eur',
    'eur_foil' => 'field_price_eur_foil',
  ];

  /**
   * User-Agent sent with all Scryfall API requests.
   *
   * Scryfall requires a descriptive User-Agent including contact information.
   * See https://scryfall.com/docs/api.
   */
  private const USER_AGENT = 'MTGDeckManager/1.0 (drupal-module; contact@example.com)';

  public function __construct(
    private readonly EntityTypeManagerInterface $entityTypeManager,
    private readonly LoggerChannelFactoryInterface $loggerFactory,
    private readonly StateInterface $state,
    private readonly TimeInterface $time,
    private readonly ClientInterface $httpClient,
    private readonly SetTaxonomy $setTaxonomy,
    private readonly Connection $database,
    private readonly CacheBackendInterface $entityCache,
    private readonly CacheTagsInvalidatorInterface $cacheTagsInvalidator,
    private readonly PriceHistory $priceHistory,
    private readonly CardParts $cardParts,
    private readonly CardFaces $cardFaces,
  ) {}

  /**
   * Downloads the Scryfall default_cards bulk JSON to the data directory.
   *
   * Only makes two HTTP requests: one to the index endpoint to resolve the
   * current download URI, then one streaming download of the bulk file.
   * Scryfall API rate limits do not apply to the bulk file CDN download.
   *
   * @throws \RuntimeException
   *   When the download or file write fails.
   */
  public function downloadBulkData(): void {
    $logger = $this->loggerFactory->get('mtg_scryfall_sync');

    $response = $this->httpClient->get(self::BULK_DATA_URL, [
      'headers' => [
        'User-Agent' => self::USER_AGENT,
        'Accept' => 'application/json',
      ],
    ]);
    $index = json_decode((string) $response->getBody(), TRUE, 512, JSON_THROW_ON_ERROR);

    $download_uri = NULL;
    foreach ($index['data'] as $item) {
      if ($item['type'] === self::BULK_TYPE) {
        // Scryfall replaced download_uri (a JSON array) with
        // jsonl_download_uri (gzipped JSON Lines). The line reader handles
        // both formats, so prefer whichever one the index provides.
        $download_uri = $item['download_uri'] ?? $item['jsonl_download_uri'] ?? NULL;
        break;
      }
    }
    if ($download_uri === NULL) {
      throw new \RuntimeException('Could not locate default_cards entry in Scryfall bulk-data index.');
    }

    $logger->info('Downloading Scryfall bulk data from @uri.', ['@uri' => $download_uri]);

    $data_dir = dirname(self::DATA_FILE);
    if (!is_dir($data_dir)) {
      mkdir($data_dir, 0755, TRUE);
    }

    $this->httpClient->get($download_uri, [
      'headers' => [
        'User-Agent' => self::USER_AGENT,
        'Accept' => '*/*',
      ],
      'sink' => self::DATA_FILE . '.download',
    ]);
    $this->decompressDownload(self::DATA_FILE . '.download', self::DATA_FILE);

    $logger->info('Scryfall bulk data downloaded to @path.', ['@path' => self::DATA_FILE]);

    // Pre-count card lines and reset progress for a fresh import.
    $this->state->set(self::STATE_TOTAL, $this->countCardLines());
    $this->resetProgress();
  }

  /**
   * Moves a downloaded bulk file into place, gunzipping it when compressed.
   *
   * @param string $source
   *   Path of the downloaded file; removed afterwards.
   * @param string $target
   *   Path of the uncompressed data file to write.
   *
   * @throws \RuntimeException
   *   When the file cannot be read or written.
   */
  private function decompressDownload(string $source, string $target): void {
    $fh = fopen($source, 'rb');
    $magic = $fh === FALSE ? '' : (string) fread($fh, 2);
    if ($fh !== FALSE) {
      fclose($fh);
    }

    if ($magic !== "\x1f\x8b") {
      if (!rename($source, $target)) {
        throw new \RuntimeException('Failed to move bulk data file to ' . $target);
      }
      return;
    }

    $in = gzopen($source, 'rb');
    $out = fopen($target, 'wb');
    if ($in === FALSE || $out === FALSE) {
      throw new \RuntimeException('Failed to decompress bulk data file ' . $source);
    }
    while (!gzeof($in)) {
      fwrite($out, (string) gzread($in, 1048576));
    }
    gzclose($in);
    fclose($out);
    unlink($source);
  }

  /**
   * Returns TRUE if the local bulk data file exists.
   */
  public function dataFileExists(): bool {
    return file_exists(self::DATA_FILE);
  }

  /**
   * Returns the current import progress as an associative array.
   *
   * @return array{offset: int, total: int, percent: float}
   *   Import progress details.
   */
  public function getProgress(): array {
    $offset = (int) $this->state->get(self::STATE_OFFSET, 0);
    $total = (int) $this->state->get(self::STATE_TOTAL, 0);
    $percent = $total > 0 ? round(($offset / $total) * 100, 1) : 0.0;
    return [
      'offset' => $offset,
      'total' => $total,
      'percent' => $percent,
    ];
  }

  /**
   * Resets the import offset to zero so the next batch starts from the top.
   *
   * Does not delete the downloaded data file.
   */
  public function resetProgress(): void {
    $this->state->set(self::STATE_OFFSET, 0);
    $this->state->set(self::STATE_BYTE_OFFSET, 0);
    $this->loggerFactory->get('mtg_scryfall_sync')->info('Scryfall import progress reset.');
  }

  /**
   * Processes the next batch of BATCH_SIZE card lines from the data file.
   *
   * Reads only the lines required for this batch - no full-file load into
   * memory. Stores the new offset in state so the next call resumes correctly.
   *
   * @return bool
   *   TRUE if more cards remain after this batch, FALSE when complete.
   *
   * @throws \RuntimeException
   *   When the data file is missing.
   */
  public function importNextBatch(): bool {
    if (!$this->dataFileExists()) {
      throw new \RuntimeException('Scryfall data file not found. Run downloadBulkData() first.');
    }

    $logger = $this->loggerFactory->get('mtg_scryfall_sync');
    $storage = $this->entityTypeManager->getStorage('node');

    $offset = (int) $this->state->get(self::STATE_OFFSET, 0);
    $total = (int) $this->state->get(self::STATE_TOTAL, 0);
    $byte_offset = (int) $this->state->get(self::STATE_BYTE_OFFSET, 0);

    // A full sync starts here: keep the old prices for the price movers.
    if ($offset === 0) {
      $this->priceHistory->snapshot();
    }

    // Re-count if total was never stored (e.g. file downloaded outside this
    // class or state was cleared).
    if ($total === 0) {
      $total = $this->countCardLines();
      $this->state->set(self::STATE_TOTAL, $total);
    }

    $fh = fopen(self::DATA_FILE, 'rb');
    if ($fh === FALSE) {
      throw new \RuntimeException('Failed to open data file: ' . self::DATA_FILE);
    }

    // Seek directly to the stored byte position, avoiding an O(n) line scan
    // on every batch. Falls back to reading from the start when byte_offset
    // is 0 (first batch or after a reset).
    if ($byte_offset > 0) {
      fseek($fh, $byte_offset);
    }

    $processed = 0;

    while (!feof($fh)) {
      $raw = fgets($fh);
      if ($raw === FALSE) {
        break;
      }
      $line = ltrim($raw);
      if (!str_starts_with($line, '{')) {
        continue;
      }

      // Strip trailing comma added by JSON array formatting before decoding.
      $json = rtrim($line, " \t\n\r\0\x0B,");
      $card = json_decode($json, TRUE);
      if (is_array($card)) {
        $this->upsertCard($card, $storage);
      }

      $processed++;

      if ($processed >= self::BATCH_SIZE) {
        break;
      }
    }

    $new_byte_offset = ftell($fh);
    fclose($fh);

    if ($new_byte_offset === FALSE) {
      $this->loggerFactory->get('mtg_scryfall_sync')->warning(
        'ftell() failed after batch @from-@to; next batch will restart from byte 0.',
        ['@from' => $offset + 1, '@to' => $offset + $processed],
      );
      $new_byte_offset = 0;
    }

    $new_offset = $offset + $processed;
    $this->state->set(self::STATE_OFFSET, $new_offset);
    $this->state->set(self::STATE_BYTE_OFFSET, $new_byte_offset);

    $logger->info('Scryfall batch: processed lines @from-@to of @total.', [
      '@from' => $offset + 1,
      '@to' => $new_offset,
      '@total' => $total,
    ]);

    return $new_offset < $total;
  }

  /**
   * Marks the sync as complete by recording the current timestamp.
   */
  public function finalise(): void {
    $this->state->set('mtg_scryfall_sync.last_sync', $this->time->getRequestTime());
    $this->priceHistory->markUpdated();
    $this->priceHistory->record($this->priceHistory->changedSinceSnapshot(), $this->time->getRequestTime());
    $this->state->set('mtg_scryfall_sync.sync_requested', FALSE);
    $this->loggerFactory->get('mtg_scryfall_sync')->info('Scryfall sync finalised.');
  }

  /**
   * Queues a full sync for execution via cron.
   */
  public function queueFullSync(): void {
    $this->state->set('mtg_scryfall_sync.sync_requested', TRUE);
    $this->loggerFactory->get('mtg_scryfall_sync')->info('Full Scryfall sync requested.');
  }

  /**
   * Counts card lines in the data file without loading the full file.
   *
   * A card line is any line whose first non-whitespace character is "{".
   * The opening "[" and closing "]" lines are not counted.
   *
   * @return int
   *   Number of card lines found.
   */
  private function countCardLines(): int {
    if (!$this->dataFileExists()) {
      return 0;
    }
    $count = 0;
    $fh = fopen(self::DATA_FILE, 'rb');
    if ($fh === FALSE) {
      return 0;
    }
    while (($line = fgets($fh)) !== FALSE) {
      if (str_starts_with(ltrim($line), '{')) {
        $count++;
      }
    }
    fclose($fh);
    return $count;
  }

  /**
   * Creates or updates a single mtg_card node from a Scryfall card object.
   *
   * Uses scryfall_id for deduplication: if a node with the same scryfall_id
   * already exists it is updated in place, otherwise a new node is created.
   *
   * @param array<string, mixed> $card
   *   Decoded Scryfall card object.
   * @param \Drupal\Core\Entity\EntityStorageInterface $storage
   *   Node storage.
   */
  private function upsertCard(array $card, $storage): void {
    if (isset($card['layout']) && in_array($card['layout'], self::SKIP_LAYOUTS, TRUE)) {
      return;
    }
    if ($this->isUnplayable($card)) {
      return;
    }

    $scryfall_id = $card['id'] ?? NULL;
    if ($scryfall_id === NULL) {
      return;
    }

    $existing = $storage->loadByProperties(['field_scryfall_id' => $scryfall_id]);
    $loaded = $existing !== [] ? reset($existing) : NULL;
    if ($loaded instanceof NodeInterface) {
      $node = $loaded;
    }
    else {
      $created = $storage->create([
        'type' => 'mtg_card',
        'status' => 1,
      ]);
      if (!$created instanceof NodeInterface) {
        return;
      }
      $node = $created;
    }

    // Double-faced cards (transform, modal_dfc, etc.) store mana_cost,
    // oracle_text, and colors on card_faces[0] rather than at the top level.
    $face = $card['card_faces'][0] ?? [];
    $oracle_text = $card['oracle_text'] ?? $face['oracle_text'] ?? '';
    $mana_cost = $card['mana_cost'] ?? $face['mana_cost'] ?? '';
    $colors = $card['colors'] ?? $face['colors'] ?? [];

    // Scryfall provides a pre-computed produced_mana array covering all card
    // types (creatures, artifacts, lands). Use it directly rather than
    // attempting to parse oracle text with regexes, which would miss non-tap
    // abilities and cards with unusual wording.
    // Filter out colourless (C) - not a colour for manabase analysis.
    $produced_mana = array_values(array_filter(
      $card['produced_mana'] ?? [],
      fn(string $c) => $c !== 'C',
    ));
    $is_mana_producer = $produced_mana !== [];

    // Image URI - prefer normal size, fall back through available options.
    $image_uri = $card['image_uris']['normal']
      ?? $card['image_uris']['small']
      ?? ($face['image_uris']['normal'] ?? '');

    $node->set('title', $card['name'] ?? 'Unknown');
    $node->set('field_mana_cost', $mana_cost);
    // Cap CMC at 9999.9 (the field_cmc decimal(5,1) maximum). Outlier cards
    // such as B.F.M. (Big Furry Monster) use cmc: 1000000 as a joke value.
    $node->set('field_cmc', min((float) ($card['cmc'] ?? 0), 9999.9));
    $node->set('field_type_line', $card['type_line'] ?? '');
    $node->set('field_colors', $colors);
    $node->set('field_color_identity', $card['color_identity'] ?? []);
    $node->set('field_oracle_text', $oracle_text);
    $node->set('field_scryfall_id', $scryfall_id);
    $node->set('field_image_uri', $image_uri);
    $node->set('field_is_mana_producer', $is_mana_producer);
    $node->set('field_produced_mana', $produced_mana);
    // Power and toughness are strings to handle values like "*" or "1+*".
    // Loyalty covers planeswalkers; these fields are NULL for non-creatures
    // and non-planeswalkers respectively.
    $node->set('field_power', $card['power'] ?? $face['power'] ?? NULL);
    $node->set('field_toughness', $card['toughness'] ?? $face['toughness'] ?? NULL);
    $node->set('field_loyalty', $card['loyalty'] ?? NULL);

    $this->applyLegalities($node, $card);

    // Phase 9 fields — pricing and set metadata.
    // Scryfall default_cards includes a prices object with usd / usd_foil /
    // eur / eur_foil (Cardmarket Trend). JSON null means "no listing"; do not
    // use isset() alone because it is false for null and would skip valid keys.
    $prices = is_array($card['prices'] ?? NULL) ? $card['prices'] : [];
    $node->set('field_price_usd', $this->scryfallPrice($prices, 'usd'));
    $node->set('field_price_usd_foil', $this->scryfallPrice($prices, 'usd_foil'));
    $node->set('field_price_eur', $this->scryfallPrice($prices, 'eur'));
    if ($node->hasField('field_price_eur_foil')) {
      $node->set('field_price_eur_foil', $this->scryfallPrice($prices, 'eur_foil'));
    }
    $this->setTaxonomy->applyToCard(
      $node,
      (string) ($card['set'] ?? ''),
      (string) ($card['set_name'] ?? ''),
    );
    $node->set('field_rarity', $card['rarity'] ?? '');
    $node->set('field_collector_number', $card['collector_number'] ?? '');
    if ($node->hasField('field_full_art')) {
      $node->set('field_full_art', !empty($card['full_art']));
    }
    if ($node->hasField('field_border_color')) {
      $border = $card['border_color'] ?? '';
      $node->set('field_border_color', is_string($border) ? $border : '');
    }

    // Combo pieces: Scryfall IDs of cards sharing a known combo relationship.
    $combo_pieces = [];
    foreach ($card['all_parts'] ?? [] as $part) {
      if (($part['component'] ?? '') === 'combo_piece' && isset($part['id'])) {
        $combo_pieces[] = $part['id'];
      }
    }
    $node->set('field_combo_pieces', $combo_pieces);

    // Tokens, emblems and game pieces the card makes, for deck token lists.
    if (!in_array($card['layout'] ?? '', self::TOKEN_LAYOUTS, TRUE)) {
      $this->cardParts->record((string) ($card['name'] ?? ''), CardParts::fromCard($card));
    }

    // Every face of multi-faced cards; the node keeps only the front face.
    $this->cardFaces->record((string) ($card['name'] ?? ''), CardFaces::fromCard($card));

    // Long-running Drush sync is one HTTP/CLI request, so Drupal's default
    // created/changed stamps would stay frozen at sync start. Use wall clock.
    $now = $this->time->getCurrentTime();
    if ($node->isNew()) {
      $node->setCreatedTime($now);
    }
    $node->setChangedTime($now);

    $node->save();
  }

  /**
   * Whether a printing is one that is never imported.
   *
   * Online-only printings (MTGO and Arena, e.g. Vintage Masters and Alchemy)
   * cannot be owned on paper. Memorabilia and oversized printings are paper
   * but never tournament legal. Skipped sets have unrealistic prices.
   *
   * @param array<string, mixed> $card
   *   Decoded Scryfall card object.
   */
  private function isUnplayable(array $card): bool {
    return !empty($card['digital'])
      || !empty($card['oversized'])
      || in_array($card['set_type'] ?? '', self::UNPLAYABLE_SET_TYPES, TRUE)
      || in_array($card['set'] ?? '', self::SKIPPED_SETS, TRUE);
  }

  /**
   * Deletes card printings, e.g. ones the importer no longer imports.
   *
   * Printings in the collection, a deck or a meta deck are kept and reported.
   * Wishes on a removed printing move to the cheapest remaining printing of
   * the card. Callers pass small batches; the IDs come from a scan of the
   * bulk file done outside Drupal.
   *
   * @param int[] $remove
   *   Card node IDs to delete.
   *
   * @return array{deleted: int, kept: string[], wishes_moved: int}
   *   deleted: card nodes removed; kept: referenced printings left in place;
   *   wishes_moved: wishlist items repointed.
   */
  public function removePrintings(array $remove): array {
    $remove = array_values(array_unique(array_map('intval', $remove)));
    if ($remove === []) {
      return ['deleted' => 0, 'kept' => [], 'wishes_moved' => 0];
    }

    $referenced = $this->referencedCards($remove);
    $kept = [];
    if ($referenced !== []) {
      $kept = $this->database->query(
        'SELECT title FROM {node_field_data} WHERE nid IN (:nids[])',
        [':nids[]' => $referenced],
      )->fetchCol();
      $remove = array_values(array_diff($remove, $referenced));
    }

    $moved = $this->moveWishesOff($remove);

    $storage = $this->entityTypeManager->getStorage('node');
    foreach (array_chunk($remove, 100) as $chunk) {
      $storage->delete($storage->loadMultiple($chunk));
      // Keep memory flat over thousands of deletes in one request.
      $storage->resetCache();
    }

    $this->loggerFactory->get('mtg_scryfall_sync')->info(
      'Removed @deleted printings, kept @kept referenced ones, moved @moved wishes.',
      ['@deleted' => count($remove), '@kept' => count($kept), '@moved' => $moved],
    );
    return ['deleted' => count($remove), 'kept' => $kept, 'wishes_moved' => $moved];
  }

  /**
   * Card IDs that the collection, a deck or a meta deck points at.
   *
   * @param int[] $nids
   *   Card node IDs to check.
   *
   * @return int[]
   *   The referenced subset.
   */
  private function referencedCards(array $nids): array {
    $sources = [
      ['node__field_card', 'field_card_target_id', "bundle = 'collection_card'"],
      ['paragraph__field_card', 'field_card_target_id', '1 = 1'],
      ['node__field_commander', 'field_commander_target_id', '1 = 1'],
      ['node__field_partner', 'field_partner_target_id', '1 = 1'],
      ['node__field_key_cards', 'field_key_cards_target_id', '1 = 1'],
    ];
    $found = [];
    foreach ($sources as [$table, $column, $where]) {
      if (!$this->database->schema()->tableExists($table)) {
        continue;
      }
      foreach (array_chunk($nids, 1000) as $chunk) {
        $found = array_merge($found, $this->database->query(
          "SELECT DISTINCT $column FROM {{$table}} WHERE $where AND $column IN (:nids[])",
          [':nids[]' => $chunk],
        )->fetchCol());
      }
    }
    return array_values(array_unique(array_map('intval', $found)));
  }

  /**
   * Points wishes on the given printings at another printing of the card.
   *
   * Picks the cheapest priced printing that is not being removed, so the
   * wishlist still shows a card. Wishes with no other printing are deleted.
   *
   * @param int[] $nids
   *   Card node IDs being removed.
   *
   * @return int
   *   Wishes moved.
   */
  private function moveWishesOff(array $nids): int {
    if ($nids === []) {
      return 0;
    }
    $storage = $this->entityTypeManager->getStorage('node');
    $wishIds = $storage->getQuery()
      ->accessCheck(FALSE)
      ->condition('type', 'wishlist_item')
      ->condition('field_card', $nids, 'IN')
      ->execute();
    $removing = array_flip($nids);
    $moved = 0;
    foreach ($storage->loadMultiple($wishIds) as $wish) {
      $candidates = $this->database->query(
        "SELECT n.nid FROM {node_field_data} n
         LEFT JOIN {node__field_price_eur} p ON p.entity_id = n.nid
         WHERE n.type = 'mtg_card' AND n.title = :title
         ORDER BY p.field_price_eur_value IS NULL, p.field_price_eur_value, n.nid",
        [':title' => $wish->label()],
      )->fetchCol();
      $target = NULL;
      foreach ($candidates as $candidate) {
        if (!isset($removing[(int) $candidate])) {
          $target = (int) $candidate;
          break;
        }
      }
      if ($target === NULL) {
        $wish->delete();
        continue;
      }
      $wish->set('field_card', ['target_id' => $target]);
      $wish->save();
      $moved++;
    }
    return $moved;
  }

  /**
   * Imports all cards from a single Scryfall set via the search API.
   *
   * This is dramatically faster than a full default_cards re-download for
   * routine new-set additions (~200-300 cards vs 114k).
   *
   * @param string $setCode
   *   Scryfall set code, e.g. "mh3" or "dsk".
   *
   * @return array{added: int, updated: int, names: string[]}
   *   Import summary and the list of unique card names added/updated (used by
   *   the caller to run a legality refresh on affected printings).
   *
   * @throws \RuntimeException
   *   When the Scryfall API returns an unexpected response.
   */
  public function importSet(string $setCode): array {
    $logger = $this->loggerFactory->get('mtg_scryfall_sync');
    $storage = $this->entityTypeManager->getStorage('node');

    $added = 0;
    $updated = 0;
    $names = [];

    // Scryfall search: all unique printings in this set.
    $url = 'https://api.scryfall.com/cards/search?q=e%3A' . urlencode($setCode) . '&unique=prints';

    do {
      $response = $this->httpClient->get($url, [
        'headers' => [
          'User-Agent' => self::USER_AGENT,
          'Accept'     => 'application/json',
        ],
      ]);
      $body = json_decode((string) $response->getBody(), TRUE, 512, JSON_THROW_ON_ERROR);

      if (($body['object'] ?? '') === 'error') {
        throw new \RuntimeException(
          sprintf('Scryfall search failed for set "%s": %s', $setCode, $body['details'] ?? 'unknown error'),
        );
      }

      $wasNew = 0;
      $wasExisting = 0;
      foreach ($body['data'] ?? [] as $card) {
        $scryfall_id = $card['id'] ?? NULL;
        if ($scryfall_id === NULL) {
          continue;
        }
        $existing = $storage->loadByProperties(['field_scryfall_id' => $scryfall_id]);
        $isNew = $existing === [];
        $this->upsertCard($card, $storage);
        if ($isNew) {
          $wasNew++;
        }
        else {
          $wasExisting++;
        }
        $names[] = $card['name'] ?? '';
      }

      $added += $wasNew;
      $updated += $wasExisting;

      $hasMore = (bool) ($body['has_more'] ?? FALSE);
      $url = $hasMore ? ($body['next_page'] ?? '') : '';

      if ($hasMore) {
        // Respect Scryfall's rate limit (10 req/s).
        usleep(150_000);
      }
    } while ($hasMore && $url !== '');

    $logger->info(
      'Set import "@set": @added added, @updated updated.',
      ['@set' => $setCode, '@added' => $added, '@updated' => $updated],
    );

    return [
      'added'  => $added,
      'updated' => $updated,
      'names'  => array_values(array_unique(array_filter($names))),
    ];
  }

  /**
   * Refreshes legality fields on all printings of the given card names.
   *
   * Called after importSet() to propagate legality changes caused by reprints
   * (e.g. a card reprinted into Modern gets all its printings updated).
   *
   * @param string[] $names
   *   Canonical card names, e.g. ["Lightning Bolt", "Birds of Paradise"].
   *
   * @return int
   *   Number of mtg_card nodes updated.
   */
  public function refreshLegalitiesByName(array $names): int {
    if ($names === []) {
      return 0;
    }

    $logger = $this->loggerFactory->get('mtg_scryfall_sync');
    $storage = $this->entityTypeManager->getStorage('node');
    $updated = 0;

    foreach ($names as $name) {
      try {
        $response = $this->httpClient->get(
          'https://api.scryfall.com/cards/named?exact=' . urlencode($name),
          [
            'headers' => [
              'User-Agent' => self::USER_AGENT,
              'Accept'     => 'application/json',
            ],
          ],
        );
        $card = json_decode((string) $response->getBody(), TRUE, 512, JSON_THROW_ON_ERROR);
        if (($card['object'] ?? '') === 'error') {
          $logger->warning('Scryfall cards/named not found: @name', ['@name' => $name]);
          continue;
        }

        // Update all printings of this card by title.
        $nids = $storage->getQuery()
          ->accessCheck(FALSE)
          ->condition('type', 'mtg_card')
          ->condition('title', $name)
          ->execute();

        foreach ($storage->loadMultiple(array_values($nids)) as $node) {
          if (!$node instanceof NodeInterface) {
            continue;
          }
          $this->applyLegalities($node, $card);
          $node->save();
          $updated++;
        }

        // Rate limit: ~6 req/s to stay well under Scryfall's 10/s cap.
        usleep(160_000);
      }
      catch (\Throwable $e) {
        $logger->warning(
          'Legality refresh failed for "@name": @msg',
          ['@name' => $name, '@msg' => $e->getMessage()],
        );
      }
    }

    $logger->info('Legality refresh: updated @n nodes across @names cards.', [
      '@n'     => $updated,
      '@names' => count($names),
    ]);

    return $updated;
  }

  /**
   * Backfills full-art and border-color fields from the local bulk file.
   *
   * These fields were added after the first import, so existing cards have
   * empty values and the frontend Full art filter matches nothing.
   *
   * @return array{updated: int, skipped: int}
   *   updated: cards written; skipped: bulk rows with no matching node.
   *
   * @throws \RuntimeException
   *   When the bulk data file is missing or cannot be read.
   */
  public function backfillArtFields(): array {
    if (!$this->dataFileExists()) {
      throw new \RuntimeException('Scryfall data file not found. Run downloadBulkData() first.');
    }

    $nodes = $this->scryfallNodeMap();
    $full_art_rows = [];
    $border_rows = [];
    $cards = [];
    $updated = 0;
    $skipped = 0;

    foreach ($this->iterateBulkCards() as $card) {
      $scryfall_id = $card['id'] ?? NULL;
      if (!is_string($scryfall_id) || !isset($nodes[$scryfall_id])) {
        $skipped++;
        continue;
      }
      $node = $nodes[$scryfall_id];
      $cards[] = $node;
      $base = [
        'bundle' => 'mtg_card',
        'deleted' => 0,
        'entity_id' => $node['entity_id'],
        'revision_id' => $node['revision_id'],
        'langcode' => $node['langcode'],
        'delta' => 0,
      ];
      $full_art_rows[] = $base + [
        'field_full_art_value' => !empty($card['full_art']) ? 1 : 0,
      ];
      $border = $card['border_color'] ?? '';
      $border_rows[] = $base + [
        'field_border_color_value' => is_string($border) ? substr($border, 0, 16) : '',
      ];
      $updated++;
    }

    $this->writeCardFieldRows(
      ['field_full_art' => $full_art_rows, 'field_border_color' => $border_rows],
      $cards,
    );
    $this->invalidateCardCaches();

    $this->loggerFactory->get('mtg_scryfall_sync')->info(
      'Art field backfill: @updated cards written, @skipped bulk rows unmatched.',
      ['@updated' => $updated, '@skipped' => $skipped],
    );

    return ['updated' => $updated, 'skipped' => $skipped];
  }

  /**
   * Backfills legal and restricted format lists from the local bulk file.
   *
   * Restricted cards are stored as playable in field_legal_formats and also
   * listed in field_restricted_formats (one-copy formats such as Vintage).
   *
   * @return array{updated: int, skipped: int}
   *   updated: cards written; skipped: bulk rows with no matching node.
   *
   * @throws \RuntimeException
   *   When the bulk data file is missing or cannot be read.
   */
  public function backfillLegalities(): array {
    if (!$this->dataFileExists()) {
      throw new \RuntimeException('Scryfall data file not found. Run downloadBulkData() first.');
    }

    $nodes = $this->scryfallNodeMap();
    $updated = 0;
    $skipped = 0;
    $cards = [];
    $rows = ['field_legal_formats' => [], 'field_restricted_formats' => []];

    foreach ($this->iterateBulkCards() as $card) {
      $scryfall_id = $card['id'] ?? NULL;
      if (!is_string($scryfall_id) || !isset($nodes[$scryfall_id])) {
        $skipped++;
        continue;
      }
      $node = $nodes[$scryfall_id];
      $cards[] = $node;
      foreach ($this->legalityRows($card, $node) as $field => $fieldRows) {
        array_push($rows[$field], ...$fieldRows);
      }
      $updated++;
      // Write in batches: all legality rows at once take too much memory.
      if (count($cards) >= self::LEGALITY_BATCH) {
        $this->writeCardFieldRows($rows, $cards);
        $cards = [];
        $rows = ['field_legal_formats' => [], 'field_restricted_formats' => []];
      }
    }
    $this->writeCardFieldRows($rows, $cards);
    $this->invalidateCardCaches();

    $this->loggerFactory->get('mtg_scryfall_sync')->info(
      'Legality backfill: @updated cards written, @skipped bulk rows unmatched.',
      ['@updated' => $updated, '@skipped' => $skipped],
    );

    return ['updated' => $updated, 'skipped' => $skipped];
  }

  /**
   * Imports tokens and emblems from the local bulk file.
   *
   * Tokens used to be skipped by the full sync. This pass imports only token
   * layouts, so it takes minutes instead of a full re-sync.
   *
   * @return array{added: int, updated: int}
   *   Token nodes created and updated.
   *
   * @throws \RuntimeException
   *   When the bulk data file is missing or cannot be read.
   */
  public function importTokens(): array {
    if (!$this->dataFileExists()) {
      throw new \RuntimeException('Scryfall data file not found. Run downloadBulkData() first.');
    }
    $storage = $this->entityTypeManager->getStorage('node');
    $known = $this->scryfallNodeMap();
    $added = 0;
    $updated = 0;
    foreach ($this->iterateBulkCards() as $card) {
      if (!in_array($card['layout'] ?? '', self::TOKEN_LAYOUTS, TRUE) || !empty($card['digital'])) {
        continue;
      }
      $isNew = !isset($known[(string) ($card['id'] ?? '')]);
      $this->upsertCard($card, $storage);
      $isNew ? $added++ : $updated++;
      // Keep memory flat over thousands of saves in one request.
      $storage->resetCache();
    }
    $this->loggerFactory->get('mtg_scryfall_sync')->info(
      'Token import: @added added, @updated updated.',
      ['@added' => $added, '@updated' => $updated],
    );
    return ['added' => $added, 'updated' => $updated];
  }

  /**
   * Rebuilds the token, emblem and game-piece links from the bulk file.
   *
   * Reads the file once and writes only the link table, without saving
   * nodes. Later full syncs keep the links up to date card by card.
   *
   * @return int
   *   Links written.
   *
   * @throws \RuntimeException
   *   When the bulk data file is missing or cannot be read.
   */
  public function importCardParts(): int {
    if (!$this->dataFileExists()) {
      throw new \RuntimeException('Scryfall data file not found. Run downloadBulkData() first.');
    }
    $rows = (function (): \Generator {
      foreach ($this->iterateBulkCards() as $card) {
        if (in_array($card['layout'] ?? '', self::TOKEN_LAYOUTS, TRUE)) {
          continue;
        }
        $name = (string) ($card['name'] ?? '');
        foreach (CardParts::fromCard($card) as $part) {
          yield ['card_name' => $name] + $part;
        }
      }
    })();
    $written = $this->cardParts->replaceAll($rows);
    $this->loggerFactory->get('mtg_scryfall_sync')->info(
      'Card parts import: @count links written.',
      ['@count' => $written],
    );
    return $written;
  }

  /**
   * Rebuilds the faces of multi-faced cards from the bulk file.
   *
   * Reads the file once and writes only the face table, without saving
   * nodes. Later full syncs keep the faces up to date card by card.
   *
   * @return int
   *   Faces written.
   *
   * @throws \RuntimeException
   *   When the bulk data file is missing or cannot be read.
   */
  public function importCardFaces(): int {
    if (!$this->dataFileExists()) {
      throw new \RuntimeException('Scryfall data file not found. Run downloadBulkData() first.');
    }
    $rows = (function (): \Generator {
      foreach ($this->iterateBulkCards() as $card) {
        $name = (string) ($card['name'] ?? '');
        foreach (CardFaces::fromCard($card) as $face) {
          yield ['card_name' => $name] + $face;
        }
      }
    })();
    $written = $this->cardFaces->replaceAll($rows);
    $this->loggerFactory->get('mtg_scryfall_sync')->info(
      'Card faces import: @count faces written.',
      ['@count' => $written],
    );
    return $written;
  }

  /**
   * Refreshes card prices and legality from the local bulk file.
   *
   * Writes the price and legality fields straight to their tables for every
   * card in the file, which takes minutes instead of the hours a full sync
   * needs. Cards missing from the file keep their current values.
   *
   * Legality is always written: a set released after its cards were imported
   * as previews only becomes legal this way. Prices are only written when
   * one changed (not for the same bulk file twice), so the price movers keep
   * comparing with the last real change.
   *
   * @return array{updated: int, skipped: int, changed: int}
   *   updated: cards in the file; skipped: bulk rows with no matching node;
   *   changed: cards whose prices changed.
   *
   * @throws \RuntimeException
   *   When the bulk data file is missing or cannot be read.
   */
  public function refreshPrices(): array {
    if (!$this->dataFileExists()) {
      throw new \RuntimeException('Scryfall data file not found. Run downloadBulkData() first.');
    }
    $nodes = $this->scryfallNodeMap();
    $current = $this->priceHistory->currentPrices();
    $rows = array_fill_keys(array_values(self::PRICE_FIELDS), []);
    $changed = [];
    $priced = [];
    $legalCards = [];
    $legalRows = ['field_legal_formats' => [], 'field_restricted_formats' => []];
    $updated = 0;
    $skipped = 0;

    foreach ($this->iterateBulkCards() as $card) {
      $scryfall_id = $card['id'] ?? NULL;
      if (!is_string($scryfall_id) || !isset($nodes[$scryfall_id])) {
        $skipped++;
        continue;
      }
      $node = $nodes[$scryfall_id];
      $priced[] = $node;

      $legalCards[] = $node;
      foreach ($this->legalityRows($card, $node) as $field => $fieldRows) {
        array_push($legalRows[$field], ...$fieldRows);
      }
      if (count($legalCards) >= self::LEGALITY_BATCH) {
        $this->writeCardFieldRows($legalRows, $legalCards);
        $legalCards = [];
        $legalRows = ['field_legal_formats' => [], 'field_restricted_formats' => []];
      }

      $prices = is_array($card['prices'] ?? NULL) ? $card['prices'] : [];
      $values = [];
      foreach (self::PRICE_FIELDS as $key => $field) {
        $values[$key] = $this->scryfallPrice($prices, $key);
      }
      $packed = PriceHistory::pack([$values['eur'], $values['eur_foil'], $values['usd'], $values['usd_foil']]);
      if (($current[$node['entity_id']] ?? NULL) !== $packed) {
        $changed[] = $node['entity_id'];
      }
      foreach (self::PRICE_FIELDS as $key => $field) {
        $value = $values[$key];
        if ($value === NULL) {
          continue;
        }
        $rows[$field][] = [
          'bundle' => 'mtg_card',
          'deleted' => 0,
          'entity_id' => $node['entity_id'],
          'revision_id' => $node['revision_id'],
          'langcode' => $node['langcode'],
          'delta' => 0,
          $field . '_value' => $value,
        ];
      }
      $updated++;
    }
    unset($current);
    $this->writeCardFieldRows($legalRows, $legalCards);

    if ($changed === []) {
      $this->invalidateCardCaches();
      $this->loggerFactory->get('mtg_scryfall_sync')->info(
        'Price refresh: no price changed (@updated cards checked, legality written); previous prices kept for price movers.',
        ['@updated' => $updated],
      );
      return ['updated' => $updated, 'skipped' => $skipped, 'changed' => 0];
    }

    // Keep the old prices for the price movers ticker.
    $this->priceHistory->snapshot();

    // Only cards in the file: the others keep their prices.
    $this->writeCardFieldRows($rows, $priced);

    // Field tables were written directly, so drop cached card entities and
    // anything (GraphQL results, collection value) built from them.
    $this->invalidateCardCaches();
    $this->priceHistory->markUpdated();
    $this->priceHistory->record($changed, $this->time->getRequestTime());

    $this->loggerFactory->get('mtg_scryfall_sync')->info(
      'Price refresh: @updated cards written, @changed changed, @skipped bulk rows unmatched.',
      ['@updated' => $updated, '@changed' => count($changed), '@skipped' => $skipped],
    );
    return ['updated' => $updated, 'skipped' => $skipped, 'changed' => count($changed)];
  }

  /**
   * Maps Scryfall IDs to the mtg_card node, revision and langcode.
   *
   * @return array<string, array{entity_id: int, revision_id: int, langcode: string}>
   *   Node keys indexed by Scryfall ID.
   */
  private function scryfallNodeMap(): array {
    $nodes = [];
    $result = $this->database->query(
      'SELECT n.nid, n.vid, n.langcode, s.field_scryfall_id_value
       FROM {node_field_data} n
       INNER JOIN {node__field_scryfall_id} s
         ON s.entity_id = n.nid AND s.deleted = 0
       WHERE n.type = :type AND n.default_langcode = 1',
      [':type' => 'mtg_card'],
    );
    foreach ($result as $row) {
      $nodes[(string) $row->field_scryfall_id_value] = [
        'entity_id' => (int) $row->nid,
        'revision_id' => (int) $row->vid,
        'langcode' => (string) $row->langcode,
      ];
    }
    return $nodes;
  }

  /**
   * Writes field rows for the given cards only, replacing their old rows.
   *
   * Cards not in $cards keep their rows, so a card the bulk file no longer
   * has (e.g. a preview whose Scryfall ID changed) keeps its last values.
   * Caller clears caches afterwards with invalidateCardCaches().
   *
   * @param array<string, list<array<string, int|string>>> $rowsByField
   *   Rows keyed by field name, e.g. field_legal_formats.
   * @param list<array{entity_id: int, revision_id: int, langcode: string}> $cards
   *   The cards the rows were built for.
   */
  private function writeCardFieldRows(array $rowsByField, array $cards): void {
    if ($cards === []) {
      return;
    }
    $entityIds = array_values(array_unique(array_column($cards, 'entity_id')));
    $revisionIds = array_values(array_unique(array_column($cards, 'revision_id')));
    foreach ($rowsByField as $field => $rows) {
      $this->replaceFieldRowsFor('node__' . $field, $field . '_value', 'entity_id', $entityIds, $rows);
      // Only the current revision; older revisions keep their values.
      $this->replaceFieldRowsFor('node_revision__' . $field, $field . '_value', 'revision_id', $revisionIds, $rows);
    }
  }

  /**
   * Drops cached cards after field tables were written directly.
   *
   * Without this, pages keep showing the cached (old) values until some
   * other action clears the cache, which hides the change until then.
   */
  private function invalidateCardCaches(): void {
    $this->entityCache->deleteAll();
    $this->cacheTagsInvalidator->invalidateTags(['node_list:mtg_card']);
  }

  /**
   * Legal and restricted format rows of one card.
   *
   * @param array<string, mixed> $card
   *   Scryfall card object.
   * @param array{entity_id: int, revision_id: int, langcode: string} $node
   *   The card's node keys.
   *
   * @return array{field_legal_formats: list<array<string, int|string>>, field_restricted_formats: list<array<string, int|string>>}
   *   Rows per field.
   */
  private function legalityRows(array $card, array $node): array {
    $parsed = $this->parseLegalities($card);
    $base = [
      'bundle' => 'mtg_card',
      'deleted' => 0,
      'entity_id' => $node['entity_id'],
      'revision_id' => $node['revision_id'],
      'langcode' => $node['langcode'],
    ];
    $rows = ['field_legal_formats' => [], 'field_restricted_formats' => []];
    foreach ($parsed['legal'] as $delta => $format) {
      $rows['field_legal_formats'][] = $base + ['delta' => $delta, 'field_legal_formats_value' => $format];
    }
    foreach ($parsed['restricted'] as $delta => $format) {
      $rows['field_restricted_formats'][] = $base + ['delta' => $delta, 'field_restricted_formats_value' => $format];
    }
    return $rows;
  }

  /**
   * Replaces field rows for the given keys, leaving other rows alone.
   *
   * @param string $table
   *   Field data or revision table name.
   * @param string $value_column
   *   Value column for this field.
   * @param string $key_column
   *   Column the existing rows are matched on (entity_id or revision_id).
   * @param int[] $ids
   *   Key values whose existing rows are deleted first.
   * @param list<array<string, int|string>> $rows
   *   Rows to insert.
   */
  private function replaceFieldRowsFor(string $table, string $value_column, string $key_column, array $ids, array $rows): void {
    if (!$this->database->schema()->tableExists($table)) {
      return;
    }
    foreach (array_chunk($ids, 1000) as $chunk) {
      $this->database->delete($table)->condition($key_column, $chunk, 'IN')->execute();
    }
    $columns = ['bundle', 'deleted', 'entity_id', 'revision_id', 'langcode', 'delta', $value_column];
    foreach (array_chunk($rows, 500) as $chunk) {
      $insert = $this->database->insert($table)->fields($columns);
      foreach ($chunk as $row) {
        $insert->values($row);
      }
      $insert->execute();
    }
  }

  /**
   * Yields decoded card objects from the local Scryfall bulk file.
   *
   * @return \Generator<int, array<string, mixed>>
   *   One Scryfall card object per iteration.
   *
   * @throws \RuntimeException
   *   When the bulk data file cannot be opened.
   */
  private function iterateBulkCards(): \Generator {
    $fh = fopen(self::DATA_FILE, 'rb');
    if ($fh === FALSE) {
      throw new \RuntimeException('Failed to open data file: ' . self::DATA_FILE);
    }
    try {
      while (!feof($fh)) {
        $raw = fgets($fh);
        if ($raw === FALSE) {
          break;
        }
        $line = ltrim($raw);
        if (!str_starts_with($line, '{')) {
          continue;
        }
        $card = json_decode(rtrim($line, " \t\n\r\0\x0B,"), TRUE);
        if (is_array($card)) {
          yield $card;
        }
      }
    }
    finally {
      fclose($fh);
    }
  }

  /**
   * Normalises a Scryfall price value for a Drupal decimal field.
   *
   * @param array<string, mixed> $prices
   *   The card's prices object from Scryfall.
   * @param string $key
   *   Price key (usd, usd_foil, eur, eur_foil).
   *
   * @return string|null
   *   Two-decimal string suitable for field_price_*, or NULL when unset.
   */
  private function scryfallPrice(array $prices, string $key): ?string {
    if (!array_key_exists($key, $prices)) {
      return NULL;
    }
    $value = $prices[$key];
    if ($value === NULL || $value === '') {
      return NULL;
    }
    if (!is_numeric($value)) {
      return NULL;
    }
    return number_format((float) $value, 2, '.', '');
  }

  /**
   * Writes playable and restricted format lists from a Scryfall card object.
   *
   * Restricted cards remain playable (one copy), so they are stored in both
   * field_legal_formats and field_restricted_formats.
   *
   * @param \Drupal\node\NodeInterface $node
   *   The mtg_card node to update.
   * @param array<string, mixed> $card
   *   A Scryfall card payload.
   */
  private function applyLegalities(NodeInterface $node, array $card): void {
    $parsed = $this->parseLegalities($card);
    $node->set('field_legal_formats', $parsed['legal']);
    if ($node->hasField('field_restricted_formats')) {
      $node->set('field_restricted_formats', $parsed['restricted']);
    }
  }

  /**
   * Splits Scryfall legalities into playable and restricted format keys.
   *
   * @param array<string, mixed> $card
   *   A Scryfall card payload.
   *
   * @return array{legal: list<string>, restricted: list<string>}
   *   Playable formats (legal or restricted) and restricted-only formats.
   */
  private function parseLegalities(array $card): array {
    $legal_formats = [];
    $restricted_formats = [];
    $legalities = $card['legalities'] ?? [];
    if (!is_array($legalities)) {
      $legalities = [];
    }

    foreach ($legalities as $format => $status) {
      if (!is_string($format) || !is_string($status)) {
        continue;
      }
      if ($status === 'legal' || $status === 'restricted') {
        $legal_formats[] = $format;
      }
      if ($status === 'restricted') {
        $restricted_formats[] = $format;
      }
    }

    return [
      'legal' => $legal_formats,
      'restricted' => $restricted_formats,
    ];
  }

}
