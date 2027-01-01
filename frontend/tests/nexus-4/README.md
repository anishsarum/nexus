# NEXUS-4 dashboard browser smoke

From the repository root, use Node 22+ and install the frontend dependencies and Chromium. Build the standard dashboard variant (`VITE_NEXT_OPEN_PAPER=false`):

```sh
npm --prefix frontend ci
npm --prefix frontend exec -- playwright-core install chromium
VITE_NEXT_OPEN_PAPER=false npm --prefix frontend run build
node --test frontend/tests/nexus-4/dashboard-smoke.cjs
```

To use an installed Edge or Chrome instead, set `BROWSER_CHANNEL=msedge` or `BROWSER_CHANNEL=chrome`. In PowerShell, set environment variables with `$env:NAME = 'value'`. CI installs Chromium with its system dependencies and runs this suite alongside the manual-order browser regressions.

The suite serves the build in browser interception at `http://nexus.test`, with synthetic API responses and fake credentials. It does not start Vite, use a backend, or send requests to this hostname or any third party. Unexpected requests fail the test. It checks watchlist and search selection, manual entry and clearing, date validation/refetch, late results (even if transport cancellation is ignored), scoped failures, login/logout, watchlist mutations, theme persistence, and reflow at 320 CSS pixels.
