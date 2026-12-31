# NEXUS-25 pilot evidence — AAPL next-open session 2026-12-31

Status: COMPLETE — basis reviewed; pilot live 2026-12-31; order ecbfe6d8 settled
exactly once from the eligible Alpaca opening record (observed 14:45:10 GMT);
same-ID retry idempotent; post-fill checks rerun clean (backend 62/62, frontend
build clean).

## 1. Share-basis review (independent, no guessing)

Question: what share unit does an AAPL quote on 2026-12-31 use?

Listing:
- Apple investor-relations FAQ (https://www.apple.com/investor-relations/faq/default.aspx,
  retrieved 2026-12-31): "Apple stock is traded on The Nasdaq Stock Market LLC under
  the ticker symbol AAPL." IPO 1980-12-12 at $22.

Split history (Apple FAQ, verbatim): "The stock split on a 4-for-1 basis on August 28,
2020, a 7-for-1 basis on June 9, 2014, and split on a 2-for-1 basis on February 28,
2005, June 21, 2000, and June 16, 1987." Five splits total; none after 2020.

2020 4-for-1 exact dates (OCC infomemo #47369, infomemo.theocc.com/infomemos?number=47369):
- Record date: 2020-08-24
- Payable date: 2020-08-28
- Ex-date: 2020-08-31 (split-adjusted trading began Monday 2020-08-31)
- Announced in Apple's 2020-07-30 Q3 FY2020 release
  (apple.com/newsroom/2020/07/apple-reports-third-quarter-results/; SEC 8-K).
- Note: Apple's FAQ "August 28, 2020" is the payable date; the date that defines the
  trading unit is the ex-date 2020-08-31. Independent market-data sources
  (investing.com, companiesmarketcap.com, stocksplithistory.com, Capital.com article
  updated 2025-11) all list the most recent split as 4:1 on 2020-08-31 with none after.

Conclusion: for session 2026-12-31 (and 2027-01-04, the next session after the
2027-01-01 New Year holiday), AAPL quotes use post-2020-08-31 4-for-1 shares.
Reviewed-basis epoch token: `aapl-4for1-2020-08-31`.

Provider-side cross-check (2026-12-31 12:40 GMT, inside backend container, redacted):
- GET https://data.alpaca.markets/v1/corporate-actions?symbols=AAPL&types=forward_split,reverse_split
  start=2020-09-01 end=2026-12-31 → `{"corporate_actions":{},"next_page_token":null}`
  (empty: no split records after the epoch — consistent with the reviewed basis).
- GET https://paper-api.alpaca.markets/v2/calendar?start=2026-12-28&end=2027-01-05
  &date_type=TRADING → 2026-12-31 trading (open 09:30, close 16:00, settle 2027-01-04);
  2027-01-01 absent (New Year holiday); 2027-01-04 trading (09:30–16:00). Both basis-file
  sessions confirmed real trading days; regular session matches the adapter's expectations.

## 2. Reviewed-basis file

Path: scripts/next-open-reviewed-basis.json (untracked operator data, not in PR)

```json
{
  "AAPL:2026-12-31": "aapl-4for1-2020-08-31",
  "AAPL:2027-01-04": "aapl-4for1-2020-08-31"
}
```

2027-01-04 entry: slip insurance if the pilot launches after the 14:29 GMT acceptance
cutoff; same epoch, same evidence. Both dates are distinct sessions of the same
confirmed-unchanged basis, per the runbook ("reuse the same epoch across confirmed
unchanged sessions").

## 3. Pre-launch checks (2026-12-31, ~12:04 GMT)

- Backend suite: 62/62 pass (npm test = tsc build + node --test, ~23s).
- Frontend build: vite build clean (pre-existing chunk-size advisory only).
- Compose preflight with the reviewed-basis file: deferred to the launcher itself
  (CC Safety Net blocks agent shell access to ../feed-spike/.env; the launcher runs
  `compose config --quiet` in the operator's terminal and fails fast on any problem).
- Ports 3031/5001/27017/6379 free (smoke stack fully stopped, volumes intact).

## 4. Fill verification (VERIFIED 2026-12-31)

Order: BUY 2 × AAPL, session 2026-12-31, orderId ecbfe6d8-1de4-43d0-9657-3a26d20200a0,
portfolio 6b364e103d9992dfafc1cd3a, accepted 2026-12-31 12:44:24.809 GMT — 105.6 minutes
before the 14:30 open; no backdating. Target: scheduledOpenAtMs 1798727400000
(14:30:00.000 GMT), expiresAtMs 1798750800000 (21:00:00.000 GMT).

Observation (durable first record retained; single document "AAPL:2026-12-31"):
- openedAtMs 1798727400204 = 14:30:00.204 GMT — official opening print, 204 ms after
  scheduled open, same NY session date, ≥ scheduledOpenAtMs.
- observedAtMs 1798728310402 = 14:45:10.402 GMT — after the 14:45:01 earliest-observation
  boundary (open + 15 min SIP lag + 1 s).
- priceCents 33992 ($339.92) — plausible post-2020-08-31 4-for-1 unit (the pre-split
  unit would be ≈ $1,360).
- splitEpoch aapl-4for1-2020-08-31 — matches the reviewed-basis file exactly.

Settlement arithmetic (initial cash 10,000,000¢) — all exact:
- cashCents 9,932,016 = 10,000,000 − 2 × 33,992 (67,984) ✓
- holdings [{ symbol: AAPL, quantity: 2, basisCents: 67,984 }] ✓
- fill { side: buy, symbol: AAPL, quantity: 2, priceCents: 33,992, notionalCents: 67,984,
  basisReleasedCents: 0, executedAtMs: 1798727400204 } — executedAtMs = openedAtMs ✓
- Timestamp order: scheduled 14:30:00.000 ≤ opened 14:30:00.204 ≤ observed 14:45:10.402
  ≤ resolved 14:45:10.433; opened ≥ scheduled; all within session ✓

Exactly-once retry: the identical payload (same orderId, same intent) re-POSTed with a
freshly minted short-lived JWT → HTTP 200 returning the identical terminal order
(acceptedAtMs 1798721064809, resolvedAtMs 1798728310433, notional 67,984, price 33,992);
order document count = 1; cash and holdings unchanged → no second debit ✓

Post-fill checks rerun (2026-12-31 ~14:56–14:58 GMT):
- Backend suite: 62/62 pass (npm test, 22.0 s).
- Frontend build: vite build clean (pre-existing chunk-size advisory only).
- Branch based on latest origin/main (4b9cdee).
