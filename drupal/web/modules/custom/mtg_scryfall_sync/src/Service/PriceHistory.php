<?php

declare(strict_types=1);

namespace Drupal\mtg_scryfall_sync\Service;

use Drupal\Component\Datetime\TimeInterface;
use Drupal\Core\Database\Connection;
use Drupal\Core\Database\Query\SelectInterface;
use Drupal\Core\State\StateInterface;

/**
 * Keeps earlier card prices: for price movers and for price trends.
 *
 * Price imports overwrite the price fields in place. Just before an import
 * that changes prices, snapshot() copies the current prices into
 * mtg_price_previous, so movers() can compare them with the new prices.
 * After it, record() adds the changed prices to mtg_price_history.
 */
final class PriceHistory {

  /**
   * State key: when the prices in the snapshot were imported.
   */
  public const STATE_SNAPSHOT = 'mtg_scryfall_sync.price_snapshot';

  /**
   * State key: when the current prices were imported.
   */
  public const STATE_PRICES_UPDATED = 'mtg_scryfall_sync.prices_updated';

  /**
   * State key of the full sync's completion time (older installs).
   */
  private const STATE_LAST_SYNC = 'mtg_scryfall_sync.last_sync';

  /**
   * Snapshot table.
   */
  private const TABLE = 'mtg_price_previous';

  /**
   * Price history table: one row per card per import that changed it.
   */
  public const HISTORY_TABLE = 'mtg_price_history';

  /**
   * Price field per snapshot column.
   */
  private const COLUMNS = [
    'eur' => 'field_price_eur',
    'eur_foil' => 'field_price_eur_foil',
    'usd' => 'field_price_usd',
    'usd_foil' => 'field_price_usd_foil',
  ];

  /**
   * Constructs a PriceHistory service.
   *
   * @param \Drupal\Core\Database\Connection $database
   *   The database connection.
   * @param \Drupal\Core\State\StateInterface $state
   *   The state store.
   * @param \Drupal\Component\Datetime\TimeInterface $time
   *   The time service.
   */
  public function __construct(
    private readonly Connection $database,
    private readonly StateInterface $state,
    private readonly TimeInterface $time,
  ) {}

  /**
   * Copies every card's current prices into the snapshot table.
   *
   * Call right before overwriting prices. Does nothing when the table does
   * not exist yet (update hook not run).
   */
  public function snapshot(): void {
    if (!$this->database->schema()->tableExists(self::TABLE)) {
      return;
    }
    $select = $this->currentPriceSelect();

    $transaction = $this->database->startTransaction();
    try {
      // DELETE, not TRUNCATE: TRUNCATE commits implicitly on MySQL.
      $this->database->delete(self::TABLE)->execute();
      $this->database->insert(self::TABLE)
        ->fields(array_merge(['nid'], array_keys(self::COLUMNS)))
        ->from($select)
        ->execute();
    }
    catch (\Throwable $e) {
      $transaction->rollBack();
      throw $e;
    }
    // The snapshot holds the prices of the previous import, so date it by
    // that import, not by now.
    $previous = $this->state->get(self::STATE_PRICES_UPDATED) ?? $this->state->get(self::STATE_LAST_SYNC);
    $this->state->set(self::STATE_SNAPSHOT, $previous);
  }

  /**
   * Every card's current prices, packed for cheap comparison.
   *
   * @return array<int, string>
   *   "eur|eur_foil|usd|usd_foil" keyed by node ID; empty parts are prices
   *   without a listing. Use pack() to build the same string for new prices.
   */
  public function currentPrices(): array {
    $prices = [];
    foreach ($this->currentPriceSelect()->execute() as $row) {
      $prices[(int) $row->nid] = self::pack([
        $row->eur, $row->eur_foil, $row->usd, $row->usd_foil,
      ]);
    }
    return $prices;
  }

  /**
   * Packs four prices like currentPrices() does.
   *
   * @param array<int, string|float|null> $prices
   *   EUR, EUR foil, USD and USD foil, NULL for no listing.
   */
  public static function pack(array $prices): string {
    return implode('|', array_map(
      static fn($p): string => $p === NULL || $p === '' ? '' : number_format((float) $p, 2, '.', ''),
      $prices,
    ));
  }

