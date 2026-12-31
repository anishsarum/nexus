import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { env } from 'node:process';
import test from 'node:test';
import { promisify } from 'node:util';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { createNextOpenStore } from '../dist/trading/next-open-store.js';
import {
  createNextOpenObservationStore,
  createNextOpenRunner,
} from '../dist/trading/next-open-runner.js';

const exec = promisify(execFile);
const open = Date.parse('2025-01-06T14:30:00Z');
const target = { sessionDate: '2025-01-06', scheduledOpenAtMs: open, expiresAtMs: open + 5000 };
const quote = {
  symbol: 'AAPL',
  sessionDate: target.sessionDate,
  openedAtMs: open + 100,
  observedAtMs: open + 150,
  priceCents: 2500,
  splitEpoch: 'AAPL:initial',
};
const initial = { cashCents: 10_000_000, holdings: [] };

function command(portfolioId, orderId, overrides = {}) {
  return {
    portfolioId,
    orderId,
    intent: { side: 'buy', symbol: 'AAPL', quantity: 2 },
    target,
    acceptedAtMs: open - 1,
    ...overrides,
  };
}

function settlement({ portfolioId, orderId }, observation = quote, nowMs = open + 200) {
  return { portfolioId, orderId, nowMs, observation };
}

test('Next-open store on disposable MongoDB', async (t) => {
  const project = `nexus-next-open-${randomUUID()}`;
  const compose = (...args) =>
    exec('docker', ['compose', '-f', 'compose.mongo.yml', '-p', project, ...args], {
      cwd: import.meta.dirname,
      timeout: 300_000,
    });
  try {
    await compose('up', '--detach', '--wait', '--wait-timeout', '60', 'mongo');
    const { stdout } = await compose('port', 'mongo', '27017');
    const binding = stdout.trim();
    assert.match(binding, /^127\.0\.0\.1:[1-9]\d{0,4}$/);
    const connect = () =>
      mongoose.createConnection(`mongodb://${binding}/nexus_next_open`, {
        directConnection: true,
        serverSelectionTimeoutMS: 5000,
        socketTimeoutMS: 5000,
      });
    const connection = connect();
    try {
      const store = createNextOpenStore(connection);
      await store.initialize();
      await store.initialize();

      await t.test('HTTP acceptance, delayed ingestion, and retryable job delivery', async () => {
        const portfolioId = '000000000000000000000025';
        const secret = randomUUID();
        env.JWT_SECRET = secret;
        const { createNextOpenRouter } = (await import('../dist/routes/next-open.js')).default;
        let time = open - 120_000;
        let fetches = 0;
        const observations = createNextOpenObservationStore(connection);
        const source = {
          targetAfter: async (after) => (after < open ? target : undefined),
          opening: async () => {
            fetches++;
            return time >= quote.observedAtMs ? quote : undefined;
          },
        };
        const makeRunner = () =>
          createNextOpenRunner({ store, observations, source, nowMs: () => time });
        const runner = makeRunner();
        await runner.tick();
        const app = express();
        app.use(express.json());
        app.use(
          '/next-open',
          createNextOpenRouter({
            store,
            enabled: true,
            targetFor: runner.targetFor,
            nowMs: () => time,
          })
        );
        const server = app.listen(0, '127.0.0.1');
        await once(server, 'listening');
        try {
          const url = `http://127.0.0.1:${server.address().port}/next-open`;
          const headers = {
            Authorization: `Bearer ${jwt.sign({ userId: portfolioId }, secret)}`,
            'Content-Type': 'application/json',
          };
          const orderId = randomUUID();
          const body = JSON.stringify({
            orderId,
            side: 'buy',
            symbol: 'AAPL',
            quantity: 2,
            sessionDate: target.sessionDate,
          });
          const wrongTarget = await globalThis.fetch(`${url}/orders`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ ...JSON.parse(body), sessionDate: '2025-01-03' }),
          });
          assert.equal(wrongTarget.status, 409);
          assert.deepEqual(await store.listOrders(portfolioId), []);
          const create = () => globalThis.fetch(`${url}/orders`, { method: 'POST', headers, body });
          const first = await create();
          assert.equal(first.status, 202);
          assert.equal((await first.json()).order.status, 'pending');
          assert.equal(fetches, 0);
          assert.deepEqual(await store.getPortfolio(portfolioId), initial);
          time = open;
          await runner.tick();
          assert.equal((await store.getOrder(portfolioId, orderId)).status, 'pending');
          time = open + 200;
          const jobs = [];
          // Simulate a dispatcher accepting the message but no worker processing it yet.
          await runner.tick({
            deliver: async (job) => {
              jobs.push(job);
            },
          });
          assert.equal(jobs.length, 1);
          assert.equal((await store.getOrder(portfolioId, orderId)).status, 'pending');
          assert.deepEqual(await observations.get('AAPL', target.sessionDate), quote);
          const restarted = makeRunner();
          await Promise.all([restarted.handle(jobs[0]), restarted.handle(jobs[0])]);
          const state = await (await globalThis.fetch(url, { headers })).json();
          assert.equal(state.orders[0].status, 'filled');
          assert.equal(state.orders[0].fill.priceCents, quote.priceCents);
          assert.equal(state.portfolio.cashCents, initial.cashCents - 5000);
          assert.equal(state.portfolio.holdings[0].quantity, 2);
          assert.equal((await create()).status, 200);
          assert.equal(fetches, 2);
        } finally {
          await new Promise((resolve) => server.close(resolve));
        }
      });

      await t.test(
        'pending survives reconnect and order IDs bind intent, not retry targets',
        async () => {
          const input = command('retry', 'order');
          const pending = { kind: 'order', order: { ...input, status: 'pending' } };
          await assert.rejects(store.accept({ ...input, acceptedAtMs: open }), RangeError);
          assert.deepEqual(await Promise.all([store.accept(input), store.accept(input)]), [
            pending,
            pending,
          ]);

          const reconnected = connect();
          try {
            const reopened = createNextOpenStore(reconnected);
            assert.deepEqual(await reopened.listOrders(input.portfolioId), [pending.order]);
            assert.deepEqual(await reopened.getPortfolio(input.portfolioId), initial);
            assert.deepEqual(await reopened.listPending(open - 1), []);
            assert.deepEqual(await reopened.listPending(open), [pending.order]);
            assert.deepEqual(
              await reopened.accept({
                ...input,
                target: { ...target, scheduledOpenAtMs: open + 1000 },
                acceptedAtMs: open,
              }),
              pending
            );
            assert.deepEqual(await reopened.accept({ ...input, acceptedAtMs: open }), pending);
            assert.deepEqual(
              await reopened.accept({ ...input, intent: { ...input.intent, quantity: 3 } }),
              { kind: 'conflict' }
            );
          } finally {
            await reconnected.destroy();
          }
        }
      );

      await t.test('wrong or missing observations leave no decision until expiry', async () => {
        const input = command('guards', 'order');
        const { order } = await store.accept(input);
        assert.equal(await store.settle(settlement({ ...input, orderId: 'unknown' })), undefined);
        assert.deepEqual(
          await store.settle({ ...settlement(input), observation: undefined }),
          order
        );
        for (const invalid of [
          { ...quote, symbol: 'MSFT' },
          { ...quote, sessionDate: '2025-01-07' },
          { ...quote, openedAtMs: open - 1 },
          { ...quote, observedAtMs: quote.openedAtMs - 1 },
          { ...quote, observedAtMs: open + 201 },
          { ...quote, priceCents: 0 },
          { ...quote, priceCents: 12.5 },
          { ...quote, splitEpoch: '' },
          { ...quote, openedAtMs: NaN },
        ]) {
          assert.deepEqual(await store.settle(settlement(input, invalid)), order);
        }
        const expired = await store.settle(
          settlement(input, { ...quote, observedAtMs: target.expiresAtMs }, target.expiresAtMs)
        );
        assert.deepEqual(expired, {
          ...order,
          status: 'expired',
          resolvedAtMs: target.expiresAtMs,
          reason: 'OPEN_OBSERVATION_EXPIRED',
        });
        assert.deepEqual(
          await store.settle(settlement(input, quote, target.expiresAtMs + 1)),
          expired
        );
        assert.deepEqual(await store.getPortfolio(input.portfolioId), initial);
        assert.ok(
          !(await store.listPending(target.expiresAtMs)).some((o) => o.portfolioId === 'guards')
        );
      });

      await t.test('two concurrent redeliveries fill once and never use old holdings', async () => {
        const input = command('isolated', 'order');
        const legacy = connection.db.collection('portfolios');
        const oldAccounts = connection.db.collection('paper_portfolios_v1');
        const oldOutcomes = connection.db.collection('paper_order_outcomes_v1');
        const legacyHolding = { symbol: 'AAPL', quantity: 10, basisCents: 3000 };
        const oldAccount = { _id: input.portfolioId, cashCents: 100, holdings: [legacyHolding] };
        const legacyAccount = { _id: input.portfolioId, cash: 1, holdings: [legacyHolding] };
        const oldOutcome = {
          _id: input.orderId,
          portfolioId: input.portfolioId,
          orderId: input.orderId,
        };
        await oldAccounts.insertOne(oldAccount);
        await legacy.insertOne(legacyAccount);
        await oldOutcomes.insertOne(oldOutcome);
        assert.deepEqual(await store.getPortfolio(input.portfolioId), initial);

        const sell = command(input.portfolioId, 'sell', {
          intent: { ...input.intent, side: 'sell' },
        });
        await store.accept(sell);
        const rejected = await store.settle(settlement(sell));
        assert.equal(rejected.status, 'rejected');
        assert.equal(rejected.reason, 'INSUFFICIENT_HOLDINGS');

        await store.accept(input);
        const delivery = settlement(input);
        const [left, right] = await Promise.all([store.settle(delivery), store.settle(delivery)]);
        assert.deepEqual(left, right);
        assert.equal(left.status, 'filled');
        assert.deepEqual(left.observation, quote);
        assert.equal(left.resolvedAtMs, delivery.nowMs);
        assert.deepEqual(left.fill, {
          ...input.intent,
          executedAtMs: quote.openedAtMs,
          priceCents: quote.priceCents,
          notionalCents: 5000,
          basisReleasedCents: 0,
        });
        assert.deepEqual(await store.accept(input), { kind: 'order', order: left });
        assert.deepEqual(await store.settle(settlement(sell)), rejected);
        assert.deepEqual(await store.getPortfolio(input.portfolioId), {
          cashCents: initial.cashCents - 5000,
          holdings: [{ symbol: 'AAPL', quantity: 2, basisCents: 5000 }],
        });
        assert.deepEqual(await oldAccounts.find({}).toArray(), [oldAccount]);
        assert.deepEqual(await legacy.find({}).toArray(), [legacyAccount]);
        assert.deepEqual(await oldOutcomes.find({}).toArray(), [oldOutcome]);
      });

      await t.test('competing orders cannot overspend a newly created account', async () => {
        const orders = ['first', 'second'].map((id) => command('competing', id));
        await Promise.all(orders.map((input) => store.accept(input)));
        const expensive = { ...quote, priceCents: 3_000_000 };
        // Delivery can be late while the recorded observation is still inside the window.
        const outcomes = await Promise.all(
          orders.map((input) => store.settle(settlement(input, expensive, target.expiresAtMs + 1)))
        );
        assert.deepEqual(outcomes.map((order) => order.status).sort(), ['filled', 'rejected']);
        assert.equal(
          outcomes.find((order) => order.status === 'rejected').reason,
          'INSUFFICIENT_CASH'
        );
        assert.deepEqual(await store.getPortfolio('competing'), {
          cashCents: 4_000_000,
          holdings: [{ symbol: 'AAPL', quantity: 2, basisCents: 6_000_000 }],
        });
      });

      await t.test('known basis mismatch rejects without mutating the account', async () => {
        const input = command('isolated', 'other-basis');
        const before = await store.getPortfolio(input.portfolioId);
        await store.accept(input);
        const changed = { ...quote, splitEpoch: 'AAPL:split' };
        const rejected = await store.settle(settlement(input, changed));
        assert.equal(rejected.status, 'rejected');
        assert.equal(rejected.reason, 'POSITION_BASIS_CHANGED');
        assert.deepEqual(rejected.observation, changed);
        assert.deepEqual(await store.settle(settlement(input)), rejected);
        assert.deepEqual(await store.getPortfolio(input.portfolioId), before);
      });

      await t.test('account write rolls back if the terminal order write fails', async () => {
        const input = command('rollback', 'order');
        const { order } = await store.accept(input);
        await connection.db.command({
          collMod: 'paper_next_open_orders_v1',
          validator: { $or: [{ portfolioId: { $ne: input.portfolioId } }, { status: 'pending' }] },
        });
        try {
          await assert.rejects(store.settle(settlement(input)), { code: 121 });
          assert.deepEqual(await store.getPortfolio(input.portfolioId), initial);
          assert.deepEqual(await store.listOrders(input.portfolioId), [order]);
        } finally {
          await connection.db.command({ collMod: 'paper_next_open_orders_v1', validator: {} });
        }
        assert.equal((await store.settle(settlement(input))).status, 'filled');
      });

      await t.test('due and recent scans are deterministic and capped at 100', async () => {
        const inputs = Array.from({ length: 101 }, (_, i) =>
          command('scans', String(i).padStart(3, '0'), {
            target: { ...target, scheduledOpenAtMs: open - 1000 },
            acceptedAtMs: open - 2000 + i,
          })
        );
        for (const input of inputs) await store.accept(input);
        assert.deepEqual(
          (await store.listOrders('scans')).map((o) => o.orderId),
          inputs
            .slice(1)
            .reverse()
            .map((o) => o.orderId)
        );
        assert.deepEqual(
          (await store.listPending(open)).map((o) => o.orderId),
          inputs.slice(0, 100).map((o) => o.orderId)
        );
        const { portfolioId, orderId } = inputs[0];
        await store.settle({ portfolioId, orderId, nowMs: target.expiresAtMs });
        assert.deepEqual(
          (await store.listPending(target.expiresAtMs)).map((o) => o.orderId),
          inputs.slice(1).map((o) => o.orderId)
        );
      });
    } finally {
      await connection.destroy();
    }
  } finally {
    await compose('down', '--volumes');
  }
});
