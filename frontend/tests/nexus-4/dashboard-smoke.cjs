/* global process, __dirname, sessionStorage, localStorage, URL, window, document, innerWidth */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { before, after, test } = require('node:test');
const { chromium } = require('playwright-core');

const origin = 'http://nexus.test';
const buildDir = path.resolve(__dirname, '../../build');
const dummyToken = 'nexus-4-mock-token';
const scores = { positive: 0.8, neutral: 0.1, negative: 0.1 };
const label = { AAPL: 'Apple Fixture', MSFT: 'Microsoft Fixture', QQQ: 'QQQ Fixture' };
let browser;
let shell;

before(async () => {
  const html = await fs.readFile(path.join(buildDir, 'index.html'), 'utf8');
  // The real build and assets, without the external font links.
  shell = html.replace(/<link\b[^>]*>/g, '');
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || undefined });
});
after(async () => browser?.close());

const deferred = () => Promise.withResolvers();
const json = (route, data, status = 200) => route.fulfill({ json: data, status });
const tickers = () => [
  { symbol: 'AAPL', name: 'Apple Watchlist' },
  { symbol: 'MSFT', name: 'Microsoft Watchlist' },
];

async function mock(
  t,
  { width = 1280, authenticated = true, intercept, failFirstWatchlist = false } = {}
) {
  const context = await browser.newContext({
    viewport: { width, height: 900 },
    colorScheme: 'light',
    serviceWorkers: 'block',
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const unexpected = [];
  const requests = [];
  const historyRequests = [];
  let watchlist = tickers();
  let loginAttempts = 0;
  page.on('pageerror', (error) => unexpected.push(error.message));
  // Seed storage just once; logout and reload must use the app's persisted state.
  if (authenticated) {
    await context.addInitScript((token) => {
      if (!sessionStorage.getItem('mock-seeded')) {
        sessionStorage.setItem('mock-seeded', 'true');
        localStorage.setItem('token', token);
      }
    }, dummyToken);
  }
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const pathname = url.pathname;
    try {
      if (url.origin !== origin) throw new Error(`Unexpected external request: ${url}`);
      if (
        pathname.startsWith('/assets/') ||
        /^\/trading_background_(light|dark)\.jpg$/.test(pathname)
      ) {
        return await route.fulfill({ path: path.join(buildDir, pathname) });
      }
      if (request.resourceType() === 'document') {
        return await route.fulfill({ contentType: 'text/html', body: shell });
      }
      requests.push(`${method} ${pathname}`);
      if (pathname === '/api/v1/auth/login' && method === 'POST') {
        assert.deepEqual(request.postDataJSON(), {
          email: 'mock@example.test',
          password: 'fixture-only',
        });
        return await (++loginAttempts === 1
          ? json(route, { error: 'Mock sign-in rejected' }, 401)
          : json(route, { token: dummyToken }));
      }
      if (pathname.startsWith('/api/v1/') || pathname.startsWith('/pyapi/api/v1/stock/')) {
        assert.equal(request.headers().authorization, `Bearer ${dummyToken}`);
      }
      if (pathname === '/api/v1/portfolio' && method === 'GET')
        return await json(route, { cash: 10000, holdings: [] });
      if (pathname === '/api/v1/watchlist' && method === 'GET') {
        if (failFirstWatchlist) {
          failFirstWatchlist = false;
          return await json(route, { error: 'Offline' }, 503);
        }
        return await json(route, watchlist);
      }
      if (pathname === '/api/v1/watchlist' && method === 'POST') {
        const body = request.postDataJSON();
        watchlist = watchlist.some(({ symbol }) => symbol === body.symbol)
          ? watchlist.filter(({ symbol }) => symbol !== body.symbol)
          : [...watchlist, body];
        return await json(route, { assets: watchlist });
      }
      if (pathname.startsWith('/api/v1/watchlist/') && method === 'DELETE') {
        watchlist = watchlist.filter(({ symbol }) => symbol !== pathname.split('/').pop());
        return await json(route, watchlist);
      }
      const stock = /^\/pyapi\/api\/v1\/stock\/([^/]+)\/(price|info|history)$/.exec(pathname);
      if (stock?.[2] === 'history') historyRequests.push(url.search);
      const fixture = await intercept?.(url);
      if (fixture) return await json(route, fixture.data, fixture.status);
      if (pathname === '/pyapi/api/tickers')
        return await json(route, [...tickers(), { symbol: 'QQQ' }]);
      if (stock) {
        const [, symbol, kind] = stock;
        assert.ok(label[symbol], `Unexpected symbol: ${symbol}`);
        if (kind === 'price')
          return await json(route, {
            price: symbol === 'AAPL' ? 11111 : 22222,
            date: '2025-01-03',
          });
        if (kind === 'info') return await json(route, { shortName: label[symbol] });
        return await json(route, historyData(symbol, 12345));
      }
      if (pathname === '/pyapi/api/semantic-analysis')
        return await json(route, sentiment(url.searchParams.get('symbol')));
      throw new Error(`Unexpected request: ${method} ${url}`);
    } catch (error) {
      unexpected.push(error.message);
      await route.abort().catch(() => {});
    }
  });
  t.after(async () => {
    await context.close();
    assert.deepEqual(unexpected, []);
  });
  return { page, requests, historyRequests };
}

