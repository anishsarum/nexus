import { readFileSync } from 'node:fs';
import { stdout } from 'node:process';
import { URL } from 'node:url';
import { runReplay } from '../dist/trading/replay/runner.js';
import { createMacdSentimentStrategy } from '../dist/trading/replay/strategy.js';

const fixture = JSON.parse(
  readFileSync(new URL('../test/fixtures/replay-macd-sentiment.json', import.meta.url), 'utf8')
);
const { fast, slow, signal } = fixture.strategyConfig;
const strategy = createMacdSentimentStrategy({
  fastPeriod: fast,
  slowPeriod: slow,
  signalPeriod: signal,
});
const startingPortfolio = { cashCents: 100_000, holdings: [] };
const report = runReplay(fixture, strategy, startingPortfolio);
stdout.write(`${JSON.stringify({ startingPortfolio, ...report }, null, 2)}\n`);
