/* eslint no-unused-vars: off, @typescript-eslint/no-unused-vars: error */
import { randomUUID } from 'node:crypto';
import { clearInterval, clearTimeout, setInterval, setTimeout } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';
import { URL } from 'node:url';
import { connect, type ChannelModel, type ConfirmChannel, type ConsumeMessage } from 'amqplib';
import {
  InvalidNextOpenJob,
  type NextOpenJob,
  type NextOpenJobDelivery,
} from './next-open-runner.js';
import { NextOpenJobNotHead, type createNextOpenStore } from './next-open-store.js';

export const nextOpenWorkQueue = 'nexus.next-open.settle.v1';
export const nextOpenDeadQueue = 'nexus.next-open.dead.v1';
const confirmTimeoutMs = 5000;
const setupTimeoutMs = 10_000;
const retryDelaysMs = [500, 2000];
const redispatchMs = 120_000;
const maxJobBytes = 4096;
const dispatchKey = (job: NextOpenJob) => `${job.portfolioId}/${job.orderId}`;

type DispatchStore = Pick<
  ReturnType<typeof createNextOpenStore>,
  'isDispatchParked' | 'parkDispatch'
>;

function readJob(body: Buffer): NextOpenJob | undefined {
  if (body.length > maxJobBytes) return;
  try {
    const job = JSON.parse(body.toString('utf8'));
    const token = (value: unknown) => typeof value === 'string' && /^[\w-]{1,128}$/.test(value);
    if (
      job?.version === 1 &&
      job.type === 'settle-next-open' &&
      token(job.portfolioId) &&
      token(job.orderId) &&
      typeof job.symbol === 'string' &&
      /^[A-Z]{1,10}$/.test(job.symbol) &&
      typeof job.target?.sessionDate === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(job.target.sessionDate) &&
      Number.isSafeInteger(job.target.scheduledOpenAtMs) &&
      Number.isSafeInteger(job.target.expiresAtMs) &&
      job.target.scheduledOpenAtMs < job.target.expiresAtMs
    ) {
      const { version, type, portfolioId, orderId, symbol, target } = job;
      const { sessionDate, scheduledOpenAtMs, expiresAtMs } = target;
      return {
        version,
        type,
        portfolioId,
        orderId,
        symbol,
        target: { sessionDate, scheduledOpenAtMs, expiresAtMs },
      };
    }
  } catch {
    // Invalid JSON is a poison message, not a handler retry.
  }
}

function createConfirmedPublisher(channel: ConfirmChannel, invalidate: () => void) {
  const pending = new Map<string, (error?: Error) => void>();
  channel.on('return', (message) =>
    pending.get(message.properties.messageId)?.(new Error('RabbitMQ returned an unroutable job'))
  );
  channel.on('close', () => {
    for (const finish of pending.values()) finish(new Error('RabbitMQ channel closed'));
  });
  return (queue: string, data: unknown) =>
    new Promise<void>((resolve, reject) => {
      const messageId = randomUUID();
      const timer = setTimeout(() => {
        finish(new Error('RabbitMQ publish confirmation timed out'));
        invalidate();
      }, confirmTimeoutMs);
      const finish = (error?: Error) => {
        clearTimeout(timer);
        pending.delete(messageId);
        if (error) reject(error);
        else resolve();
      };
      pending.set(messageId, finish);
      try {
        channel.sendToQueue(
          queue,
          Buffer.from(JSON.stringify(data)),
          { persistent: true, mandatory: true, contentType: 'application/json', messageId },
          (error) => finish(error ?? undefined)
        );
      } catch (error) {
        finish(error instanceof Error ? error : new Error('RabbitMQ publish failed'));
      }
    });
}

type Publish = ReturnType<typeof createConfirmedPublisher>;

