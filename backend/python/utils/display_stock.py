"""Display-only normalization for Yahoo Finance data (not execution quotes)."""

import csv
import logging
import math
from datetime import date, datetime, timedelta, timezone
from functools import lru_cache
from numbers import Integral, Real
from pathlib import Path
from zoneinfo import ZoneInfo

import pandas as pd
import pandas_market_calendars as mcal
import yfinance as yf

SOURCE = "yahoo_finance"
PRICE_ERROR = "No data found for symbol"
HISTORY_ERROR = "No data found for symbol or date range"
NO_SESSIONS_ERROR = f"{HISTORY_ERROR} (weekend/holiday?)"
OHLCV = ("Open", "High", "Low", "Close", "Volume")
EXCHANGES = {"NMS": "NASDAQ", "NYQ": "NYSE"}
NEW_YORK = ZoneInfo("America/New_York")
logger = logging.getLogger(__name__)


def utc_now():
    return datetime.now(timezone.utc)


def failed(symbol, kind, error, state="unavailable"):
    value = None if kind == "price" else []
    return {"symbol": symbol, kind: value, "error": error, "data_state": state}


def fetch(symbol, start, end, interval):
    # Use the single-ticker operation behind yf.download, with the same bar
    # options. The pinned downloader's process-global frames can otherwise mix
    # concurrent display and non-display requests for the same symbol.
    try:
        frame = yf.Ticker(symbol).history(
            period=None,
            start=start,
            end=end,
            interval=interval,
            actions=False,
            auto_adjust=True,
            raise_errors=True,
        )
    except Exception as exc:
        logger.warning("Display data fetch failed for %s: %s", symbol, exc)
        frame = None
    if frame is None or frame.empty:
        return {"success": False, "error": "No data or rate limited"}
    index = frame.index
    if not isinstance(index, pd.DatetimeIndex):
        return {"success": False, "error": "Unexpected market data index"}
    frame = frame.copy(deep=False)
    if interval.endswith(("m", "h")):
        frame.index = index.tz_convert("UTC")
    else:
        frame.index = index.tz_localize(None)
    frame.columns = pd.MultiIndex.from_product([frame.columns, [symbol.upper()]])
    return {"success": True, "data": frame}


def columns_for(data, symbol, fields):
    if not isinstance(data.columns, pd.MultiIndex):
        return {field: field for field in fields if field in data.columns}
    # Yahoo's default is (field, ticker). Match the requested instrument, not
    # whichever instrument happens to be first in the frame.
    if data.columns.nlevels != 2:
        return {}
    matching = {}
    for field, ticker in data.columns:
        if field in fields and str(ticker).upper() == symbol.upper():
            if field in matching:
                return {}
            matching[field] = (field, ticker)
    return matching


def number(value):
    if isinstance(value, Real) and not isinstance(value, bool) and math.isfinite(value):
        return int(value) if isinstance(value, Integral) else float(value)
    return None


def _cached_number(value):
    return type(value) in (int, float) and math.isfinite(value)


def _cached_timestamp(value):
    if not isinstance(value, str):
        return False
    try:
        datetime.fromisoformat(value)
    except ValueError:
        return False
    return True


def history_keys(symbol):
    return str(("Date", "")), [str((field, symbol.upper())) for field in OHLCV]


def valid_cache_entry(result, symbol, kind):
    if not isinstance(result, dict) or result.get("symbol") != symbol:
        return False
    if not _cached_timestamp(result.get("observed_at")):
        return False
    if kind == "price":
        return (
            result.keys() == {"symbol", "observed_at", "price", "date"}
            and _cached_number(result["price"])
            and _cached_timestamp(result["date"])
        )

    if result.keys() != {"symbol", "observed_at", "history"}:
        return False
    rows = result["history"]
    if not isinstance(rows, list) or not rows:
        return False
    date_key, keys = history_keys(symbol)
    close_key = keys[OHLCV.index("Close")]
    expected = {date_key, *keys}
    return all(
        isinstance(row, dict)
        and row.keys() == expected
        and _cached_timestamp(row[date_key])
        and _cached_number(row[close_key])
        and all(row[key] is None or _cached_number(row[key]) for key in keys)
        for row in rows
    )


