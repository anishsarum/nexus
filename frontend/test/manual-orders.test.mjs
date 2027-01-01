import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { after, before, test } from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import react from '@vitejs/plugin-react';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';

const sessionDate = '2025-02-07';
const displayDate = '2025-02-10';
const token = `fixture.${Buffer.from(JSON.stringify({ userId: 'manual-order-test' })).toString('base64url')}.fixture`;
let server;
let origin;
let browser;

before(async () => {
  process.env.VITE_NEXT_OPEN_PAPER = 'false';
  // Use Vite without its production API proxies. All API traffic is fulfilled in the browser.
  server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    envFile: false,
    plugins: [react()],
    server: { host: '127.0.0.1', port: 0 },
  });
  await server.listen();
  origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({
    channel: process.env.BROWSER_CHANNEL || undefined,
    args: ['--disable-background-networking'],
  });
});

after(async () => {
  await browser?.close();
  await server?.close();
});

const initialPortfolio = {
  cash: 1000,
  holdings: [{ symbol: 'AAPL', quantity: 3, avgPrice: 100 }],
};

async function openFixture(t, width, { loseReceipt = false, firstPrice } = {}) {
  const context = await browser.newContext({
    viewport: { width, height: 800 },
    serviceWorkers: 'block',
  });
  t.after(() => context.close());
  await context.addInitScript((value) => globalThis.localStorage.setItem('token', value), token);
  if (firstPrice) {
    await context.addInitScript(() => {
      const fetch = globalThis.fetch;
      globalThis.fetch = (url, init) =>
        typeof url === 'string' && url.endsWith('/stock/AAPL/price')
          ? fetch(url, { ...init, signal: undefined })
          : fetch(url, init);
    });
  }
  const orders = [];
  const unexpected = [];
  let portfolioReads = 0;
  let portfolio = initialPortfolio;
  const receipts = new Map();
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    const { pathname } = url;
    if (pathname === '/api/v1/portfolio' && request.method() === 'GET') {
      portfolioReads++;
      return route.fulfill({ json: portfolio });
    }
    if (/^\/api\/v1\/portfolio\/(buy|sell)$/.test(pathname) && request.method() === 'POST') {
      const side = pathname.split('/').at(-1);
      const body = request.postDataJSON();
      const { orderId, symbol, quantity } = body;
      orders.push({ side, body, authorization: request.headers().authorization });
      if (receipts.has(orderId)) return route.fulfill({ json: receipts.get(orderId) });
      if (orders.length === 1 && !loseReceipt) {
        return route.fulfill({
          status: 503,
          json: {
            code: 'QUOTE_UNAVAILABLE',
            error: 'The latest completed session close is unavailable. Try again.',
          },
        });
      }
      const priceCents = 12307;
      const notionalCents = priceCents * quantity;
      const direction = side === 'buy' ? 1 : -1;
      const remaining = initialPortfolio.holdings[0].quantity + direction * quantity;
      portfolio = {
        cash: initialPortfolio.cash - (direction * notionalCents) / 100,
        holdings: remaining ? [{ ...initialPortfolio.holdings[0], quantity: remaining }] : [],
      };
      const receipt = {
        orderId,
        fill: {
          side,
          symbol,
          quantity,
          priceCents,
          notionalCents,
          sessionDate,
          closedAt: `${sessionDate}T21:00:00.000Z`,
        },
        portfolio,
      };
      receipts.set(orderId, receipt);
      if (orders.length === 1 && loseReceipt) return route.abort('failed');
      return route.fulfill({ json: receipt });
    }
    const fixtures = {
      '/api/v1/watchlist': [],
      '/pyapi/api/tickers': [{ symbol: 'AAPL' }, { symbol: 'MSFT' }],
      '/pyapi/api/v1/stock/MSFT/price': { price: 250, date: '2025-02-11' },
      '/pyapi/api/v1/stock/MSFT/info': {},
      '/pyapi/api/v1/stock/MSFT/history': { history: [] },
      '/pyapi/api/v1/stock/AAPL/price': { price: 99, date: displayDate },
      '/pyapi/api/v1/stock/AAPL/info': {},
      '/pyapi/api/v1/stock/AAPL/history': { history: [] },
      '/pyapi/api/semantic-analysis': { recent_news: [], overall_sentiment: null },
      '/pyapi/api/portfolio/value': {
        assets: [{ symbol: 'AAPL', value: 297, timestamp: displayDate }],
      },
    };
    if (Object.hasOwn(fixtures, pathname) && request.method() === 'GET') {
      if (pathname === '/pyapi/api/v1/stock/AAPL/price') await firstPrice;
      return route.fulfill({ json: fixtures[pathname] });
    }
    if (/^\/(pyapi|api)\//.test(pathname)) {
      unexpected.push(`${request.method()} ${pathname}`);
      return route.abort();
    }
    return route.continue();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7500);
  t.after(() => assert.deepEqual(unexpected, []));
  return { page, orders, portfolioReads: () => portfolioReads, commits: () => receipts.size };
}

const unavailable = 'Verified quote unavailable for AAPL. No fill was made. Retry the same order.';

function assertSameOrder(orders, side, quantity) {
  assert.equal(orders.length, 2);
  const [{ body }] = orders;
  assert.match(
    body.orderId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
  );
  const expected = {
    side,
    body: { orderId: body.orderId, symbol: 'AAPL', quantity },
    authorization: `Bearer ${token}`,
  };
  assert.deepEqual(orders, [expected, expected]);
}

