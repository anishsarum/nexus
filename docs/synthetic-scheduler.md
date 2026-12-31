# NEXUS-22: standalone synthetic scheduler

This slice has one strategy (`macd-sentiment-v1`), one resolved configuration, one paper account, and four fixture closes with a known next session. It has no timer, server startup wiring, HTTP/UI, broker, credentials, or live feed. The caller supplies a nondecreasing clock and explicitly dispatches an occurrence. This is not a live scheduler or a replay of historical portfolios.

## Run the proof

With Docker Compose available, from the repository root:

```sh
npm ci --prefix backend
npm run build --prefix backend
node --test backend/test/synthetic-scheduler.test.mjs
```

The test uses `backend/test/compose.mongo.yml` to start a disposable Mongo replica set with a random project name and loopback port. It removes that project and its volumes at the end. It does not accept an external Mongo URL. The scheduler accepts only the `nexus_synthetic_scheduler` database name; use a disposable instance, not a live or shared cluster. A separate portfolio alone would not isolate synthetic opening observations: the next-open store keys those by symbol and session, not by account.

## Dispatch and recovery

- `backend/trading/synthetic-scheduler.ts`: `createSyntheticScheduler(connection, nowMs)` exposes `dispatch(scheduledAtMs)` and `setPaused(paused)`. Before a close is due, dispatch returns `null` without recording it. Only the first four fixture closes are supported. Redispatch the same timestamp at or after the next open to settle and reconcile that run. There is no scan for missed or unreconciled occurrences.
- `backend/trading/replay/runner.ts`: replay and the scheduler share the point-in-time decision runner. The scheduler uses the replay fixture's synthetic prices and news (mapped to `AAPL` for next-open) and reads current holdings from its isolated next-open paper account. It does not run replay fills or seed from a replay portfolio.
- `synthetic_scheduler_runs_v1`: a majority upsert keyed by strategy version, sorted config, and scheduled timestamp persists one decision, evidence, and decision timestamp. A skip records its reason (`PAUSED`, `MISSED_WINDOW`, or a strategy reason). A buy persists one UUID, exact intent, and next-open target before admission. Racing dispatchers may evaluate the signal more than once, but only the stored plan can submit.
- Admission selects the target directly from the fixture calendar using the same minimum lead time as next-open; it does not depend on a poller's cached target or roll to a different session. The next-open store deduplicates the saved UUID. The existing runner settles inline with existing risk checks and a Mongo transaction. A dispatch does not rely on a scan that started before it: it waits and requests a fresh scan. The synthetic source records when it actually captures the opening price and refuses a new capture at or after cutoff, even if a Mongo read began earlier.
- The run copies the durable paper-order outcome on redispatch; pending cannot overwrite terminal. A failure after acceptance or settlement may temporarily leave the outcome absent or stale. A prepared order with no available target records a provisional `TARGET_UNAVAILABLE` outcome; redispatch can still reconcile a concurrent on-time admission. No retry assigns a new ID or backdates an admission.
- `synthetic_scheduler_controls_v1`: the persisted pause is sampled when planning a new run. Paused occurrences are recorded as skips and are not retried on resume. Pause is not a cancellation or an atomic barrier against an in-flight decision; admitted orders and already-persisted intents continue through recovery.

## Verified trace

At `2025-02-06T21:00:00Z`, the fixture's bullish MACD and the available `early-positive` news produce a buy of one share. Mongo rejects the run-outcome write after acceptance; concurrent dispatch still leaves one recorded plan and one pending order. A fresh process recovers at `2025-02-07T14:30:00Z` while paused and fills at 10,450 cents. A second forced outcome-write failure leaves the ledger committed; another fresh process reconciles the same order after cutoff. The final account has one share and 9,989,550 cents, unchanged by another recovery. The test also verifies a strategy skip, pause/resume, a missed window, and an insufficient-cash rejection without a debit. Fixed-clock tests hold real Mongo results across the opening and cutoff: a pre-open scan cannot suppress the on-time scan, a first capture at cutoff expires without a debit, and a durably captured observation can settle at cutoff. Separate admission failures show that a fresh worker reuses the saved intent and UUID before the lead-time deadline and creates no order after cutoff. The interruptions are controlled Mongo write failures followed by fresh processes, not an OS kill or replica failover exercise.

## Remaining rollout gates

- Choose a production occurrence source, exchange calendar and clock, misfire/catch-up policy, durable recovery scan, and worker ownership/backpressure. Define restart and transient failure handling across multiple occurrences and accounts.
- Review live-data provenance and entitlement, corporate-action/basis controls, and account/environment isolation. Prove recovery, timing, and risk behavior in an authorized paper pilot, including crashes and database failover.
- Decide operational pause/cancel semantics, authorization, audit retention, alerting, and reconciliation ownership before any startup wiring or staged rollout. Broker delivery and live execution were not exercised by this slice.
