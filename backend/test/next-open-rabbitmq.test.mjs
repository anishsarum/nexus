import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { env } from 'node:process';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import amqp from 'amqplib';
import mongoose from 'mongoose';
import {
  nextOpenDeadQueue,
  nextOpenWorkQueue,
  startNextOpenRabbitMQ,
} from '../dist/trading/next-open-rabbitmq.js';
import {
  createNextOpenObservationStore,
  createNextOpenRunner,
} from '../dist/trading/next-open-runner.js';
import { createNextOpenStore } from '../dist/trading/next-open-store.js';

const exec = promisify(execFile);
const open = Date.parse('2025-01-06T14:30:00Z');
const target = { sessionDate: '2025-01-06', scheduledOpenAtMs: open, expiresAtMs: open + 5000 };
const quote = {
  symbol: 'AAPL',
  sessionDate: target.sessionDate,
  priceCents: 3_000_000,
  openedAtMs: open + 100,
  observedAtMs: open + 150,
  splitEpoch: 'test-basis',
};
const initial = { cashCents: 10_000_000, holdings: [] };
const filled = {
  cashCents: 4_000_000,
  holdings: [{ symbol: 'AAPL', quantity: 2, basisCents: 6_000_000 }],
};

function job(portfolioId, orderId, session = target) {
  return {
    version: 1,
    type: 'settle-next-open',
    portfolioId,
    orderId,
    symbol: 'AAPL',
    target: session,
  };
}

