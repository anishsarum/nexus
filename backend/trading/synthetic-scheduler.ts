/* eslint no-unused-vars: off, @typescript-eslint/no-unused-vars: error */
import { randomUUID } from 'node:crypto';
import type { Connection } from 'mongoose';
import {
  createNextOpenObservationStore,
  createNextOpenRunner,
  nextOpenMinimumLeadMs,
} from './next-open-runner';
import { createNextOpenStore, type NextOpenOrder, type NextOpenTarget } from './next-open-store';
import type { StrategyDecision } from './replay/contracts';
import fixture from './replay/fixtures/replay-macd-sentiment.json';
import { createReplayDecisionRunner } from './replay/runner';
import { createMacdSentimentStrategy } from './replay/strategy';

export const syntheticSchedulerDb = 'nexus_synthetic_scheduler';
const portfolioId = 'synthetic-scheduler-paper';
const symbol = 'AAPL';
const { fast, slow, signal } = fixture.strategyConfig;
const strategy = createMacdSentimentStrategy({
  fastPeriod: fast,
  slowPeriod: slow,
  signalPeriod: signal,
});
const decide = createReplayDecisionRunner({ ...fixture, symbol }, strategy);
const configKey = JSON.stringify([strategy.version, Object.entries(strategy.config).sort()]);
const opens = fixture.sessions.map((session) => ({
  session,
  target: {
    sessionDate: session.date,
    scheduledOpenAtMs: session.openAtMs,
    expiresAtMs: session.openAtMs + 5_000,
  },
}));
const targetAfter = (after: number) =>
  opens.find(({ target }) => target.scheduledOpenAtMs > after)?.target;
const eligibleTarget = (atMs: number) => targetAfter(atMs + nextOpenMinimumLeadMs);

const read = { readPreference: 'primary', readConcern: { level: 'majority' } } as const;
const write = { writeConcern: { w: 'majority' } } as const;
const terminal = ['filled', 'rejected', 'expired'] as const;

type SyntheticRun = {
  _id: string;
  strategyVersion: string;
  strategyConfig: typeof strategy.config;
  scheduledAtMs: number;
  decidedAtMs: number;
  decision: StrategyDecision;
  order?: { portfolioId: string; orderId: string; target: NextOpenTarget };
  orderOutcome?:
    | NextOpenOrder
    | { status: 'not-submitted'; reason: 'TARGET_UNAVAILABLE'; atMs: number };
};

const skip = (reason: 'PAUSED' | 'MISSED_WINDOW'): StrategyDecision => ({
  kind: 'skip',
  reason,
  evidence: { closeDates: [], newsIds: [] },
});

function sameTarget(offered: NextOpenTarget | undefined, expected: NextOpenTarget) {
  return (
    offered?.sessionDate === expected.sessionDate &&
    offered.scheduledOpenAtMs === expected.scheduledOpenAtMs &&
    offered.expiresAtMs === expected.expiresAtMs
  );
}