def normalize(symbol, kind, result):
    default_error = PRICE_ERROR if kind == "price" else HISTORY_ERROR
    if not result.get("success") or result.get("data") is None:
        return failed(symbol, kind, result.get("error") or default_error)
    data = result["data"]
    if not isinstance(data, pd.DataFrame) or not isinstance(
        data.index, pd.DatetimeIndex
    ):
        return failed(symbol, kind, default_error)
    if not data.columns.is_unique:
        return failed(symbol, kind, default_error)
    fields = ("Close",) if kind == "price" else OHLCV
    columns = columns_for(data, symbol, fields)
    missing = [field for field in fields if field not in columns]
    if missing:
        error = default_error
        if kind == "history":
            error = f"Missing columns: {missing}. Likely no trading data for this date (weekend/holiday?)"
        return failed(symbol, kind, error)

    if kind == "price":
        closes = data[columns["Close"]].sort_index(ascending=False)
        for stamp, value in closes.items():
            price = number(value)
            if isinstance(stamp, pd.Timestamp) and price is not None:
                return {"symbol": symbol, "price": price, "date": str(stamp)}
        return failed(symbol, kind, default_error)

    date_key, keys = (
        history_keys(symbol)
        if isinstance(data.columns, pd.MultiIndex)
        else ("Date", fields)
    )
    rows = []
    for stamp, *values in data[[columns[field] for field in fields]].itertuples(
        name=None
    ):
        values = list(map(number, values))
        if pd.notna(stamp) and values[fields.index("Close")] is not None:
            rows.append({date_key: stamp.isoformat(), **dict(zip(keys, values))})
    if not rows:
        return failed(symbol, kind, NO_SESSIONS_ERROR)
    return {"symbol": symbol, "history": rows}


@lru_cache(maxsize=1)
def catalog_exchanges():
    path = Path(__file__).resolve().parents[1] / "data" / "sp500_companies.csv"
    with path.open(encoding="utf-8", newline="") as file:
        return {row["Symbol"].upper(): row["Exchange"] for row in csv.DictReader(file)}


@lru_cache(maxsize=64)
def schedule(exchange, first, last):
    return mcal.get_calendar(exchange).schedule(first, last)


def calendar_context(symbol, now, kind, start=None, end=None, interval="1d"):
    """Return session state, last completed session, and proven empty history range."""
    unknown = ("unknown", None, False)
    try:
        exchange = EXCHANGES.get(catalog_exchanges().get(symbol.upper(), ""))
        if not exchange:
            return unknown
        today = now.astimezone(NEW_YORK).date()
        if kind == "history":
            if interval != "1d" or not start or not end:
                return unknown
            try:
                first, stop = date.fromisoformat(start), date.fromisoformat(end)
            except ValueError:
                return unknown
            # Only prove no regular bars for small, completed, date-only ranges.
            if (
                first.isoformat() != start
                or stop.isoformat() != end
                or not 0 < (stop - first).days <= 7
                or stop > today
            ):
                return unknown
            return (
                "unknown",
                None,
                schedule(exchange, first, stop - timedelta(days=1)).empty,
            )

        sessions = schedule(exchange, today - timedelta(days=14), today)
        opens, closes = sessions["market_open"], sessions["market_close"]
        is_open = ((opens <= now) & (now < closes)).any()
        completed = sessions.index[closes <= now]
        last = completed[-1] if len(completed) else None
        expected = last.date().isoformat() if isinstance(last, pd.Timestamp) else None
        return "in_session" if is_open else "out_of_session", expected, False
    except Exception as exc:
        logger.warning("Display calendar unavailable for %s: %s", symbol, exc)
        return unknown
