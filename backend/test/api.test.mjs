import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import express from 'express';
import watchlist from '../dist/routes/watchlist.js';

test('watchlist rejects a request without credentials', async (t) => {
  const app = express();
  app.use('/api/v1/watchlist', watchlist.default);

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(
    () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      })
  );

  const response = await globalThis.fetch(
    `http://127.0.0.1:${server.address().port}/api/v1/watchlist`,
    { signal: globalThis.AbortSignal.timeout(5000) }
  );

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'No token, authorization denied.' });
});