for (const [action, width, receipt] of [
  ['Buy', 1280, 'Bought'],
  ['Sell', 320, 'Sold'],
]) {
  test(`dashboard ${action}: unavailable, then committed fill on same-order retry (${width}px)`, async (t) => {
    const { page, orders } = await openFixture(t, width);
    await page.goto(`${origin}/dashboard`);
    await page.getByRole('combobox', { name: 'Stock Symbol' }).fill('AAPL');
    await page.getByRole('option', { name: 'AAPL' }).click();
    await page.getByText('Indicative Price', { exact: true }).waitFor();
    await page.getByText(displayDate, { exact: true }).waitFor();
    const form = page.getByRole('form', { name: 'Trade AAPL' });
    const quantity = form.getByRole('spinbutton', { name: 'Quantity' });
    await quantity.fill('2');
    await form.getByText('Indicative total: $198.00', { exact: true }).waitFor();
    const submit = form.getByRole('button', { name: action, exact: true });
    await submit.click();
    const error = form.getByRole('alert').getByText(unavailable, { exact: true });
    await error.waitFor();
    const bounds = await error.boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width);
    assert.equal(await quantity.inputValue(), '2');
    const status = form.getByRole('status');
    assert.equal(await status.textContent(), '');
    await submit.click();
    await status
      .getByText(`${receipt} 2 AAPL at $123.07 per share. Exchange session: ${sessionDate}.`, {
        exact: true,
      })
      .waitFor();
    assert.equal(await form.getByRole('alert').textContent(), '');
    assertSameOrder(orders, action.toLowerCase(), 2);
  });
}

test('ticker draft disables old trading and a late price cannot replace the selected quote', async (t) => {
  const oldPrice = Promise.withResolvers();
  t.after(() => oldPrice.resolve());
  const { page, orders } = await openFixture(t, 1280, { firstPrice: oldPrice.promise });
  await page.goto(`${origin}/dashboard`);
  const search = page.getByRole('combobox', { name: 'Stock Symbol' });
  await search.fill('AAPL');
  await page.getByRole('option', { name: 'AAPL' }).click();
  await page.getByRole('form', { name: 'Trade AAPL' }).getByRole('spinbutton').fill('2');
  await search.fill('MSFT');
  await page.getByText('Select or confirm the ticker before placing an order.').waitFor();
  assert.equal(await page.getByRole('form', { name: 'Trade AAPL' }).count(), 0);
  await page.getByRole('option', { name: 'MSFT' }).click();
  const form = page.getByRole('form', { name: 'Trade MSFT' });
  assert.equal(await form.getByRole('spinbutton').inputValue(), '0');
  await form.getByRole('spinbutton').fill('1');
  await form.getByText('Indicative total: $250.00', { exact: true }).waitFor();
  const late = page.waitForResponse('**/pyapi/api/v1/stock/AAPL/price');
  oldPrice.resolve();
  await (await late).finished();
  assert.ok(await form.getByText('Indicative total: $250.00', { exact: true }).isVisible());
  assert.deepEqual(orders, []);
});

test('lost committed response, reload and retry show one original receipt', async (t) => {
  const { page, orders, commits } = await openFixture(t, 1280, { loseReceipt: true });
  await page.goto(`${origin}/dashboard`);
  async function buy() {
    await page.getByRole('combobox', { name: 'Stock Symbol' }).fill('AAPL');
    await page.getByRole('option', { name: 'AAPL' }).click();
    const form = page.getByRole('form', { name: 'Trade AAPL' });
    await form.getByRole('spinbutton').fill('2');
    await form.getByRole('button', { name: 'Buy' }).click();
    return form;
  }
  await (await buy()).getByText('Order status is unconfirmed. Retry the same order.').waitFor();
  assert.equal(commits(), 1);
  await page.reload();
  await (await buy())
    .getByText(`Bought 2 AAPL at $123.07 per share. Exchange session: ${sessionDate}.`)
    .waitFor();
  assertSameOrder(orders, 'buy', 2);
  assert.equal(commits(), 1);
});

test('portfolio Sell All: 503 leaves cash and holdings intact; retry refreshes after fill (320px)', async (t) => {
  const { page, orders, portfolioReads } = await openFixture(t, 320);
  await page.goto(`${origin}/portfolio`);
  const holdings = page.getByRole('region', { name: 'Holdings' });
  const row = holdings
    .getByRole('row')
    .filter({ has: page.getByRole('rowheader', { name: 'AAPL' }) });
  await holdings.getByRole('columnheader', { name: 'Indicative Value' }).waitFor();
  await row.getByRole('cell', { name: '$297.00', exact: true }).waitFor();
  await holdings.focus();
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(
    () => globalThis.document.querySelector('[aria-label="Holdings"]').scrollLeft > 0
  );
  const sellAll = row.getByRole('button', { name: 'Sell all AAPL' });
  const readsBeforeSell = portfolioReads();
  await sellAll.click();
  await page.getByRole('alert').getByText(unavailable, { exact: true }).waitFor();
  assert.equal(portfolioReads(), readsBeforeSell);
  assert.ok(await row.getByRole('cell', { name: '3', exact: true }).isVisible());
  assert.ok(await page.getByText('$1,000.00', { exact: true }).isVisible());
  assert.equal(await page.locator('main').getByRole('status').textContent(), '');
  await page.reload();
  await sellAll.click();
  await page
    .locator('main')
    .getByRole('status')
    .getByText(`Sold 3 AAPL at $123.07 per share. Exchange session: ${sessionDate}.`, {
      exact: true,
    })
    .waitFor();
  await page.getByText('No holdings yet.').waitFor();
  await page.getByText('$1,369.21', { exact: true }).waitFor();
  assert.equal(portfolioReads(), readsBeforeSell + 2);
  assertSameOrder(orders, 'sell', 3);
});
