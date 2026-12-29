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
        splitEpoch: 'AAPL:initial',
        asOfMs: Date.parse('2025-01-04T12:00:00Z'),
      },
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
      executedAtMs: command.quote.asOfMs,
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
      asOfMs: Date.parse('2025-01-07T12:00:00Z'),
    };
    const laterOrder = {
      ...replayOrder,
      quote: laterQuote,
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

  await t.test('open positions enforce their persisted share basis', async (t) => {
    const { createMongoOrderRepository } = await import(
      '../dist/trading/mongo-order-repository.js'
    );
    const connection = mongoose.createConnection(`${mongoUrl}/nexus_position_basis`, mongoOptions);
    t.after(() => connection.destroy());
    const repository = createMongoOrderRepository(connection);
    await repository.initialize();
    const portfolios = connection.db.collection('paper_portfolios_v1');
    const outcomes = connection.db.collection('paper_order_outcomes_v1');
    const symbol = 'AAPL';
    const initialOrder = {
      orderId: 'open',
      intent: { side: 'buy', symbol, quantity: 3 },
      quote: {
        symbol,
        priceCents: 2500,
        sessionDate: '2025-01-03',
        closedAt: '2025-01-03T21:00:00Z',
        splitEpoch: 'AAPL:initial',
        asOfMs: Date.parse('2025-01-04T12:00:00Z'),
      },
    };
    const rejection = { ok: false, error: 'POSITION_BASIS_CHANGED' };

    for (const [portfolioId, priceCents] of [
      ['split', 1250],
      ['reverse-split', 25000],
      ['legacy', 2500],
    ]) {
      const open = { ...initialOrder, portfolioId };
      let original;
      if (portfolioId === 'legacy') {
        await portfolios.insertOne({
          _id: portfolioId,
          cashCents: 100000,
          holdings: [{ symbol, quantity: 3, basisCents: 7500 }],
        });
      } else {
        original = await repository.commit(open);
        assert.ok(original.ok);
        assert.deepEqual((await portfolios.findOne({ _id: portfolioId })).splitEpochs, {
          [symbol]: open.quote.splitEpoch,
        });
      }
      const before = await portfolios.findOne({ _id: portfolioId });
      const priorOutcomes = await outcomes.find({ portfolioId }).toArray();
      // Months later the valid close is recent, but the split and the position are not.
      const delayed = {
        ...open,
        quote: {
          ...open.quote,
          priceCents,
          sessionDate: '2025-11-28',
          closedAt: '2025-11-28T18:00:00Z',
          splitEpoch: `AAPL:${portfolioId}`,
          asOfMs: Date.parse('2025-11-29T16:00:00Z'),
        },
      };
      const expected = [...priorOutcomes];
      for (const side of ['buy', 'sell']) {
        const orderId = `blocked-${side}`;
        const intent = { side, symbol, quantity: 1 };
        const command = { ...delayed, orderId, intent };
        assert.deepEqual(await repository.commit(command), rejection);
        assert.deepEqual(await repository.commit({ ...open, orderId, intent }), rejection);
        const recorded = await outcomes.findOne({ portfolioId, orderId });
        assert.deepEqual(recorded.outcome, rejection);
        assert.deepEqual(recorded.intent, intent);
        expected.push(recorded);
      }
      if (original) assert.deepEqual(await repository.commit(delayed), original);
      assert.deepEqual(await portfolios.findOne({ _id: portfolioId }), before);
      assert.deepEqual(await outcomes.find({ portfolioId }).sort({ _id: 1 }).toArray(), expected);
    }

    const portfolioId = 'reopened';
    const open = { ...initialOrder, portfolioId };
    assert.ok((await repository.commit(open)).ok);
    const partial = {
      ...open,
      orderId: 'partial',
      intent: { side: 'sell', symbol, quantity: 1 },
    };
    assert.ok((await repository.commit(partial)).ok);
    assert.deepEqual((await portfolios.findOne({ _id: portfolioId })).splitEpochs, {
      [symbol]: open.quote.splitEpoch,
    });
    const close = { ...partial, orderId: 'close', intent: { ...partial.intent, quantity: 2 } };
    const closed = await repository.commit(close);
    assert.ok(closed.ok);
    assert.deepEqual(closed.portfolio.holdings, []);
    assert.deepEqual((await portfolios.findOne({ _id: portfolioId })).splitEpochs, {});

    const reopen = {
      ...open,
      orderId: 'reopen',
      quote: {
        ...open.quote,
        priceCents: 1250,
        sessionDate: '2025-01-06',
        closedAt: '2025-01-06T21:00:00Z',
        splitEpoch: 'AAPL:next',
        asOfMs: Date.parse('2025-01-07T12:00:00Z'),
      },
    };
    const reopened = await repository.commit(reopen);
    assert.ok(reopened.ok);
    assert.deepEqual(reopened.portfolio.holdings, [{ symbol, quantity: 3, basisCents: 3750 }]);
    assert.deepEqual((await portfolios.findOne({ _id: portfolioId })).splitEpochs, {
      [symbol]: reopen.quote.splitEpoch,
    });
    assert.deepEqual(await repository.commit({ ...close, quote: reopen.quote }), closed);
    assert.deepEqual(await repository.getPortfolio(portfolioId), reopened.portfolio);

    const delayedId = 'queued-before-split';
    const preSplit = { ...initialOrder, portfolioId: delayedId, orderId: 'queued-buy' };
    const gate = Promise.withResolvers();
    const queued = gate.promise.then(() => repository.commit(preSplit));
    const postSplit = { ...reopen, portfolioId: delayedId };
    const invalid = { ok: false, error: 'INVALID_INPUT' };
    for (const quote of [
      { ...postSplit.quote, asOfMs: undefined },
      { ...postSplit.quote, asOfMs: Date.parse(postSplit.quote.closedAt) - 1 },
      { ...postSplit.quote, splitEpoch: '' },
    ]) {
      assert.deepEqual(
        await repository.commit({ ...postSplit, orderId: randomUUID(), quote }),
        invalid
      );
    }
    assert.equal(await portfolios.findOne({ _id: delayedId }), null);
    const bought = await repository.commit(postSplit);
    assert.ok(bought.ok);
    const liquidation = {
      ...postSplit,
      orderId: 'liquidate',
      intent: { ...postSplit.intent, side: 'sell' },
      quote: { ...postSplit.quote, asOfMs: postSplit.quote.asOfMs + 1000 },
    };
    const liquidated = await repository.commit(liquidation);
    assert.ok(liquidated.ok);
    assert.deepEqual(liquidated.portfolio.holdings, []);
    const flat = await portfolios.findOne({ _id: delayedId });
    assert.deepEqual(flat.executionWatermarks, {
      [symbol]: { asOfMs: liquidation.quote.asOfMs, splitEpoch: liquidation.quote.splitEpoch },
    });

    const stale = { ok: false, error: 'STALE_EXECUTION_QUOTE' };
    gate.resolve();
    assert.deepEqual(await queued, stale);
    assert.deepEqual(
      await repository.commit({
        ...preSplit,
        orderId: 'equal-cutoff',
        quote: { ...preSplit.quote, asOfMs: liquidation.quote.asOfMs },
      }),
      stale
    );
    const freshQuote = { ...postSplit.quote, asOfMs: liquidation.quote.asOfMs + 1000 };
    assert.deepEqual(await repository.commit({ ...preSplit, quote: freshQuote }), stale);
    assert.deepEqual(await portfolios.findOne({ _id: delayedId }), flat);
    assert.deepEqual(
      (await outcomes.findOne({ portfolioId: delayedId, orderId: preSplit.orderId })).outcome,
      stale
    );
    const fresh = await repository.commit({ ...preSplit, orderId: 'fresh-buy', quote: freshQuote });
    assert.ok(fresh.ok);
    assert.deepEqual(await repository.commit({ ...preSplit, quote: freshQuote }), stale);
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
      splitEpochs: { [symbol]: 'AAPL:initial' },
    });
    const token = jwt.sign({ userId: portfolioId }, jwtSecret, { noTimestamp: true });
    let marketOnline = true;
    let splitEpoch = 'AAPL:initial';
    const initialAsOf = '2025-11-29T15:59:59.500Z';
    let asOf = initialAsOf;
    let quoteCalls = 0;
    const getQuote = adapter.createTradeQuoteProvider('http://market-data:8000', async () => {
      quoteCalls++;
      if (!marketOnline) return globalThis.Response.json({}, { status: 503 });
      return globalThis.Response.json({
        symbol,
        price: '25.00',
        sessionDate: '2025-11-28',
        closedAt: '2025-11-28T18:00:00Z',
        splitEpoch,
        asOf,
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
    assert.equal(buy.fill.executedAtMs, Date.parse(initialAsOf));
    assert.deepEqual(buy.portfolio, {
      cash: 950,
      holdings: [{ symbol, quantity: 5, avgPrice: 34 }],
    });
    assert.equal(Object.hasOwn(buy.fill, 'splitEpoch'), false);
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
    splitEpoch = undefined;
    assert.equal((await request('/sell', sellOrder)).status, 503);
    assert.equal(await outcomes.countDocuments({ portfolioId }), 1);
    assert.deepEqual(await positions.findOne({ _id: portfolioId }), persisted);

    splitEpoch = 'AAPL:initial';
    for (const invalidAsOf of [undefined, 'not-a-timestamp']) {
      asOf = invalidAsOf;
      const invalidQuote = await request('/sell', sellOrder);
      assert.equal(invalidQuote.status, 503);
      assert.equal((await invalidQuote.json()).code, 'QUOTE_UNAVAILABLE');
    }
    assert.equal(await outcomes.countDocuments({ portfolioId }), 1);
    assert.deepEqual(await positions.findOne({ _id: portfolioId }), persisted);

    splitEpoch = 'AAPL:after-split';
    asOf = initialAsOf;
    const stale = await request('/sell', { ...sellOrder, orderId: randomUUID() });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, 'STALE_EXECUTION_QUOTE');

    asOf = '2025-11-29T16:00:00.000Z';
    const changedOrder = { ...sellOrder, orderId: randomUUID() };
    const changed = await request('/sell', changedOrder);
    assert.equal(changed.status, 409);
    const rejection = await changed.json();
    assert.equal(rejection.code, 'POSITION_BASIS_CHANGED');
    assert.deepEqual(await positions.findOne({ _id: portfolioId }), persisted);
    assert.equal(await outcomes.countDocuments({ portfolioId }), 3);

    marketOnline = false;
    const callsBeforeReplay = quoteCalls;
    const retry = await request('/sell', changedOrder);
    assert.equal(retry.status, 409);
    assert.deepEqual(await retry.json(), rejection);
    assert.equal(quoteCalls, callsBeforeReplay);

    marketOnline = true;
    splitEpoch = 'AAPL:initial';
    const sold = await request('/sell', sellOrder);
    assert.equal(sold.status, 200);
    assert.deepEqual(await (await request('')).json(), { cash: 1075, holdings: [] });
    assert.equal(await outcomes.countDocuments({ portfolioId }), 4);
    assert.equal((await legacy.findOne({ user })).cash, 123);
  });
});
