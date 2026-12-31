# Trusted execution feed

Manual trading is disabled until FastAPI has an `EXECUTION_FEED_URL` for a trusted, operator-controlled source and the source is verified against real market sessions. The repo does not include a production feed or credentials. Yahoo remains available for display data; it is never an execution fallback.

## HTTP contract

The source serves `GET /v1/equities/{symbol}/execution-close?asOf=<UTC ISO-8601 timestamp>` under the configured base URL. The value of `asOf` is the order's effective cutoff. Example response (synthetic prices and epoch identifiers):

```json
{
  "symbol": "AAPL",
  "instrument": "EQUITY",
  "currency": "USD",
  "exchange": "NASDAQ",
  "sessionDate": "2025-11-28",
  "closedAt": "2025-11-28T18:00:00Z",
  "price": "123.45",
  "status": "final",
  "publishedAt": "2025-11-28T18:02:00Z",
  "splitEpoch": "example-basis-17",
  "currentSplitEpoch": "example-basis-17"
}
```

- `price` is the unadjusted regular-session close, not an indicative price, daily snapshot, or rescaled historical close. It must be a decimal string at most 40 characters long and round half-up to a positive safe integer number of USD cents. `status: "final"` must come from a provider contract or authoritative final publication. Do not infer finality from a clock, latest trade timestamp, or an unchanged price.
- `publishedAt` is when the finalized value was available from that source, not when a crawler fetched it or the first provisional value was published. It must be at or after `closedAt` and at or before `asOf`. Report an unavailable value if that exact latest completed session is not final at the cutoff; never substitute a prior session.
- `splitEpoch` identifies the price's share basis; `currentSplitEpoch` identifies the verified share basis in effect at `asOf`. Use ASCII letters, digits, `.`, `_`, `:`, or `-`, one to 128 characters. The ID must be stable across sessions and source restarts within one basis, change on every split or reverse split, and never be reused even if ratios later cancel. Determine it from complete effective-dated corporate-action history, not the contents of a rolling quote window. If coverage is uncertain, return unavailable; don't guess or default the ID.
- Any non-`200` upstream status is unavailable (including a bare `404`, which cannot distinguish unsupported symbols from a missing quote). FastAPI checks the listing calendar, publication cutoff, and that both epoch IDs agree. Missing, pending, unverified, or mismatched data returns `503` without a trade.

FastAPI returns the effective `asOf` cutoff to Node, which uses it for the fill timestamp. A holding whose stored basis differs from the verified quote, or whose basis is missing, blocks both buys and sells. Node retains the last successfully executed cutoff and basis per symbol even after liquidation so a delayed order cannot reopen an older basis. Neither rejection attempts to reconcile shares or cash. Legacy portfolio documents are not migrated.

Before cutover, provision the HTTPS feed on a trusted network, confirm how it signals final closes and covers corporate actions, and smoke-test a finalized early close and a split transition. Do not enable orders on an unchecked feed. The fixed replay demo is independent of this configuration.

## Repeat-safe close ingestion (NEXUS-24)

The standalone Python `ingest_close` function is not wired into FastAPI or the trading workflow. It takes a feed-contract payload and an independent expected exchange, symbol, session, and share basis. Supply an explicit UTC cutoff at which that session is the latest completed session and its final close has been published. The same validator used by the quote route checks the calendar, finality, publication and basis before any write. The caller is responsible for independently verifying those inputs; the importer does not fetch market data or corporate actions.

Mongo stores the first verified close in `execution_closes_v1` with a majority write. The ID comprises the exchange, symbol, session date and share basis; neither provider nor cutoff is part of the identity. An equivalent repeat returns the same ID with `inserted=False` and does not change the row. A different close for the same ID is rejected rather than used as a correction. If Mongo cannot confirm the outcome before the deadline, retry the same payload and context; an unconfirmed outcome is not a receipt. Redis, provider translation, scheduling and live activation are out of scope.

From `backend/python/`, with Python 3.10 and Docker Compose available:

```sh
python -m pip install -r requirements-ingestion.txt pytest==8.4.2
python -m pytest -q tests/test_trading_quote.py tests/test_execution_close_ingestion.py
```

The ingestion tests start their own disposable MongoDB, assert both the receipts and the stored record, and require no feed credentials.

## Mongo read path and Redis (NEXUS-21)

`read_close` looks up the independently qualified listing, session and share basis by the same immutable ID used at ingestion. It checks the stored close again at the caller's cutoff, so a cached record published later is no more eligible than a Mongo record published later. Missing, invalid, or unavailable Redis is a miss; the reader tries Mongo and never fetches from a provider. Ineligible data cannot produce a quote. Redis entries expire after five minutes and are scoped by deployment dataset and database. Configure a unique dataset name per authoritative deployment sharing a Redis instance and restrict writes to trusted clients; schema validation is not proof of origin. If the database is restored or records are reset outside the insert-only contract, clear the corresponding cache namespace first.

The [keyless interview test](interview-demo.md) wires the reader into FastAPI for a synthetic listing and exercises the Express order path with disposable Mongo and Redis. This is not a live-provider cutover: provider translation and qualification of the current share basis remain separate from the read path, and the next-open pilot is unchanged.
