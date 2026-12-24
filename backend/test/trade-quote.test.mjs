import assert from 'node:assert/strict';
import test from 'node:test';
import adapter from '../dist/trading/trade-quote.js';

const saturday = '2025-11-29T16:00:00.000Z';
const fridayClose = {
  symbol: 'AAPL',
  price: '102.005',
  sessionDate: '2025-11-28',
  closedAt: '2025-11-28T18:00:00Z',
};

const provider = (body, status = 200) =>
  adapter.createTradeQuoteProvider('http://market-data:8000', async (url, options) => {
    assert.equal(url.origin + url.pathname, 'http://market-data:8000/api/v1/trading/quote/AAPL');
    assert.equal(url.searchParams.get('asOf'), saturday);
    assert.ok(options.signal);
    return globalThis.Response.json(body, { status });
  });

test('quote adapter returns a verified close in integer cents, rounding half up', async () => {
  assert.deepEqual(await provider(fridayClose)('AAPL', saturday), {
    ok: true,
    quote: {
      symbol: 'AAPL',
      priceCents: 10201,
      sessionDate: '2025-11-28',
      closedAt: '2025-11-28T18:00:00Z',
    },
  });
});

test('quote adapter rejects malformed, mismatched and not-yet-completed quotes', async () => {
  for (const quote of [
    { ...fridayClose, symbol: 'MSFT' },
    { ...fridayClose, price: '0.004' },
    { ...fridayClose, price: '90071992547410' },
    { ...fridayClose, price: '1e2' },
    { ...fridayClose, sessionDate: '2025-11-27' },
    { ...fridayClose, closedAt: '2025-12-01T21:00:00Z' },
    { ...fridayClose, closedAt: '2025-11-28' },
  ]) {
    assert.deepEqual(await provider(quote)('AAPL', saturday), {
      ok: false,
      code: 'QUOTE_UNAVAILABLE',
    });
  }
});

test('quote adapter reports unavailable upstreams separately from unsupported symbols', async () => {
  assert.deepEqual(await provider({}, 404)('AAPL', saturday), {
    ok: false,
    code: 'UNSUPPORTED_SYMBOL',
  });
  assert.deepEqual(await provider({}, 503)('AAPL', saturday), {
    ok: false,
    code: 'QUOTE_UNAVAILABLE',
  });
  const unreachable = adapter.createTradeQuoteProvider('http://market-data:8000', async () => {
    throw new Error('test network error');
  });
  assert.deepEqual(await unreachable('AAPL', saturday), { ok: false, code: 'QUOTE_UNAVAILABLE' });
});
