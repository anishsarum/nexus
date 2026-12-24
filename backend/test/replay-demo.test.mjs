import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { execPath } from 'node:process';
import { test } from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const demo = fileURLToPath(new URL('../scripts/replay-demo.mjs', import.meta.url));
const { expected, symbol } = JSON.parse(
  readFileSync(new URL('../trading/replay/fixtures/replay-macd-sentiment.json', import.meta.url), 'utf8')
);

test('demo replay repeats exactly and fills the fixture buy at the next session open', () => {
  const runDemo = () => execFileSync(execPath, [demo], { encoding: 'utf8', timeout: 5_000 });
  const output = runDemo();
  assert.equal(runDemo(), output);
  const report = JSON.parse(output);
  assert.equal(report.strategyVersion, 'macd-sentiment-v1');
  const orders = report.timeline.filter(({ decision }) => decision.kind === 'order');
  assert.equal(orders.length, 1);
  const [entry] = orders;
  assert.equal(entry.sessionDate, expected.decision.sessionDate);
  assert.equal(entry.decisionAtMs, expected.decision.atMs);
  assert.equal(entry.decision.intent.side, expected.decision.side);
  assert.deepEqual(entry.decision.evidence.newsIds, expected.decision.newsIds);
  assert.deepEqual(entry.targetOpen, {
    sessionDate: expected.fill.sessionDate,
    atMs: expected.fill.atMs,
  });
  assert.equal(entry.outcome.kind, 'filled');
  assert.equal(entry.outcome.atMs, expected.fill.atMs);
  assert.equal(entry.outcome.fill.priceCents, expected.fill.priceCents);
  assert.equal(entry.outcome.fill.executedAtMs, expected.fill.atMs);
  assert.deepEqual(report.endingPortfolio, {
    cashCents: report.startingPortfolio.cashCents - expected.fill.priceCents,
    holdings: [{ symbol, quantity: 1, basisCents: expected.fill.priceCents }],
  });
});
