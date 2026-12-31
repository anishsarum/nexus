# Delayed next-open paper orders

NEXUS-25 implements the replacement for the last-final-close proposal (NEXUS-18). In this mode an authenticated user accepts an AAPL buy/sell instruction before an eligible session, then Nexus uses the observed Nasdaq regular-session official opening print as a simulation benchmark. No order is ever sent to Alpaca. The account is separate from the legacy last-close account and from replay. The normal dashboard's legacy portfolio route is disabled when next-open mode is on; use **Next-open Paper Orders**. The order request binds the displayed target session so an unconfirmed retry cannot silently roll to another date.

## Run locally

Use PowerShell 7 and Docker Compose 2.30+. From the `next-open` worktree, run this in your own terminal:

```powershell
pwsh -NoProfile -File ./scripts/start-next-open.ps1 -AlpacaEnvFile ../feed-spike/.env
```

This starts the separate `nexus-next-open-smoke` project with an empty reviewed-basis file. You can submit an order, but it cannot fill. For the pilot, pass `-ReviewedBasisFile` with the path to your independently reviewed JSON file; this uses a different Compose project and database volume. The launcher uses an existing `JWT_SECRET` or generates a temporary one, so you may need to sign in again after restarting. Credentials go only to Node, and ports bind to loopback.

Open `http://localhost:3031` (or pass `-Port` to the launcher), create a local account and select **Next-open Paper Orders**. A submitted order stays pending until its eligible opening record can be observed and processed. Check **market open**, **observed**, and **recorded** as separate times. `docker compose` with the same options and `down` stops the stack without deleting its volume. `down --volumes` resets only that disposable project, including sign-ins and order history, if you intentionally want to start over. Avoid unredacted `docker compose config` with credentials.

## What must be reviewed

The basis file maps `AAPL:YYYY-MM-DD` to an opaque share-basis epoch. It is an **operator attestation**, not a synthetic override for the opening price. Only add a session after checking that the listing and its share basis are supported by independent corporate-action evidence and the price uses that unit. Reuse the same epoch across confirmed unchanged sessions; a verified split requires a new epoch, and old-basis holdings block trading instead of being silently reconciled. Do not auto-populate the file (or copy a prior epoch) on a missing actions response. Missing basis means no fill. A valid empty file is `{}`. If your editor replaces the file atomically, recreate the backend container so its file mount sees the new file. An unreadable or malformed file prevents startup or pauses new submissions on a running instance. This is a deliberately narrow private pilot, not a claim that Alpaca guarantees point-in-time split coverage; automated basis qualification and reconciliation remain follow-ups.

The adapter requires a matching Nasdaq `Q` venue and `Q` official-open condition in the target session's opening auctions. The Alpaca calendar is read from the paper API, in New York time; a one-minute lead is required and regular close is the observation deadline. If no qualifying opening record is observed in time, the order expires. No previous session, premarket price, raw bar or alternate provider is used. The source may correct a recorded price later; the first accepted durable observation is frozen for this simulation, not advertised as a final corrected price. No cash or shares are reserved: the transaction checks funds and holdings once the opening observation exists and records a rejection if insufficient.

A read-only authenticated check confirmed a Nasdaq official-open record for AAPL on 2025-11-26, 2025-11-28 (early close), and 2025-12-01. The calendar skipped Thanksgiving and the weekend. The check confirms these endpoint shapes and account access, not an actual future-open lifecycle or complete corporate-action coverage. No licensed prices are included here.

## RabbitMQ delivery seam (NEXUS-23)

The inline poller reads durable pending orders in acceptance order within a session, persists the first usable observation, and dispatches versioned `settle-next-open` jobs through `NextOpenJobDelivery`. Jobs carry the order ID, portfolio ID, symbol and target session. The same `handle` function can run in a RabbitMQ consumer; it reads the durable observation and writes any terminal result and portfolio atomically. Reprocessing the same IDs cannot debit the account twice. An absent job or failed publish is recoverable because the pending Mongo order is the dispatch source.

The next step is a small producer/consumer adapter: confirm publication, acknowledge only after the handler succeeds, use bounded retry/backoff and dead-letter routing, and test a broker restart and a lost acknowledgement against the real disposable Mongo ledger. Delivery order matters when orders compete for one balance; use a serial consumer initially or partition and serialize by account. This version uses one poller and inline delivery, not RabbitMQ. Scheduled strategy submission is a separate feature; it should reuse this order boundary rather than bypass it.