/** One dispatcher and one exclusive, manual-ack consumer for the local pilot. */
export function startNextOpenRabbitMQ({
  url,
  store,
  handle,
}: {
  url: string;
  store: DispatchStore;
  handle(job: NextOpenJob): Promise<void>;
}): NextOpenJobDelivery & { close(): Promise<void> } {
  const endpoint = URL.parse(url);
  if (!endpoint || !['amqp:', 'amqps:'].includes(endpoint.protocol)) {
    throw new Error('Invalid next-open RabbitMQ URL');
  }
  if (!endpoint.searchParams.has('heartbeat')) endpoint.searchParams.set('heartbeat', '10');
  const brokerUrl = endpoint.href;
  let current: { connection: ChannelModel; publish: Publish; invalidate(): void } | undefined;
  let connecting: Promise<void> | undefined;
  let cancelSetup: (() => void) | undefined;
  let handling = Promise.resolve();
  let stopped = false;
  let unavailable = false;
  const recentlyConfirmed = new Map<string, number>();

  function reportOutage() {
    if (!unavailable && !stopped)
      console.error('Next-open RabbitMQ unavailable; dispatch will retry.');
    unavailable = true;
  }

  async function processMessage(
    message: ConsumeMessage,
    live: () => boolean,
    publish: Publish,
    ack: () => void,
    discard: () => void
  ) {
    const job = readJob(message.content);
    if (!live()) return;
    if (!job) {
      await publish(nextOpenDeadQueue, { reason: 'invalid-envelope', recordedAtMs: Date.now() });
      if (live()) discard();
      return;
    }
    for (let attempt = 0; live(); attempt++) {
      try {
        if (await store.isDispatchParked(job)) {
          if (live()) discard();
          return;
        }
        if (!live()) return;
        await handle(job);
      } catch (error) {
        if (!live()) return;
        // An out-of-order envelope is expendable; Mongo will dispatch it when it is head.
        if (error instanceof NextOpenJobNotHead) {
          discard();
          return;
        }
        const invalid = error instanceof InvalidNextOpenJob;
        const backoff = retryDelaysMs[attempt];
        if (!invalid && backoff !== undefined) {
          await delay(backoff);
          continue;
        }
        await publish(nextOpenDeadQueue, {
          reason: invalid ? 'order-mismatch' : 'retries-exhausted',
          recordedAtMs: Date.now(),
          job,
        });
        if (!invalid) {
          await store.parkDispatch(job);
          recentlyConfirmed.delete(dispatchKey(job));
          console.error('Next-open RabbitMQ parked a pending order; operator replay required.');
        }
        if (live()) discard();
        return;
      }
      if (live()) ack();
      return;
    }
  }

  async function establish() {
    const socket = new globalThis.AbortController();
    let connection: ChannelModel | undefined;
    let live = true;
    const invalidate = () => {
      if (!live) return;
      live = false;
      if (current?.connection === connection) current = undefined;
      reportOutage();
      // amqplib forwards these options to net.connect / tls.connect. Abort the socket rather
      // than waiting for a close RPC from the same broker that may have stalled.
      socket.abort();
    };
    const setupTimer = setTimeout(invalidate, setupTimeoutMs);
    cancelSetup = invalidate;
    try {
      const socketOptions = { timeout: confirmTimeoutMs, signal: socket.signal };
      connection = await connect(brokerUrl, socketOptions);
      connection.on('error', invalidate).on('close', invalidate);
      if (stopped || !live) return;
      const publisher = await connection.createConfirmChannel();
      publisher.on('error', invalidate).on('close', invalidate);
      const consumer = await connection.createChannel();
      consumer.on('error', invalidate).on('close', invalidate);
      await publisher.assertQueue(nextOpenWorkQueue, {
        durable: true,
        arguments: {
          'x-queue-type': 'classic',
          'x-max-length': 1000,
          'x-max-length-bytes': 4_096_000,
          'x-overflow': 'reject-publish',
        },
      });
      // Diagnostics are bounded; durable parking in Mongo is not cleared when they roll off.
      await publisher.assertQueue(nextOpenDeadQueue, {
        durable: true,
        arguments: { 'x-queue-type': 'classic', 'x-max-length': 1000 },
      });
      const publish = createConfirmedPublisher(publisher, invalidate);
      await consumer.prefetch(1);
      await consumer.consume(
        nextOpenWorkQueue,
        (message) => {
          if (!message) {
            invalidate();
            return;
          }
          // A disconnected handler may still be waiting for a Mongo commit. Do not overlap it
          // with a new consumer session in this process.
          handling = handling
            .then(() =>
              processMessage(
                message,
                () => live && !stopped,
                publish,
                () => consumer.ack(message),
                () => consumer.reject(message, false)
              )
            )
            .catch(invalidate);
        },
        { exclusive: true, noAck: false }
      );
      if (stopped || !live) {
        invalidate();
        return;
      }
      current = { connection, publish, invalidate };
      unavailable = false;
    } catch {
      invalidate();
    } finally {
      clearTimeout(setupTimer);
      cancelSetup = undefined;
    }
  }

  function refresh() {
    if (stopped || current || connecting) return;
    connecting = establish().finally(() => {
      connecting = undefined;
    });
  }
  const reconnect = setInterval(refresh, 2000).unref();
  refresh();

  return {
    asynchronous: true,
    async deliver(job) {
      const now = Date.now();
      for (const [key, until] of recentlyConfirmed) {
        if (until <= now) recentlyConfirmed.delete(key);
      }
      const key = dispatchKey(job);
      if (!current) throw new Error('RabbitMQ delivery unavailable');
      if (recentlyConfirmed.has(key) || (await store.isDispatchParked(job))) return;
      if (!current) throw new Error('RabbitMQ delivery unavailable');
      await current.publish(nextOpenWorkQueue, job);
      recentlyConfirmed.set(key, now + redispatchMs);
    },
    async close() {
      stopped = true;
      clearInterval(reconnect);
      cancelSetup?.();
      current?.invalidate();
      await connecting;
      await handling;
    },
  };
}
