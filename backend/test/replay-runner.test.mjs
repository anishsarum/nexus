import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runReplay } from '../dist/trading/replay/runner.js';

const symbol = 'NXS';
const startingPortfolio = { cashCents: 1_000, holdings: [] };
const observation = (priceCents, availableAtMs) => ({ priceCents, availableAtMs });
const buy = (quantity = 1, orderSymbol = symbol) => ({
  side: 'buy',
  symbol: orderSymbol,
  quantity,
});

function session(day, priceCents = 100) {
  const date = `2026-01-0${day}`;
  const openAtMs = Date.parse(`${date}T14:30:00Z`);
  const closeAtMs = Date.parse(`${date}T21:00:00Z`);
  return {
    date,
    openAtMs,
    closeAtMs,
    open: observation(priceCents, openAtMs),
    close: observation(900, closeAtMs),
  };
}

function stub(pick = () => undefined) {
  return {
    version: 'stub-v1',
    config: { threshold: 2 },
    decide(input) {
      const intent = pick(input);
      const evidence = {
        closeDates: input.closes.map((close) => close.sessionDate),
        newsIds: input.news.map((news) => news.id),
      };
      return intent
        ? { kind: 'order', intent, reason: 'stub order', evidence }
        : { kind: 'skip', reason: 'stub skip', evidence };
    },
  };
}

const fixture = (sessions, news = []) => ({ symbol, sessions, news });
const target = (row) => ({ sessionDate: row.date, atMs: row.openAtMs });

function buyOn(first) {
  return stub(({ sessionDate }) => (sessionDate === first.date ? buy() : undefined));
}

test('records each close decision and fills only at the exact next session open', () => {
  const first = session(1, 50);
  const next = session(4, 125);
  const seen = [];
  const strategy = stub(({ atMs, portfolio }) => {
    seen.push({ atMs, portfolio });
    return atMs === first.closeAtMs ? buy(2) : undefined;
  });
  const report = runReplay(fixture([first, next]), strategy, startingPortfolio);

  assert.equal(report.symbol, symbol);
  assert.equal(report.strategyVersion, strategy.version);
  assert.deepEqual(report.strategyConfig, strategy.config);
  assert.notStrictEqual(report.strategyConfig, strategy.config);
  assert.deepEqual(report.timeline, [
    {
      sessionDate: first.date,
      decisionAtMs: first.closeAtMs,
      decision: {
        kind: 'order',
        intent: buy(2),
        reason: 'stub order',
        evidence: { closeDates: [first.date], newsIds: [] },
      },
      targetOpen: target(next),
      outcome: {
        kind: 'filled',
        atMs: next.openAtMs,
        fill: {
          ...buy(2),
          priceCents: 125,
          notionalCents: 250,
          basisReleasedCents: 0,
          executedAtMs: next.openAtMs,
        },
      },
    },
    {
      sessionDate: next.date,
      decisionAtMs: next.closeAtMs,
      decision: {
        kind: 'skip',
        reason: 'stub skip',
        evidence: { closeDates: [first.date, next.date], newsIds: [] },
      },
      targetOpen: null,
      outcome: { kind: 'skipped', atMs: next.closeAtMs },
    },
  ]);
  const afterFill = { cashCents: 750, holdings: [{ symbol, quantity: 2, basisCents: 250 }] };
  assert.deepEqual(seen, [
    { atMs: first.closeAtMs, portfolio: startingPortfolio },
    { atMs: next.closeAtMs, portfolio: afterFill },
  ]);
  assert.deepEqual(report.endingPortfolio, afterFill);
});

test('never falls back from a missing, invalid, or late next open to another price', () => {
  const first = session(1);
  const next = session(2);
  const later = session(3);
  for (const [open, reason] of [
    [undefined, 'MISSING_OPEN'],
    [observation(0, next.openAtMs), 'INVALID_OPEN_PRICE'],
    [observation(-10, next.openAtMs), 'INVALID_OPEN_PRICE'],
    [observation(100.5, next.openAtMs), 'INVALID_OPEN_PRICE'],
    [observation(100, NaN), 'INVALID_OPEN_AVAILABILITY'],
    [observation(100, next.openAtMs - 1), 'INVALID_OPEN_AVAILABILITY'],
    [observation(100, `${next.openAtMs}`), 'INVALID_OPEN_AVAILABILITY'],
    [observation(100, next.openAtMs + 1), 'OPEN_NOT_AVAILABLE'],
  ]) {
    const report = runReplay(
      fixture([first, { ...next, open }, later]),
      buyOn(first),
      startingPortfolio
    );
    assert.deepEqual(report.timeline[0].targetOpen, target(next), reason);
    assert.deepEqual(report.timeline[0].outcome, { kind: 'nonfill', reason, atMs: next.openAtMs });
    assert.ok(report.timeline.slice(1).every(({ outcome }) => outcome.kind === 'skipped'));
    assert.deepEqual(report.endingPortfolio, startingPortfolio);
  }
});

