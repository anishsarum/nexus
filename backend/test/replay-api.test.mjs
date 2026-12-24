import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { execPath, env } from 'node:process';
import { test } from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import express from 'express';
import jwt from 'jsonwebtoken';
import replay from '../dist/routes/replay.js';

const demo = fileURLToPath(new URL('../scripts/replay-demo.mjs', import.meta.url));

test('authenticated demo API returns the CLI report without reading a manual account', async (t) => {
  const app = express();
  app.use('/api/v1/replay', replay.default);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/api/v1/replay/demo`;
  const signal = globalThis.AbortSignal.timeout(5_000);
  assert.equal((await globalThis.fetch(url, { signal })).status, 401);

  const expected = JSON.parse(execFileSync(execPath, [demo], { encoding: 'utf8', timeout: 5_000 }));
  for (const userId of ['fixture-account-a', 'fixture-account-b']) {
    const token = jwt.sign({ userId }, env.JWT_SECRET || 'your_jwt_secret');
    const response = await globalThis.fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), expected);
  }
});
