import express from 'express';
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import cors from 'cors';
import { readFileSync } from 'node:fs';
import { setInterval } from 'node:timers';
import { requireJwtSecret } from './middleware/jwt-secret';
import authRoutes from './routes/auth';
import watchlistRoutes from './routes/watchlist';
import replayRoutes from './routes/replay';
import { createNextOpenRouter } from './routes/next-open';
import { createAlpacaNextOpenSource } from './trading/next-open-alpaca';
import { createNextOpenStore } from './trading/next-open-store';
import { createNextOpenObservationStore, createNextOpenRunner } from './trading/next-open-runner';
import { startNextOpenRabbitMQ } from './trading/next-open-rabbitmq';
import { createPaperTradingRouter } from './routes/paper-trading';
import { createMongoOrderRepository } from './trading/mongo-order-repository';
import { createTradeQuoteProvider } from './trading/trade-quote';

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT) || 5001;
const MONGO_URL = process.env.MONGO_URL || 'mongodb://mongo:27017/trading?replicaSet=nexus';
const MARKET_DATA_URL = process.env.MARKET_DATA_URL || 'http://python-backend:8000';

app.use(cors());
app.use(express.json());

app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/watchlist', watchlistRoutes);
app.use('/api/v1/replay', replayRoutes);

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok' });
});

app.get('/', (_req, res) => {
  res.send('Trading Platform Backend');
});

function loadReviewedBasis(path: string): Map<string, string> {
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid reviewed basis file.');
  const entries = new Map<string, string>();
  for (const [key, epoch] of Object.entries(value)) {
    if (
      !/^AAPL:\d{4}-\d{2}-\d{2}$/.test(key) ||
      typeof epoch !== 'string' ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(epoch)
    ) {
      throw new Error('Invalid reviewed basis entry.');
    }
    entries.set(key, epoch);
  }
  return entries;
}

function reviewedBasisReader(path: string) {
  try {
    loadReviewedBasis(path);
  } catch {
    // Do not leak the file contents or provider configuration on startup.
    throw new Error('Next-open reviewed basis file is unreadable or invalid.');
  }
  let invalid = false;
  return () => {
    try {
      const entries = loadReviewedBasis(path);
      invalid = false;
      return entries;
    } catch {
      if (!invalid)
        console.error('Next-open reviewed basis file is unreadable or invalid; execution paused.');
      invalid = true;
      return undefined;
    }
  };
}

async function start() {
  requireJwtSecret();
  await mongoose.connect(MONGO_URL);
  const topology = await mongoose.connection.db?.admin().command({ hello: 1 });
  if (!topology?.setName && topology?.msg !== 'isdbgrid') {
    throw new Error(
      'Paper trading requires transaction-capable MongoDB (a replica set or mongos).'
    );
  }
  const store = createMongoOrderRepository(mongoose.connection);
  await store.initialize();
  const getQuote = createTradeQuoteProvider(MARKET_DATA_URL);
  const nextOpenStore = createNextOpenStore(mongoose.connection);
  await nextOpenStore.initialize();
  const keyId = process.env.APCA_API_KEY_ID?.trim();
  const secretKey = process.env.APCA_API_SECRET_KEY?.trim();
  const basisPath = process.env.NEXT_OPEN_REVIEWED_BASIS_FILE?.trim();
  const nextOpenEnabled = process.env.NEXT_OPEN_PAPER_ENABLED === 'true';
  if (nextOpenEnabled && (!keyId || !secretKey || !basisPath)) {
    throw new Error('Next-open mode requires Alpaca paper credentials and a reviewed basis file.');
  }
  const readBasis = nextOpenEnabled && basisPath ? reviewedBasisReader(basisPath) : undefined;
  const runner =
    nextOpenEnabled && keyId && secretKey && readBasis
      ? createNextOpenRunner({
          store: nextOpenStore,
          observations: createNextOpenObservationStore(mongoose.connection),
          source: createAlpacaNextOpenSource({
            keyId,
            secretKey,
            getReviewedBasis: (symbol, sessionDate) => readBasis()?.get(`${symbol}:${sessionDate}`),
          }),
        })
      : undefined;
  app.use(
    '/api/v1/next-open',
    createNextOpenRouter({
      store: nextOpenStore,
      enabled: !!runner,
      targetFor: (time) => (readBasis?.() ? runner?.targetFor(time) : undefined),
    })
  );
  if (runner) {
    const rabbitUrl = process.env.NEXT_OPEN_RABBITMQ_URL?.trim();
    const delivery = rabbitUrl
      ? startNextOpenRabbitMQ({ url: rabbitUrl, store: nextOpenStore, handle: runner.handle })
      : undefined;
    const tick = () =>
      void runner.tick(delivery).catch(() => console.error('Next-open tick failed; retrying.'));
    tick();
    setInterval(tick, 30_000).unref();
    // Do not offer the old last-close execution path in a next-open deployment.
    app.use('/api/v1/portfolio', (_req, res) =>
      res.status(410).json({
        code: 'USE_NEXT_OPEN',
        error: 'Open Next-open Paper Orders to use the active paper account.',
      })
    );
  } else {
    app.use('/api/v1/portfolio', createPaperTradingRouter({ store, getQuote }));
  }
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Backend running on port ${PORT}`);
  });
}

start().catch(async (error: unknown) => {
  console.error('Backend startup failed:', error);
  process.exitCode = 1;
  await mongoose.disconnect();
});
