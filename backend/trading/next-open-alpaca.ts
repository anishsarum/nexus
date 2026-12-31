import { URL, URLSearchParams } from 'node:url';

export interface AlpacaNextOpenTarget {
  sessionDate: string;
  scheduledOpenAtMs: number;
  expiresAtMs: number;
}

export interface AlpacaNextOpenObservation {
  symbol: string;
  sessionDate: string;
  openedAtMs: number;
  observedAtMs: number;
  priceCents: number;
  splitEpoch: string;
}

interface AlpacaNextOpenOptions {
  keyId: string;
  secretKey: string;
  fetcher?: typeof globalThis.fetch;
  nowMs?: () => number;
  // eslint-disable-next-line no-unused-vars -- These are type-only parameter names.
  getReviewedBasis: (symbol: string, sessionDate: string) => string | undefined;
}

const symbolSupported = 'AAPL';
const calendarEndpoint = 'https://paper-api.alpaca.markets/v2/calendar';
const auctionsEndpoint = 'https://data.alpaca.markets/v2/stocks/auctions';
const calendarLookaheadMs = 14 * 24 * 60 * 60 * 1000;
const sipLagMs = 15 * 60 * 1000 + 1000; // Keep a one-second margin outside the recent SIP window.
const maxAuctionPages = 10;
const eastern = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

function validMs(ms: number): boolean {
  return Number.isSafeInteger(ms) && Number.isFinite(new Date(ms).getTime());
}

function easternMinute(ms: number): string {
  const parts = Object.fromEntries(
    eastern.formatToParts(ms).map(({ type, value }) => [type, value])
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

function regularTime(date: string, time: unknown): number | undefined {
  if (typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) return;
  const wall = `${date}T${time}`;
  const asUtc = Date.parse(`${wall}:00Z`);
  if (!Number.isFinite(asUtc) || new Date(asUtc).toISOString().slice(0, 16) !== wall) return;
  const offsetMs = Date.parse(`${easternMinute(asUtc)}:00Z`) - asUtc;
  const ms = asUtc - offsetMs;
  if (easternMinute(ms) === wall) return ms;
}

function auctionTime(value: unknown) {
  if (typeof value !== 'string') return;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(
    value
  );
  if (!match) return;
  const [, second, fraction = '', zone] = match;
  const wall = Date.parse(`${second}Z`);
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 19) !== second) return;
  const digits = fraction.padEnd(9, '0');
  const ms = Date.parse(`${second}.${digits.slice(0, 3)}${zone}`);
  if (Number.isFinite(ms)) return { ms, subMs: Number(digits.slice(3)) };
}

