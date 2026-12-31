import assert from 'node:assert/strict';
import test from 'node:test';
import { createNextOpenRunner } from '../dist/trading/next-open-runner.js';

test('a failed head job does not let a later order overtake it on the same account', async () => {
  const target = { sessionDate: '2026-01-05', scheduledOpenAtMs: 100, expiresAtMs: 1000 };
  const orders = [
    { portfolioId: 'first', orderId: 'buy', intent: { symbol: 'AAPL' }, target },
    { portfolioId: 'first', orderId: 'sell', intent: { symbol: 'AAPL' }, target },
    { portfolioId: 'second', orderId: 'buy', intent: { symbol: 'AAPL' }, target },
  ];
  const runner = createNextOpenRunner({
    store: { listPending: async () => orders, listOpenObservationKeys: async () => [] },
    observations: { get: async () => ({}) },
    source: { targetAfter: async () => undefined },
    nowMs: () => 200,
  });
  const delivered = [];
  await runner.tick({
    deliver: async (job) => {
      delivered.push(`${job.portfolioId}/${job.orderId}`);
      if (job.portfolioId === 'first') throw new Error('simulated failed publish');
    },
  });
  assert.deepEqual(delivered, ['first/buy', 'second/buy']);
});
