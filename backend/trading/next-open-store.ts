import { mongo, type Connection } from 'mongoose';
import {
  executeOrder,
  type OrderError,
  type OrderFill,
  type OrderIntent,
  type PortfolioSnapshot,
} from './order.js';

export interface NextOpenTarget {
  readonly sessionDate: string;
  readonly scheduledOpenAtMs: number;
  readonly expiresAtMs: number;
}

export interface NextOpenObservation {
  readonly symbol: string;
  readonly sessionDate: string;
  readonly openedAtMs: number;
  readonly observedAtMs: number;
  readonly priceCents: number;
  readonly splitEpoch: string;
}

interface AcceptCommand {
  portfolioId: string;
  orderId: string;
  intent: OrderIntent;
  target: NextOpenTarget;
  acceptedAtMs: number;
}

interface SettleCommand {
  portfolioId: string;
  orderId: string;
  nowMs: number;
  observation?: NextOpenObservation;
  requireHead?: boolean;
}

export class NextOpenJobNotHead extends Error {}

export interface NextOpenOrder extends AcceptCommand {
  readonly status: 'pending' | 'filled' | 'rejected' | 'expired';
  readonly fill?: OrderFill;
  readonly observation?: NextOpenObservation;
  readonly resolvedAtMs?: number;
  readonly reason?: OrderError | 'POSITION_BASIS_CHANGED' | 'OPEN_OBSERVATION_EXPIRED';
}

type AcceptResult = { kind: 'conflict' } | { kind: 'order'; order: NextOpenOrder };
type AccountDocument = PortfolioSnapshot & { _id: string; splitEpochs: Record<string, string> };

const initialCashCents = 10_000_000;
const batchSize = 100;
const maxTransactionAttempts = 4;
const committedRead = { readPreference: 'primary', readConcern: { level: 'majority' } } as const;
const majorityWrite = { w: 'majority' } as const;
const projection = { _id: 0, dispatchParkedAtMs: 0 };

function hasMongoCode(error: unknown, code: number): boolean {
  return error instanceof mongo.MongoServerError && error.code === code;
}

function snapshot(account: AccountDocument | null): PortfolioSnapshot {
  return account
    ? { cashCents: account.cashCents, holdings: account.holdings }
    : { cashCents: initialCashCents, holdings: [] };
}

function isNonemptyToken(value: string): boolean {
  return typeof value === 'string' && value.length > 0 && value === value.trim();
}

function validAcceptance(intent: OrderIntent, target: NextOpenTarget, acceptedAtMs: number) {
  const { sessionDate, scheduledOpenAtMs, expiresAtMs } = target;
  const date = new Date(`${sessionDate}T00:00:00.000Z`);
  return (
    (intent.side === 'buy' || intent.side === 'sell') &&
    isNonemptyToken(intent.symbol) &&
    Number.isSafeInteger(intent.quantity) &&
    intent.quantity > 0 &&
    typeof sessionDate === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(sessionDate) &&
    Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 10) === sessionDate &&
    Number.isSafeInteger(acceptedAtMs) &&
    Number.isSafeInteger(scheduledOpenAtMs) &&
    Number.isSafeInteger(expiresAtMs) &&
    acceptedAtMs < scheduledOpenAtMs &&
    scheduledOpenAtMs < expiresAtMs
  );
}

function validObservation(
  order: NextOpenOrder,
  observation: NextOpenObservation | undefined,
  nowMs: number
): observation is NextOpenObservation {
  return (
    observation?.symbol === order.intent.symbol &&
    observation.sessionDate === order.target.sessionDate &&
    isNonemptyToken(observation.splitEpoch) &&
    Number.isSafeInteger(observation.priceCents) &&
    observation.priceCents > 0 &&
    Number.isSafeInteger(observation.openedAtMs) &&
    Number.isSafeInteger(observation.observedAtMs) &&
    order.target.scheduledOpenAtMs <= observation.openedAtMs &&
    observation.openedAtMs <= observation.observedAtMs &&
    observation.observedAtMs < order.target.expiresAtMs &&
    observation.observedAtMs <= nowMs
  );
}

