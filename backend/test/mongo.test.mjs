import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import process from 'node:process';
import test from 'node:test';
import { promisify } from 'node:util';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

const exec = promisify(execFile);

test('Disposable MongoDB integration', async (t) => {
  const project = `nexus-test-${randomUUID()}`;
  globalThis.console.log(`Docker Compose project: ${project}`);

  const compose = (...args) =>
    exec('docker', ['compose', '-f', 'compose.mongo.yml', '-p', project, ...args], {
      cwd: import.meta.dirname,
      timeout: 300_000,
    });

  t.after(async () => {
    await compose('down', '--volumes');
  });

  await compose('up', '--detach', '--wait', '--wait-timeout', '60', 'mongo');
  const { stdout } = await compose('port', 'mongo', '27017');
  const binding = stdout.trim();
  assert.match(binding, /^127\.0\.0\.1:[1-9]\d{0,4}$/);

  // Only use the loopback binding from this test's own Compose project.
  const mongoUrl = `mongodb://${binding}`;
  const mongoOptions = {
    directConnection: true,
    serverSelectionTimeoutMS: 5000,
    socketTimeoutMS: 5000,
  };

  await t.test('Mongoose persists and reads a document in disposable MongoDB', async (t) => {
    const connection = mongoose.createConnection(`${mongoUrl}/nexus_smoke`, mongoOptions);
    t.after(() => connection.destroy());

    await connection.asPromise();
    const Smoke = connection.model('Smoke', new mongoose.Schema({ message: String }));
    const saved = await Smoke.create({ message: 'mongo smoke test' });
    const fetched = await Smoke.findById(saved._id).lean().exec();
    assert.equal(fetched?.message, 'mongo smoke test');
  });

  await t.test('MongoDB persists committed writes and discards aborted writes', async (t) => {
    const connection = mongoose.createConnection(`${mongoUrl}/nexus_transactions`, mongoOptions);
    t.after(() => connection.destroy());

    await connection.asPromise();
    const Entry = connection.model('Entry', new mongoose.Schema({ message: String }));
    await Entry.init();
    const session = await connection.startSession();
    try {
      session.startTransaction();
      const [committed] = await Entry.create([{ message: 'committed' }], { session });
      await session.commitTransaction();
      assert.equal((await Entry.findById(committed._id).lean().exec())?.message, 'committed');

      session.startTransaction();
      const [aborted] = await Entry.create([{ message: 'aborted' }], { session });
      assert.ok(await Entry.exists({ _id: aborted._id }).session(session).exec());
      await session.abortTransaction();
      assert.equal(await Entry.findById(aborted._id).lean().exec(), null);
    } finally {
      await session.endSession();
    }
  });

  await t.test('paper order repository commits and replays decisions atomically', async (t) => {
    const { createMongoOrderRepository } = await import(
      '../dist/trading/mongo-order-repository.js'
    );
    const connection = mongoose.createConnection(
      `${mongoUrl}/nexus_order_repository`,
      mongoOptions
    );
    t.after(() => connection.destroy());
    await connection.asPromise();
    const repository = createMongoOrderRepository(connection);
    await repository.initialize();
    await repository.initialize();

    const portfolios = connection.db.collection('paper_portfolios_v1');
    const outcomes = connection.db.collection('paper_order_outcomes_v1');
    const command = {
      portfolioId: 'first-orders',
      orderId: 'order-1',
      intent: { side: 'buy', symbol: 'AAPL', quantity: 1 },
      quote: {
        symbol: 'AAPL',
        priceCents: 6_000_000,
        sessionDate: '2025-01-03',
        closedAt: '2025-01-03T21:00:00Z',
      },
      executedAtMs: Date.parse('2025-01-04T12:00:00Z'),
    };
    const initial = { cashCents: 10_000_000, holdings: [] };
    assert.deepEqual(await repository.getPortfolio(command.portfolioId), initial);
    assert.equal(await portfolios.countDocuments(), 0);
    assert.equal(
      await repository.findOutcome(command.portfolioId, command.orderId, command.intent),
      undefined
    );
    assert.equal(await outcomes.countDocuments(), 0);

    const competingOrders = [command, { ...command, orderId: 'order-2' }];
    const decisions = await Promise.all(competingOrders.map((order) => repository.commit(order)));
    assert.equal(decisions.filter((decision) => decision.ok).length, 1);
    const rejectionIndex = decisions.findIndex((decision) => !decision.ok);
    const rejection = { ok: false, error: 'INSUFFICIENT_CASH' };
    assert.deepEqual(decisions[rejectionIndex], rejection);
    assert.deepEqual(await repository.getPortfolio(command.portfolioId), {
      cashCents: 4_000_000,
      holdings: [{ symbol: 'AAPL', quantity: 1, basisCents: 6_000_000 }],
    });
    assert.equal(await outcomes.countDocuments({ portfolioId: command.portfolioId }), 2);
    await repository.commit({
      ...command,
      orderId: 'sell',
      intent: { ...command.intent, side: 'sell' },
    });
    assert.deepEqual(await repository.getPortfolio(command.portfolioId), initial);
    assert.deepEqual(await repository.commit(competingOrders[rejectionIndex]), rejection);
    assert.deepEqual(await repository.getPortfolio(command.portfolioId), initial);

    // Reuse an order ID in a different portfolio, then simulate losing the original response.
    const replayOrder = { ...command, portfolioId: 'replay' };
    const [original, concurrent] = await Promise.all([
      repository.commit(replayOrder),
      repository.commit(replayOrder),
    ]);
    assert.ok(original.ok);
    assert.deepEqual(concurrent, original);
    assert.deepEqual(original.fill, {
      ...replayOrder.intent,
      priceCents: 6_000_000,
      notionalCents: 6_000_000,
      basisReleasedCents: 0,
      executedAtMs: command.executedAtMs,
      sessionDate: command.quote.sessionDate,
      closedAt: command.quote.closedAt,
    });
    assert.deepEqual(await repository.getPortfolio(replayOrder.portfolioId), original.portfolio);
    assert.equal(await outcomes.countDocuments({ portfolioId: replayOrder.portfolioId }), 1);
    const laterQuote = {
      ...replayOrder.quote,
      priceCents: 2_000_000,
      sessionDate: '2025-01-06',
      closedAt: '2025-01-06T21:00:00Z',
    };
    const laterOrder = {
      ...replayOrder,
      quote: laterQuote,
      executedAtMs: Date.parse('2025-01-07T12:00:00Z'),
    };
    const later = await repository.commit({ ...laterOrder, orderId: 'later' });
    assert.ok(later.ok);
    assert.deepEqual(await repository.commit(laterOrder), original);
    assert.deepEqual(
      await repository.findOutcome(
        replayOrder.portfolioId,
        replayOrder.orderId,
        replayOrder.intent
      ),
      original
    );
    const changed = { ...replayOrder, intent: { ...replayOrder.intent, quantity: 2 } };
    const conflict = { ok: false, error: 'ORDER_ID_CONFLICT' };
    assert.deepEqual(await repository.commit(changed), conflict);
    assert.deepEqual(
      await repository.findOutcome(changed.portfolioId, changed.orderId, changed.intent),
      conflict
    );
    assert.deepEqual(await repository.getPortfolio(replayOrder.portfolioId), later.portfolio);
    assert.equal(await outcomes.countDocuments({ portfolioId: replayOrder.portfolioId }), 2);

    // Make MongoDB reject the outcome insert after the repository writes the portfolio.
    const rollback = { ...command, portfolioId: 'rollback', orderId: 'invalid-document' };
    await connection.db.command({
      collMod: outcomes.collectionName,
      validator: { orderId: { $ne: rollback.orderId } },
    });
    await assert.rejects(() => repository.commit(rollback), { code: 121 });
    assert.equal(await portfolios.findOne({ _id: rollback.portfolioId }), null);
    assert.equal(
      await repository.findOutcome(rollback.portfolioId, rollback.orderId, rollback.intent),
      undefined
    );
  });

  await t.test('authenticated trades preserve the buy baseline with server quotes', async (t) => {
    const jwtSecret = randomUUID();
    process.env.JWT_SECRET = jwtSecret;
    const { default: api } = await import('../dist/routes/paper-trading.js');
    const { default: db } = await import('../dist/trading/mongo-order-repository.js');
    const { default: adapter } = await import('../dist/trading/trade-quote.js');
    const connection = mongoose.createConnection(`${mongoUrl}/nexus_portfolio`, mongoOptions);
    t.after(() => connection.destroy());
    const repository = db.createMongoOrderRepository(connection);
    await repository.initialize();
    const user = new mongoose.Types.ObjectId();
    const portfolioId = user.toHexString();
    const symbol = 'AAPL';
    const positions = connection.db.collection('paper_portfolios_v1');
    const outcomes = connection.db.collection('paper_order_outcomes_v1');
    const legacy = connection.db.collection('portfolios');
    await legacy.insertOne({ user, cash: 123 });
    await positions.insertOne({
      _id: portfolioId,
      cashCents: 100000,
      holdings: [{ symbol, quantity: 3, basisCents: 12000 }],
    });
    const token = jwt.sign({ userId: portfolioId }, jwtSecret, { noTimestamp: true });
    let marketOnline = true;
    let quoteCalls = 0;
    const getQuote = adapter.createTradeQuoteProvider('http://market-data:8000', async () => {
      quoteCalls++;
      if (!marketOnline) return globalThis.Response.json({}, { status: 503 });
      return globalThis.Response.json({
        symbol,
        price: '25.00',
        sessionDate: '2025-11-28',
        closedAt: '2025-11-28T18:00:00Z',
      });
    });

    const app = express();
    app.use(express.json());
    app.use(
      '/api/v1/portfolio',
      api.createPaperTradingRouter({
        store: repository,
        getQuote,
        nowMs: () => Date.parse('2025-11-29T16:00:00Z'),
      })
    );
    const server = app.listen(0, '127.0.0.1');
    t.after(
      () =>
        new Promise((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        })
    );
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}/api/v1/portfolio`;
    const request = (path, body) =>
      globalThis.fetch(`${base}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        signal: globalThis.AbortSignal.timeout(5000),
        ...(body ? { body: JSON.stringify(body) } : {}),
      });

    const buyOrder = { orderId: randomUUID(), symbol, quantity: 2 };
    const response = await request('/buy', buyOrder);
    assert.equal(response.status, 200);
    const buy = await response.json();
    assert.equal(buy.fill.priceCents, 2500);
    assert.equal(buy.portfolio.cash, 950);
    const persisted = await positions.findOne({ _id: portfolioId });
    assert.equal(persisted.cashCents, 95000);
    assert.equal(persisted.holdings[0].quantity, 5);
    const stored = await outcomes.find({ portfolioId }).toArray();
    assert.equal(stored.length, 1);
    assert.deepEqual(stored[0].outcome.fill, buy.fill);

    marketOnline = false;
    assert.deepEqual(await (await request('/buy', buyOrder)).json(), buy);
    assert.equal(quoteCalls, 1);
    const sellOrder = { orderId: randomUUID(), symbol, quantity: 5 };
    const unavailable = await request('/sell', sellOrder);
    assert.equal(unavailable.status, 503);
    assert.equal(await outcomes.countDocuments({ portfolioId }), 1);
    assert.deepEqual(await (await request('')).json(), buy.portfolio);

    marketOnline = true;
    const sold = await request('/sell', sellOrder);
    assert.equal(sold.status, 200);
    assert.deepEqual(await (await request('')).json(), { cash: 1075, holdings: [] });
    assert.equal(await outcomes.countDocuments({ portfolioId }), 2);
    assert.equal((await legacy.findOne({ user })).cash, 123);
  });
});
