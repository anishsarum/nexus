import assert from 'node:assert/strict';
import test from 'node:test';
import adapter from '../dist/trading/trade-quote.js';

const saturday = '2025-11-29T16:00:00.000Z';
const fridayClose = {
  symbol: 'AAPL',
  price: '102.005',
  sessionDate: '2025-11-28',
  closedAt: '2025-11-28T18:00:00Z',
  splitEpoch: 'AAPL:Basis_2.0-1',
  asOf: saturday,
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
      splitEpoch: fridayClose.splitEpoch,
      asOfMs: Date.parse(saturday),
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

test('quote adapter requires an opaque ASCII split epoch up to 128 characters', async () => {
  for (const splitEpoch of [undefined, null, 123, '', 'A'.repeat(129), 'é', 'a b', 'a\n', 'a/b']) {
    assert.deepEqual(await provider({ ...fridayClose, splitEpoch })('AAPL', saturday), {
      ok: false,
      code: 'QUOTE_UNAVAILABLE',
    });
  }
  for (const splitEpoch of ['A', 'z'.repeat(128)]) {
    const result = await provider({ ...fridayClose, splitEpoch })('AAPL', saturday);
    assert.equal(result.ok, true);
    assert.equal(result.quote.splitEpoch, splitEpoch);
  }
});

test('quote adapter requires a UTC Z cutoff within two seconds of the request', async () => {
  for (const asOf of [
    undefined,
    null,
    1764432000000,
    '2025-11-29',
    '2025-11-29T16:00:00+00:00',
    '2025-11-31T16:00:00Z',
    '2025-11-29T15:59:57.999999Z',
    '2025-11-29T16:00:00.000001Z',
  ]) {
    assert.deepEqual(await provider({ ...fridayClose, asOf })('AAPL', saturday), {
      ok: false,
      code: 'QUOTE_UNAVAILABLE',
    });
  }
  for (const asOf of ['2025-11-29T15:59:58Z', '2025-11-29T15:59:59.123456Z']) {
    const result = await provider({ ...fridayClose, asOf })('AAPL', saturday);
    assert.equal(result.ok, true);
    assert.equal(result.quote.asOfMs, Date.parse(asOf));
  }
});

test('quote adapter rejects a close after the effective cutoff even before the request', async () => {
  assert.deepEqual(
    await provider({
      ...fridayClose,
      sessionDate: '2025-11-29',
      closedAt: '2025-11-29T15:59:59.123457Z',
      asOf: '2025-11-29T15:59:59.123456Z',
    })('AAPL', saturday),
    { ok: false, code: 'QUOTE_UNAVAILABLE' }
  );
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
