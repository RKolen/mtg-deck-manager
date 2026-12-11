<?php

declare(strict_types=1);

namespace Drupal\mtg_card_suggestions\Plugin\rest\resource;

use Drupal\Core\Cache\CacheableMetadata;
use Drupal\mtg_card_suggestions\Support\SidecarUrl;
use Drupal\rest\Plugin\ResourceBase;
use Drupal\rest\ResourceResponse;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\GuzzleException;
use Psr\Log\LoggerInterface;
use Symfony\Component\DependencyInjection\ContainerInterface;

/**
 * REST resource for the random deck generator's optional AI pass.
 *
 * POST /api/deck-flavour.
 *
 * The deck is built by code in the frontend; this endpoint only asks Ollama
 * for a deck name, a short game plan and the five weakest picks. It never
 * fails hard: when the model is unreachable or answers badly it returns
 * ai: false and the frontend keeps its rule-based fallback. Card names are
 * checked against the deck so the model cannot add cards.
 *
 * Request body:
 *   commander - { name, type, oracle }
 *   themes    - list of theme labels
 *   cards     - list of { name, cmc, type, reason }
 *
 * Response:
 *   { ai: true, name, gamePlan, weakest: [{ name, why }] }
 *   or { ai: false, error }.
 *
 * @RestResource(
 *   id = "deck_flavour",
 *   label = @Translation("MTG Deck Flavour"),
 *   uri_paths = {
 *     "create" = "/api/deck-flavour"
 *   }
 * )
 */
final class DeckFlavourResource extends ResourceBase {

  /**
   * Most cards sent to the model; a Commander deck has about 63 spells.
   */
  private const MAX_CARDS = 120;

  /**
   * System prompt; qwen models drift into Chinese without it.
   */
  private const SYSTEM_PROMPT = 'You are an expert Magic: The Gathering deck builder. '
    . 'Always answer in English only. Answer with a single JSON object and nothing else.';

  public function __construct(
    array $configuration,
    string $plugin_id,
    mixed $plugin_definition,
    array $serializer_formats,
    LoggerInterface $logger,
    private readonly ClientInterface $httpClient,
  ) {
    parent::__construct($configuration, $plugin_id, $plugin_definition, $serializer_formats, $logger);
  }

  /**
   * {@inheritdoc}
   */
  public static function create(
    ContainerInterface $container,
    array $configuration,
    $plugin_id,
    $plugin_definition,
  ): static {
    return new static(
      $configuration,
      $plugin_id,
      $plugin_definition,
      $container->getParameter('serializer.formats'),
      $container->get('logger.factory')->get('mtg_card_suggestions'),
      $container->get('http_client'),
    );
  }

  /**
   * Handles POST /api/deck-flavour.
   *
   * @param mixed $data
   *   Deserialized request body.
   *
   * @return \Drupal\rest\ResourceResponse
   *   The flavour fields, or ai: false with an error message.
   */
  public function post(mixed $data): ResourceResponse {
    if (
      !is_array($data)
      || !is_array($data['commander'] ?? NULL)
      || empty($data['commander']['name'])
      || !is_array($data['cards'] ?? NULL)
      || $data['cards'] === []
    ) {
      return $this->response([
        'errors' => [['detail' => 'Request body must include commander (object with name) and cards (non-empty list).']],
      ], 400);
    }

    $cards = $this->cleanCards($data['cards']);
    $themes = array_values(array_filter(
      array_map(static fn($t): string => is_string($t) ? trim($t) : '', is_array($data['themes'] ?? NULL) ? $data['themes'] : []),
      static fn(string $t): bool => $t !== '',
    ));

    $context = [
      'format' => is_string($data['format'] ?? NULL) && $data['format'] !== '' ? $data['format'] : 'Commander',
      'keyRole' => ($data['keyRole'] ?? 'commander') === 'key card' ? 'key card' : 'commander',
      'deckType' => is_string($data['deckType'] ?? NULL) ? $data['deckType'] : '',
    ];
    $text = $this->runOllama($this->buildPrompt($data['commander'], $context, $themes, $cards));
    if ($text === NULL) {
      return $this->response([
        'ai' => FALSE,
        'error' => 'AI is not available (no sidecar configured, or Ollama did not answer).',
      ]);
    }

    $parsed = $this->parseAnswer($text, $this->weakCandidates($cards));
    if ($parsed === NULL) {
      $this->logger->notice('Deck flavour: unusable AI answer: @text', ['@text' => mb_substr($text, 0, 500)]);
      return $this->response(['ai' => FALSE, 'error' => 'The AI answer could not be read.']);
    }
    return $this->response(['ai' => TRUE] + $parsed);
  }