test('records a terminal order as an explicit nonfill', () => {
  const last = session(1);
  const report = runReplay(fixture([last]), buyOn(last), startingPortfolio);
  assert.equal(report.timeline[0].targetOpen, null);
  assert.deepEqual(report.timeline[0].outcome, {
    kind: 'nonfill',
    reason: 'NO_NEXT_SESSION',
    atMs: last.closeAtMs,
  });
  assert.deepEqual(report.endingPortfolio, startingPortfolio);
});

test('filters closes by session and availability, and news by publication and availability', () => {
  const first = session(1);
  const next = session(2);
  const last = session(3);
  const report = runReplay(
    fixture(
      [
        { ...first, close: observation(100, first.closeAtMs + 1) },
        { ...next, close: observation(101, first.closeAtMs) },
        { ...last, close: observation(0, last.closeAtMs) },
      ],
      [
        { id: 'on-time', publishedAtMs: first.closeAtMs, availableAtMs: first.closeAtMs, score: 0 },
        { id: 'late', publishedAtMs: first.closeAtMs, availableAtMs: next.closeAtMs, score: 1 },
        {
          id: 'unpublished',
          publishedAtMs: last.closeAtMs + 1,
          availableAtMs: first.closeAtMs,
          score: 0,
        },
        { id: 'bad-time', publishedAtMs: first.closeAtMs, availableAtMs: NaN, score: 0 },
        {
          id: 'impossible-availability',
          publishedAtMs: next.closeAtMs,
          availableAtMs: first.closeAtMs,
          score: 1,
        },
        { id: 'bad-published', publishedAtMs: 1.5, availableAtMs: first.closeAtMs, score: 0 },
        {
          id: 'bad-score',
          publishedAtMs: first.closeAtMs,
          availableAtMs: first.closeAtMs,
          score: 2,
        },
      ]
    ),
    stub(),
    startingPortfolio
  );
  assert.deepEqual(
    report.timeline.map(({ decision }) => decision.evidence),
    [
      { closeDates: [], newsIds: ['on-time'] },
      { closeDates: [first.date], newsIds: ['on-time', 'late'] },
      { closeDates: [first.date], newsIds: ['on-time', 'late'] },
    ]
  );
});

test('reports executeOrder risk rejection and refuses an intent for another symbol', () => {
  const first = session(1);
  const next = session(2, 125);
  for (const [intent, reason, atMs] of [
    [buy(9), 'INSUFFICIENT_CASH', next.openAtMs],
    [{ ...buy(), side: 'sell' }, 'INSUFFICIENT_HOLDINGS', next.openAtMs],
    [buy(0), 'INVALID_INPUT', next.openAtMs],
    [buy(1, 'OTHER'), 'SYMBOL_MISMATCH', first.closeAtMs],
  ]) {
    const report = runReplay(
      fixture([first, next]),
      stub(({ sessionDate }) => (sessionDate === first.date ? intent : undefined)),
      startingPortfolio
    );
    assert.deepEqual(report.timeline[0].targetOpen, target(next));
    assert.deepEqual(report.timeline[0].outcome, { kind: 'rejected', reason, atMs });
    assert.deepEqual(report.endingPortfolio, startingPortfolio);
  }
});

test('rejects malformed or nonmonotonic schedules before deciding', () => {
  const first = session(1);
  const next = session(2);
  for (const sessions of [
    [{ ...first, openAtMs: NaN }],
    [{ ...first, closeAtMs: first.openAtMs }],
    [{ ...first, closeAtMs: first.closeAtMs + 0.5 }],
    [{ ...first, date: '2026-02-30' }],
    [next, first],
    [first, { ...next, date: first.date }],
    [
      { ...first, date: next.date },
      { ...next, date: first.date },
    ],
    [first, { ...next, openAtMs: first.closeAtMs }],
    [first, { ...next, openAtMs: first.closeAtMs - 1 }],
  ]) {
    assert.throws(
      () =>
        runReplay(
          fixture(sessions),
          stub(() => assert.fail('decided before validation')),
          startingPortfolio
        ),
      RangeError
    );
  }
});

test('equivalent runs are deterministic and do not share holdings with the source portfolio', () => {
  const first = session(1);
  const next = session(2);
  const holding = Object.freeze({ symbol: 'OTHER', quantity: 2, basisCents: 25 });
  const source = Object.freeze({ cashCents: 1_000, holdings: Object.freeze([holding]) });
  const replay = fixture([first, next]);
  const strategy = stub((input) => {
    input.portfolio.holdings[0].quantity = 999;
    input.portfolio.cashCents = 0;
    return input.sessionDate === first.date ? buy() : undefined;
  });
  const report = runReplay(replay, strategy, source);
  assert.deepEqual(
    report,
    runReplay(fixture([session(1), session(2)]), strategy, {
      cashCents: source.cashCents,
      holdings: [{ ...holding }],
    })
  );
  assert.deepEqual(source, {
    cashCents: 1_000,
    holdings: [{ symbol: 'OTHER', quantity: 2, basisCents: 25 }],
  });
  assert.deepEqual(report.endingPortfolio, {
    cashCents: 900,
    holdings: [holding, { symbol, quantity: 1, basisCents: 100 }],
  });
  assert.notStrictEqual(report.endingPortfolio.holdings, source.holdings);
  assert.notStrictEqual(report.endingPortfolio.holdings[0], holding);
});
