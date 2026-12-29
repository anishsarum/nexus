import type { DecisionEvidence, ReplayStrategy } from './contracts';

type MacdSentimentConfig = {
  fastPeriod: number;
  slowPeriod: number;
  signalPeriod: number;
  minSentiment: number;
  newsLookbackMs: number;
  quantity: number;
};

const defaults: MacdSentimentConfig = {
  fastPeriod: 12,
  slowPeriod: 26,
  signalPeriod: 9,
  minSentiment: 0.2,
  newsLookbackMs: 3 * 86_400_000,
  quantity: 1,
};

function isPositiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/** Seed with the first period's SMA, then emit one EMA per observation. */
function ema(values: readonly number[], period: number): number[] {
  const alpha = 2 / (period + 1);
  let average = values.slice(0, period).reduce((sum, value) => sum + value, 0) / period;
  const series = [average];
  for (const value of values.slice(period)) {
    average += alpha * (value - average);
    series.push(average);
  }
  return series;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function createMacdSentimentStrategy(
  overrides: Partial<MacdSentimentConfig> = {}
): ReplayStrategy {
  const config = Object.freeze({ ...defaults, ...overrides });
  const { fastPeriod, slowPeriod, signalPeriod, minSentiment, newsLookbackMs, quantity } = config;
  const warmup = slowPeriod + (signalPeriod - 1);
  if (
    !isPositiveInteger(fastPeriod) ||
    !isPositiveInteger(slowPeriod) ||
    fastPeriod >= slowPeriod ||
    !isPositiveInteger(signalPeriod) ||
    !Number.isSafeInteger(warmup) ||
    !Number.isFinite(minSentiment) ||
    minSentiment < -1 ||
    minSentiment > 1 ||
    !Number.isSafeInteger(newsLookbackMs) ||
    newsLookbackMs < 0 ||
    !isPositiveInteger(quantity)
  ) {
    throw new RangeError('Invalid MACD sentiment strategy config');
  }

  return {
    version: 'macd-sentiment-v1',
    config,
    decide({ symbol, atMs, sessionDate, closes, news, portfolio }) {
      const knownCloses = closes
        .filter((close) => close.sessionDate <= sessionDate && close.availableAtMs <= atMs)
        .sort((a, b) => compareText(a.sessionDate, b.sessionDate));
      const knownNews = news
        .filter(
          (item) =>
            item.publishedAtMs >= atMs - newsLookbackMs &&
            item.publishedAtMs <= atMs &&
            item.availableAtMs <= atMs
        )
        .sort((a, b) => a.publishedAtMs - b.publishedAtMs || compareText(a.id, b.id));
      const sentiment = knownNews.length
        ? knownNews.reduce((sum, item) => sum + item.score, 0) / knownNews.length
        : undefined;
      let evidence: DecisionEvidence = {
        closeDates: knownCloses.map((close) => close.sessionDate),
        newsIds: knownNews.map((item) => item.id),
        ...(sentiment === undefined ? {} : { sentiment }),
      };
      const skip = (reason: string) => ({ kind: 'skip' as const, reason, evidence });

      if (knownCloses[knownCloses.length - 1]?.sessionDate !== sessionDate) {
        return skip('MISSING_CURRENT_CLOSE');
      }
      if (knownCloses.length < warmup) return skip('MACD_WARMUP');

      // The first MACD value aligns both averages on the slow EMA's seed date.
      const prices = knownCloses.map((close) => close.priceCents);
      const fast = ema(prices, fastPeriod);
      const slow = ema(prices, slowPeriod);
      const macdSeries = slow.map(
        (average, index) => fast[index + slowPeriod - fastPeriod] - average
      );
      const signals = ema(macdSeries, signalPeriod);
      const macd = macdSeries[macdSeries.length - 1];
      const signal = signals[signals.length - 1];
      evidence = { ...evidence, macd, signal };

      if (portfolio.holdings.some((holding) => holding.symbol === symbol && holding.quantity > 0)) {
        return skip('ALREADY_HOLDING');
      }
      if (macd <= signal) return skip('MACD_NOT_BULLISH');
      if (sentiment === undefined) return skip('NO_KNOWN_SENTIMENT');
      if (sentiment < minSentiment) return skip('SENTIMENT_BELOW_THRESHOLD');

      return {
        kind: 'order',
        reason: 'BULLISH_MACD_AND_SENTIMENT',
        intent: { side: 'buy', symbol, quantity },
        evidence,
      };
    },
  };
}
