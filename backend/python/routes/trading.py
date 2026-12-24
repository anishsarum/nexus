import asyncio
import logging
import os
import re
from datetime import date, datetime, timedelta, timezone
from functools import lru_cache
from typing import Annotated
from zoneinfo import ZoneInfo

import httpx
import pandas_market_calendars as mcal
from fastapi import APIRouter, HTTPException, Query, Response
from pydantic import BaseModel

router = APIRouter()
logger = logging.getLogger(__name__)

EXCHANGES = {"NYSE", "NASDAQ"}
EXCHANGE_TZ = ZoneInfo("America/New_York")
SYMBOL = re.compile(r"[A-Z]{1,6}(?:-[A-Z]{1,2})?", re.ASCII | re.IGNORECASE)
PRICE = re.compile(r"[0-9]+(?:\.[0-9]+)?")
SPLIT_EPOCH = re.compile(r"[A-Za-z0-9._:-]{1,128}")
UTC_Z = re.compile(
    r"([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(?:\.([0-9]+))?Z"
)
PROVIDER_TIMEOUT_SECONDS = 5
REQUEST_TIMEOUT_SECONDS = 10
MAX_ORDER_AGE_SECONDS = 60
MAX_CLOCK_SKEW_SECONDS = 2
MAX_SAFE_CENTS = 2**53 - 1

# Whole UTC second and a normalized fractional part, ordered lexicographically.
# Preserve feed precision so truncation cannot move publication onto the cutoff.
UtcInstant = tuple[datetime, str]


class ExecutionQuote(BaseModel):
    symbol: str
    price: str
    sessionDate: str
    closedAt: str
    asOf: str
    splitEpoch: str


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def unavailable() -> HTTPException:
    return HTTPException(503, "Execution quote unavailable")


def unsupported() -> HTTPException:
    return HTTPException(404, "Unsupported execution symbol")


def parse_utc(value: object) -> UtcInstant:
    match = UTC_Z.fullmatch(value) if isinstance(value, str) else None
    if match is None:
        raise unavailable()
    try:
        second = datetime.fromisoformat(match[1] + "+00:00")
    except ValueError:
        raise unavailable() from None
    return second, (match[2] or "").rstrip("0")


def utc_instant(value: datetime) -> UtcInstant:
    value = value.astimezone(timezone.utc)
    return value.replace(microsecond=0), f"{value.microsecond:06d}".rstrip("0")


def format_utc(value: UtcInstant) -> str:
    second, fraction = value
    return (
        second.isoformat().removesuffix("+00:00")
        + (f".{fraction}" if fraction else "")
        + "Z"
    )


@lru_cache(maxsize=32)
def session_closes(exchange: str, local_day: date) -> tuple[tuple[date, datetime], ...]:
    # The pinned package shares the regular U.S. equities calendar between
    # NYSE and NASDAQ; do not use an extended-hours calendar for execution.
    calendar = mcal.get_calendar(exchange)
    schedule = calendar.schedule(local_day - timedelta(days=14), local_day)
    return tuple(
        (close.astimezone(EXCHANGE_TZ).date(), close.to_pydatetime())
        for close in schedule["market_close"]
    )


async def fetch_execution_close(symbol: str, cutoff: UtcInstant) -> object:
    # Only operators configure this trust boundary. The service must derive final
    # unadjusted prices, publication times and as-of share bases from history.
    base = os.environ.get("EXECUTION_FEED_URL", "").strip()
    url = httpx.URL(base)
    if (
        url.scheme != "https"
        or not url.host
        or url.userinfo
        or "?" in base
        or "#" in base
    ):
        raise unavailable()
    endpoint = f"{str(url).rstrip('/')}/v1/equities/{symbol}/execution-close"
    async with httpx.AsyncClient(
        timeout=PROVIDER_TIMEOUT_SECONDS, follow_redirects=False, trust_env=False
    ) as client:
        response = await client.get(endpoint, params={"asOf": format_utc(cutoff)})
        # The upstream contract does not distinguish a missing close from an
        # unsupported instrument via status alone, including a bare upstream 404.
        if response.status_code != 200:
            raise unavailable()
        return response.json()


def execution_price(value: object) -> str:
    if not isinstance(value, str) or len(value) > 40 or not PRICE.fullmatch(value):
        raise unavailable()
    whole, _, fraction = value.partition(".")
    first, second, third = fraction.ljust(3, "0")[:3]
    cents = int(whole) * 100 + int(first + second) + int(third >= "5")
    if not 0 < cents <= MAX_SAFE_CENTS:
        raise unavailable()
    return value


def select_quote(symbol: str, payload: object, cutoff: UtcInstant) -> ExecutionQuote:
    if not isinstance(payload, dict) or payload.get("symbol") != symbol:
        raise unavailable()
    instrument = payload.get("instrument")
    currency = payload.get("currency")
    exchange = payload.get("exchange")
    if (
        not isinstance(exchange, str)
        or not exchange
        or not all(isinstance(value, str) and value for value in (instrument, currency))
    ):
        raise unavailable()
    if instrument != "EQUITY" or currency != "USD" or exchange not in EXCHANGES:
        raise unsupported()
    if payload.get("status") != "final":
        raise unavailable()

    local_day = cutoff[0].astimezone(EXCHANGE_TZ).date()
    latest = next(
        (
            (session, close)
            for session, close in reversed(session_closes(exchange, local_day))
            if utc_instant(close) <= cutoff
        ),
        None,
    )
    if latest is None:
        raise unavailable()
    session, close = latest
    session_date = session.isoformat()
    closed_at = utc_instant(close)
    if (
        payload.get("sessionDate") != session_date
        or parse_utc(payload.get("closedAt")) != closed_at
    ):
        raise unavailable()
    if not closed_at <= parse_utc(payload.get("publishedAt")) <= cutoff:
        raise unavailable()

    split_epoch = payload.get("splitEpoch")
    # Equality to the validated ID also validates the asserted as-of basis.
    if (
        not isinstance(split_epoch, str)
        or not SPLIT_EPOCH.fullmatch(split_epoch)
        or payload.get("currentSplitEpoch") != split_epoch
    ):
        raise unavailable()
    return ExecutionQuote(
        symbol=symbol,
        price=execution_price(payload.get("price")),
        sessionDate=session_date,
        closedAt=format_utc(closed_at),
        asOf=format_utc(cutoff),
        splitEpoch=split_epoch,
    )


async def load_quote(symbol: str, cutoff: UtcInstant) -> ExecutionQuote:
    payload = await fetch_execution_close(symbol, cutoff)
    return await asyncio.to_thread(select_quote, symbol, payload, cutoff)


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
    server_time = utc_instant(received_at)
    order_time = server_time if as_of is None else parse_utc(as_of)
    if not (
        utc_instant(received_at - timedelta(seconds=MAX_ORDER_AGE_SECONDS))
        <= order_time
        <= utc_instant(received_at + timedelta(seconds=MAX_CLOCK_SKEW_SECONDS))
    ):
        raise unavailable()
    # Allow small clock differences without selecting a close after either cutoff.
    cutoff = min(order_time, server_time)
    try:
        quote = await asyncio.wait_for(
            load_quote(symbol, cutoff), timeout=REQUEST_TIMEOUT_SECONDS
        )
    except HTTPException:
        raise
    except Exception:
        logger.warning("Execution quote failed for %s", symbol, exc_info=True)
        raise unavailable() from None
    response.headers["Cache-Control"] = "no-store"
    return quote