/** Explicitly driven fixture scheduler. No timers, HTTP, broker, or live data. */
export async function createSyntheticScheduler(connection: Connection, nowMs: () => number) {
  await connection.asPromise();
  const db = connection.db;
  if (db?.databaseName !== syntheticSchedulerDb) {
    throw new Error(`Synthetic scheduling requires a dedicated ${syntheticSchedulerDb} database`);
  }
  const runs = db.collection<SyntheticRun>('synthetic_scheduler_runs_v1');
  const controls = db.collection<{ _id: string; paused: boolean; updatedAtMs: number }>(
    'synthetic_scheduler_controls_v1'
  );
  const store = createNextOpenStore(connection);
  await store.initialize();
  const runner = createNextOpenRunner({
    store,
    observations: createNextOpenObservationStore(connection),
    nowMs,
    source: {
      targetAfter: async (after) => targetAfter(after),
      opening: async (requestedSymbol, target) => {
        const session = opens.find((row) => sameTarget(row.target, target))?.session;
        const observedAtMs = nowMs();
        // Mongo's observation lookup can span the deadline. Never backdate a new capture.
        if (
          !session ||
          requestedSymbol !== symbol ||
          observedAtMs < session.open.availableAtMs ||
          observedAtMs >= target.expiresAtMs
        )
          return;
        return {
          symbol,
          sessionDate: session.date,
          openedAtMs: session.openAtMs,
          observedAtMs,
          priceCents: session.open.priceCents,
          splitEpoch: 'AAPL:synthetic-scheduler',
        };
      },
    },
  });

  // A scan that started before this dispatch may have missed a newly opened session.
  // Wait for it, then start or join a scan at least as recent as this dispatch.
  let ticking: { startedAtMs: number; done: Promise<void> } | undefined;
  async function tick(atMs: number) {
    while (ticking && ticking.startedAtMs < atMs) await ticking.done;
    if (!ticking) {
      ticking = {
        startedAtMs: nowMs(),
        done: runner.tick().finally(() => {
          ticking = undefined;
        }),
      };
    }
    await ticking.done;
  }

  return {
    async setPaused(paused: boolean): Promise<void> {
      await controls.updateOne(
        { _id: configKey },
        { $set: { paused, updatedAtMs: nowMs() } },
        { ...write, upsert: true }
      );
    },

    async dispatch(scheduledAtMs: number): Promise<SyntheticRun | null> {
      const index = opens.findIndex(({ session }) => session.closeAtMs === scheduledAtMs);
      const next = opens[index + 1];
      if (index < 0 || !next) throw new RangeError('Not a supported synthetic occurrence');
      const atMs = nowMs();
      if (!Number.isSafeInteger(atMs)) throw new RangeError('Invalid scheduler clock');
      if (atMs < scheduledAtMs) return null;

      // Inline settlement also rediscovers submitted orders after a restart, even while paused.
      await tick(atMs);
      const key = { _id: JSON.stringify([configKey, scheduledAtMs]) };
      const { target } = next;
      let run = await runs.findOne(key, read);
      if (!run) {
        const paused = (await controls.findOne({ _id: configKey }, read))?.paused;
        const decidedAtMs = nowMs();
        const decision = paused
          ? skip('PAUSED')
          : !sameTarget(eligibleTarget(decidedAtMs), target)
            ? skip('MISSED_WINDOW')
            : decide(opens[index].session, await store.getPortfolio(portfolioId));
        const plan = {
          strategyVersion: strategy.version,
          strategyConfig: strategy.config,
          scheduledAtMs,
          decidedAtMs,
          decision,
          ...(decision.kind === 'order'
            ? { order: { portfolioId, orderId: randomUUID(), target } }
            : {}),
        };
        // Only the winning plan may submit; never recompute its intent from a changed ledger.
        run = await runs.findOneAndUpdate(
          key,
          { $setOnInsert: plan },
          {
            ...write,
            upsert: true,
            returnDocument: 'after',
          }
        );
        if (!run) throw new Error('Could not persist synthetic run');
      }
      if (!run.order || run.decision.kind !== 'order') return run;

      const orderKey = run.order;
      const intent = run.decision.intent;
      let outcome = await store.getOrder(orderKey.portfolioId, orderKey.orderId);
      const acceptedAtMs = nowMs();
      if (!outcome && sameTarget(eligibleTarget(acceptedAtMs), orderKey.target)) {
        const result = await store.accept({ ...orderKey, intent, acceptedAtMs });
        if (result.kind !== 'order') throw new Error('Synthetic order identity conflict');
        outcome = result.order;
      }
      if (outcome) {
        if (
          outcome.intent.symbol !== intent.symbol ||
          outcome.intent.side !== intent.side ||
          outcome.intent.quantity !== intent.quantity ||
          !sameTarget(outcome.target, orderKey.target)
        ) {
          throw new Error('Synthetic order does not match persisted plan');
        }
        // A delayed pending read cannot overwrite a terminal result from another dispatcher.
        await runs.updateOne(
          { ...key, 'orderOutcome.status': { $nin: terminal } },
          { $set: { orderOutcome: outcome } },
          write
        );
      } else {
        // Provisional: an on-time concurrent admission may still become visible on redispatch.
        await runs.updateOne(
          { ...key, orderOutcome: { $exists: false } },
          {
            $set: {
              orderOutcome: {
                status: 'not-submitted',
                reason: 'TARGET_UNAVAILABLE',
                atMs: acceptedAtMs,
              },
            },
          },
          write
        );
      }
      return runs.findOne(key, read);
    },
  };
}
