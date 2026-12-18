<?php

declare(strict_types=1);

namespace Drupal\Tests\mtg_scryfall_sync\Unit;

use Drupal\mtg_scryfall_sync\Service\PriceRefreshJob;
use Drupal\Tests\UnitTestCase;

/**
 * Tests the price refresh status normalisation.
 *
 * @coversDefaultClass \Drupal\mtg_scryfall_sync\Service\PriceRefreshJob
 * @group mtg_scryfall_sync
 */
final class PriceRefreshJobTest extends UnitTestCase {

  /**
   * No stored run is idle, with every key present.
   *
   * @covers ::evaluate
   */
  public function testEmptyIsIdle(): void {
    $this->assertSame([
      'status' => 'idle',
      'startedAt' => NULL,
      'finishedAt' => NULL,
      'changed' => NULL,
      'updated' => NULL,
      'error' => NULL,
    ], PriceRefreshJob::evaluate([], 1000));
  }

  /**
   * A recent run is running; one past the limit has failed.
   *
   * @covers ::evaluate
   */
  public function testStaleRunFails(): void {
    $run = ['status' => 'running', 'startedAt' => 1000];
    $this->assertSame('running', PriceRefreshJob::evaluate($run, 1000 + PriceRefreshJob::STALE_AFTER)['status']);
    $stale = PriceRefreshJob::evaluate($run, 1001 + PriceRefreshJob::STALE_AFTER);
    $this->assertSame('failed', $stale['status']);
    $this->assertStringContainsString(PriceRefreshJob::LOG_FILE, (string) $stale['error']);
    $this->assertSame('failed', PriceRefreshJob::evaluate(['status' => 'running'], 1000)['status']);
  }

  /**
   * A finished run keeps its counts; unknown statuses are idle.
   *
   * @covers ::evaluate
   */
  public function testFinishedAndUnknown(): void {
    $done = PriceRefreshJob::evaluate(
      ['status' => 'finished', 'startedAt' => 10, 'finishedAt' => 600, 'changed' => '79429', 'updated' => 104264],
      9999,
    );
    $this->assertSame('finished', $done['status']);
    $this->assertSame(79429, $done['changed']);
    $this->assertSame(104264, $done['updated']);
    $this->assertSame('idle', PriceRefreshJob::evaluate(['status' => 'exploded'], 1)['status']);
  }

}
