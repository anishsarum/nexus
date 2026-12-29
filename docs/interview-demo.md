# Keyless interview demo (NEXUS-6)

From a clean checkout, with Node.js 22+, npm, and a running local Docker Engine
or Docker Desktop with Compose v2.20+:

```sh
cd backend
npm ci
npm run interview:demo
```

The first run may download Docker images and npm/Python packages. There are no
market-data credentials, `.env` files, browser steps, or existing databases to
configure. CI runs the same integration script after building the backend.

## What to show

1. **Manual orders.** The demo submits actual HTTP buys and a sell to the
   shared Node paper-trading router. Missing and invalid tokens get `401`
   without fetching a quote. At the fixed cutoff `2025-11-29T16:00:00Z`, the
   first buy fills two synthetic `NXS` shares at **$25.00** using the Black
   Friday close (`2025-11-28T18:00:00Z`). The next buy and sell hit Redis. The
   script deletes only `interview:execution-close:NXS` and submits a fourth
   order, which gets the identical quote from Mongo and repopulates Redis.
2. **Fail closed.** The script replaces the cached close with a plausible
   prior-session close. A new sell gets `503 QUOTE_UNAVAILABLE`, with cash
   still **$99,925.00**, three shares still held, and no order outcome written.
   It also checks that a close published after the cutoff and a mismatched
   split basis fail the same way. The final quote counters are **5 Redis hits,
   2 Mongo reads, 0 upstream requests**. The backend API suite also verifies
   that the regular Node app refuses to start without a nonblank `JWT_SECRET`.
3. **Strategy replay.** The existing replay CLI runs twice and produces
   identical JSON. On Feb 3–5, 2025, it skips for `MACD_WARMUP`. At the Feb 6
   close it signals `BULLISH_MACD_AND_SENTIMENT` using `early-positive` only;
   the other article was not yet available. It fills one share at **$104.50**
   at the Feb 7 **14:30 UTC** open, not at the decision close. It then skips
   `ALREADY_HOLDING` at the Feb 7 close and ends with **$895.50** and one share.
   Use `npm run replay:demo` from `backend/` for the full replay report without
   Docker. The replay has its own fixture and starting portfolio.

## Isolation and cleanup

The demo reuses the disposable Mongo replica set from the backend tests and
adds Redis and a separate FastAPI process. Each run gets its own Compose
project, network, and volumes. Mongo and FastAPI use automatically assigned
loopback ports; Redis has no published port. The Node HTTP server binds only
to loopback and signs a token locally with a throwaway JWT secret.

The demo FastAPI process seeds one synthetic close in Mongo during startup.
Its `/ready` endpoint checks Mongo and Redis; the runner stops Redis at the end
and verifies readiness changes from `200` to `503`. Its fixture reader fetches the
raw close from Redis or reads it from Mongo and caches it. Either way the real
FastAPI quote route calls the same `select_quote` for exchange calendar,
publication cutoff, and split-basis validation. The demo counts and blocks
outbound sends by the execution provider's HTTP client before network I/O. The
fixed clocks, fixture reader, and counters exist only in the demo launchers:
there is no production switch for them. Normal trading still requires a
[verified execution feed](execution-feed.md) and fails closed without one.

The runner closes Node/Mongo connections and runs Compose teardown even when
an assertion or startup fails. If forcibly interrupted, use the project name
printed by the runner and run this from `backend/`:

```sh
docker compose -f test/compose.mongo.yml -f test/compose.interview.yml -p "<reported-project-name>" down --volumes --rmi local
```
