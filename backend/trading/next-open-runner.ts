/* eslint no-unused-vars: off, @typescript-eslint/no-unused-vars: error */
import type { Connection } from 'mongoose';
import type { NextOpenObservation, NextOpenTarget, createNextOpenStore } from './next-open-store';

type Store = Pick<
  ReturnType<typeof createNextOpenStore>,
  'listPending' | 'listDispatchHeads' | 'listOpenObservationKeys' | 'getOrder' | 'settle'
>;
type Source = {
  targetAfter(acceptedAtMs: number): Promise<NextOpenTarget | undefined>;
  opening(symbol: string, target: NextOpenTarget): Promise<NextOpenObservation | undefined>;
};

export type NextOpenJob = {
  version: 1;
  type: 'settle-next-open';
  portfolioId: string;
  orderId: string;
  symbol: string;
  target: NextOpenTarget;
};

export interface NextOpenJobDelivery {
  /** A confirmed publish is not a terminal order result. */
  readonly asynchronous?: boolean;
  deliver(job: NextOpenJob): Promise<void>;
}

export class InvalidNextOpenJob extends Error {}

export const nextOpenMinimumLeadMs = 60_000;

const observationId = (symbol: string, date: string) => `${symbol}:${date}`;

export function createNextOpenObservationStore(connection: Connection) {
  async function collection() {
    await connection.asPromise();
    const db = connection.db;
    if (!db) throw new Error('Mongo connection has no database');
    return db.collection<NextOpenObservation & { _id: string }>('paper_next_open_observations_v1');
  }

  return {
    async get(symbol: string, date: string): Promise<NextOpenObservation | undefined> {
      const records = await collection();
      const row = await records.findOne(
        { _id: observationId(symbol, date) },
        {
          readConcern: { level: 'majority' },
        }
      );
      if (!row) return undefined;
      const { _id, ...observation } = row;
      void _id;
      return observation;
    },
    async remember(observation: NextOpenObservation): Promise<void> {
      const { symbol, sessionDate } = observation;
      // The first durable observation wins. Later polls never rewrite a fill's benchmark.
      const records = await collection();
      await records.updateOne(
        { _id: observationId(symbol, sessionDate) },
        { $setOnInsert: observation },
        { upsert: true, writeConcern: { w: 'majority' } }
      );
    },
  };
}

type Observations = ReturnType<typeof createNextOpenObservationStore>;

export function createNextOpenRunner({
  store,
  observations,
  source,
  nowMs = Date.now,
}: {
  store: Store;
  observations: Observations;
  source: Source;
  nowMs?: () => number;
}) {
  let nextTarget: NextOpenTarget | undefined;
  let running = false;
  const reportFailure = () => console.error('Next-open poll failed; pending jobs will be retried.');

  async function handle(job: NextOpenJob): Promise<void> {
    const { portfolioId, orderId, target } = job;
    const order = await store.getOrder(portfolioId, orderId);
    if (
      !order ||
      order.intent.symbol !== job.symbol ||
      order.target.sessionDate !== target.sessionDate ||
      order.target.scheduledOpenAtMs !== target.scheduledOpenAtMs ||
      order.target.expiresAtMs !== target.expiresAtMs
    ) {
      throw new InvalidNextOpenJob('Job does not match a durable order');
    }
    if (order.status !== 'pending') return;
    const observation = await observations.get(order.intent.symbol, order.target.sessionDate);
    const result = await store.settle({
      portfolioId,
      orderId,
      nowMs: nowMs(),
      observation,
      requireHead: true,
    });
    if (result?.status === 'pending') throw new Error('Next-open order not ready for settlement.');
  }

  const inline: NextOpenJobDelivery = { deliver: handle };

  async function captureOpenings() {
    // A blocked account head must not prevent capturing a successor's benchmark.
    for (const { symbol, target } of await store.listOpenObservationKeys(nowMs())) {
      try {
        if (nowMs() >= target.expiresAtMs || (await observations.get(symbol, target.sessionDate))) {
          continue;
        }
        const candidate = await source.opening(symbol, target);
        if (candidate) await observations.remember(candidate);
      } catch {
        reportFailure();
      }
    }
  }

  async function dispatchDueOrders(delivery: NextOpenJobDelivery) {
    const orders = await (delivery.asynchronous
      ? store.listDispatchHeads(nowMs())
      : store.listPending(nowMs()));
    const ready = new Map<string, boolean>();
    const blockedAccounts = new Set<string>();
    for (const order of orders) {
      const {
        intent: { symbol },
        target,
        orderId,
        portfolioId,
      } = order;
      if (blockedAccounts.has(portfolioId)) continue;
      const key = observationId(symbol, target.sessionDate);
      try {
        if (nowMs() < target.expiresAtMs) {
          if (!ready.has(key))
            ready.set(key, Boolean(await observations.get(symbol, target.sessionDate)));
          if (!ready.get(key)) {
            blockedAccounts.add(portfolioId);
            continue;
          }
        }
        await delivery.deliver({
          version: 1,
          type: 'settle-next-open',
          portfolioId,
          orderId,
          symbol,
          target,
        });
      } catch {
        blockedAccounts.add(portfolioId);
        reportFailure();
      }
    }
  }

  return {
    // Only the background poller talks to Alpaca. HTTP submissions read this schedule snapshot.
    targetFor(acceptedAtMs: number): NextOpenTarget | undefined {
      return nextTarget && acceptedAtMs + nextOpenMinimumLeadMs < nextTarget.scheduledOpenAtMs
        ? nextTarget
        : undefined;
    },
    handle,
    async tick(delivery: NextOpenJobDelivery = inline): Promise<void> {
      if (running) return;
      running = true;
      try {
        const now = nowMs();
        if (!nextTarget || now + nextOpenMinimumLeadMs >= nextTarget.scheduledOpenAtMs) {
          try {
            nextTarget = await source.targetAfter(now + nextOpenMinimumLeadMs);
          } catch {
            reportFailure();
          }
        }
        await captureOpenings();
        await dispatchDueOrders(delivery);
      } finally {
        running = false;
      }
    },
  };
}
