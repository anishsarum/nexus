# Display price and history reliability

`GET /api/v1/stock/{symbol}/price` and `/history` still return the dashboard's `symbol`, numeric `price` and `date`, or `history`, with `error` on failure. History retains Yahoo's stringified tuple keys (e.g. `('Date', '')`, `('Close', 'AAPL')`). Invalid closes are not returned as observations; a missing ancillary OHLCV value is JSON `null`.

- `data_state`: `available` means usable, not verified current or final. `stale` is a usable price bar older than the last scheduled completed regular session, without an `error`. `missing` is reserved for a completed, explicit daily range of up to seven calendar days with no scheduled sessions (exclusive `end`). `unavailable` covers timeout, invalid data, and ambiguous Yahoo empty responses; an empty response does not prove a symbol is missing.
- `session_state`: `in_session`, `out_of_session`, or `unknown`, independent of `data_state`. Price session/freshness uses the regular NASDAQ/NYSE calendar only for exchange mappings in the bundled ticker snapshot. An unresolved symbol has no inferred calendar, even on weekends. History does not report today's session or compare historical bars to today's close. `expected_session_date` is the most recent completed scheduled session when known for price, otherwise `null`.
- `source` identifies Yahoo Finance or the exchange calendar for confirmed no-session ranges. `observed_at` is the UTC time a usable result was received and normalized, not the upstream publication time; cache hits retain it and recalculate price session/freshness.

Display Redis reads and writes each have a 250 ms budget and fail open. Corrupt entries are treated as misses. Only usable provider data is cached (five minutes for price; ten for history), under a separate namespace. Display uses Yahoo's single-ticker history operation with the existing bar options to avoid the bulk downloader's shared download state.

A process admits at most two display provider jobs. Identical concurrent misses on the same event loop share a load, and new misses fail promptly when both slots are occupied. The provider wait is capped at eight seconds without blocking the async route. A timed-out synchronous call keeps its slot until it exits, and its late result is not cached. These are display-only semantics, not execution prices.

Offline CI suite (from `backend/python`): `python -m pytest -q tests/test_display_stock.py`.
