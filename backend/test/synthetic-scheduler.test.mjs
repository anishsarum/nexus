import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { execPath } from 'node:process';
import test from 'node:test';
import { promisify } from 'node:util';
import mongoose from 'mongoose';
import {
  createSyntheticScheduler,
  syntheticSchedulerDb,
} from '../dist/trading/synthetic-scheduler.js';

const exec = promisify(execFile);
const warmup = Date.parse('2025-02-03T21:00:00Z');
const pauseSlot = Date.parse('2025-02-04T21:00:00Z');
const missedSlot = Date.parse('2025-02-05T21:00:00Z');
const bullish = Date.parse('2025-02-06T21:00:00Z');
const open = Date.parse('2025-02-07T14:30:00Z');
const initial = { cashCents: 10_000_000, holdings: [] };
const portfolioId = 'synthetic-scheduler-paper';
const runCollection = 'synthetic_scheduler_runs_v1';
const orderCollection = 'paper_next_open_orders_v1';
const observationCollection = 'paper_next_open_observations_v1';
const cutoff = open + 5000;
const options = { directConnection: true, serverSelectionTimeoutMS: 5000, socketTimeoutMS: 5000 };

// Hold one real Mongo operation after it completes, but before the caller sees its result.
// When wrapping a cursor, hold toArray (not aggregate, which hasn't executed yet).
function holdMongoResult(t, db, name, method, cursorMethod) {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let held = false;
  const collection = db.collection.bind(db);
  const hold = async (result) => {
    if (held) return result;
    held = true;
    const value = await result;
    entered.resolve();
    await release.promise;
    return value;
  };
  t.mock.method(db, 'collection', (key, ...args) => {
    const instance = collection(key, ...args);
    if (key === name) {
      const operation = instance[method].bind(instance);
      instance[method] = (...args) => {
        const result = operation(...args);
        if (!cursorMethod) return hold(result);
        const fetch = result[cursorMethod].bind(result);
        result[cursorMethod] = (...args) => hold(fetch(...args));
        return result;
      };
    }
    return instance;
  });
  return { entered: entered.promise, release: release.resolve };
}