export function createNextOpenStore(connection: Connection) {
  async function collections() {
    await connection.asPromise();
    const db = connection.db;
    if (!db) throw new Error('Mongo connection has no database');
    return {
      db,
      accounts: db.collection<AccountDocument>('paper_next_open_accounts_v1'),
      orders: db.collection<NextOpenOrder & { dispatchParkedAtMs?: number }>(
        'paper_next_open_orders_v1'
      ),
    };
  }

  return {
    async initialize(): Promise<void> {
      const { db, accounts, orders } = await collections();
      for (const collection of [accounts, orders]) {
        try {
          await db.createCollection(collection.collectionName);
        } catch (error) {
          if (!hasMongoCode(error, 48)) throw error;
        }
      }
      await orders.createIndex({ portfolioId: 1, orderId: 1 }, { unique: true });
      await orders.createIndex({ portfolioId: 1, acceptedAtMs: -1, orderId: 1 });
      await orders.createIndex({
        portfolioId: 1,
        status: 1,
        'target.scheduledOpenAtMs': 1,
        acceptedAtMs: 1,
        orderId: 1,
      });
      await orders.createIndex({
        status: 1,
        'target.scheduledOpenAtMs': 1,
        acceptedAtMs: 1,
        portfolioId: 1,
        orderId: 1,
      });
    },

    /** New orders with an invalid intent or acceptance window throw RangeError. */
    async accept(command: AcceptCommand): Promise<AcceptResult> {
      const { portfolioId, orderId, acceptedAtMs } = command;
      const { side, symbol, quantity } = command.intent;
      const { sessionDate, scheduledOpenAtMs, expiresAtMs } = command.target;
      const intent = { side, symbol, quantity };
      const target = { sessionDate, scheduledOpenAtMs, expiresAtMs };
      const key = { portfolioId, orderId };
      const { orders } = await collections();
      const order = validAcceptance(intent, target, acceptedAtMs)
        ? await orders.findOneAndUpdate(
            key,
            { $setOnInsert: { intent, target, acceptedAtMs, status: 'pending' } },
            { upsert: true, returnDocument: 'after', writeConcern: majorityWrite, projection }
          )
        : await orders.findOne(key, { ...committedRead, projection });
      if (!order) throw new RangeError('Invalid next-open acceptance');
      return order.intent.side === side &&
        order.intent.symbol === symbol &&
        order.intent.quantity === quantity
        ? { kind: 'order', order }
        : { kind: 'conflict' };
    },

    async isDispatchParked({
      portfolioId,
      orderId,
    }: Pick<AcceptCommand, 'portfolioId' | 'orderId'>) {
      const { orders } = await collections();
      return Boolean(
        await orders.findOne(
          { portfolioId, orderId, status: 'pending', dispatchParkedAtMs: { $exists: true } },
          committedRead
        )
      );
    },

    async parkDispatch({ portfolioId, orderId }: Pick<AcceptCommand, 'portfolioId' | 'orderId'>) {
      const { orders } = await collections();
      await orders.updateOne(
        { portfolioId, orderId, status: 'pending' },
        { $set: { dispatchParkedAtMs: Date.now() } },
        { writeConcern: majorityWrite }
      );
    },

    async getPortfolio(portfolioId: string): Promise<PortfolioSnapshot> {
      const { accounts } = await collections();
      return snapshot(await accounts.findOne({ _id: portfolioId }, committedRead));
    },

    async getOrder(portfolioId: string, orderId: string): Promise<NextOpenOrder | null> {
      const { orders } = await collections();
      return orders.findOne({ portfolioId, orderId }, { ...committedRead, projection });
    },

    async listOrders(portfolioId: string): Promise<NextOpenOrder[]> {
      const { orders } = await collections();
      return orders
        .find({ portfolioId }, { ...committedRead, projection })
        .sort({ acceptedAtMs: -1, orderId: 1 })
        .limit(batchSize)
        .toArray();
    },

    // Deterministic head of the due queue, including orders ready for expiry. This is not a
    // cursor: unresolved head entries can defer later orders until they settle or expire.
    async listPending(nowMs: number): Promise<NextOpenOrder[]> {
      if (!Number.isSafeInteger(nowMs)) throw new RangeError('Invalid next-open scan time');
      const { orders } = await collections();
      return orders
        .find(
          { status: 'pending', 'target.scheduledOpenAtMs': { $lte: nowMs } },
          { ...committedRead, projection }
        )
        .sort({ 'target.scheduledOpenAtMs': 1, acceptedAtMs: 1, portfolioId: 1, orderId: 1 })
        .limit(batchSize)
        .toArray();
    },

    async listOpenObservationKeys(nowMs: number) {
      if (!Number.isSafeInteger(nowMs)) throw new RangeError('Invalid next-open scan time');
      const { orders } = await collections();
      return orders
        .aggregate<{ _id: { symbol: string; target: NextOpenTarget } }>(
          [
            {
              $match: {
                status: 'pending',
                'target.scheduledOpenAtMs': { $lte: nowMs },
                'target.expiresAtMs': { $gt: nowMs },
              },
            },
            { $group: { _id: { symbol: '$intent.symbol', target: '$target' } } },
          ],
          committedRead
        )
        .map(({ _id }) => _id)
        .toArray();
    },

    async listDispatchHeads(nowMs: number): Promise<NextOpenOrder[]> {
      if (!Number.isSafeInteger(nowMs)) throw new RangeError('Invalid next-open scan time');
      const { orders } = await collections();
      const orderBy = {
        'target.scheduledOpenAtMs': 1,
        acceptedAtMs: 1,
        portfolioId: 1,
        orderId: 1,
      };
      // Group before limiting so one account's backlog cannot consume the entire batch.
      // Filter parked heads after grouping: their successors must remain blocked.
      return orders
        .aggregate<NextOpenOrder>(
          [
            { $match: { status: 'pending', 'target.scheduledOpenAtMs': { $lte: nowMs } } },
            { $sort: orderBy },
            { $group: { _id: '$portfolioId', head: { $first: '$$ROOT' } } },
            { $replaceWith: '$head' },
            { $match: { dispatchParkedAtMs: { $exists: false } } },
            { $sort: orderBy },
            { $limit: batchSize },
            { $project: projection },
          ],
          committedRead
        )
        .toArray();
    },

    async settle({
      portfolioId,
      orderId,
      nowMs,
      observation: suppliedObservation,
      requireHead = false,
    }: SettleCommand): Promise<NextOpenOrder | undefined> {
      if (!Number.isSafeInteger(nowMs)) throw new RangeError('Invalid next-open settlement time');
      const observation = suppliedObservation && { ...suppliedObservation };
      const key = { portfolioId, orderId };
      const { accounts, orders } = await collections();
      const session = await connection.startSession();
      try {
        for (let attempt = 1; ; attempt++) {
          try {
            return await session.withTransaction(
              async () => {
                const order = await orders.findOne(key, { session, projection });
                if (!order) return undefined;
                if (order.status !== 'pending') return order;
                if (requireHead) {
                  const head = await orders.findOne(
                    { portfolioId, status: 'pending', 'target.scheduledOpenAtMs': { $lte: nowMs } },
                    {
                      session,
                      sort: { 'target.scheduledOpenAtMs': 1, acceptedAtMs: 1, orderId: 1 },
                      projection: { orderId: 1, dispatchParkedAtMs: 1 },
                    }
                  );
                  if (head?.orderId !== orderId || head.dispatchParkedAtMs !== undefined) {
                    throw new NextOpenJobNotHead();
                  }
                }

                let resolved: NextOpenOrder;
                // A timely observation can still settle a pending order after the deadline.
                // Expiry is terminal once recorded, even if a later delivery carries timely data.
                if (!validObservation(order, observation, nowMs)) {
                  if (nowMs < order.target.expiresAtMs) return order;
                  resolved = {
                    ...order,
                    status: 'expired',
                    resolvedAtMs: nowMs,
                    reason: 'OPEN_OBSERVATION_EXPIRED',
                  };
                } else {
                  const { symbol, sessionDate, openedAtMs, observedAtMs, priceCents, splitEpoch } =
                    observation;
                  const account = await accounts.findOne({ _id: portfolioId }, { session });
                  const portfolio = snapshot(account);
                  const existing = portfolio.holdings.some((holding) => holding.symbol === symbol);
                  const result =
                    existing && account?.splitEpochs?.[symbol] !== splitEpoch
                      ? ({ ok: false, error: 'POSITION_BASIS_CHANGED' } as const)
                      : executeOrder(portfolio, order.intent, { priceCents }, openedAtMs);
                  const decision = {
                    ...order,
                    observation: {
                      symbol,
                      sessionDate,
                      openedAtMs,
                      observedAtMs,
                      priceCents,
                      splitEpoch,
                    },
                    resolvedAtMs: nowMs,
                  };
                  if (result.ok) {
                    const splitEpochs = { ...account?.splitEpochs, [symbol]: splitEpoch };
                    if (!result.portfolio.holdings.some((holding) => holding.symbol === symbol)) {
                      delete splitEpochs[symbol];
                    }
                    await accounts.replaceOne(
                      { _id: portfolioId },
                      { ...result.portfolio, splitEpochs },
                      { upsert: true, session }
                    );
                    resolved = { ...decision, status: 'filled', fill: result.fill };
                  } else {
                    resolved = { ...decision, status: 'rejected', reason: result.error };
                  }
                }
                await orders.replaceOne(key, resolved, { session });
                return resolved;
              },
              {
                readPreference: 'primary',
                readConcern: { level: 'snapshot' },
                writeConcern: majorityWrite,
              }
            );
          } catch (error) {
            // The driver retries transient transaction errors. A first-account upsert can also
            // race another order's upsert and return an unlabeled duplicate-key error.
            if (!hasMongoCode(error, 11000) || attempt >= maxTransactionAttempts) throw error;
          }
        }
      } finally {
        await session.endSession();
      }
    },
  };
}
