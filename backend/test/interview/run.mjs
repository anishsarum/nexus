import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { env, execPath } from 'node:process';
import test from 'node:test';
import { promisify } from 'node:util';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

const exec = promisify(execFile);
const fixture = JSON.parse(
  readFileSync(new globalThis.URL('./interview-close.json', import.meta.url), 'utf8')
);
const { symbol, sessionDate, closedAt, splitEpoch } = fixture;
const asOfMs = Date.parse('2025-11-29T16:00:00Z');
const portfolioId = '000000000000000000000006';
const closeId = JSON.stringify([
  'execution-close-v1',
  fixture.exchange,
  symbol,
  sessionDate,
  splitEpoch,
]);
const cacheKey = `nexus:verified-close:${JSON.stringify(['keyless-demo', 'interview'])}:${closeId}`;

async function replay(t) {
  const run = () =>
    exec(execPath, ['../../scripts/replay-demo.mjs'], {
      cwd: import.meta.dirname,
      timeout: 5000,
    });
  const { stdout } = await run();
  assert.equal((await run()).stdout, stdout);
  const { timeline, endingPortfolio } = JSON.parse(stdout);
  assert.deepEqual(
    timeline.map(({ decision }) => decision.reason),
    ['MACD_WARMUP', 'MACD_WARMUP', 'MACD_WARMUP', 'BULLISH_MACD_AND_SENTIMENT', 'ALREADY_HOLDING']
  );
  const { decision, outcome } = timeline[3];
  assert.deepEqual(decision.evidence.newsIds, ['early-positive']);
  assert.equal(outcome.kind, 'filled');
  assert.equal(outcome.atMs, Date.parse('2025-02-07T14:30:00Z'));
  assert.equal(outcome.fill.priceCents, 10450);
  assert.equal(endingPortfolio.cashCents, 89550);
  for (const entry of timeline) {
    t.diagnostic(
      `replay ${new Date(entry.decisionAtMs).toISOString()} ${JSON.stringify(entry.decision)}`
    );
    if (entry.outcome.kind === 'filled') {
      t.diagnostic(
        `replay ${new Date(entry.outcome.atMs).toISOString()} ${JSON.stringify(entry.outcome.fill)}`
      );
    }
  }
  t.diagnostic(`replay ending portfolio ${JSON.stringify(endingPortfolio)}`);
}