  /**
   * Adds the current prices of cards to the price history.
   *
   * Only changes are stored: call it with the cards whose prices an import
   * changed. Cards with no history yet get their first point too, so every
   * card has one after any import.
   *
   * @param int[] $nids
   *   Cards whose prices changed.
   * @param int $time
   *   When the prices were imported.
   */
  public function record(array $nids, int $time): void {
    if (!$this->database->schema()->tableExists(self::HISTORY_TABLE)) {
      return;
    }
    $fields = array_merge(['nid', 'imported'], array_keys(self::COLUMNS));
    foreach (array_chunk(array_values(array_unique($nids)), 5000) as $chunk) {
      // A second import on one second would clash on the primary key.
      $this->database->delete(self::HISTORY_TABLE)
        ->condition('nid', $chunk, 'IN')
        ->condition('imported', $time)
        ->execute();
      $select = $this->currentPriceSelect();
      $select->addExpression((string) $time, 'imported');
      $select->condition('n.nid', $chunk, 'IN');
      $this->database->insert(self::HISTORY_TABLE)
        ->fields($fields)
        ->from($this->historyColumns($select))
        ->execute();
    }

    $select = $this->currentPriceSelect();
    $select->addExpression((string) $time, 'imported');
    $select->leftJoin(self::HISTORY_TABLE, 'h', 'h.nid = n.nid');
    $select->isNull('h.nid');
    $this->database->insert(self::HISTORY_TABLE)
      ->fields($fields)
      ->from($this->historyColumns($select))
      ->execute();
  }

  /**
   * Cards whose current prices differ from the snapshot.
   *
   * For imports that save nodes (the full sync) and so cannot tell which
   * prices they changed. Cards missing from the snapshot count as changed.
   *
   * @return int[]
   *   Node IDs.
   */
  public function changedSinceSnapshot(): array {
    if (!$this->database->schema()->tableExists(self::TABLE)) {
      return [];
    }
    $select = $this->currentPriceSelect();
    $select->leftJoin(self::TABLE, 'p', 'p.nid = n.nid');
    $different = [];
    foreach (array_keys(self::COLUMNS) as $column) {
      $value = $this->fieldColumn($column);
      $different[] = "NOT ($column.$value <=> p.$column)";
    }
    $select->where('p.nid IS NULL OR ' . implode(' OR ', $different));
    return array_map('intval', $select->execute()->fetchCol());
  }

  /**
   * Value column of a price field, e.g. field_price_eur_value.
   */
  private function fieldColumn(string $column): string {
    return self::COLUMNS[$column] . '_value';
  }

  /**
   * A card's price history, oldest first.
   *
   * @return array<int, array{imported: int, eur: float|null, eurFoil: float|null, usd: float|null, usdFoil: float|null}>
   *   One point per import that changed the card's prices.
   */
  public function forCard(int $nid): array {
    if (!$this->database->schema()->tableExists(self::HISTORY_TABLE)) {
      return [];
    }
    $rows = $this->database->select(self::HISTORY_TABLE, 'h')
      ->fields('h', ['imported', 'eur', 'eur_foil', 'usd', 'usd_foil'])
      ->condition('nid', $nid)
      ->orderBy('imported')
      ->execute();
    $float = static fn($v): ?float => $v === NULL ? NULL : (float) $v;
    $points = [];
    foreach ($rows as $row) {
      $points[] = [
        'imported' => (int) $row->imported,
        'eur' => $float($row->eur),
        'eurFoil' => $float($row->eur_foil),
        'usd' => $float($row->usd),
        'usdFoil' => $float($row->usd_foil),
      ];
    }
    return $points;
  }

  /**
   * Selects every card's current prices: nid, eur, eur_foil, usd, usd_foil.
   */
  private function currentPriceSelect(): SelectInterface {
    $select = $this->database->select('node_field_data', 'n');
    $select->addField('n', 'nid');
    foreach (self::COLUMNS as $column => $field) {
      $select->leftJoin('node__' . $field, $column, "$column.entity_id = n.nid AND $column.deleted = 0");
      $select->addField($column, $field . '_value', $column);
    }
    $select->condition('n.type', 'mtg_card');
    $select->condition('n.default_langcode', 1);
    return $select;
  }

  /**
   * Orders a current-price select's columns like the history table's fields.
   *
   * INSERT ... SELECT matches columns by position, and addExpression() puts
   * the import time after the price fields.
   */
  private function historyColumns(SelectInterface $select): SelectInterface {
    $outer = $this->database->select($select, 's');
    $outer->fields('s', array_merge(['nid', 'imported'], array_keys(self::COLUMNS)));
    return $outer;
  }