function toCents(price: number): number | undefined {
  // Use the decimal representation to round half up without binary multiplication drift.
  if (!Number.isFinite(price) || price < 0.005 || price >= 1e14) return;
  const [whole, fraction = ''] = String(price).split('.');
  const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0').slice(0, 2));
  const rounded = cents + ((fraction[2] ?? '0') >= '5' ? 1n : 0n);
  if (rounded <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(rounded);
}

/**
 * Read-only delayed SIP benchmark, not a live execution price. Uses the regular open/close
 * from Alpaca's paper calendar; the regular close (including early close) is the exclusive
 * expiry. A late official open must become observable before then; there is no rollover.
 * Uniqueness is checked across the returned pages through the delayed cutoff, not against
 * future corrections or prints the provider has not published yet.
 *
 * Auctions do not establish share basis. The operator must review the auction price's share
 * basis for this symbol and session and supply its opaque epoch. Missing corporate-action
 * records are not evidence of completeness or of an unchanged basis.
 */
export function createAlpacaNextOpenSource({
  keyId,
  secretKey,
  fetcher = globalThis.fetch,
  nowMs = Date.now,
  getReviewedBasis,
}: AlpacaNextOpenOptions) {
  async function get(url: URL): Promise<unknown> {
    if (!keyId || !secretKey) return;
    const response = await fetcher(url, {
      method: 'GET',
      redirect: 'error',
      signal: globalThis.AbortSignal.timeout(12_000),
      headers: { 'APCA-API-KEY-ID': keyId, 'APCA-API-SECRET-KEY': secretKey },
    });
    if (response.ok && !response.redirected) return response.json();
  }

  return {
    async targetAfter(acceptedAtMs: number): Promise<AlpacaNextOpenTarget | undefined> {
      try {
        if (!validMs(acceptedAtMs) || !validMs(acceptedAtMs + calendarLookaheadMs)) return;
        const start = easternMinute(acceptedAtMs).slice(0, 10);
        const end = easternMinute(acceptedAtMs + calendarLookaheadMs).slice(0, 10);
        const url = new URL(calendarEndpoint);
        url.search = new URLSearchParams({ start, end, date_type: 'TRADING' }).toString();
        const rows = await get(url);
        if (!Array.isArray(rows)) return;

        const seen = new Set<string>();
        let next: AlpacaNextOpenTarget | undefined;
        for (const value of rows) {
          const row = record(value);
          const sessionDate = row?.date;
          if (typeof sessionDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(sessionDate)) return;
          if (sessionDate < start || sessionDate > end) continue;
          if (seen.has(sessionDate)) return;
          seen.add(sessionDate);
          const scheduledOpenAtMs = regularTime(sessionDate, row?.open);
          const expiresAtMs = regularTime(sessionDate, row?.close);
          if (
            scheduledOpenAtMs === undefined ||
            expiresAtMs === undefined ||
            expiresAtMs <= scheduledOpenAtMs
          )
            return;
          if (
            scheduledOpenAtMs > acceptedAtMs &&
            (!next || scheduledOpenAtMs < next.scheduledOpenAtMs)
          ) {
            next = { sessionDate, scheduledOpenAtMs, expiresAtMs };
          }
        }
        return next;
      } catch {
        return undefined;
      }
    },

    async opening(
      symbol: string,
      target: AlpacaNextOpenTarget
    ): Promise<AlpacaNextOpenObservation | undefined> {
      try {
        if (symbol !== symbolSupported) return;
        const { sessionDate, scheduledOpenAtMs, expiresAtMs } = target;
        const requestedAtMs = nowMs();
        if (
          !validMs(scheduledOpenAtMs) ||
          !validMs(expiresAtMs) ||
          !validMs(requestedAtMs) ||
          scheduledOpenAtMs >= expiresAtMs ||
          requestedAtMs >= expiresAtMs ||
          easternMinute(scheduledOpenAtMs).slice(0, 10) !== sessionDate ||
          easternMinute(expiresAtMs - 1).slice(0, 10) !== sessionDate
        )
          return;
        const endMs = requestedAtMs - sipLagMs;
        if (endMs < scheduledOpenAtMs) return;
        const splitEpoch = getReviewedBasis(symbol, sessionDate);
        if (typeof splitEpoch !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(splitEpoch)) return;

        const url = new URL(auctionsEndpoint);
        url.search = new URLSearchParams({
          symbols: symbol,
          feed: 'sip',
          currency: 'USD',
          asof: sessionDate,
          start: new Date(scheduledOpenAtMs).toISOString(),
          end: new Date(endMs).toISOString(),
        }).toString();
        const tokens = new Set<string>();
        let candidate: { price: number; priceCents: number; openedAtMs: number } | undefined;
        for (let page = 0; page < maxAuctionPages; page++) {
          const body = record(await get(url));
          const auctions = record(body?.auctions);
          if (!body || !auctions || (body.currency !== undefined && body.currency !== 'USD'))
            return;
          const days = auctions[symbol];
          if (days !== undefined && !Array.isArray(days)) return;
          for (const value of days ?? []) {
            const day = record(value);
            if (typeof day?.d !== 'string') return;
            if (day.d !== sessionDate) continue;
            if (!Array.isArray(day.o)) return;
            for (const entry of day.o) {
              const auction = record(entry);
              if (typeof auction?.x !== 'string' || typeof auction.c !== 'string') return;
              // Alpaca Market Data FAQ: c=Q is Market Center Official Open (not c=O).
              // Alpaca's SIP Exchange enum: x=Q is NASDAQ OMX.
              if (auction.x !== 'Q' || auction.c !== 'Q') continue;
              const at = auctionTime(auction.t);
              if (!at || easternMinute(at.ms).slice(0, 10) !== sessionDate) return;
              if (at.ms < scheduledOpenAtMs) continue;
              if (at.ms > endMs || (at.ms === endMs && at.subMs > 0)) return;
              if (typeof auction.p !== 'number') return;
              const priceCents = toCents(auction.p);
              if (priceCents === undefined || (candidate && candidate.price !== auction.p)) return;
              if (!candidate || at.ms < candidate.openedAtMs) {
                candidate = { price: auction.p, priceCents, openedAtMs: at.ms };
              }
            }
          }

          const token = body.next_page_token;
          if (token === null) {
            if (!candidate) return;
            const observedAtMs = nowMs();
            if (
              !validMs(observedAtMs) ||
              observedAtMs < requestedAtMs ||
              observedAtMs >= expiresAtMs
            )
              return;
            return {
              symbol,
              sessionDate,
              openedAtMs: candidate.openedAtMs,
              observedAtMs,
              priceCents: candidate.priceCents,
              splitEpoch,
            };
          }
          if (typeof token !== 'string' || !token || tokens.has(token)) return;
          tokens.add(token);
          url.searchParams.set('page_token', token);
        }
      } catch {
        return undefined;
      }
    },
  };
}
