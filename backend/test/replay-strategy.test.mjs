import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMacdSentimentStrategy } from '../dist/trading/replay/strategy.js';

const dayMs = 86_400_000;
const config = {
  fastPeriod: 2,
  slowPeriod: 3,
  signalPeriod: 2,
  minSentiment: 0.25,
  newsLookbackMs: dayMs,
  quantity: 2,
};

function sessionDate(day) {
  return `2026-01-0${day}`;
}

function cutoff(day) {
  return Date.parse(`${sessionDate(day)}T21:00:00Z`);
}

function close(day, priceCents, availableAtMs = cutoff(day)) {
  return { sessionDate: sessionDate(day), priceCents, availableAtMs };
}

function news(id, score, publishedAtMs, availableAtMs = publishedAtMs) {
  return { id, score, publishedAtMs, availableAtMs };
}

function input(day, overrides = {}) {
  return {
    symbol: 'NXS',
    atMs: cutoff(day),
    sessionDate: sessionDate(day),
    closes: [close(1, 100), close(2, 100), close(3, 100), close(4, 130), close(5, 100)].slice(
      0,
      day
    ),
    news: [news('positive', 0.5, cutoff(day))],
    portfolio: { cashCents: 100_000, holdings: [] },
    ...overrides,
  };
}

test('warms up at slow + signal - 1 closes and records SMA-seeded MACD evidence', () => {
  const strategy = createMacdSentimentStrategy(config);
  assert.deepEqual(strategy.decide(input(3)), {
    kind: 'skip',
    reason: 'MACD_WARMUP',
    evidence: {
      closeDates: [sessionDate(1), sessionDate(2), sessionDate(3)],
      newsIds: ['positive'],
      sentiment: 0.5,
    },
  });
  assert.deepEqual(strategy.decide(input(4)), {
    kind: 'order',
    reason: 'BULLISH_MACD_AND_SENTIMENT',
    intent: { side: 'buy', symbol: 'NXS', quantity: 2 },
    evidence: {
      closeDates: [1, 2, 3, 4].map(sessionDate),
      newsIds: ['positive'],
      macd: 5,
      signal: 2.5,
      sentiment: 0.5,
    },
  });
  const bearish = strategy.decide(input(5));
  assert.equal(bearish.kind, 'skip');
  assert.equal(bearish.reason, 'MACD_NOT_BULLISH');
  assert.ok(Math.abs(bearish.evidence.macd - -5 / 6) < 1e-10);
  assert.ok(Math.abs(bearish.evidence.signal - 5 / 18) < 1e-10);

  const flat = strategy.decide(input(4, { closes: [1, 2, 3, 4].map((day) => close(day, 100)) }));
  assert.equal(flat.evidence.macd, flat.evidence.signal);
  assert.equal(flat.kind, 'skip');
  assert.equal(flat.reason, 'MACD_NOT_BULLISH');
});

test('uses chronologically dated, available closes and requires the current close', () => {
  const strategy = createMacdSentimentStrategy(config);
  const known = input(4).closes;
  assert.deepEqual(
    strategy.decide(input(4, { closes: [close(5, 900, cutoff(4)), ...known.slice().reverse()] })),
    strategy.decide(input(4))
  );
  for (const closes of [known.slice(0, 3), [...known.slice(0, 3), close(4, 130, cutoff(4) + 1)]]) {
    const result = strategy.decide(input(4, { closes }));
    assert.equal(result.kind, 'skip');
    assert.equal(result.reason, 'MISSING_CURRENT_CLOSE');
    assert.deepEqual(result.evidence.closeDates, [1, 2, 3].map(sessionDate));
  }
  const delayedHistoricalClose = strategy.decide(
    input(4, {
      closes: [known[0], close(2, 100, cutoff(4) + 1), ...known.slice(2)],
    })
  );
  assert.equal(delayedHistoricalClose.reason, 'MACD_WARMUP');
  assert.deepEqual(delayedHistoricalClose.evidence.closeDates, [1, 3, 4].map(sessionDate));
});

test('averages only published and available news inside the inclusive lookback', () => {
  const strategy = createMacdSentimentStrategy(config);
  const at = cutoff(4);
  const excluded = [
    news('future-publication', 1, at + 1, at),
    news('delayed-availability', 1, at - 1, at + 1),
    news('too-old', 1, at - dayMs - 1, at),
  ];
  const none = strategy.decide(input(4, { news: excluded }));
  assert.equal(none.kind, 'skip');
  assert.equal(none.reason, 'NO_KNOWN_SENTIMENT');
  assert.deepEqual(none.evidence.newsIds, []);
  assert.equal(none.evidence.sentiment, undefined);

  const atThreshold = [
    news('at-cutoff', 0.75, at),
    ...excluded,
    news('at-boundary', -0.25, at - dayMs, at),
  ];
  const order = strategy.decide(input(4, { news: atThreshold }));
  assert.equal(order.kind, 'order');
  assert.deepEqual(order.evidence.newsIds, ['at-boundary', 'at-cutoff']);
  assert.equal(order.evidence.sentiment, config.minSentiment);
  const below = strategy.decide(input(4, { news: [...atThreshold, news('negative', -0.5, at)] }));
  assert.equal(below.kind, 'skip');
  assert.equal(below.reason, 'SENTIMENT_BELOW_THRESHOLD');
  assert.equal(below.evidence.sentiment, 0);
});

test('skips when the replay symbol is already held but not for unrelated holdings', () => {
  const strategy = createMacdSentimentStrategy(config);
  const portfolio = {
    cashCents: 100_000,
    holdings: [{ symbol: 'NXS', quantity: 1, basisCents: 100 }],
  };
  const result = strategy.decide(input(4, { portfolio }));
  assert.deepEqual(result, {
    kind: 'skip',
    reason: 'ALREADY_HOLDING',
    evidence: strategy.decide(input(4)).evidence,
  });
  const unrelated = { ...portfolio, holdings: [{ ...portfolio.holdings[0], symbol: 'OTHER' }] };
  assert.equal(strategy.decide(input(4, { portfolio: unrelated })).kind, 'order');
});

test('exposes fixed version and resolved config and produces deterministic decisions', () => {
  const options = { ...config };
  const strategy = createMacdSentimentStrategy(options);
  options.quantity = 20;
  assert.equal(strategy.version, 'macd-sentiment-v1');
  assert.deepEqual(strategy.config, config);
  assert.ok(Object.isFrozen(strategy.config));
  const fixture = input(4);
  assert.deepEqual(strategy.decide(fixture), createMacdSentimentStrategy(config).decide(fixture));
  assert.deepEqual(createMacdSentimentStrategy({ quantity: 2 }).config, {
    ...createMacdSentimentStrategy().config,
    quantity: 2,
  });
});

test('rejects invalid MACD, sentiment, lookback, and order settings', () => {
  for (const overrides of [
    { fastPeriod: 0 },
    { slowPeriod: 2 },
    { signalPeriod: 1.5 },
    { minSentiment: NaN },
    { minSentiment: 1.1 },
    { newsLookbackMs: -1 },
    { quantity: 0 },
  ]) {
    assert.throws(() => createMacdSentimentStrategy({ ...config, ...overrides }), RangeError);
  }
});