test('Keyless interview demo: manual orders and deterministic replay', async (t) => {
  const project = `nexus-interview-${randomUUID()}`;
  globalThis.console.log(`Docker Compose project: ${project}`);
  const compose = (...args) =>
    exec(
      'docker',
      ['compose', '-f', 'compose.mongo.yml', '-f', 'compose.interview.yml', '-p', project, ...args],
      { cwd: `${import.meta.dirname}/..`, timeout: 300_000 }
    );
  const redis = async (...args) =>
    (await compose('exec', '-T', 'redis', 'redis-cli', ...args)).stdout.trim();
  const binding = async (service, port) => {
    const { stdout } = await compose('port', service, port);
    assert.match(stdout.trim(), /^127\.0\.0\.1:[1-9]\d{0,4}$/);
    return stdout.trim();
  };

  let connection;
  let server;
  t.after(async () => {
    try {
      if (server?.listening) await promisify(server.close.bind(server))();
    } finally {
      try {
        await connection?.destroy();
      } finally {
        await compose('down', '--volumes', '--rmi', 'local');
      }
    }
  });
  try {
    // The quote service must start and become healthy before Redis even exists.
    await compose('up', '--build', '--detach', '--wait', '--wait-timeout', '90', 'quotes');
    await compose('up', '--detach', '--wait', '--wait-timeout', '30', 'redis');
  } catch (error) {
    t.diagnostic((await compose('logs', '--no-color').catch(() => ({}))).stdout ?? '');
    throw error;
  }

  const quoteBase = `http://${await binding('quotes', '8000')}`;
  const request = (url, options) =>
    globalThis.fetch(url, {
      signal: globalThis.AbortSignal.timeout(15_000),
      ...options,
    });
  const stats = async () => {
    const response = await request(`${quoteBase}/demo/stats`);
    assert.equal(response.status, 200);
    return response.json();
  };
  const checkStats = async (redisHits, mongoReads) => {
    const expected = { redisHits, mongoReads, upstreamRequests: 0 };
    assert.deepEqual(await stats(), expected);
    t.diagnostic(`quote reads ${JSON.stringify(expected)}`);
  };

  connection = mongoose.createConnection(`mongodb://${await binding('mongo', '27017')}/interview`, {
    directConnection: true,
    serverSelectionTimeoutMS: 5000,
    socketTimeoutMS: 5000,
  });
  await connection.asPromise();
  assert.equal((await connection.db.admin().command({ hello: 1 })).setName, 'nexus-test');
  const closes = connection.db.collection('execution_closes_v1');
  assert.deepEqual(await closes.find().toArray(), [{ _id: closeId, ...fixture }]);

  // Set before importing the real auth middleware; nothing is read from .env.
  env.JWT_SECRET = randomUUID();
  const token = jwt.sign({ userId: portfolioId }, env.JWT_SECRET, { noTimestamp: true });
  const { createPaperTradingRouter } = (await import('../../dist/routes/paper-trading.js')).default;
  const { createMongoOrderRepository } = (
    await import('../../dist/trading/mongo-order-repository.js')
  ).default;
  const { createTradeQuoteProvider } = (await import('../../dist/trading/trade-quote.js')).default;
  const store = createMongoOrderRepository(connection);
  await store.initialize();
  let quoteStatus;
  let quoteResult;
  const provider = createTradeQuoteProvider(quoteBase, async (...args) => {
    quoteStatus = undefined;
    const response = await globalThis.fetch(...args);
    quoteStatus = response.status;
    return response;
  });
  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1/portfolio',
    createPaperTradingRouter({
      store,
      nowMs: () => asOfMs,
      getQuote: async (...args) => {
        quoteResult = await provider(...args);
        return quoteResult;
      },
    })
  );
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/v1/portfolio`;
  const authorized = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const order = (id, side, quantity, headers = authorized) =>
    request(`${base}/${side}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        orderId: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
        symbol,
        quantity,
      }),
    });
  const portfolio = async () => {
    const response = await request(base, { headers: authorized });
    assert.equal(response.status, 200);
    return response.json();
  };
  const fillOrder = async (id, side, quantity, source) => {
    const response = await order(id, side, quantity);
    assert.equal(response.status, 200);
    const accepted = await response.json();
    assert.deepEqual(accepted.fill, {
      side,
      symbol,
      quantity,
      priceCents: 2500,
      notionalCents: 2500 * quantity,
      basisReleasedCents: side === 'sell' ? 2500 * quantity : 0,
      executedAtMs: asOfMs,
      sessionDate,
      closedAt,
    });
    assert.equal(quoteStatus, 200);
    assert.deepEqual(quoteResult, {
      ok: true,
      quote: { symbol, priceCents: 2500, sessionDate, closedAt, asOfMs, splitEpoch },
    });
    t.diagnostic(`manual ${source} ${JSON.stringify(accepted)}`);
  };

  assert.equal((await order(1, 'buy', 2, { 'Content-Type': 'application/json' })).status, 401);
  const invalidToken = jwt.sign({ userId: portfolioId }, randomUUID(), { noTimestamp: true });
  const unauthorized = await order(1, 'buy', 2, {
    ...authorized,
    Authorization: `Bearer ${invalidToken}`,
  });
  assert.equal(unauthorized.status, 401);
  await checkStats(0, 0);
  await fillOrder(1, 'buy', 2, 'Mongo → Redis');
  await checkStats(0, 1);
  await fillOrder(2, 'buy', 1, 'Redis');
  await fillOrder(3, 'sell', 1, 'Redis');
  await checkStats(2, 1);
  assert.equal(await redis('DEL', cacheKey), '1');
  await fillOrder(4, 'buy', 1, 'Mongo → Redis after eviction');
  await checkStats(2, 2);
  assert.deepEqual(JSON.parse(await redis('GET', cacheKey)), fixture);

  const before = await portfolio();
  assert.deepEqual(before, { cash: 99925, holdings: [{ symbol, quantity: 3, avgPrice: 25 }] });
  const positions = connection.db.collection('paper_portfolios_v1');
  const outcomes = connection.db.collection('paper_order_outcomes_v1');
  const persisted = await positions.findOne({ _id: portfolioId });
  assert.equal(await outcomes.countDocuments({ portfolioId }), 4);
  const invalid = [
    [
      'wrong session',
      {
        sessionDate: '2025-11-26',
        closedAt: '2025-11-26T21:00:00Z',
        publishedAt: '2025-11-26T21:05:00Z',
      },
    ],
    ['unpublished at cutoff', { publishedAt: '2025-11-29T16:00:01Z' }],
    [
      'wrong share basis',
      { splitEpoch: 'NXS:synthetic-v2', currentSplitEpoch: 'NXS:synthetic-v2' },
    ],
  ];
  // An ineligible cache entry cannot hide a valid Mongo record.
  assert.equal(
    await redis('SET', cacheKey, JSON.stringify({ ...fixture, ...invalid[2][1] })),
    'OK'
  );
  const read = await request(`${quoteBase}/api/v1/trading/quote/${symbol}`);
  assert.equal(read.status, 200);
  assert.equal((await read.json()).price, fixture.price);
  assert.deepEqual(JSON.parse(await redis('GET', cacheKey)), fixture);
  await checkStats(2, 3);

  // Remove the source only in this disposable fixture. Invalid cache entries cannot
  // substitute for the missing snapshot or mutate the portfolio.
  const verified = await closes.findOneAndDelete({ _id: closeId });
  assert.ok(verified);
  for (const [index, [reason, overrides]] of invalid.entries()) {
    assert.equal(await redis('SET', cacheKey, JSON.stringify({ ...fixture, ...overrides })), 'OK');
    const rejected = await order(5 + index, 'sell', 1);
    assert.equal(quoteStatus, 503);
    assert.equal(rejected.status, 503);
    assert.equal((await rejected.json()).code, 'QUOTE_UNAVAILABLE');
    assert.deepEqual(await portfolio(), before);
    t.diagnostic(`manual Redis ${reason}: 503 QUOTE_UNAVAILABLE; portfolio unchanged`);
  }
  await checkStats(2, 3);
  assert.deepEqual(await positions.findOne({ _id: portfolioId }), persisted);
  assert.equal(await outcomes.countDocuments({ portfolioId }), 4);
  await replay(t);

  await closes.insertOne(verified);
  await compose('stop', 'redis');
  assert.equal((await request(`${quoteBase}/ready`)).status, 200);
  await fillOrder(8, 'sell', 1, 'Mongo while Redis is down');
  await checkStats(2, 4);
  assert.equal(await outcomes.countDocuments({ portfolioId }), 5);
});
