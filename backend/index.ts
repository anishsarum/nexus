import express from 'express';
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import cors from 'cors';
import { requireJwtSecret } from './middleware/jwt-secret';
import authRoutes from './routes/auth';
import watchlistRoutes from './routes/watchlist';
import replayRoutes from './routes/replay';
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
  app.use('/api/v1/portfolio', createPaperTradingRouter({ store, getQuote }));
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Backend running on port ${PORT}`);
  });
}

start().catch(async (error: unknown) => {
  console.error('Backend startup failed:', error);
  process.exitCode = 1;
  await mongoose.disconnect();
});
