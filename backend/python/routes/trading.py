import asyncio
import logging
import re
from collections.abc import Mapping
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from functools import lru_cache
from typing import Annotated
from zoneinfo import ZoneInfo

import pandas as pd
import pandas_market_calendars as mcal
import yfinance as yf
from fastapi import APIRouter, HTTPException, Query, Response
from pydantic import BaseModel

router = APIRouter()
logger = logging.getLogger(__name__)

EXCHANGE_CALENDARS = {"NYQ": "NYSE", "NMS": "NASDAQ", "NGM": "NASDAQ", "NCM": "NASDAQ"}
EXCHANGE_TZ = ZoneInfo("America/New_York")
SYMBOL = re.compile(r"[A-Z]{1,6}(?:-[A-Z]{1,2})?", re.ASCII | re.IGNORECASE)
PROVIDER_TIMEOUT_SECONDS = 5
REQUEST_TIMEOUT_SECONDS = 10
MAX_ORDER_AGE_SECONDS = 60
MAX_CLOCK_SKEW_SECONDS = 2


class ExecutionQuote(BaseModel):
    symbol: str
    price: str
    sessionDate: str
    closedAt: str


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def fetch_daily_history(symbol: str) -> tuple[pd.DataFrame, Mapping[str, object]]:
    ticker = yf.Ticker(symbol)
    candles = ticker.history(
        period="1mo",
        interval="1d",
        auto_adjust=False,
        back_adjust=False,
        repair=False,
        prepost=False,
        actions=True,
        keepna=True,
        timeout=PROVIDER_TIMEOUT_SECONDS,
    )
    # Keep metadata from this exact chart response. On older yfinance versions,
    # the public history_metadata accessor can replace it with an intraday fetch.
    price_history = getattr(ticker, "_price_history", None)
    metadata = getattr(price_history, "_history_metadata", None)
    return candles, metadata if isinstance(metadata, Mapping) else {}


@lru_cache(maxsize=32)
def session_closes(calendar_name: str, local_day: date) -> tuple[datetime, ...]:
    calendar = mcal.get_calendar(calendar_name)
    schedule = calendar.schedule(local_day - timedelta(days=14), local_day)
    return tuple(pd.DatetimeIndex(schedule["market_close"]).to_pydatetime())


def unavailable() -> HTTPException:
    return HTTPException(503, "Execution quote unavailable")


def unsupported() -> HTTPException:
    return HTTPException(404, "Unsupported execution symbol")


def select_quote(
    symbol: str,
    candles: pd.DataFrame,
    metadata: Mapping[str, object],
    now: datetime,
    *,
    as_of: datetime | None = None,
) -> ExecutionQuote:
    order_time = as_of if as_of is not None else now
    if metadata.get("symbol") != symbol:
        raise unavailable()
    instrument, currency, exchange, tz_name = (
        metadata.get(key)
        for key in (
            "instrumentType",
            "currency",
            "exchangeName",
            "exchangeTimezoneName",
        )
    )
    if not all(
        isinstance(value, str) and value
        for value in (instrument, currency, exchange, tz_name)
    ):
        raise unavailable()
    if (
        instrument != "EQUITY"
        or currency != "USD"
        or exchange not in EXCHANGE_CALENDARS
        or tz_name != EXCHANGE_TZ.key
    ):
        raise unsupported()
    if metadata.get("dataGranularity") != "1d":
        raise unavailable()

    closes = session_closes(
        EXCHANGE_CALENDARS[str(exchange)], order_time.astimezone(EXCHANGE_TZ).date()
    )
    closed_at = next((close for close in reversed(closes) if close <= order_time), None)
    if closed_at is None:
        raise unavailable()
    closed_at = closed_at.astimezone(timezone.utc)
    session_date = closed_at.astimezone(EXCHANGE_TZ).date()

    # A same-day candle can still be an intraday snapshot if Yahoo is lagging.
    market_time = metadata.get("regularMarketTime")
    if type(market_time) is int:
        market_time = datetime.fromtimestamp(market_time, timezone.utc)
    if (
        not isinstance(market_time, datetime)
        or market_time.tzinfo is None
        or not closed_at <= market_time <= now
    ):
        raise unavailable()

    if not isinstance(candles.index, pd.DatetimeIndex) or candles.index.tz is None:
        raise unavailable()
    labels = candles.index.tz_convert(EXCHANGE_TZ)
    if labels.hasnans or not labels.equals(labels.normalize()):
        raise unavailable()
    dates = labels.date
    rows = candles.loc[dates == session_date, "Close"]
    if len(rows) != 1:
        raise unavailable()

    # Yahoo's raw Close still reflects subsequent splits. Don't use it when the
    # requested session precedes a split shown in the same history response.
    if (
        "Stock Splits" in candles
        and (candles.loc[dates > session_date, "Stock Splits"] != 0).any()
    ):
        raise unavailable()
    price = Decimal(str(rows.iloc[0]))
    if not price.is_finite() or price <= 0:
        raise unavailable()
    return ExecutionQuote(
        symbol=symbol,
        price=format(price, "f"),
        sessionDate=session_date.isoformat(),
        closedAt=closed_at.isoformat().replace("+00:00", "Z"),
    )


def load_quote(symbol: str, as_of: datetime) -> ExecutionQuote:
    candles, metadata = fetch_daily_history(symbol)
    return select_quote(symbol, candles, metadata, utc_now(), as_of=as_of)


@router.get(
    "/api/v1/trading/quote/{symbol}",
    responses={
        404: {"description": "Unsupported execution symbol"},
        503: {"description": "Execution quote unavailable"},
    },
)
async def get_execution_quote(
    symbol: str,
    response: Response,
    as_of: Annotated[str | None, Query(alias="asOf")] = None,
) -> ExecutionQuote:
    if not SYMBOL.fullmatch(symbol):
        raise unsupported()
    symbol = symbol.upper()
    received_at = utc_now()
    try:
        order_time = (
            datetime.fromisoformat(as_of.removesuffix("Z") + "+00:00")
            if as_of is not None and as_of.endswith("Z")
            else received_at if as_of is None else None
        )
    except ValueError:
        raise unavailable() from None
    if order_time is None or not (
        received_at - timedelta(seconds=MAX_ORDER_AGE_SECONDS)
        <= order_time
        <= received_at + timedelta(seconds=MAX_CLOCK_SKEW_SECONDS)
    ):
        raise unavailable()
    # Allow small clock differences without selecting a close after either cutoff.
    cutoff = min(order_time, received_at)
    try:
        # Bound response latency even if yfinance makes multiple internal requests.
        quote = await asyncio.wait_for(
            asyncio.to_thread(load_quote, symbol, cutoff), timeout=REQUEST_TIMEOUT_SECONDS
        )
    except HTTPException:
        raise
    except Exception:
        logger.warning("Execution quote failed for %s", symbol, exc_info=True)
        raise unavailable() from None
    response.headers["Cache-Control"] = "no-store"
    return quote