const historyData = (symbol, close) => ({
  history: [{ "('Date', '')": '2025-01-03', [`('Close', '${symbol}')`]: close }],
});
const sentiment = (symbol) => ({
  recent_news: [
    {
      headline: `${symbol} fixture headline`,
      source: 'Mock',
      url: `${origin}/unused`,
      datetime: 1735862400,
      finbert_sentiment: { sentiment: 'positive', scores },
    },
  ],
  overall_sentiment: { label: 'positive', scores },
});
const visible = (locator) => locator.waitFor({ state: 'visible' });
const hidden = (locator) => locator.waitFor({ state: 'hidden' });
const status = (page, message) => page.getByRole('status').filter({ hasText: message });
const input = (page) => page.getByRole('combobox', { name: 'Stock Symbol' });
const watchlistRow = (page, symbol) =>
  page.getByRole('button', { name: new RegExp(`^${symbol} .*Watchlist$`) });
const valueIs = (locator, value) =>
  locator.evaluate((element, expected) => {
    if (element.value !== expected) throw new Error(`Expected ${expected}; got ${element.value}`);
  }, value);

async function ignoreNetworkAbort(page) {
  // A test-only transport that records aborts but still delivers late responses.
  await page.addInitScript(() => {
    window.mockAborted = [];
    window.mockDecoded = [];
    const fetch = window.fetch;
    window.fetch = async (url, init) => {
      if (typeof url !== 'string' || !url.startsWith('/pyapi/') || !init?.signal)
        return fetch(url, init);
      const { signal, ...options } = init;
      signal.addEventListener('abort', () => window.mockAborted.push(url), { once: true });
      const response = await fetch(url, options);
      const decode = response.json.bind(response);
      response.json = async () => {
        const data = await decode();
        window.mockDecoded.push(url);
        return data;
      };
      return response;
    };
  });
}