  /**
   * Keeps the card fields the prompt needs, as strings and numbers.
   *
   * @param array<mixed> $cards
   *   Cards from the request body.
   *
   * @return list<array{name: string, cmc: float, type: string, reason: string, quantity: int, candidate: bool, oracle: string}>
   *   Cleaned cards, at most MAX_CARDS.
   */
  private function cleanCards(array $cards): array {
    $clean = [];
    foreach (array_slice($cards, 0, self::MAX_CARDS) as $card) {
      if (!is_array($card) || !is_string($card['name'] ?? NULL) || trim($card['name']) === '') {
        continue;
      }
      $clean[] = [
        'name' => trim($card['name']),
        'cmc' => (float) ($card['cmc'] ?? 0),
        'type' => is_string($card['type'] ?? NULL) ? $card['type'] : '',
        'reason' => is_string($card['reason'] ?? NULL) ? $card['reason'] : '',
        'quantity' => max(1, (int) ($card['quantity'] ?? 1)),
        'candidate' => ($card['candidate'] ?? FALSE) === TRUE,
        'oracle' => is_string($card['oracle'] ?? NULL) ? mb_substr($card['oracle'], 0, 300) : '',
      ];
    }
    return $clean;
  }

  /**
   * Names the model may call weakest: the shortlist, or every card if none.
   *
   * @param list<array{name: string, cmc: float, type: string, reason: string, quantity: int, candidate: bool, oracle: string}> $cards
   *   Cleaned cards.
   *
   * @return list<string>
   *   Allowed names.
   */
  private function weakCandidates(array $cards): array {
    $shortlist = array_values(array_filter($cards, static fn(array $c): bool => $c['candidate']));
    return array_column($shortlist !== [] ? $shortlist : $cards, 'name');
  }

  /**
   * Builds the prompt.
   *
   * @param array<mixed> $commander
   *   Commander (or key card) name, type and oracle text.
   * @param array{format: string, keyRole: string, deckType: string} $context
   *   Format, what the key card is, and the deck type.
   * @param list<string> $themes
   *   Theme labels detected from the commander.
   * @param list<array{name: string, cmc: float, type: string, reason: string, quantity: int, candidate: bool, oracle: string}> $cards
   *   The deck's non-land cards.
   *
   * @return string
   *   The prompt for the chat model.
   */
  private function buildPrompt(array $commander, array $context, array $themes, array $cards): string {
    $name = (string) $commander['name'];
    $type = is_string($commander['type'] ?? NULL) ? $commander['type'] : '';
    $oracle = is_string($commander['oracle'] ?? NULL) ? $commander['oracle'] : '';
    $themeLine = $themes !== [] ? implode(', ', $themes) : 'none detected';
    $format = $context['format'];
    $role = $context['keyRole'];
    $label = ucfirst($role);
    $deckType = $context['deckType'] !== '' && !str_starts_with($context['deckType'], 'Any')
      ? "\nDeck type: {$context['deckType']}"
      : '';

    $lines = [];
    foreach ($cards as $card) {
      $mv = rtrim(rtrim(number_format($card['cmc'], 1), '0'), '.');
      $copies = $card['quantity'] > 1 ? "{$card['quantity']}x " : '';
      $lines[] = sprintf('- %s%s (mv %s, %s) [%s]', $copies, $card['name'], $mv, $card['type'], $card['reason']);
    }
    $cardBlock = implode("\n", $lines);

    $allowed = $this->weakCandidates($cards);
    $byName = array_column($cards, NULL, 'name');
    $shortLines = [];
    foreach ($allowed as $cardName) {
      $text = $byName[$cardName]['oracle'] ?? '';
      $shortLines[] = $text !== '' ? "- {$cardName}: {$text}" : "- {$cardName}";
    }
    $shortBlock = implode("\n", $shortLines);

    return <<<PROMPT
A program built this {$format} deck from the owner's collection.

{$label}: {$name}
Type: {$type}
Text: {$oracle}
Detected themes: {$themeLine}{$deckType}

Cards in the deck (the part in brackets is why the program picked it):
{$cardBlock}

Shortlist of cards that may be cut, with their rules text:
{$shortBlock}

Tasks:
1. Give the deck a short, catchy English name (at most 5 words). Do not just repeat the {$role}'s name.
2. Write a game plan of two English sentences: how the deck wins and what it does in the early game.
3. From the SHORTLIST only, pick the 5 cards that do least for the plan around this {$role}. Spell names exactly as listed. Give one short English reason each, based on the rules text.

Answer with JSON only, in this shape:
{"name": "...", "gamePlan": "...", "weakest": [{"name": "...", "why": "..."}]}
PROMPT;
  }

