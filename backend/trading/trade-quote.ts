export interface TradeQuote {
  symbol: string;
  priceCents: number;
  sessionDate: string;
  closedAt: string;
  splitEpoch: string;
  asOfMs: number;
}

export type TradeQuoteResult =
  | { ok: true; quote: TradeQuote }
  | { ok: false; code: 'UNSUPPORTED_SYMBOL' | 'QUOTE_UNAVAILABLE' };

// eslint-disable-next-line no-unused-vars -- These are type-only parameter names.
export type TradeQuoteProvider = (symbol: string, asOf: string) => Promise<TradeQuoteResult>;

const utcTimestamp = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(?:Z|\+00:00)$/;
const maxCutoffSkewMs = 2000;
const splitEpochSyntax = /^[A-Za-z0-9._:-]{1,128}$/;
const easternDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function parseUtc(value: unknown) {
  if (typeof value !== 'string') return;
  const match = utcTimestamp.exec(value);
  if (!match) return;
  const [, second, fraction = ''] = match;
  const digits = fraction.padEnd(6, '0');
  const ms = Date.parse(`${second}.${digits.slice(0, 3)}Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== second) return;
  return { ms, subMs: Number(digits.slice(3)) };
}

function isSplitEpoch(value: unknown): value is string {
  return typeof value === 'string' && splitEpochSyntax.test(value);
}

export function isValidTradeQuoteBasis(quote: TradeQuote): boolean {
  const close = parseUtc(quote.closedAt);
  return (
    isSplitEpoch(quote.splitEpoch) &&
    Number.isSafeInteger(quote.asOfMs) &&
    Number.isFinite(new Date(quote.asOfMs).getTime()) &&
    close !== undefined &&
    close.ms <= quote.asOfMs
  );
}

function decimalCents(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.length > 40 || !/^\d+(?:\.\d+)?$/.test(value)) return;
  const [whole, fraction = ''] = value.split('.');
  const [cents, next] = [fraction.padEnd(2, '0').slice(0, 2), fraction[2] ?? '0'];
  const rounded = BigInt(whole) * 100n + BigInt(cents) + (next >= '5' ? 1n : 0n);
  if (rounded > 0n && rounded <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(rounded);
}

// The market-data service verifies the expected session and that its close uses the current share basis.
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
      const { sessionDate, closedAt, splitEpoch, asOf: effectiveAsOf } = result;
      const priceCents = decimalCents(result.price);
      if (
        priceCents === undefined ||
        typeof closedAt !== 'string' ||
        !isSplitEpoch(splitEpoch) ||
        typeof effectiveAsOf !== 'string' ||
        !effectiveAsOf.endsWith('Z')
      ) {
        return unavailable;
      }
      const close = parseUtc(closedAt);
      const effective = parseUtc(effectiveAsOf);
      const requestedMs = Date.parse(asOf);
      if (
        !close ||
        !effective ||
        !Number.isFinite(requestedMs) ||
        effective.ms < requestedMs - maxCutoffSkewMs ||
        effective.ms > requestedMs ||
        (effective.ms === requestedMs && effective.subMs > 0) ||
        close.ms > effective.ms ||
        (close.ms === effective.ms && close.subMs > effective.subMs) ||
        sessionDate !== easternDate.format(close.ms)
      ) {
        return unavailable;
      }
      return {
        ok: true,
        quote: { symbol, priceCents, sessionDate, closedAt, splitEpoch, asOfMs: effective.ms },
      };
    } catch {
      return unavailable;
    }
  };
}