test('watchlist/search switching and range refetch ignore obsolete success and failure', async (t) => {
  const oldTicker = deferred();
  const oldRange = deferred();
  const slowInfo = deferred();
  const { page, requests, historyRequests } = await mock(t, {
    intercept: async (url) => {
      const pathname = url.pathname;
      if (pathname.endsWith('/AAPL/price')) {
        await oldTicker.promise;
        return { data: { price: 11111 } };
      }
      if (url.searchParams.get('symbol') === 'AAPL') {
        await oldTicker.promise;
        return { data: { error: 'Obsolete news failure' }, status: 502 };
      }
      if (pathname.endsWith('/MSFT/info')) {
        await slowInfo.promise;
        return { data: { error: 'Fixture company service error' }, status: 503 };
      }
      if (pathname.endsWith('/MSFT/history') && url.searchParams.get('start') === '2000-01-03') {
        await oldRange.promise;
        return { data: historyData('MSFT', 55555) };
      }
      if (pathname.endsWith('/MSFT/history') && url.searchParams.get('end') === '2000-01-20') {
        return { data: historyData('MSFT', 77777) };
      }
      if (pathname.endsWith('/MSFT/history') && url.searchParams.get('end') === '2000-01-21') {
        return { data: { error: 'Fixture history unavailable' } }; // API may return a 200 domain error.
      }
      if (pathname.endsWith('/MSFT/history') && url.searchParams.get('start') === '2000-01-04') {
        return { data: historyData('MSFT', 66666) };
      }
    },
  });
  t.after(() => {
    oldTicker.resolve();
    oldRange.resolve();
    slowInfo.resolve();
  });
  await ignoreNetworkAbort(page);
  await page.goto(`${origin}/portfolio`);
  await watchlistRow(page, 'AAPL').click();
  await visible(status(page, 'Loading current price for AAPL'));
  await visible(status(page, 'Loading news and sentiment for AAPL'));
  await visible(page.getByText('Apple Fixture'));
  await valueIs(input(page), 'AAPL');
  await input(page).fill('msf');
  await page.getByRole('option', { name: 'MSFT' }).click();
  await valueIs(input(page), 'MSFT');
  await visible(page.getByText('22222', { exact: true }));
  await visible(page.getByText('MSFT fixture headline'));
  await hidden(page.getByText('Apple Fixture'));
  await visible(status(page, 'Loading company information for MSFT'));
  await visible(page.getByText('Historical Prices', { exact: true }));
  oldTicker.resolve();
  await page.waitForFunction(
    () =>
      window.mockDecoded.some((url) => url.endsWith('/AAPL/price')) &&
      window.mockDecoded.some((url) => url.includes('symbol=AAPL'))
  );
  assert.ok(
    await page.evaluate(() => window.mockAborted.some((url) => url.endsWith('/AAPL/price')))
  );
  assert.ok(
    await page.evaluate(() => window.mockAborted.some((url) => url.includes('symbol=AAPL')))
  );
  assert.equal(await page.getByText(/11111|Obsolete news failure/).count(), 0);

  await page.getByRole('button', { name: 'Show Raw Data' }).click();
  const raw = page.locator('pre[aria-label="Raw historical prices"]');
  await visible(raw.filter({ hasText: '12345' }));
  const otherRequestCount = requests.filter((request) =>
    /MSFT\/(price|info)$|semantic-analysis$/.test(request)
  ).length;
  const start = page.getByLabel('Start Date');
  const end = page.getByLabel('End Date');
  const slowHistoryStarted = page.waitForRequest((request) =>
    request.url().includes('start=2000-01-03')
  );
  await start.fill('2000-01-03');
  await slowHistoryStarted;
  await visible(status(page, 'Loading historical prices for MSFT'));
  await hidden(raw);
  await visible(page.getByText('22222', { exact: true }));
  await page.waitForFunction(() =>
    window.mockAborted.some((url) => url.includes('/MSFT/history?'))
  );
  await start.fill('2000-01-04');
  await visible(raw.filter({ hasText: '66666' }));
  oldRange.resolve();
  await page.waitForFunction(() =>
    window.mockDecoded.some((url) => url.includes('start=2000-01-03'))
  );
  assert.ok(
    await page.evaluate(() => window.mockAborted.some((url) => url.includes('start=2000-01-03')))
  );
  assert.equal(await raw.filter({ hasText: '55555' }).count(), 0);

  await end.fill('2000-01-20');
  await visible(raw.filter({ hasText: '77777' }));
  await end.fill('2000-01-21');
  await visible(
    status(page, 'Could not load historical prices for MSFT: Fixture history unavailable')
  );
  await hidden(raw);
  const validRequests = historyRequests.length;
  await end.fill('2000-01-04');
  await visible(status(page, 'End date must be after the start date.'));
  await hidden(status(page, 'Fixture history unavailable'));
  await end.fill('');
  await visible(status(page, 'Enter a start date and an end date.'));
  assert.equal(historyRequests.length, validRequests);
  assert.equal(
    requests.filter((request) => /MSFT\/(price|info)$|semantic-analysis$/.test(request)).length,
    otherRequestCount
  );
  slowInfo.resolve();
  await visible(
    status(page, 'Could not load company information for MSFT: Fixture company service error')
  );
  await visible(page.getByText('22222', { exact: true }));

  await input(page).focus();
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await visible(page.getByText('Select a ticker from the watchlist or enter a stock symbol.'));
  await valueIs(input(page), '');
  await hidden(page.getByText('22222', { exact: true }));
  await hidden(status(page, 'Fixture company service error'));
});

test('manual ticker entry still works when suggestions fail', async (t) => {
  const { page } = await mock(t, {
    intercept: (url) => {
      if (url.pathname.endsWith('/tickers')) return { data: { error: 'Offline' }, status: 503 };
      if (url.pathname.endsWith('/QQQ/price')) return { data: { price: null, date: '2025-01-03' } };
      if (url.pathname.endsWith('/QQQ/history')) return { data: { history: [null] } };
      return null;
    },
  });
  await page.goto(`${origin}/dashboard`);
  await visible(status(page, 'Could not load ticker suggestions. You can still enter a symbol.'));
  await input(page).fill('  qqq  ');
  await input(page).press('Enter');
  await visible(page.getByRole('heading', { name: 'QQQ Fixture' }));
  await valueIs(input(page), 'QQQ');
  await visible(status(page, 'Could not load current price for QQQ: Unexpected data format'));
  await visible(status(page, 'Could not load historical prices for QQQ: Unexpected data format'));
});