  /**
   * Cards whose regular price rose and fell most, in percent.
   *
   * Half the list is risers and half fallers, alternating. Ranking all
   * changes together would show only risers: a price can rise by hundreds
   * of percent but never fall by more than 100.
   *
   * @param string $currency
   *   EUR or USD.
   * @param int $limit
   *   Number of cards to return.
   * @param float $minPrice
   *   Cards must cost at least this both before and after. Thin markets
   *   for cheap cards make jumps like 0.02 to 3.27 meaningless.
   *
   * @return array<int, array{nid: int, previous: float, current: float, changePct: float}>
   *   Risers and fallers alternating, biggest first, one printing per card
   *   name.
   */
  public function movers(string $currency, int $limit, float $minPrice): array {
    if (!$this->database->schema()->tableExists(self::TABLE)) {
      return [];
    }
    $limit = max(1, $limit);
    $risers = $this->topMovers($currency, $minPrice, (int) ceil($limit / 2), TRUE);
    $fallers = $this->topMovers($currency, $minPrice, intdiv($limit, 2), FALSE);

    $result = [];
    for ($i = 0; $i < max(count($risers), count($fallers)); $i++) {
      if (isset($risers[$i])) {
        $result[] = $risers[$i];
      }
      if (isset($fallers[$i])) {
        $result[] = $fallers[$i];
      }
    }
    return $result;
  }

  /**
   * The biggest risers or fallers.
   *
   * @param string $currency
   *   EUR or USD.
   * @param float $minPrice
   *   Minimum price before and after.
   * @param int $count
   *   Number of cards to return.
   * @param bool $rising
   *   TRUE for risers, FALSE for fallers.
   *
   * @return array<int, array{nid: int, previous: float, current: float, changePct: float}>
   *   Biggest change first, one printing per card name.
   */
  private function topMovers(string $currency, float $minPrice, int $count, bool $rising): array {
    if ($count <= 0) {
      return [];
    }
    $column = strtoupper($currency) === 'USD' ? 'usd' : 'eur';
    $field = self::COLUMNS[$column];

    $query = $this->database->select(self::TABLE, 'p');
    $query->join('node__' . $field, 'c', 'c.entity_id = p.nid AND c.deleted = 0');
    $query->join('node_field_data', 'n', 'n.nid = p.nid');
    $query->join('node__field_type_line', 't', 't.entity_id = p.nid');
    $query->addField('p', 'nid');
    $query->addField('n', 'title');
    $query->addField('p', $column, 'previous');
    $query->addField('c', $field . '_value', 'current');
    $query->addExpression("(c.{$field}_value - p.$column) / p.$column", 'change_pct');
    $query->condition("p.$column", 0, '>');
    $query->where($rising ? "c.{$field}_value > p.$column" : "c.{$field}_value < p.$column");
    $query->where("(p.$column >= :min AND c.{$field}_value >= :min)", [':min' => $minPrice]);
    $query->condition('t.field_type_line_value', 'Token%', 'NOT LIKE');
    $query->orderBy('change_pct', $rising ? 'DESC' : 'ASC');
    // Fetch extra rows: several printings of one card often move together.
    $query->range(0, $count * 20);

    $result = [];
    $seen = [];
    foreach ($query->execute() as $row) {
      if (isset($seen[$row->title])) {
        continue;
      }
      $seen[$row->title] = TRUE;
      $result[] = [
        'nid' => (int) $row->nid,
        'previous' => (float) $row->previous,
        'current' => (float) $row->current,
        'changePct' => round((float) $row->change_pct * 100, 1),
      ];
      if (count($result) >= $count) {
        break;
      }
    }
    return $result;
  }

