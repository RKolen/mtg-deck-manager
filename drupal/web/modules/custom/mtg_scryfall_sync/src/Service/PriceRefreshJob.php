<?php

declare(strict_types=1);

namespace Drupal\mtg_scryfall_sync\Service;

use Drupal\Component\Datetime\TimeInterface;
use Drupal\Core\State\StateInterface;

/**
 * Runs the Scryfall price refresh in the background and tracks its status.
 *
 * A refresh downloads the bulk file and rewrites every price, which takes
 * minutes: too long for a web request. start() launches
 * "drush mtg:refresh-prices --download" as a detached process and returns at
 * once; the command reports back through markRunning(), markFinished() and
 * markFailed(), and status() is what the app polls.
 */
final class PriceRefreshJob {

  /**
   * State key holding the last run.
   */
  public const STATE_KEY = 'mtg_scryfall_sync.price_refresh';

  /**
   * A run still "running" after this many seconds is treated as failed.
   */
  public const STALE_AFTER = 1800;

  /**
   * Where the background command writes its output.
   */
  public const LOG_FILE = '/tmp/mtg-price-refresh.log';

  /**
   * Starts the background process; replaceable in tests.
   *
   * @var callable(string): void
   */
  private $launcher;

  public function __construct(
    private readonly StateInterface $state,
    private readonly TimeInterface $time,
    private readonly PriceHistory $priceHistory,
    ?callable $launcher = NULL,
  ) {
    $this->launcher = $launcher ?? static function (string $command): void {
      // Detached: the web request returns while the refresh keeps running.
      exec($command);
    };
  }

  /**
   * The status of the last run, for the app.
   *
   * @return array{status: string, startedAt: ?int, finishedAt: ?int, changed: ?int, updated: ?int, error: ?string, pricesUpdatedAt: ?int}
   *   Status is idle, running, finished or failed.
   */
  public function status(): array {
    $run = self::evaluate((array) ($this->state->get(self::STATE_KEY) ?? []), $this->time->getCurrentTime());
    $updated = $this->priceHistory->pricesUpdatedAt();
    return $run + ['pricesUpdatedAt' => $updated];
  }

  /**
   * Starts a refresh unless one is already running.
   *
   * @return array{status: string, startedAt: ?int, finishedAt: ?int, changed: ?int, updated: ?int, error: ?string, pricesUpdatedAt: ?int}
   *   The status after starting (or the running one).
   */
  public function start(): array {
    if ($this->status()['status'] === 'running') {
      return $this->status();
    }
    $this->markRunning();
    $drush = dirname(DRUPAL_ROOT) . '/vendor/bin/drush';
    $command = sprintf(
      'cd %s && nohup %s mtg:refresh-prices --download > %s 2>&1 &',
      escapeshellarg(DRUPAL_ROOT),
      escapeshellarg($drush),
      escapeshellarg(self::LOG_FILE),
    );
    ($this->launcher)($command);
    return $this->status();
  }

  /**
   * Records that a run has started (from the app or from drush directly).
   */
  public function markRunning(): void {
    $this->state->set(self::STATE_KEY, [
      'status' => 'running',
      'startedAt' => $this->time->getCurrentTime(),
    ]);
  }

  /**
   * Records a finished run.
   *
   * @param array{updated: int, skipped: int, changed: int} $result
   *   The refresh result.
   */
  public function markFinished(array $result): void {
    $run = (array) ($this->state->get(self::STATE_KEY) ?? []);
    $this->state->set(self::STATE_KEY, [
      'status' => 'finished',
      'startedAt' => $run['startedAt'] ?? NULL,
      'finishedAt' => $this->time->getCurrentTime(),
      'changed' => $result['changed'],
      'updated' => $result['updated'],
    ]);
  }

  /**
   * Records a failed run.
   */
  public function markFailed(string $error): void {
    $run = (array) ($this->state->get(self::STATE_KEY) ?? []);
    $this->state->set(self::STATE_KEY, [
      'status' => 'failed',
      'startedAt' => $run['startedAt'] ?? NULL,
      'finishedAt' => $this->time->getCurrentTime(),
      'error' => $error,
    ]);
  }

  /**
   * Normalises a stored run; a run that has been running too long failed.
   *
   * @param array<string, mixed> $run
   *   The stored run, or an empty array.
   * @param int $now
   *   The current time.
   *
   * @return array{status: string, startedAt: ?int, finishedAt: ?int, changed: ?int, updated: ?int, error: ?string}
   *   The run with every key present.
   */
  public static function evaluate(array $run, int $now): array {
    $status = in_array($run['status'] ?? NULL, ['running', 'finished', 'failed'], TRUE) ? $run['status'] : 'idle';
    $result = [
      'status' => $status,
      'startedAt' => isset($run['startedAt']) ? (int) $run['startedAt'] : NULL,
      'finishedAt' => isset($run['finishedAt']) ? (int) $run['finishedAt'] : NULL,
      'changed' => isset($run['changed']) ? (int) $run['changed'] : NULL,
      'updated' => isset($run['updated']) ? (int) $run['updated'] : NULL,
      'error' => isset($run['error']) ? (string) $run['error'] : NULL,
    ];
    if ($status === 'running' && ($result['startedAt'] === NULL || $now - $result['startedAt'] > self::STALE_AFTER)) {
      $result['status'] = 'failed';
      $result['error'] = 'The refresh stopped without reporting back (see ' . self::LOG_FILE . ').';
    }
    return $result;
  }

}