test('320px auth, theme and watchlist smoke with no page overflow', async (t) => {
  const { page } = await mock(t, { width: 320, authenticated: false, failFirstWatchlist: true });
  await page.goto(`${origin}/dashboard`);
  await page.waitForURL(`${origin}/`);
  const themeToggle = page.locator('button[data-screenshot="toggle-mode"]:visible');
  const assertTheme = async (mode) => {
    await page.waitForFunction(
      (mode) => document.documentElement.dataset.muiColorScheme === mode,
      mode
    );
    assert.equal(await page.evaluate(() => localStorage.getItem('mui-mode')), mode);
  };
  const setTheme = async (mode) => {
    await themeToggle.click();
    await page.getByRole('menuitem', { name: mode }).click();
    await assertTheme(mode.toLowerCase());
    await visible(page.locator(`div[style*="trading_background_${mode.toLowerCase()}.jpg"]`));
  };
  await setTheme('Light');
  await setTheme('Dark');
  await page.reload();
  await assertTheme('dark');
  await visible(page.locator('div[style*="trading_background_dark.jpg"]'));
  await page.goto(`${origin}/login`);
  await page.getByLabel('Email').fill('mock@example.test');
  await page.getByLabel('Password').fill('fixture-only');
  const signIn = page.getByRole('button', { name: 'Sign in' });
  await signIn.click();
  await visible(page.getByText('Mock sign-in rejected'));
  assert.equal(await page.evaluate(() => localStorage.getItem('token')), null);
  await signIn.click();
  await page.waitForURL(`${origin}/portfolio`);
  await page.getByRole('link', { name: 'Dashboard', exact: true }).click();
  await assertTheme('dark');
  await visible(page.getByRole('heading', { name: 'Market Dashboard' }));
  const showWatchlist = page.getByRole('button', { name: 'Show watchlist' });
  const hideWatchlist = page.getByRole('button', { name: 'Hide watchlist' });
  await hidden(page.getByRole('complementary', { name: 'Watchlist' }));
  await showWatchlist.click();
  await page.getByRole('button', { name: 'Retry watchlist' }).click();
  await watchlistRow(page, 'AAPL').press('Enter');
  await visible(showWatchlist);
  await visible(page.getByText('Apple Fixture'));
  await valueIs(input(page), 'AAPL');
  await visible(page.getByRole('button', { name: 'Unsubscribe from Watchlist' }));
  await showWatchlist.click();
  await page.getByRole('button', { name: 'Remove AAPL from watchlist' }).click();
  await hidden(watchlistRow(page, 'AAPL'));
  await visible(page.getByText('Apple Fixture'));
  await page.getByRole('button', { name: 'Add to Watchlist', exact: true }).click();
  await visible(page.getByRole('status').getByText('Added to Watchlist', { exact: true }));
  await visible(page.getByRole('button', { name: 'Remove AAPL from watchlist' }));
  await page.getByRole('button', { name: 'Unsubscribe from Watchlist' }).click();
  await visible(page.getByRole('status').getByText('Removed from Watchlist', { exact: true }));
  await hidden(page.getByRole('button', { name: 'Remove AAPL from watchlist' }));
  await hideWatchlist.click();
  await page.getByRole('button', { name: 'Show Raw Data' }).click();
  const raw = page.locator('pre');
  await raw.focus();
  assert.equal(await raw.evaluate((element) => element === document.activeElement), true);
  const layout = await page.evaluate(() => {
    const box = (selector) => document.querySelector(selector).getBoundingClientRect();
    const [start, end] = [...document.querySelectorAll('input[type=date]')].map((element) =>
      element.getBoundingClientRect()
    );
    return {
      pageFits: document.documentElement.scrollWidth <= innerWidth,
      dateFieldsStack:
        end.top >= start.bottom && start.left === end.left && end.right <= innerWidth,
      chartFits: box('.recharts-responsive-container').right <= innerWidth,
      logoutFits: [...document.querySelectorAll('nav button')].some(
        (button) =>
          button.textContent === 'Logout' && button.getBoundingClientRect().right <= innerWidth
      ),
    };
  });
  assert.deepEqual(layout, {
    pageFits: true,
    dateFieldsStack: true,
    chartFits: true,
    logoutFits: true,
  });
  await page.reload();
  await visible(page.getByRole('heading', { name: 'Market Dashboard' }));
  await assertTheme('dark');
  await page.getByRole('button', { name: 'Logout' }).click();
  await page.waitForURL(`${origin}/`);
  assert.equal(await page.evaluate(() => localStorage.getItem('token')), null);
  await page.goto(`${origin}/dashboard`);
  await page.waitForURL(`${origin}/`);
});