  /**
   * Price changes of the printings in the collection, per finish.
   *
   * @param string $currency
   *   EUR or USD.
   *
   * @return array<int, array{nid: int, foil: bool, quantity: int, previous: float|null, current: float|null}>
   *   One row per owned printing and finish (regular, foil) with copies.
   */
  public function ownedPriceChanges(string $currency): array {
    if (!$this->database->schema()->tableExists(self::TABLE)) {
      return [];
    }
    $column = strtoupper($currency) === 'USD' ? 'usd' : 'eur';
    $query = $this->database->select('node_field_data', 'cc');
    $query->join('node__field_card', 'fc', 'fc.entity_id = cc.nid');
    $query->join(self::TABLE, 'p', 'p.nid = fc.field_card_target_id');
    $query->leftJoin('node__field_quantity_owned', 'q', 'q.entity_id = cc.nid');
    $query->leftJoin('node__field_quantity_foil', 'qf', 'qf.entity_id = cc.nid');
    $query->leftJoin('node__' . self::COLUMNS[$column], 'c', 'c.entity_id = p.nid AND c.deleted = 0');
    $query->leftJoin('node__' . self::COLUMNS[$column . '_foil'], 'cf', 'cf.entity_id = p.nid AND cf.deleted = 0');
    $query->condition('cc.type', 'collection_card');
    $query->addField('p', 'nid');
    $query->addExpression('SUM(COALESCE(q.field_quantity_owned_value, 0))', 'regular');
    $query->addExpression('SUM(COALESCE(qf.field_quantity_foil_value, 0))', 'foil');
    $query->addExpression("MAX(p.$column)", 'previous');
    $query->addExpression("MAX(p.{$column}_foil)", 'previous_foil');
    $query->addExpression('MAX(c.' . self::COLUMNS[$column] . '_value)', 'current');
    $query->addExpression('MAX(cf.' . self::COLUMNS[$column . '_foil'] . '_value)', 'current_foil');
    $query->groupBy('p.nid');

    $rows = [];
    $price = static fn($v): ?float => $v === NULL ? NULL : (float) $v;
    $finishes = [
      ['foil' => FALSE, 'columns' => ['regular', 'previous', 'current']],
      ['foil' => TRUE, 'columns' => ['foil', 'previous_foil', 'current_foil']],
    ];
    foreach ($query->execute() as $row) {
      foreach ($finishes as ['foil' => $foil, 'columns' => [$qty, $prev, $cur]]) {
        if ((int) $row->$qty > 0) {
          $rows[] = [
            'nid' => (int) $row->nid,
            'foil' => $foil,
            'quantity' => (int) $row->$qty,
            'previous' => $price($row->$prev),
            'current' => $price($row->$cur),
          ];
        }
      }
    }
    return $rows;
  }

  /**
   * The biggest risers and fallers among owned printings.
   *
   * @param array<int, array{nid: int, foil: bool, quantity: int, previous: float|null, current: float|null}> $rows
   *   Owned printings, as ownedPriceChanges() returns them.
   * @param float $minPrice
   *   Only printings worth at least this before and after.
   * @param int $count
   *   Rows per list.
   *
   * @return array{risers: array<int, array<string, mixed>>, fallers: array<int, array<string, mixed>>}
   *   Each row adds changePct (percent, one decimal) and valueChange (for
   *   all copies); biggest change first.
   */
  public static function rankOwnedMovers(array $rows, float $minPrice, int $count): array {
    $moved = [];
    foreach ($rows as $row) {
      $previous = $row['previous'];
      $current = $row['current'];
      if ($previous === NULL || $current === NULL || $previous <= 0 || $previous === $current) {
        continue;
      }
      if ($previous < $minPrice || $current < $minPrice) {
        continue;
      }
      $moved[] = $row + [
        'changePct' => round(($current - $previous) / $previous * 100, 1),
        'valueChange' => round(($current - $previous) * $row['quantity'], 2),
      ];
    }
    $risers = array_values(array_filter($moved, static fn(array $r): bool => $r['changePct'] > 0));
    $fallers = array_values(array_filter($moved, static fn(array $r): bool => $r['changePct'] < 0));
    usort($risers, static fn(array $a, array $b): int => $b['changePct'] <=> $a['changePct'] ?: $b['valueChange'] <=> $a['valueChange']);
    usort($fallers, static fn(array $a, array $b): int => $a['changePct'] <=> $b['changePct'] ?: $a['valueChange'] <=> $b['valueChange']);
    return [
      'risers' => array_slice($risers, 0, max(0, $count)),
      'fallers' => array_slice($fallers, 0, max(0, $count)),
    ];
  }

  /**
   * Records that prices were just imported. Call when an import finishes.
   */
  public function markUpdated(): void {
    $this->state->set(self::STATE_PRICES_UPDATED, $this->time->getRequestTime());
  }

  /**
   * When prices were last imported, or NULL when unknown.
   */
  public function pricesUpdatedAt(): ?int {
    $time = $this->state->get(self::STATE_PRICES_UPDATED) ?? $this->state->get(self::STATE_LAST_SYNC);
    return $time !== NULL ? (int) $time : NULL;
  }

  /**
   * When the snapshot's prices were imported, or NULL when unknown.
   */
  public function snapshotTime(): ?int {
    $time = $this->state->get(self::STATE_SNAPSHOT);
    return $time !== NULL ? (int) $time : NULL;
  }

}