  /**
   * Reads the JSON answer and checks every card name against the deck.
   *
   * @param string $text
   *   Raw model output.
   * @param list<string> $deckNames
   *   Names the model may return as weakest.
   *
   * @return array{name: string, gamePlan: string, weakest: list<array{name: string, why: string}>}|null
   *   The answer, or NULL when no usable field was found.
   */
  private function parseAnswer(string $text, array $deckNames): ?array {
    $start = strpos($text, '{');
    $end = strrpos($text, '}');
    if ($start === FALSE || $end === FALSE || $end <= $start) {
      return NULL;
    }
    $json = json_decode(substr($text, $start, $end - $start + 1), TRUE);
    if (!is_array($json)) {
      return NULL;
    }

    $byLower = [];
    foreach ($deckNames as $deckName) {
      $byLower[mb_strtolower($deckName)] = $deckName;
    }

    $weakest = [];
    foreach (is_array($json['weakest'] ?? NULL) ? $json['weakest'] : [] as $entry) {
      $cardName = is_array($entry) ? ($entry['name'] ?? '') : $entry;
      $real = is_string($cardName) ? ($byLower[mb_strtolower(trim($cardName))] ?? NULL) : NULL;
      if ($real === NULL || isset($weakest[$real])) {
        continue;
      }
      $why = is_array($entry) && is_string($entry['why'] ?? NULL) ? trim($entry['why']) : '';
      $weakest[$real] = ['name' => $real, 'why' => $why];
    }

    $result = [
      'name' => is_string($json['name'] ?? NULL) ? trim($json['name']) : '',
      'gamePlan' => is_string($json['gamePlan'] ?? NULL) ? trim($json['gamePlan']) : '',
      'weakest' => array_slice(array_values($weakest), 0, 5),
    ];
    if ($result['name'] === '' && $result['gamePlan'] === '' && $result['weakest'] === []) {
      return NULL;
    }
    return $result;
  }

  /**
   * Sends the prompt to Ollama through the host AI sidecar.
   *
   * Uses the same route as CardSuggester: MTG_AI_SIDECAR_URL and
   * OLLAMA_CHAT_MODEL from the DDEV web environment.
   *
   * @param string $prompt
   *   The prompt.
   *
   * @return string|null
   *   The model's text, or NULL when AI is not configured or the call failed.
   */
  private function runOllama(string $prompt): ?string {
    $model = getenv('OLLAMA_CHAT_MODEL');
    $url = SidecarUrl::chatEndpoint();
    if ($url === NULL || $model === FALSE || $model === '') {
      return NULL;
    }

    try {
      $response = $this->httpClient->request('POST', $url, [
        'json' => [
          'model' => $model,
          'stream' => FALSE,
          'format' => 'json',
          'messages' => [
            ['role' => 'system', 'content' => self::SYSTEM_PROMPT],
            ['role' => 'user', 'content' => $prompt],
          ],
          'options' => ['num_ctx' => 6144, 'temperature' => 0.5],
        ],
        'timeout' => 600,
      ]);
      $body = json_decode((string) $response->getBody(), TRUE);
      $text = is_array($body) ? (string) ($body['message']['content'] ?? '') : '';
      // Strip thinking blocks from qwen3 models.
      return (string) preg_replace('/<think>.*?<\/think>/s', '', $text);
    }
    catch (GuzzleException $e) {
      $this->logger->warning('Deck flavour Ollama call failed: @msg', ['@msg' => $e->getMessage()]);
      return NULL;
    }
  }

  /**
   * Builds an uncached JSON response.
   *
   * @param array<string, mixed> $body
   *   Response body.
   * @param int $status
   *   HTTP status code.
   *
   * @return \Drupal\rest\ResourceResponse
   *   The response.
   */
  private function response(array $body, int $status = 200): ResourceResponse {
    $response = new ResourceResponse($body, $status);
    $cache = new CacheableMetadata();
    $cache->setCacheMaxAge(0);
    $response->addCacheableDependency($cache);
    return $response;
  }

}
