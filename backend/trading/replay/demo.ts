import type { PortfolioSnapshot } from '../order';
import fixture from './fixtures/replay-macd-sentiment.json';
import { runReplay } from './runner';
import { createMacdSentimentStrategy } from './strategy';

export function runReplayDemo() {
  const { fast, slow, signal } = fixture.strategyConfig;
  const strategy = createMacdSentimentStrategy({
    fastPeriod: fast,
    slowPeriod: slow,
    signalPeriod: signal,
  });
  const startingPortfolio: PortfolioSnapshot = { cashCents: 100_000, holdings: [] };
  return { startingPortfolio, ...runReplay(fixture, strategy, startingPortfolio) };
}
