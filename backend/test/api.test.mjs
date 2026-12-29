import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env, execPath } from 'node:process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import express from 'express';
import watchlist from '../dist/routes/watchlist.js';

test('backend refuses to start with a missing or blank JWT_SECRET', async (t) => {
  const entry = fileURLToPath(new globalThis.URL('../dist/index.js', import.meta.url));
  const cwd = await mkdtemp(join(tmpdir(), 'nexus-auth-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const cleanEnv = Object.fromEntries(
    Object.entries(env).filter(([key]) => key.toUpperCase() !== 'JWT_SECRET')
  );
  for (const childEnv of [cleanEnv, { ...cleanEnv, JWT_SECRET: '  ' }]) {
    await assert.rejects(
      promisify(execFile)(execPath, [entry], { cwd, env: childEnv, timeout: 5000 }),
      (error) => error.code === 1 && error.stderr.includes('JWT_SECRET is required.')
    );
  }
});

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
