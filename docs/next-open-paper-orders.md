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

## RabbitMQ delivery (NEXUS-23)

Pass `-RabbitMQ` to the launcher to use `docker-compose.next-open-rabbitmq.yml`. It starts a **Nexus-owned** broker with a named volume and no published host port. The bundled credentials are for isolated local development only. The backend selects this transport when `NEXT_OPEN_RABBITMQ_URL` is set; otherwise it keeps inline settlement. Run one backend/poller in either mode. A broker outage never switches execution to inline and does not gate HTTP admission. Use the same overlay when operating the Compose project; deleting the volume is not part of a normal restart.

- Mongo remains authoritative. The 30-second poller captures observations for all currently open pending sessions, even behind a parked head. It then dispatches up to 100 eligible account heads as versioned jobs containing references, not prices or instructions to the broker. Broker failure or a missing message leaves Mongo pending for recovery. A timely durable observation can still fill after the market cutoff; a missing one cannot be backfilled after cutoff.
- `nexus.next-open.settle.v1` is durable, with persistent messages, mandatory routing and publisher confirms. Capacity is capped at 1,000 ready messages and about 4 MB; overflow rejects publications. A five-second confirm timeout is treated as an uncertain publish. Broker setup also has a deadline so stalled channel or consumer registration does not stop reconnects. A short in-memory suppression window reduces duplicate publishes without making RabbitMQ the source of truth.
- One exclusive consumer uses prefetch 1. A positive ack follows the terminal Mongo result (including an already-terminal duplicate). Mongo checks the active account head inside the settlement transaction; a later order cannot spend the balance first just because its message arrives first. Losing an ack can redeliver a job but cannot apply a second debit. This is at-least-once delivery with an idempotent ledger, not exactly-once messaging or a highly available broker.
- Handler failures retry in place after 500 ms and 2 s. Invalid envelopes and exhausted failures go to `nexus.next-open.dead.v1` via confirmed publish. An exhausted valid order is parked in Mongo and remains pending without a ledger mutation. A parked head blocks its own portfolio, not other portfolios. If dead-letter publication or Mongo parking fails, the consumer disconnects without acknowledging the input. The retry budget is per delivery: a crash or failed parking can replay attempts and produce more than one diagnostic. The dead-letter queue retains up to 1,000 records and is not the parking authority.

### Diagnose and replay a parked order

Inspect dead-letter diagnostics with an authorized broker client and look for `dispatchParkedAtMs` on the pending document in `paper_next_open_orders_v1`. Fix the underlying problem first. Clear **only** the verified pending order's parking marker with a majority write; the poller will redispatch it from Mongo. Do not copy raw broker messages back into the work queue or edit the order, its timestamp, its observation, or the account balance.

```javascript
// In mongosh, connected to this Nexus deployment's database:
db.paper_next_open_orders_v1.updateOne(
  { portfolioId: '<portfolio ID>', orderId: '<order ID>', status: 'pending',
    dispatchParkedAtMs: { $exists: true } },
  { $unset: { dispatchParkedAtMs: '' } },
  { writeConcern: { w: 'majority' } }
)
```

### Verify without Alpaca credentials

From `backend/`, run `npm run build` and `node --test test/next-open-rabbitmq.test.mjs`. The suite creates and removes a disposable Compose project with a RabbitMQ broker and a transaction-capable Mongo ledger. It uses a synthetic clock and opening record, not the pilot account. The full `npm test` also runs this suite.