async function until(probe, label, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await probe();
    if (result) return result;
    await delay(100);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${label}`);
}

test('RabbitMQ delivery with disposable RabbitMQ and MongoDB', { timeout: 240_000 }, async (t) => {
  // Docker's automatically assigned host ports can change on restart (including on Windows).
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const brokerPort = String(reservation.address().port);
  await new Promise((resolve) => reservation.close(resolve));
  const compose = (...args) =>
    exec(
      'docker',
      ['compose', '-f', 'compose.mongo.yml', '-f', 'compose.rabbitmq.yml', '-p', project, ...args],
      {
        cwd: import.meta.dirname,
        timeout: 120_000,
        env: { ...env, NEXUS_TEST_RABBIT_PORT: brokerPort },
      }
    );
  const project = `nexus-rabbit-test-${randomUUID()}`;
  async function binding(service, port) {
    const { stdout } = await compose('port', service, port);
    const host = stdout.trim();
    assert.match(host, /^127\.0\.0\.1:[1-9]\d{0,4}$/);
    return host;
  }
  let connection;
  let rabbit;
  let inspect;
  let releaseAck;
  try {
    await compose('up', '-d', '--wait', '--wait-timeout', '75');
    const mongoHost = await binding('mongo', '27017');
    const brokerHost = await binding('rabbitmq', '5672');
    const url = `amqp://nexus-test:nexus-test@${brokerHost}`;
    connection = mongoose.createConnection(`mongodb://${mongoHost}/rabbit_test`, {
      directConnection: true,
      serverSelectionTimeoutMS: 5000,
      socketTimeoutMS: 5000,
    });
    const store = createNextOpenStore(connection);
    await store.initialize();
    const observations = createNextOpenObservationStore(connection);
    const orders = connection.db.collection('paper_next_open_orders_v1');
    let time = open + 200;
    const nextSession = {
      sessionDate: '2025-01-07',
      scheduledOpenAtMs: open + 86_400_000,
      expiresAtMs: target.expiresAtMs + 86_400_000,
    };
    const nextQuote = {
      ...quote,
      sessionDate: nextSession.sessionDate,
      openedAtMs: quote.openedAtMs + 86_400_000,
      observedAtMs: quote.observedAtMs + 86_400_000,
    };
    const runner = createNextOpenRunner({
      nowMs: () => time,
      store,
      observations,
      source: {
        targetAfter: async () => undefined,
        opening: async (_symbol, session) =>
          [quote, nextQuote].find((record) => record.sessionDate === session.sessionDate),
      },
    });
    const accept = (p, id, acceptedAtMs = open - 2, session = target) =>
      store.accept({
        portfolioId: p,
        orderId: id,
        intent: { side: 'buy', quantity: 2, symbol: 'AAPL' },
        acceptedAtMs,
        target: session,
      });
    const terminal = async (p, id, status) =>
      until(async () => {
        const order = await store.getOrder(p, id);
        return order?.status === status && order;
      }, `${p}/${id} ${status}`);
    const seen = new Map();
    const ackGate = new Promise((resolve) => {
      releaseAck = resolve;
    });
    let committedBeforeAck = false;
    let duplicateHandled = false;
    let holdCapacityAck;
    let capacityAckHeld = false;
    const handle = async (message) => {
      const key = `${message.portfolioId}/${message.orderId}`;
      const count = (seen.get(key) ?? 0) + 1;
      seen.set(key, count);
      await runner.handle(message);
      if (key === 'restart/only' && count === 1) {
        committedBeforeAck = true;
        await ackGate;
      }
      if (key === 'restart/only' && count === 2) duplicateHandled = true;
      if (key === 'capacity/held') {
        capacityAckHeld = true;
        await holdCapacityAck;
      }
    };
    const connectInspector = async () => {
      const client = await amqp.connect(url, { timeout: 3000 });
      client.on('error', () => {});
      const channel = await client.createConfirmChannel();
      channel.on('error', () => {});
      inspect = { client, channel };
    };
    const send = async (value) => {
      inspect.channel.sendToQueue(nextOpenWorkQueue, Buffer.from(JSON.stringify(value)), {
        persistent: true,
      });
      await inspect.channel.waitForConfirms();
    };
    const dead = () =>
      until(async () => {
        const message = await inspect.channel.get(nextOpenDeadQueue, { noAck: true });
        return message && JSON.parse(message.content);
      }, 'dead-letter');

    await t.test(
      'broker outage captures the opening; restart before ack redelivers a committed fill',
      async () => {
        await compose('stop', 'rabbitmq');
        const { order } = await accept('restart', 'only');
        assert.equal(order.status, 'pending');
        assert.deepEqual(await store.getPortfolio('restart'), initial);
        rabbit = startNextOpenRabbitMQ({ url, store, handle });
        await runner.tick(rabbit);
        assert.deepEqual(await observations.get('AAPL', target.sessionDate), quote);
        assert.equal((await store.getOrder('restart', 'only')).status, 'pending');
        time = target.expiresAtMs + 1;
        await compose('up', '-d', '--wait', '--wait-timeout', '75', 'rabbitmq');
        assert.equal(await binding('rabbitmq', '5672'), brokerHost);
        await until(async () => {
          await runner.tick(rabbit);
          return committedBeforeAck;
        }, 'confirmed publish and Mongo commit with ack held');
        const before = await terminal('restart', 'only', 'filled');
        assert.equal(before.fill.executedAtMs, quote.openedAtMs);
        assert.deepEqual(await store.getPortfolio('restart'), filled);
        await compose('kill', '-s', 'SIGKILL', 'rabbitmq');
        releaseAck();
        await compose('up', '-d', '--wait', '--wait-timeout', '75', 'rabbitmq');
        assert.equal(await binding('rabbitmq', '5672'), brokerHost);
        // No poll or publisher call here: only RabbitMQ can supply the second delivery.
        await until(() => duplicateHandled, 'broker redelivery');
        assert.deepEqual(await store.getOrder('restart', 'only'), before);
        assert.deepEqual(await store.getPortfolio('restart'), filled);
        await rabbit.close();
        await connectInspector();
        assert.equal((await inspect.channel.checkQueue(nextOpenWorkQueue)).messageCount, 0);
        rabbit = startNextOpenRabbitMQ({ url, store, handle });
      }
    );

    if (!inspect) return;
    await t.test(
      'poison and stale jobs cannot mutate a ledger or let a successor overtake',
      async () => {
        await accept('ordering', 'a');
        await accept('ordering', 'b');
        await send({ ...job('ordering', 'a'), version: 2 });
        assert.equal((await dead()).reason, 'invalid-envelope');
        await send(job('ordering', 'a', { ...target, expiresAtMs: target.expiresAtMs + 1 }));
        assert.equal((await dead()).reason, 'order-mismatch');
        await send(job('ordering', 'b'));
        await until(() => seen.get('ordering/b') === 1, 'out-of-order attempt');
        assert.equal((await store.getOrder('ordering', 'b')).status, 'pending');
        assert.deepEqual(await store.getPortfolio('ordering'), initial);
        await runner.tick(rabbit);
        await terminal('ordering', 'a', 'filled');
        await runner.tick(rabbit);
        assert.equal((await terminal('ordering', 'b', 'rejected')).reason, 'INSUFFICIENT_CASH');
        assert.deepEqual(await store.getPortfolio('ordering'), filled);
      }
    );

    await t.test(
      'Mongo failures retry with backoff, park durably, and can be explicitly replayed',
      async () => {
        await accept('park', 'a');
        await accept('park', 'b', nextSession.scheduledOpenAtMs - 2, nextSession);
        await accept('unrelated', 'a');
        await connection.db.command({
          collMod: 'paper_next_open_orders_v1',
          validator: { $or: [{ portfolioId: { $ne: 'park' } }, { status: 'pending' }] },
        });
        const started = Date.now();
        await runner.tick(rabbit);
        const failure = await dead();
        assert.equal(failure.reason, 'retries-exhausted');
        assert.deepEqual(failure.job, job('park', 'a'));
        assert.equal(seen.get('park/a'), 3);
        assert.ok(failure.recordedAtMs - started >= 2500);
        await until(() => store.isDispatchParked(job('park', 'a')), 'durable parking');
        await terminal('unrelated', 'a', 'filled');
        assert.deepEqual(await store.getPortfolio('park'), initial);
        await rabbit.close();
        rabbit = startNextOpenRabbitMQ({ url, store, handle });
        time = nextQuote.observedAtMs;
        await runner.tick(rabbit);
        assert.deepEqual(await observations.get('AAPL', nextSession.sessionDate), nextQuote);
        assert.equal(seen.has('park/b'), false);
        assert.deepEqual(await store.listDispatchHeads(time), []);
        await connection.db.command({ collMod: 'paper_next_open_orders_v1', validator: {} });
        await runner.tick(); // Removing the broker configuration must not unpark the head.
        assert.equal((await store.getOrder('park', 'a')).status, 'pending');
        assert.equal((await store.getOrder('park', 'b')).status, 'pending');
        assert.deepEqual(await store.getPortfolio('park'), initial);
        time = nextSession.expiresAtMs + 1;
        await orders.updateOne(
          { portfolioId: 'park', orderId: 'a' },
          { $unset: { dispatchParkedAtMs: '' } }
        );
        await until(async () => {
          await runner.tick(rabbit);
          return (await store.getOrder('park', 'a')).status === 'filled';
        }, 'parked order replay after reconnect');
        await runner.tick(rabbit);
        assert.equal((await terminal('park', 'b', 'rejected')).reason, 'INSUFFICIENT_CASH');
        assert.deepEqual(await store.getPortfolio('park'), filled);
      }
    );

    await t.test('a failed park write redelivers without a new publish', async () => {
      await accept('failed-park', 'only');
      await connection.db.command({
        collMod: 'paper_next_open_orders_v1',
        validator: {
          $or: [
            { portfolioId: { $ne: 'failed-park' } },
            { status: 'pending', dispatchParkedAtMs: { $exists: false } },
          ],
        },
      });
      try {
        await runner.tick(rabbit);
        assert.equal((await dead()).reason, 'retries-exhausted');
        // Do not poll: a fourth attempt must be a reconnect/redelivery, not a republish.
        await until(() => seen.get('failed-park/only') >= 4, 'redelivery after failed park');
        assert.equal(await store.isDispatchParked(job('failed-park', 'only')), false);
        assert.deepEqual(await store.getPortfolio('failed-park'), initial);
      } finally {
        await connection.db.command({ collMod: 'paper_next_open_orders_v1', validator: {} });
      }
      await terminal('failed-park', 'only', 'filled');
      assert.deepEqual(await store.getPortfolio('failed-park'), filled);
    });

    await t.test('a broker nack on overflow leaves the Mongo order dispatchable', async () => {
      let release;
      holdCapacityAck = new Promise((resolve) => {
        release = resolve;
      });
      try {
        await accept('capacity', 'held');
        await until(async () => {
          await runner.tick(rabbit);
          return capacityAckHeld;
        }, 'prefetch slot occupied');
        inspect.channel.sendToQueue(nextOpenWorkQueue, Buffer.alloc(4_096_000));
        await inspect.channel.waitForConfirms();
        await accept('overflow', 'recover');
        await assert.rejects(rabbit.deliver(job('overflow', 'recover')), /nack/i);
        assert.equal((await store.getOrder('overflow', 'recover')).status, 'pending');
        assert.deepEqual(await store.getPortfolio('overflow'), initial);
        assert.equal((await inspect.channel.purgeQueue(nextOpenWorkQueue)).messageCount, 1);
      } finally {
        release();
      }
      await runner.tick(rabbit);
      await terminal('overflow', 'recover', 'filled');
      assert.deepEqual(await store.getPortfolio('overflow'), filled);
    });

    await t.test('without a timely observation an order expires without a debit', async () => {
      const later = {
        sessionDate: '2025-01-08',
        scheduledOpenAtMs: open + 2 * 86_400_000,
        expiresAtMs: target.expiresAtMs + 2 * 86_400_000,
      };
      await accept('no-open', 'only', later.scheduledOpenAtMs - 2, later);
      time = later.expiresAtMs - 1;
      await runner.tick(rabbit);
      assert.equal((await store.getOrder('no-open', 'only')).status, 'pending');
      time = later.expiresAtMs;
      await runner.tick(rabbit);
      assert.equal(
        (await terminal('no-open', 'only', 'expired')).reason,
        'OPEN_OBSERVATION_EXPIRED'
      );
      assert.deepEqual(await store.getPortfolio('no-open'), initial);
    });
  } finally {
    releaseAck?.();
    try {
      await Promise.race([
        Promise.allSettled([inspect?.client.close(), rabbit?.close(), connection?.destroy()]),
        delay(5000, undefined, { ref: false }),
      ]);
    } finally {
      await compose('down', '--volumes');
    }
  }
});
