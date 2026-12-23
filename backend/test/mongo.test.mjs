import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import process from 'node:process';
import test from 'node:test';
import { promisify } from 'node:util';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

const exec = promisify(execFile);

test('Disposable MongoDB integration', async (t) => {
  const project = `nexus-test-${randomUUID()}`;
  globalThis.console.log(`Docker Compose project: ${project}`);

  const compose = (...args) =>
    exec('docker', ['compose', '-f', 'compose.mongo.yml', '-p', project, ...args], {
      cwd: import.meta.dirname,
      timeout: 300_000,
    });

  t.after(async () => {
    await compose('down', '--volumes');
  });

  await compose('up', '--detach', '--wait', '--wait-timeout', '60', 'mongo');
  const { stdout } = await compose('port', 'mongo', '27017');
  const binding = stdout.trim();
  assert.match(binding, /^127\.0\.0\.1:[1-9]\d{0,4}$/);

  // Only use the loopback binding from this test's own Compose project.
  const mongoUrl = `mongodb://${binding}`;
  const mongoOptions = {
    directConnection: true,
    serverSelectionTimeoutMS: 5000,
    socketTimeoutMS: 5000,
  };

  await t.test('Mongoose persists and reads a document in disposable MongoDB', async (t) => {
    const connection = mongoose.createConnection(`${mongoUrl}/nexus_smoke`, mongoOptions);
    t.after(() => connection.destroy());

    await connection.asPromise();
    const Smoke = connection.model('Smoke', new mongoose.Schema({ message: String }));
    const saved = await Smoke.create({ message: 'mongo smoke test' });
    const fetched = await Smoke.findById(saved._id).lean().exec();
    assert.equal(fetched?.message, 'mongo smoke test');
  });

  await t.test('authenticated buy persists cash, shares, and one transaction', async (t) => {
    // Auth reads its config at import time; this secret is local to this test file's process.
    const jwtSecret = randomUUID();
    process.env.JWT_SECRET = jwtSecret;
    const { default: portfolio } = await import('../dist/routes/portfolio.js');
    const Portfolio = mongoose.model('Portfolio');

    t.after(() => mongoose.disconnect());
    await mongoose.connect(`${mongoUrl}/nexus_portfolio`, mongoOptions);
    const user = new mongoose.Types.ObjectId();
    const symbol = 'AAPL';
    const seed = await Portfolio.create({
      user,
      cash: 1000,
      holdings: [{ symbol, quantity: 3, avgPrice: 40 }],
      transactions: [],
    });
    const token = jwt.sign({ userId: user.toHexString() }, jwtSecret, { expiresIn: '1m' });

    const app = express();
    app.use(express.json());
    app.use('/api/v1/portfolio', portfolio.default);
    const server = app.listen(0, '127.0.0.1');
    t.after(
      () =>
        new Promise((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        })
    );
    await once(server, 'listening');

    const response = await globalThis.fetch(
      `http://127.0.0.1:${server.address().port}/api/v1/portfolio/buy`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        // Legacy fixture only: at cutover, omit price and have a fake quote provider return 25.
        body: JSON.stringify({ symbol, quantity: 2, price: 25 }),
        signal: globalThis.AbortSignal.timeout(5000),
      }
    );
    assert.ok(response.ok, `Buy failed with HTTP ${response.status}: ${await response.text()}`);

    const persisted = await Portfolio.findById(seed._id).lean().exec();
    assert.ok(persisted);
    assert.equal(persisted.cash, 950);
    assert.equal(persisted.holdings.find((holding) => holding.symbol === symbol)?.quantity, 5);
    assert.equal(persisted.transactions.length, 1);
    const [{ type, symbol: tradedSymbol, quantity }] = persisted.transactions;
    assert.deepEqual(
      { type, symbol: tradedSymbol, quantity },
      { type: 'buy', symbol, quantity: 2 }
    );
  });
});
