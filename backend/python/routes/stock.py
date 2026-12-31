import asyncio
import logging
from concurrent.futures import ThreadPoolExecutor
from threading import BoundedSemaphore
from typing import Optional

from fastapi import APIRouter
from utils import display_stock
from utils.cache import get_display_cache, get_or_set_cache, set_display_cache

router = APIRouter()
logger = logging.getLogger(__name__)
DISPLAY_PROVIDER_TIMEOUT_SECONDS = 8
# Allow a dashboard's price and history to run together. Admit no more jobs
# than workers, even when a timed-out synchronous call is still running.
_DISPLAY_WORKERS = 2
_display_worker = ThreadPoolExecutor(
    max_workers=_DISPLAY_WORKERS, thread_name_prefix="display-stock"
)
_display_slots = BoundedSemaphore(_DISPLAY_WORKERS)
_display_fills = {}


def _fetch_display(symbol, kind, start, end, interval):
    try:
        result = display_stock.fetch(symbol, start, end, interval)
        normalized = display_stock.normalize(symbol, kind, result)
        if "error" not in normalized:
            normalized["observed_at"] = display_stock.utc_now().isoformat()
        return normalized
    except Exception:
        logger.exception("Display %s failed for %s", kind, symbol)
        return display_stock.failed(symbol, kind, "Market data unavailable")


async def _load_display(symbol, kind, key, expire, start, end, interval):
    cached = await get_display_cache(
        key, lambda result: display_stock.valid_cache_entry(result, symbol, kind)
    )
    if cached is not None:
        return cached

    # Tasks are shareable only on their own event loop. Admission is shared
    # across loops and held until the actual worker finishes, not just its waiter.
    identity = (asyncio.get_running_loop(), symbol, kind, start, end, interval)
    task = _display_fills.get(identity)
    if task is None:
        if not _display_slots.acquire(blocking=False):
            return display_stock.failed(symbol, kind, "Market data provider busy")
        release = _display_slots.release

        try:
            job = _display_worker.submit(
                _fetch_display, symbol, kind, start, end, interval
            )
        except RuntimeError:
            release()
            logger.exception("Display worker unavailable")
            return display_stock.failed(symbol, kind, "Market data unavailable")

        async def fill():
            pending_result = asyncio.wrap_future(job)
            done, _ = await asyncio.wait(
                {pending_result}, timeout=DISPLAY_PROVIDER_TIMEOUT_SECONDS
            )
            if not done:
                logger.warning("Display %s timed out for %s", kind, symbol)
                return display_stock.failed(
                    symbol, kind, "Market data request timed out"
                )
            result = pending_result.result()
            if "error" not in result:
                await set_display_cache(key, result, expire)
            return result

        def cleanup(_):
            _display_fills.pop(identity, None)
            job.add_done_callback(lambda _: release())

        task = _display_fills[identity] = asyncio.create_task(fill())
        task.add_done_callback(cleanup)
    # A disconnected caller must not cancel the shared load for other callers.
    return await asyncio.shield(task)


async def _display(symbol, kind, key, expire, start=None, end=None, interval="1d"):
    async def context():
        return await asyncio.to_thread(
            display_stock.calendar_context,
            symbol,
            display_stock.utc_now(),
            kind,
            start,
            end,
            interval,
        )

    source = display_stock.SOURCE
    session, expected, no_sessions = (
        await context() if kind == "history" else ("unknown", None, False)
    )
    if no_sessions:
        source = "exchange_calendar"
        result = display_stock.failed(
            symbol, kind, display_stock.NO_SESSIONS_ERROR, "missing"
        )
    else:
        result = await _load_display(symbol, kind, key, expire, start, end, interval)
        if kind == "price":
            # Freshness is evaluated on cache hits too, including across a close.
            session, expected, _ = await context()

    state = result.get("data_state", "available")
    if (
        kind == "price"
        and state == "available"
        and expected
        and result["date"][:10] < expected
    ):
        state = "stale"
    return {
        **result,
        "source": source,
        "observed_at": result.get("observed_at"),
        "data_state": state,
        "session_state": session,
        "expected_session_date": expected,
    }


@router.get("/api/v1/stock/{symbol}/price")
async def get_stock_price(symbol: str):
    return await _display(symbol, "price", f"price:{symbol}", 300)


@router.get("/api/v1/stock/{symbol}/history")
async def get_stock_history(
    symbol: str,
    start: Optional[str] = None,
    end: Optional[str] = None,
    interval: str = "1d",
):
    return await _display(
        symbol,
        "history",
        f"history:{symbol}:{start}:{end}:{interval}",
        600,
        start,
        end,
        interval,
    )


@router.get("/api/v1/stock/{symbol}/info")
async def get_stock_info(symbol: str):
    async def fetch():
        import yfinance as yf

        try:
            ticker = yf.Ticker(symbol)
            info = ticker.info
            return {
                "symbol": symbol,
                "shortName": info.get("shortName"),
                "sector": info.get("sector"),
                "industry": info.get("industry"),
                "summary": info.get("longBusinessSummary"),
            }
        except Exception as e:
            logging.error(f"Info fetch failed for {symbol}: {e}")
            return {"symbol": symbol, "error": str(e)}

    return await get_or_set_cache(f"info:{symbol}", fetch, expire=3600)
