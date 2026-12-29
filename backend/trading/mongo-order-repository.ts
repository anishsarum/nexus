import { mongo, type Connection } from 'mongoose';
import {
  executeOrder,
  type OrderError,
  type OrderFill,
  type OrderIntent,
  type PortfolioSnapshot,
} from './order.js';
import { isValidTradeQuoteBasis, type TradeQuote } from './trade-quote.js';

type StoredOutcome =
  | {
      ok: true;
      fill: OrderFill & { sessionDate: string; closedAt: string };
      portfolio: PortfolioSnapshot;
    }
  | { ok: false; error: OrderError | 'POSITION_BASIS_CHANGED' | 'STALE_EXECUTION_QUOTE' };

export type CommittedOutcome = StoredOutcome | { ok: false; error: 'ORDER_ID_CONFLICT' };

interface CommitCommand {
  portfolioId: string;
  orderId: string;
  intent: OrderIntent;
  quote: TradeQuote;
}

type PortfolioDocument = PortfolioSnapshot & {
  _id: string;
  splitEpochs?: Record<string, string>;
  executionWatermarks?: Record<string, { asOfMs: number; splitEpoch: string }>;
};
interface OutcomeDocument {
  portfolioId: string;
  orderId: string;
  intent: OrderIntent;
  outcome: StoredOutcome;
}

const portfolioCollection = 'paper_portfolios_v1';
const outcomeCollection = 'paper_order_outcomes_v1';
const initialCashCents = 10_000_000;
const maxTransactionAttempts = 4;
const committedRead = { readPreference: 'primary', readConcern: { level: 'majority' } } as const;

function hasMongoCode(error: unknown, code: number): boolean {
  return error instanceof mongo.MongoServerError && error.code === code;
}

function snapshot(document: PortfolioDocument | null): PortfolioSnapshot {
  return document
    ? { cashCents: document.cashCents, holdings: document.holdings }
    : { cashCents: initialCashCents, holdings: [] };
}

function replay(document: OutcomeDocument, intent: OrderIntent): CommittedOutcome {
  const original = document.intent;
  const sameQuantity =
    original.quantity === intent.quantity || Object.is(original.quantity, intent.quantity);
  return original.side === intent.side && original.symbol === intent.symbol && sameQuantity
    ? document.outcome
    : { ok: false, error: 'ORDER_ID_CONFLICT' };
}

export function createMongoOrderRepository(connection: Connection) {
  async function collections() {
    await connection.asPromise();
    const db = connection.db;
    if (!db) throw new Error('Mongo connection has no database');
    return {
      db,
      portfolios: db.collection<PortfolioDocument>(portfolioCollection),
      outcomes: db.collection<OutcomeDocument>(outcomeCollection),
    };
  }

  return {
    async initialize(): Promise<void> {
      const { db, portfolios, outcomes } = await collections();
      for (const collection of [portfolios, outcomes]) {
        try {
          await db.createCollection(collection.collectionName);
        } catch (error) {
          // Another initializer may already have created the collection.
          if (!hasMongoCode(error, 48)) throw error;
        }
      }
      await outcomes.createIndex({ portfolioId: 1, orderId: 1 }, { unique: true });
    },

    async getPortfolio(portfolioId: string): Promise<PortfolioSnapshot> {
      const { portfolios } = await collections();
      return snapshot(await portfolios.findOne({ _id: portfolioId }, committedRead));
    },

    async findOutcome(
      portfolioId: string,
      orderId: string,
      intent: OrderIntent
    ): Promise<CommittedOutcome | undefined> {
      const { outcomes } = await collections();
      const document = await outcomes.findOne({ portfolioId, orderId }, committedRead);
      return document ? replay(document, intent) : undefined;
    },

    async commit(command: CommitCommand): Promise<CommittedOutcome> {
      const { portfolioId, orderId, quote } = command;
      const { symbol: quoteSymbol, priceCents, sessionDate, closedAt, splitEpoch, asOfMs } = quote;
      const { side, symbol, quantity } = command.intent;
      const intent = { side, symbol, quantity };
      const key = { portfolioId, orderId };
      const { portfolios, outcomes } = await collections();
      const session = await connection.startSession();
      try {
        for (let attempt = 1; ; attempt++) {
          try {
            return await session.withTransaction(
              async (): Promise<CommittedOutcome> => {
                const prior = await outcomes.findOne(key, { session });
                if (prior) return replay(prior, intent);

                const document = await portfolios.findOne({ _id: portfolioId }, { session });
                const portfolio = snapshot(document);
                const existing = portfolio.holdings.some((holding) => holding.symbol === symbol);
                // An existing position without a recorded basis cannot be adopted safely.
                const storedEpoch = document?.splitEpochs?.[symbol];
                const watermark = document?.executionWatermarks?.[symbol];
                let outcome: StoredOutcome;
                if (quoteSymbol !== symbol || !isValidTradeQuoteBasis(quote)) {
                  outcome = { ok: false, error: 'INVALID_INPUT' };
                } else if (
                  watermark &&
                  (asOfMs < watermark.asOfMs ||
                    (asOfMs === watermark.asOfMs && splitEpoch !== watermark.splitEpoch))
                ) {
                  outcome = { ok: false, error: 'STALE_EXECUTION_QUOTE' };
                } else if (
                  existing &&
                  (typeof storedEpoch !== 'string' || storedEpoch !== splitEpoch)
                ) {
                  outcome = { ok: false, error: 'POSITION_BASIS_CHANGED' };
                } else {
                  const result = executeOrder(portfolio, intent, { priceCents }, asOfMs);
                  outcome = result.ok
                    ? { ...result, fill: { ...result.fill, sessionDate, closedAt } }
                    : result;
                }
                if (outcome.ok) {
                  const splitEpochs = { ...document?.splitEpochs };
                  if (!existing) splitEpochs[symbol] = splitEpoch;
                  else if (
                    !outcome.portfolio.holdings.some((holding) => holding.symbol === symbol)
                  ) {
                    delete splitEpochs[symbol];
                  }
                  // Keep the last successful cutoff even after the position is liquidated.
                  const executionWatermarks = {
                    ...document?.executionWatermarks,
                    [symbol]: { asOfMs, splitEpoch },
                  };
                  await portfolios.replaceOne(
                    { _id: portfolioId },
                    { ...outcome.portfolio, splitEpochs, executionWatermarks },
                    { upsert: true, session }
                  );
                }
                await outcomes.insertOne({ ...key, intent, outcome }, { session });
                return outcome;
              },
              {
                readPreference: 'primary',
                readConcern: { level: 'snapshot' },
                writeConcern: { w: 'majority' },
              }
            );
          } catch (error) {
            // withTransaction retries write conflicts and uncertain commits. An unlabeled duplicate
            // (outcome insert or first portfolio upsert) needs a new transaction and fresh reads.
            if (!hasMongoCode(error, 11000) || attempt >= maxTransactionAttempts) {
              throw error;
            }
          }
        }
      } finally {
        await session.endSession();
      }
    },
  };
}
