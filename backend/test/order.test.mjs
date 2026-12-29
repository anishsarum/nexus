import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executeOrder } from '../dist/trading/order.js';

const executionTime = 1_767_225_600_000;

function buy(quantity = 5, symbol = 'NXS') {
  return { side: 'buy', symbol, quantity };
}

function sell(quantity, symbol = 'NXS') {
  return { side: 'sell', symbol, quantity };
}

test('buys five shares at $100 with $1,000 cash', () => {
  const portfolio = Object.freeze({ cashCents: 100_000, holdings: Object.freeze([]) });

  const result = executeOrder(portfolio, buy(), { priceCents: 10_000 }, executionTime);

  assert.deepEqual(result, {
    ok: true,
    portfolio: {
      cashCents: 50_000,
      holdings: [{ symbol: 'NXS', quantity: 5, basisCents: 50_000 }],
    },
    fill: {
      side: 'buy',
      symbol: 'NXS',
      quantity: 5,
      priceCents: 10_000,
      notionalCents: 50_000,
      basisReleasedCents: 0,
      executedAtMs: executionTime,
    },
  });
  assert.notStrictEqual(result.portfolio, portfolio);
  assert.notStrictEqual(result.portfolio.holdings, portfolio.holdings);
});

test('rejects invalid input without coercion', () => {
  const portfolio = { cashCents: 100_000, holdings: [] };
  const quote = { priceCents: 10_000 };

  for (const quantity of [0, -1, 1.5, NaN, Infinity, '5', Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(executeOrder(portfolio, buy(quantity), quote, executionTime), {
      ok: false,
      error: 'INVALID_INPUT',
    });
  }
  for (const priceCents of [0, -1, 10.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(executeOrder(portfolio, buy(), { priceCents }, executionTime), {
      ok: false,
      error: 'INVALID_INPUT',
    });
  }
  for (const intent of [buy(1, ' '), { ...buy(), side: 'hold' }]) {
    assert.deepEqual(executeOrder(portfolio, intent, quote, executionTime), {
      ok: false,
      error: 'INVALID_INPUT',
    });
  }
  assert.deepEqual(executeOrder(portfolio, buy(), quote, NaN), {
    ok: false,
    error: 'INVALID_INPUT',
  });
});

test('rejects invalid portfolio snapshots', () => {
  const holding = { symbol: 'NXS', quantity: 5, basisCents: 50_000 };
  for (const portfolio of [
    { cashCents: -1, holdings: [] },
    { cashCents: 100_000, holdings: [{ ...holding, quantity: 0 }] },
    { cashCents: 100_000, holdings: [{ ...holding, basisCents: 1.5 }] },
    { cashCents: 100_000, holdings: [holding, holding] },
  ]) {
    assert.deepEqual(executeOrder(portfolio, buy(), { priceCents: 10_000 }, executionTime), {
      ok: false,
      error: 'INVALID_INPUT',
    });
  }
});

test('rejects a buy without enough cash', () => {
  const portfolio = Object.freeze({ cashCents: 49_999, holdings: Object.freeze([]) });
  assert.deepEqual(executeOrder(portfolio, buy(), { priceCents: 10_000 }, executionTime), {
    ok: false,
    error: 'INSUFFICIENT_CASH',
  });
});

test('combines quantity and total basis on buy and keeps other holdings', () => {
  const existing = Object.freeze({ symbol: 'NXS', quantity: 5, basisCents: 50_000 });
  const other = Object.freeze({ symbol: 'OTHER', quantity: 1, basisCents: 125 });
  const portfolio = Object.freeze({
    cashCents: 2_500,
    holdings: Object.freeze([other, existing]),
  });

  const result = executeOrder(portfolio, buy(2), { priceCents: 1_250 }, executionTime);

  assert.equal(result.ok, true);
  assert.deepEqual(result.portfolio, {
    cashCents: 0,
    holdings: [other, { symbol: 'NXS', quantity: 7, basisCents: 52_500 }],
  });
});

test('rejects selling a missing holding or more shares than held', () => {
  const portfolio = { cashCents: 500, holdings: [{ symbol: 'NXS', quantity: 3, basisCents: 100 }] };
  for (const intent of [sell(1, 'OTHER'), sell(4)]) {
    assert.deepEqual(executeOrder(portfolio, intent, { priceCents: 50 }, executionTime), {
      ok: false,
      error: 'INSUFFICIENT_HOLDINGS',
    });
  }
});

test('a partial sell credits proceeds and floors basis released; a full sell clears the remainder', () => {
  const holding = Object.freeze({ symbol: 'NXS', quantity: 3, basisCents: 100 });
  const other = Object.freeze({ symbol: 'OTHER', quantity: 1, basisCents: 125 });
  const portfolio = Object.freeze({ cashCents: 0, holdings: Object.freeze([holding, other]) });
  const quote = { priceCents: 50 };

  const partial = executeOrder(portfolio, sell(2), quote, executionTime);
  assert.deepEqual(partial, {
    ok: true,
    portfolio: {
      cashCents: 100,
      holdings: [{ symbol: 'NXS', quantity: 1, basisCents: 34 }, other],
    },
    fill: {
      side: 'sell',
      symbol: 'NXS',
      quantity: 2,
      priceCents: 50,
      notionalCents: 100,
      basisReleasedCents: 66,
      executedAtMs: executionTime,
    },
  });

  const full = executeOrder(partial.portfolio, sell(1), quote, executionTime + 1);
  assert.deepEqual(full, {
    ok: true,
    portfolio: { cashCents: 150, holdings: [other] },
    fill: {
      side: 'sell',
      symbol: 'NXS',
      quantity: 1,
      priceCents: 50,
      notionalCents: 50,
      basisReleasedCents: 34,
      executedAtMs: executionTime + 1,
    },
  });
});

test('rejects computed notional, cash, share count, and basis overflows', () => {
  const max = Number.MAX_SAFE_INTEGER;
  const cases = [
    [{ cashCents: max, holdings: [] }, buy(2), max],
    [{ cashCents: 0, holdings: [{ symbol: 'NXS', quantity: 2, basisCents: 1 }] }, sell(2), max],
    [{ cashCents: max, holdings: [{ symbol: 'NXS', quantity: 1, basisCents: 1 }] }, sell(1), 1],
    [{ cashCents: 1, holdings: [{ symbol: 'NXS', quantity: max, basisCents: 1 }] }, buy(1), 1],
    [{ cashCents: 1, holdings: [{ symbol: 'NXS', quantity: 1, basisCents: max }] }, buy(1), 1],
  ];
  for (const [portfolio, intent, priceCents] of cases) {
    assert.deepEqual(executeOrder(portfolio, intent, { priceCents }, executionTime), {
      ok: false,
      error: 'OVERFLOW',
    });
  }
});

test('allocates basis exactly even when the intermediate product exceeds safe integer range', () => {
  const max = Number.MAX_SAFE_INTEGER;
  const portfolio = {
    cashCents: max - 2,
    holdings: [{ symbol: 'NXS', quantity: 3, basisCents: max }],
  };

  const result = executeOrder(portfolio, sell(2), { priceCents: 1 }, executionTime);

  assert.equal(result.ok, true);
  assert.equal(result.fill.basisReleasedCents, 6_004_799_503_160_660);
  assert.deepEqual(result.portfolio, {
    cashCents: max,
    holdings: [{ symbol: 'NXS', quantity: 1, basisCents: 3_002_399_751_580_331 }],
  });
});
