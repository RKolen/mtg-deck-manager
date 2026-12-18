<?php

declare(strict_types=1);

namespace Drupal\Tests\mtg_scryfall_sync\Unit;

use Drupal\mtg_scryfall_sync\Service\PriceHistory;
use Drupal\Tests\UnitTestCase;

/**
 * Tests ranking the price movers among owned printings.
 *
 * @coversDefaultClass \Drupal\mtg_scryfall_sync\Service\PriceHistory
 * @group mtg_scryfall_sync
 */
final class OwnedMoversTest extends UnitTestCase {

  /**
   * Builds an owned printing row.
   *
   * @return array{nid: int, foil: bool, quantity: int, previous: float|null, current: float|null}
   *   The row.
   */
  private function row(int $nid, ?float $previous, ?float $current, int $quantity = 1, bool $foil = FALSE): array {
    return ['nid' => $nid, 'foil' => $foil, 'quantity' => $quantity, 'previous' => $previous, 'current' => $current];
  }

  /**
   * Risers and fallers are split, sorted by percent and counted per copy.
   *
   * @covers ::rankOwnedMovers
   */
  public function testRisersAndFallers(): void {
    $ranked = PriceHistory::rankOwnedMovers([
      $this->row(1, 10.0, 15.0, 2),
      $this->row(2, 4.0, 8.0),
      $this->row(3, 20.0, 10.0, 1, TRUE),
      $this->row(4, 5.0, 4.0, 3),
      $this->row(5, 7.0, 7.0),
    ], 1.0, 10);
    $this->assertSame([2, 1], array_column($ranked['risers'], 'nid'));
    $this->assertSame(100.0, $ranked['risers'][0]['changePct']);
    $this->assertSame(10.0, $ranked['risers'][1]['valueChange']);
    $this->assertSame([3, 4], array_column($ranked['fallers'], 'nid'));
    $this->assertTrue($ranked['fallers'][0]['foil']);
    $this->assertSame(-3.0, $ranked['fallers'][1]['valueChange']);
  }

  /**
   * Cheap and unpriced printings are left out; the lists are capped.
   *
   * @covers ::rankOwnedMovers
   */
  public function testMinimumPriceAndLimit(): void {
    $ranked = PriceHistory::rankOwnedMovers([
      $this->row(1, 0.10, 0.50),
      $this->row(2, 2.0, 0.80),
      $this->row(3, NULL, 3.0),
      $this->row(4, 0.0, 3.0),
      $this->row(5, 2.0, 3.0),
      $this->row(6, 2.0, 4.0),
    ], 1.0, 1);
    $this->assertSame([6], array_column($ranked['risers'], 'nid'));
    $this->assertSame([], $ranked['fallers']);
  }

}
