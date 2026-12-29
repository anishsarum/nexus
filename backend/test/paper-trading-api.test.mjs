import assert from 'node:assert/strict';
import { once } from 'node:events';
import process from 'node:process';
import test from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';

const portfolioId = '123456789012345678901234';
const orderId = '5595491d-7eaa-4ca2-9835-e52c2aa4dd55';
const asOf = '2025-11-29T16:00:00.000Z';
const quote = {
  symbol: 'AAPL',
  priceCents: 2500,
  sessionDate: '2025-11-28',
  closedAt: '2025-11-28T18:00:00Z',
  splitEpoch: 'AAPL:initial',
  asOfMs: Date.parse('2025-11-29T15:59:59.500Z'),
};
process.env.JWT_SECRET = 'paper-trading-api-test-only';
const { default: api } = await import('../dist/routes/paper-trading.js');
const { default: rules } = await import('../dist/trading/order.js');

async function start(t, quoteResult) {
  let snapshot = {
    cashCents: 100000,
    holdings: [{ symbol: 'AAPL', quantity: 3, basisCents: 12000 }],
  };
  let outcome;
  const calls = [];
  const store = {
    async getPortfolio(id) {
      assert.equal(id, portfolioId);
      return snapshot;
    },
    async findOutcome(id, key) {
      assert.equal(id, portfolioId);
      assert.equal(key, orderId);
      return outcome;
    },
    async commit(input) {
      calls.push(input);
      const result = rules.executeOrder(snapshot, input.intent, input.quote, input.quote.asOfMs);
      assert.ok(result.ok);
      snapshot = result.portfolio;
      outcome = {
        ...result,
        fill: { ...result.fill, sessionDate: quote.sessionDate, closedAt: quote.closedAt },
      };
      return outcome;
    },
  };
  const app = express();
  app.use(express.json());
  const quoteRequests = [];
  app.use(
    '/api/v1/portfolio',
    api.createPaperTradingRouter({
      store,
      getQuote: async (symbol, time) => {
        quoteRequests.push([symbol, time]);
        return quoteResult;
      },
      nowMs: () => Date.parse(asOf),
    })
  );
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(
    () =>
      new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  );
  const token = jwt.sign({ userId: portfolioId }, process.env.JWT_SECRET, { noTimestamp: true });
  const url = `http://127.0.0.1:${server.address().port}/api/v1/portfolio`;
  async function request(path, data) {
    return globalThis.fetch(`${url}${path}`, {
      method: data ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      signal: globalThis.AbortSignal.timeout(5000),
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
  }
  return { request, calls, quoteRequests };
}

test('authenticated buy uses only the server quote, is readable, and retries without another quote', async (t) => {
  const { request, calls, quoteRequests } = await start(t, { ok: true, quote });
  const body = { orderId, symbol: ' aapl ', quantity: 2, price: 99 };
  const buy = await request('/buy', body);
  assert.equal(buy.status, 200);
  const result = await buy.json();
  assert.equal(result.fill.priceCents, 2500);
  assert.equal(result.fill.executedAtMs, quote.asOfMs);
  assert.equal(result.fill.sessionDate, quote.sessionDate);
  assert.equal(result.portfolio.cash, 950);
  const read = await request('');
  assert.equal(read.status, 200);
  assert.equal((await read.json()).holdings[0].quantity, 5);
  const retry = await request('/buy', body);
  assert.deepEqual(await retry.json(), result);
  assert.deepEqual(quoteRequests, [['AAPL', asOf]]);
  assert.equal(calls.length, 1);
});

test('a quote failure or malformed input does not write portfolio state', async (t) => {
  const { request, calls, quoteRequests } = await start(t, {
    ok: false,
    code: 'QUOTE_UNAVAILABLE',
  });
  const invalid = await request('/sell', { orderId, symbol: 'AAPL', quantity: 1.5 });
  assert.equal(invalid.status, 400);
  const failed = await request('/sell', { orderId, symbol: 'AAPL', quantity: 2 });
  assert.equal(failed.status, 503);
  assert.equal((await failed.json()).code, 'QUOTE_UNAVAILABLE');
  assert.deepEqual(quoteRequests, [['AAPL', asOf]]);
  assert.deepEqual(calls, []);
  const read = await request('');
  assert.equal((await read.json()).cash, 1000);
});
