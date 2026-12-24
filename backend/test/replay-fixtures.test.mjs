import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { URL } from 'node:url';

const fixtureUrl = new URL('../trading/replay/fixtures/replay-macd-sentiment.json', import.meta.url);

function readFixture() {
  return JSON.parse(readFileSync(fixtureUrl, 'utf8'));
}

test('pins five synthetic NYSE-like sessions and the MACD inputs', () => {
  const { symbol, sessions, strategyConfig } = readFixture();

  assert.equal(symbol, 'NXS');
  assert.deepEqual(strategyConfig, { fast: 2, slow: 3, signal: 2 });
  assert.deepEqual(
    sessions.map(({ date }) => date),
    ['2025-02-03', '2025-02-04', '2025-02-05', '2025-02-06', '2025-02-07']
  );
  assert.deepEqual(
    sessions.map(({ close }) => close.priceCents),
    [10_000, 9_900, 9_800, 10_300, 10_200]
  );
  for (const { date, openAtMs, closeAtMs, open, close } of sessions) {
    assert.equal(openAtMs, Date.parse(`${date}T14:30:00Z`));
    assert.equal(closeAtMs, Date.parse(`${date}T21:00:00Z`));
    assert.equal(open.availableAtMs, openAtMs);
    assert.equal(close.availableAtMs, closeAtMs);
    assert.ok(Number.isSafeInteger(open.priceCents) && open.priceCents > 0);
  }
});

test('pins which positive news is available by the decision close, not just published', () => {
  const { news, expected } = readFixture();
  const { atMs, sessionDate, newsIds } = expected.decision;

  assert.deepEqual(news, [
    {
      id: 'early-positive',
      publishedAtMs: Date.parse(`${sessionDate}T15:00:00Z`),
      availableAtMs: Date.parse(`${sessionDate}T15:01:00Z`),
      score: 0.6,
    },
    {
      id: 'late-positive',
      publishedAtMs: Date.parse(`${sessionDate}T20:55:00Z`),
      availableAtMs: Date.parse(`${sessionDate}T21:05:00Z`),
      score: 0.9,
    },
  ]);
  assert.deepEqual(
    news.filter((item) => item.publishedAtMs <= atMs).map((item) => item.id),
    ['early-positive', 'late-positive']
  );
  assert.deepEqual(
    news.filter((item) => item.availableAtMs <= atMs).map((item) => item.id),
    newsIds
  );
  assert.deepEqual(newsIds, ['early-positive']);
  assert.ok(news[1].availableAtMs < expected.fill.atMs);
});

test('pins the expected buy at the penultimate close and fill at the final open', () => {
  const { sessions, expected } = readFixture();
  const decisionSession = sessions.at(-2);
  const fillSession = sessions.at(-1);

  assert.equal(expected.decision.side, 'buy');
  assert.equal(expected.decision.sessionDate, decisionSession.date);
  assert.equal(expected.decision.atMs, decisionSession.closeAtMs);
  assert.equal(
    sessions.filter(({ close }) => close.availableAtMs <= expected.decision.atMs).length,
    4
  );

  assert.deepEqual(expected.fill, {
    sessionDate: fillSession.date,
    atMs: fillSession.openAtMs,
    priceCents: 10_450,
  });
  assert.equal(expected.fill.priceCents, fillSession.open.priceCents);
  assert.notEqual(expected.fill.priceCents, decisionSession.close.priceCents);
  assert.ok(fillSession.open.availableAtMs > expected.decision.atMs);
});
