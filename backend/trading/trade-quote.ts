export interface TradeQuote {
  symbol: string;
  priceCents: number;
  sessionDate: string;
  closedAt: string;
}

export type TradeQuoteResult =
  | { ok: true; quote: TradeQuote }
  | { ok: false; code: 'UNSUPPORTED_SYMBOL' | 'QUOTE_UNAVAILABLE' };

// eslint-disable-next-line no-unused-vars -- These are type-only parameter names.
export type TradeQuoteProvider = (symbol: string, asOf: string) => Promise<TradeQuoteResult>;

const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/;
const easternDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function decimalCents(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.length > 40 || !/^\d+(?:\.\d+)?$/.test(value)) return;
  const [whole, fraction = ''] = value.split('.');
  const [cents, next] = [fraction.padEnd(2, '0').slice(0, 2), fraction[2] ?? '0'];
  const rounded = BigInt(whole) * 100n + BigInt(cents) + (next >= '5' ? 1n : 0n);
  if (rounded > 0n && rounded <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(rounded);
}

// The market-data service verifies the exchange calendar and exact expected session.
// This boundary rejects malformed data or a close after the order's as-of time.
export function createTradeQuoteProvider(
  baseUrl: string,
  request: typeof globalThis.fetch = globalThis.fetch
): TradeQuoteProvider {
  const base = new globalThis.URL(baseUrl);
  if (!['http:', 'https:'].includes(base.protocol)) throw new Error('Invalid market-data URL');
  return async (symbol, asOf) => {
    if (!/^[A-Z0-9][A-Z0-9.-]{0,14}$/.test(symbol)) {
      return { ok: false, code: 'UNSUPPORTED_SYMBOL' };
    }
    const unavailable = { ok: false, code: 'QUOTE_UNAVAILABLE' } as const;
    try {
      const url = new globalThis.URL(`/api/v1/trading/quote/${encodeURIComponent(symbol)}`, base);
      url.searchParams.set('asOf', asOf);
      const response = await request(url, {
        signal: globalThis.AbortSignal.timeout(12_000),
        redirect: 'error',
      });
      if (response.status === 404) return { ok: false, code: 'UNSUPPORTED_SYMBOL' };
      if (!response.ok) return unavailable;
      const result = (await response.json()) as Record<string, unknown> | null;
      if (!result || result.symbol !== symbol) return unavailable;
      const { sessionDate, closedAt } = result;
      const priceCents = decimalCents(result.price);
      if (
        priceCents === undefined ||
        typeof closedAt !== 'string' ||
        !utcTimestamp.test(closedAt)
      ) {
        return unavailable;
      }
      const closeTime = Date.parse(closedAt);
      const orderTime = Date.parse(asOf);
      if (!Number.isFinite(closeTime) || !Number.isFinite(orderTime) || closeTime > orderTime) {
        return unavailable;
      }
      if (sessionDate !== easternDate.format(closeTime)) return unavailable;
      return { ok: true, quote: { symbol, priceCents, sessionDate, closedAt } };
    } catch {
      return unavailable;
    }
  };
}
