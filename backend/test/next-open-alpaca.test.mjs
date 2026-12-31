import assert from 'node:assert/strict';
import test from 'node:test';
import adapter from '../dist/trading/next-open-alpaca.js';

const { createAlpacaNextOpenSource } = adapter;
const sessionDate = '2025-11-28';
const scheduledOpenAtMs = Date.parse('2025-11-28T14:30:00Z');
const expiresAtMs = Date.parse('2025-11-28T18:00:00Z');
const target = { sessionDate, scheduledOpenAtMs, expiresAtMs };
const official = { c: 'Q', x: 'Q', p: 123.45, t: '2025-11-28T14:30:01.475216565Z' };
const day = (o, d = sessionDate, c = []) => ({ d, o, c });
const payload = (rows, next_page_token = null) => ({ auctions: { AAPL: rows }, next_page_token });

function mock(replies, options = {}) {
  const requests = [];
  const source = createAlpacaNextOpenSource({
    keyId: 'test-key',
    secretKey: 'test-secret',
    nowMs: () => Date.parse('2025-11-28T15:00:00Z'),
    getReviewedBasis: () => 'AAPL:basis-1',
    fetcher: async (url, init) => {
      const index = requests.push({ url: new globalThis.URL(url), init }) - 1;
      if (index >= replies.length) throw new Error('Unexpected request');
      const reply = replies[index];
      if (reply instanceof Error) throw reply;
      return reply instanceof globalThis.Response ? reply : globalThis.Response.json(reply);
    },
    ...options,
  });
  return { source, requests };
}

function assertRead({ url, init }, endpoint) {
  assert.equal(url.origin + url.pathname, endpoint);
  assert.equal(init.method, 'GET');
  assert.equal(init.redirect, 'error');
  assert.ok(init.signal);
  assert.deepEqual(init.headers, {
    'APCA-API-KEY-ID': 'test-key',
    'APCA-API-SECRET-KEY': 'test-secret',
  });
  assert.equal(init.body, undefined);
}

test('calendar uses regular hours, not extended hours, and respects the early close', async () => {
  const { source, requests } = mock([
    [
      { date: '2025-12-01', open: '09:30', close: '16:00' },
      {
        date: sessionDate,
        open: '09:30',
        close: '13:00',
        session_open: '0400',
        session_close: '2000',
      },
    ],
  ]);
  // Nov 27 is absent (Thanksgiving); 01:00 UTC is still Nov 26 in Boston.
  assert.deepEqual(await source.targetAfter(Date.parse('2025-11-27T01:00:00Z')), target);
  assert.equal(requests.length, 1);
  assertRead(requests[0], 'https://paper-api.alpaca.markets/v2/calendar');
  assert.deepEqual(Object.fromEntries(requests[0].url.searchParams), {
    start: '2025-11-26',
    end: '2025-12-10',
    date_type: 'TRADING',
  });
});

test('calendar chooses a strictly future open across both DST changes', async () => {
  for (const [from, next, utcHour] of [
    ['2025-03-07', '2025-03-10', '13'],
    ['2025-10-31', '2025-11-03', '14'],
  ]) {
    const rows = [next, from].map((date) => ({ date, open: '09:30', close: '16:00' }));
    const { source } = mock([rows]);
    const oldHour = utcHour === '13' ? '14' : '13';
    assert.deepEqual(await source.targetAfter(Date.parse(`${from}T${oldHour}:30:00Z`)), {
      sessionDate: next,
      scheduledOpenAtMs: Date.parse(`${next}T${utcHour}:30:00Z`),
      expiresAtMs: Date.parse(`${next}T${utcHour === '13' ? '20' : '21'}:00:00Z`),
    });
  }
});

test('calendar is unavailable on empty, invalid, conflicting, or unauthorized responses', async () => {
  const row = { date: sessionDate, open: '09:30', close: '13:00' };
  for (const reply of [
    [],
    [row, { ...row, open: '10:00' }],
    [{ ...row, open: '0930' }],
    new globalThis.Response(null, { status: 403 }),
    new globalThis.Response('not JSON'),
  ]) {
    const { source } = mock([reply]);
    assert.equal(await source.targetAfter(scheduledOpenAtMs - 1), undefined);
  }
});