test('Synthetic scheduler on disposable MongoDB', async (t) => {
  const project = `nexus-scheduler-${randomUUID()}`;
  const compose = (...args) =>
    exec('docker', ['compose', '-f', 'compose.mongo.yml', '-p', project, ...args], {
      cwd: import.meta.dirname,
      timeout: 300_000,
    });
  t.after(() => compose('down', '--volumes'));
  await compose('up', '--detach', '--wait', '--wait-timeout', '60', 'mongo');
  const { stdout } = await compose('port', 'mongo', '27017');
  const binding = stdout.trim();
  assert.match(binding, /^127\.0\.0\.1:[1-9]\d{0,4}$/);
  const url = `mongodb://${binding}/${syntheticSchedulerDb}`;
  const connect = () => mongoose.createConnection(url, options);
  const inspect = await connect().asPromise();
  try {
    const db = inspect.db;
    const runs = db.collection(runCollection);
    const orders = db.collection(orderCollection);
    const accounts = db.collection('paper_next_open_accounts_v1');
    const observations = db.collection(observationCollection);
    let time = warmup - 1;
    const start = () => createSyntheticScheduler(inspect, () => time);
    const scheduler = await start();
    assert.equal(await scheduler.dispatch(warmup), null);
    assert.equal(await runs.countDocuments(), 0);
    time = warmup;
    const skips = await Promise.all(Array.from({ length: 5 }, () => scheduler.dispatch(warmup)));
    assert.equal(skips[0].decision.reason, 'MACD_WARMUP');
    assert.ok(skips.every((run) => run._id === skips[0]._id));
    assert.equal(await runs.countDocuments(), 1);
    await scheduler.setPaused(true);
    time = pauseSlot;
    const restarted = await start();
    const paused = await restarted.dispatch(pauseSlot);
    assert.equal(paused.decision.reason, 'PAUSED');
    await restarted.setPaused(false);
    assert.deepEqual(await scheduler.dispatch(pauseSlot), paused);
    time = bullish;
    assert.equal((await scheduler.dispatch(missedSlot)).decision.reason, 'MISSED_WINDOW');
    assert.equal(await orders.countDocuments(), 0);

    // Force a failure after durable acceptance but before the run can record the response.
    await db.command({ collMod: runCollection, validator: { orderOutcome: { $exists: false } } });
    const interruptedConnection = await connect().asPromise();
    let prepared;
    try {
      const interrupted = await createSyntheticScheduler(interruptedConnection, () => time);
      const attempts = [interrupted, scheduler, interrupted, restarted].map((worker) =>
        worker.dispatch(bullish)
      );
      for (const result of await Promise.allSettled(attempts)) {
        assert.equal(result.status, 'rejected');
        assert.equal(result.reason.code, 121);
      }
      assert.equal(await runs.countDocuments({ scheduledAtMs: bullish }), 1);
      assert.equal(await orders.countDocuments(), 1);
      assert.equal(await accounts.countDocuments(), 0);
      prepared = await runs.findOne({ scheduledAtMs: bullish });
      assert.equal(prepared.decidedAtMs, bullish);
      assert.equal(prepared.strategyVersion, 'macd-sentiment-v1');
      assert.equal(prepared.strategyConfig.fastPeriod, 2);
      assert.equal(prepared.decision.reason, 'BULLISH_MACD_AND_SENTIMENT');
      assert.deepEqual(prepared.decision.intent, { side: 'buy', symbol: 'AAPL', quantity: 1 });
      assert.deepEqual(prepared.decision.evidence.newsIds, ['early-positive']);
      assert.equal(prepared.orderOutcome, undefined);
      assert.deepEqual(prepared.order.target, {
        sessionDate: '2025-02-07',
        scheduledOpenAtMs: open,
        expiresAtMs: open + 5000,
      });
      assert.equal((await orders.findOne()).orderId, prepared.order.orderId);
    } finally {
      await interruptedConnection.destroy();
    }

    // Execute recovery in a fresh process on the same database. Dispatch is paused for new
    // runs but must keep processing the existing intent. Fail again after ledger settlement.
    await scheduler.setPaused(true);
    const recover = async (clock) => {
      const source = `
        import mongoose from 'mongoose';
        import { createSyntheticScheduler } from '../dist/trading/synthetic-scheduler.js';
        const connection = mongoose.createConnection(${JSON.stringify(url)}, ${JSON.stringify(options)});
        try {
          const scheduler = await createSyntheticScheduler(connection, () => ${clock});
          const run = await scheduler.dispatch(${bullish});
          console.log(JSON.stringify(run));
        } catch (error) {
          if (error.code !== 121) throw error;
          console.log(JSON.stringify({ interrupted: true }));
        } finally {
          await connection.destroy();
        }
      `;
      const { stdout } = await exec(execPath, ['--input-type=module', '-e', source], {
        cwd: import.meta.dirname,
        timeout: 30_000,
      });
      return JSON.parse(stdout);
    };
    assert.deepEqual(await recover(open), { interrupted: true });
    const expectedAccount = {
      _id: portfolioId,
      cashCents: initial.cashCents - 10450,
      holdings: [{ symbol: 'AAPL', quantity: 1, basisCents: 10450 }],
      splitEpochs: { AAPL: 'AAPL:synthetic-scheduler' },
    };
    assert.deepEqual(await accounts.findOne(), expectedAccount);
    assert.equal((await orders.findOne()).status, 'filled');
    assert.equal(await observations.countDocuments(), 1);
    assert.equal((await runs.findOne({ _id: prepared._id })).orderOutcome, undefined);
    await db.command({ collMod: runCollection, validator: {} });
    const filled = await recover(open + 5001);
    assert.equal(filled._id, prepared._id);
    assert.equal(filled.orderOutcome.status, 'filled');
    assert.equal(filled.orderOutcome.orderId, prepared.order.orderId);
    assert.equal(filled.orderOutcome.acceptedAtMs, bullish);
    assert.equal(filled.orderOutcome.fill.executedAtMs, open);
    assert.equal(filled.orderOutcome.resolvedAtMs, open);
    assert.equal(filled.orderOutcome.fill.priceCents, 10450);
    assert.deepEqual(await recover(open + 6000), filled);
    assert.equal(await runs.countDocuments(), 4);
    assert.equal(await orders.countDocuments(), 1);
    assert.equal(await accounts.countDocuments(), 1);
    assert.deepEqual(await accounts.findOne(), expectedAccount);

    async function pendingFixture() {
      await db.dropDatabase();
      time = bullish;
      const worker = await start();
      assert.equal((await worker.dispatch(bullish)).orderOutcome.status, 'pending');
      return worker;
    }

    await t.test(
      'opening dispatch cannot join only a pre-open scan',
      { timeout: 10_000 },
      async (t) => {
        const worker = await pendingFixture();
        const scan = holdMongoResult(t, db, orderCollection, 'aggregate', 'toArray');
        time = open - 1;
        const beforeOpen = worker.dispatch(bullish);
        await scan.entered;
        time = open;
        const atOpen = worker.dispatch(bullish);
        scan.release();
        const [, filled] = await Promise.all([beforeOpen, atOpen]);
        assert.equal(filled.orderOutcome.status, 'filled');
        assert.equal(await observations.countDocuments(), 1);
        assert.deepEqual(await accounts.findOne(), expectedAccount);
      }
    );

    await t.test(
      'a tick for a prior session cannot make the next close miss admission',
      { timeout: 10_000 },
      async (t) => {
        await db.dropDatabase();
        time = missedSlot;
        const worker = await start();
        const scan = holdMongoResult(t, db, orderCollection, 'aggregate', 'toArray');
        const prior = worker.dispatch(missedSlot);
        await scan.entered;
        time = bullish;
        const due = worker.dispatch(bullish);
        scan.release();
        const [, run] = await Promise.all([prior, due]);
        assert.equal(run.decision.reason, 'BULLISH_MACD_AND_SENTIMENT');
        assert.equal(run.orderOutcome.status, 'pending');
        assert.equal(run.orderOutcome.target.scheduledOpenAtMs, open);
        assert.equal(await orders.countDocuments(), 1);
      }
    );

    for (const [method, status] of [
      ['findOne', 'expired'],
      ['updateOne', 'filled'],
    ]) {
      await t.test(
        `crossing cutoff after observation ${method} yields ${status}`,
        { timeout: 10_000 },
        async (t) => {
          const worker = await pendingFixture();
          const io = holdMongoResult(t, db, observationCollection, method);
          time = open + 1;
          const dispatch = worker.dispatch(bullish);
          await io.entered;
          time = cutoff;
          io.release();
          const run = await dispatch;
          assert.equal(run.orderOutcome.status, status);
          assert.equal(run.orderOutcome.resolvedAtMs, cutoff);
          if (status === 'filled') {
            assert.equal((await observations.findOne()).observedAtMs, open + 1);
            assert.deepEqual(await accounts.findOne(), expectedAccount);
          } else {
            assert.equal(run.orderOutcome.reason, 'OPEN_OBSERVATION_EXPIRED');
            assert.equal(await observations.countDocuments(), 0);
            assert.equal(await accounts.countDocuments(), 0);
          }
        }
      );
    }

    for (const [clock, status] of [
      [open - 60_001, 'pending'],
      [cutoff, 'not-submitted'],
    ]) {
      await t.test(`restart after saved plan and before admission yields ${status}`, async () => {
        await db.dropDatabase();
        time = bullish;
        const worker = await start();
        await db.command({ collMod: orderCollection, validator: { orderId: { $exists: false } } });
        await assert.rejects(worker.dispatch(bullish), { code: 121 });
        const plan = await runs.findOne({ scheduledAtMs: bullish });
        assert.equal(plan.decision.kind, 'order');
        assert.equal(plan.orderOutcome, undefined);
        assert.equal(await orders.countDocuments(), 0);
        await worker.setPaused(true);
        await db.command({ collMod: orderCollection, validator: {} });
        const run = await recover(clock);
        assert.equal(run._id, plan._id);
        assert.deepEqual(run.order, plan.order);
        assert.deepEqual(run.decision, plan.decision);
        assert.equal(run.orderOutcome.status, status);
        if (status === 'pending') {
          assert.equal(run.orderOutcome.orderId, plan.order.orderId);
          assert.deepEqual(run.orderOutcome.intent, plan.decision.intent);
          assert.equal(run.orderOutcome.acceptedAtMs, clock);
          assert.equal(await orders.countDocuments(), 1);
        } else {
          assert.equal(run.orderOutcome.reason, 'TARGET_UNAVAILABLE');
          assert.equal(await orders.countDocuments(), 0);
        }
        assert.equal(await accounts.countDocuments(), 0);
        assert.equal(await runs.countDocuments(), 1);
      });
    }

    await t.test('settlement rejects insufficient cash with no debit', async () => {
      // Reset only this test's disposable database for an independent trace.
      await db.dropDatabase();
      time = bullish;
      const poor = await start();
      const funded = { _id: portfolioId, cashCents: 100, holdings: [], splitEpochs: {} };
      await accounts.insertOne(funded);
      assert.equal((await poor.dispatch(bullish)).orderOutcome.status, 'pending');
      time = open;
      const rejected = await poor.dispatch(bullish);
      assert.equal(rejected.orderOutcome.status, 'rejected');
      assert.equal(rejected.orderOutcome.reason, 'INSUFFICIENT_CASH');
      assert.deepEqual(await poor.dispatch(bullish), rejected);
      assert.deepEqual(await accounts.findOne(), funded);
      assert.equal(await orders.countDocuments(), 1);
    });
  } finally {
    await inspect.destroy();
  }
});