test('uses only the session’s Nasdaq official open, with event and observation clocks kept separate', async () => {
  const requested = Date.parse('2025-11-28T15:00:00Z');
  const observed = requested + 2_000;
  const times = [requested, observed];
  const basisRequests = [];
  const { source, requests } = mock(
    [
      payload([
        day([official, { ...official, p: 9 }], '2025-11-26'),
        day(
          [
            { ...official, t: '2025-11-28T14:29:59.999999999Z', p: 90 },
            { ...official, x: 'P', p: 91 },
            { ...official, c: 'O', p: 92 },
            { ...official, t: '2025-11-28T09:40:00.475216565-05:00', p: 123.455 },
          ],
          sessionDate,
          [{ ...official, p: 93 }]
        ),
      ]),
    ],
    {
      nowMs: () => times.shift(),
      getReviewedBasis: (...args) => (basisRequests.push(args), 'AAPL:basis-7'),
    }
  );
  assert.deepEqual(await source.opening('AAPL', target), {
    symbol: 'AAPL',
    sessionDate,
    openedAtMs: Date.parse('2025-11-28T14:40:00.475Z'),
    observedAtMs: observed,
    priceCents: 12346,
    splitEpoch: 'AAPL:basis-7',
  });
  assert.deepEqual(basisRequests, [['AAPL', sessionDate]]);
  assert.equal(requests.length, 1);
  assertRead(requests[0], 'https://data.alpaca.markets/v2/stocks/auctions');
  assert.deepEqual(Object.fromEntries(requests[0].url.searchParams), {
    symbols: 'AAPL',
    feed: 'sip',
    currency: 'USD',
    asof: sessionDate,
    start: '2025-11-28T14:30:00.000Z',
    end: '2025-11-28T14:44:59.000Z',
  });
});

test('does not fetch before the safe SIP window, at expiry, outside AAPL, or without a reviewed basis', async () => {
  for (const [symbol, clock, basis] of [
    ['AAPL', scheduledOpenAtMs + 15 * 60_000, 'ok'],
    ['AAPL', expiresAtMs, 'ok'],
    ['MSFT', scheduledOpenAtMs + 30 * 60_000, 'ok'],
    ['AAPL', scheduledOpenAtMs + 30 * 60_000, undefined],
    ['AAPL', scheduledOpenAtMs + 30 * 60_000, ''],
  ]) {
    const { source, requests } = mock([], { nowMs: () => clock, getReviewedBasis: () => basis });
    assert.equal(await source.opening(symbol, target), undefined);
    assert.equal(requests.length, 0);
  }
});

test('scans all pages for conflicting prices and takes the earliest event when the price agrees', async () => {
  const later = { ...official, t: '2025-11-28T14:31:00Z' };
  for (const [otherPrice, success] of [
    [official.p, true],
    [123.451, false],
  ]) {
    const { source, requests } = mock([
      payload([day([later])], 'page&value=two'),
      payload([day([{ ...official, p: otherPrice }])]),
    ]);
    const opening = await source.opening('AAPL', target);
    assert.equal(opening?.openedAtMs, success ? Date.parse(official.t) : undefined);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].url.searchParams.has('page_token'), false);
    assert.equal(requests[1].url.searchParams.get('page_token'), 'page&value=two');
    assert.equal(requests[0].url.searchParams.get('end'), requests[1].url.searchParams.get('end'));
    assertRead(requests[1], 'https://data.alpaca.markets/v2/stocks/auctions');
  }
});

test('fails closed rather than using ineligible, unavailable, malformed, or incomplete auction data', async () => {
  const complete = payload([day([official])]);
  for (const replies of [
    [payload([day([], sessionDate, [official])])],
    [payload([day([{ ...official, t: '2025-11-28T14:29:59.999999999Z' }])])],
    [payload([day([{ ...official, t: '2025-11-28T14:44:59.000000001Z' }])])],
    [payload([day([{ ...official, t: '2025-11-31T14:30:01Z' }])])],
    [payload([day([{ ...official, p: '123.45' }])])],
    [{ ...complete, currency: 'EUR' }],
    [payload([day([official])], 'repeat'), payload([day([])], 'repeat')],
    [payload([day([official])], 'next'), new globalThis.Response(null, { status: 429 })],
    [
      new globalThis.Response(null, {
        status: 302,
        headers: { location: 'https://other.invalid/' },
      }),
    ],
    [new Error('connection failed')],
  ]) {
    const { source, requests } = mock(replies);
    assert.equal(await source.opening('AAPL', target), undefined);
    assert.equal(requests.length, replies.length);
  }
});

test('a benchmark received at expiry is unavailable even if the official open is eligible', async () => {
  const times = [expiresAtMs - 1, expiresAtMs];
  const { source, requests } = mock([payload([day([official])])], { nowMs: () => times.shift() });
  assert.equal(await source.opening('AAPL', target), undefined);
  assert.equal(requests.length, 1);
});
