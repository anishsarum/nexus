import asyncio
import importlib
import importlib.util
import json
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from types import ModuleType
from unittest.mock import Mock

import pandas as pd
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient


PRICE = "/api/v1/stock/AAPL/price"
HISTORY = "/api/v1/stock/AAPL/history"


class FakeRedis:
    def __init__(self):
        self.values = {}
        self.writes = []
        self.fail = {}

    async def _check(self, operation):
        if self.fail.get(operation) == "timeout":
            await asyncio.Event().wait()
        if operation in self.fail:
            raise ConnectionError(operation)

    async def get(self, key):
        await self._check("get")
        return self.values.get(key)

    async def setex(self, key, ttl, value):
        self.writes.append((key, ttl))
        await self._check("setex")
        self.values[key] = value.encode()


def bars(*days):
    return pd.DataFrame(
        {"Volume": 200, "Close": 123.5, "Low": 120.0, "Open": 121.0, "High": 125.0},
        index=pd.DatetimeIndex(days, name="Date", tz="America/New_York"),
    )


@pytest.fixture
def api(monkeypatch):
    # The market-data CI requirements don't install Redis. Stub only its
    # constructor in that environment; exercise the real cache helper below.
    with monkeypatch.context() as imports:
        if importlib.util.find_spec("redis") is None:
            redis_module = ModuleType("redis")
            redis_asyncio = ModuleType("redis.asyncio")
            vars(redis_asyncio)["Redis"] = Mock(return_value=FakeRedis())
            vars(redis_module)["asyncio"] = redis_asyncio
            imports.setitem(sys.modules, "redis", redis_module)
            imports.setitem(sys.modules, "redis.asyncio", redis_asyncio)
        stock = importlib.import_module("routes.stock")
        cache = importlib.import_module("utils.cache")

    redis = FakeRedis()
    monkeypatch.setattr(cache, "redis_client", redis)
    monkeypatch.setattr(cache, "DISPLAY_CACHE_TIMEOUT_SECONDS", 0.015)
    clock = Mock(return_value=datetime(2025, 11, 28, 17, 59, tzinfo=timezone.utc))
    monkeypatch.setattr(stock.display_stock, "utc_now", clock)
    upstream = Mock(return_value=bars("2025-11-26"))
    ticker = Mock()
    ticker.history = upstream
    monkeypatch.setattr(stock.display_stock.yf, "Ticker", Mock(return_value=ticker))
    app = FastAPI()
    app.include_router(stock.router)
    with TestClient(app) as client:
        yield client, stock, redis, clock, upstream


@pytest.mark.parametrize("path", [PRICE, HISTORY])
@pytest.mark.parametrize("operation", ["get", "setex"])
@pytest.mark.parametrize("failure", ["error", "timeout"])
def test_cache_is_optional(api, path, operation, failure):
    client, _, redis, _, upstream = api
    redis.fail[operation] = failure
    response = client.get(path)
    assert response.status_code == 200
    result = response.json()
    assert result["source"] == "yahoo_finance"
    assert result["data_state"] == "available"
    assert "error" not in result
    if path == PRICE:
        assert result["price"] == 123.5
        assert result["date"] == "2025-11-26 00:00:00"
    else:
        assert result["history"] == [
            {
                "('Date', '')": "2025-11-26T00:00:00",
                "('Open', 'AAPL')": 121.0,
                "('High', 'AAPL')": 125.0,
                "('Low', 'AAPL')": 120.0,
                "('Close', 'AAPL')": 123.5,
                "('Volume', 'AAPL')": 200,
            }
        ]
    upstream.assert_called_once()


def test_cache_preserves_observation_but_evaluates_early_close_on_hit(api):
    client, _, redis, clock, upstream = api
    # Old error cache entries are intentionally bypassed.
    redis.values["price:AAPL"] = b'{"price":null,"error":"No data or rate limited"}'
    first = client.get(PRICE).json()
    assert first["session_state"] == "in_session"
    assert first["expected_session_date"] == "2025-11-26"
    assert first["data_state"] == "available"
    clock.return_value = datetime(2025, 11, 28, 18, tzinfo=timezone.utc)
    after_close = client.get(PRICE).json()
    assert after_close["session_state"] == "out_of_session"
    assert after_close["expected_session_date"] == "2025-11-28"
    assert after_close["data_state"] == "stale"
    assert after_close["price"] == first["price"]
    assert (
        after_close["observed_at"]
        == first["observed_at"]
        == "2025-11-28T17:59:00+00:00"
    )
    assert redis.writes == [("display:v1:price:AAPL", 300)]
    upstream.assert_called_once()


def test_weekend_valid_close_and_unknown_calendar(api):
    client, _, _, clock, upstream = api
    clock.return_value = datetime(2025, 11, 29, 15, tzinfo=timezone.utc)
    upstream.return_value = bars("2025-11-28")
    quote = client.get(PRICE).json()
    assert (quote["data_state"], quote["session_state"]) == (
        "available",
        "out_of_session",
    )
    unknown = client.get("/api/v1/stock/BTC-USD/price").json()
    assert (unknown["data_state"], unknown["session_state"]) == ("available", "unknown")
    assert unknown["expected_session_date"] is None


def test_confirmed_missing_range_does_not_treat_unknown_calendar_as_closed(api):
    client, _, redis, clock, upstream = api
    clock.return_value = datetime(2025, 12, 1, 15, tzinfo=timezone.utc)
    query = "?start=2025-11-29&end=2025-12-01"
    missing = client.get(HISTORY + query).json()
    assert missing["history"] == [] and missing["error"]
    assert missing["source"] == "exchange_calendar"
    assert missing["data_state"] == "missing"
    assert missing["session_state"] == "unknown"
    assert missing["observed_at"] is None
    upstream.assert_not_called()
    assert not redis.writes

    upstream.return_value = bars()
    unknown = client.get("/api/v1/stock/BTC-USD/history" + query).json()
    assert unknown["data_state"] == "unavailable"
    assert unknown["session_state"] == "unknown"
    upstream.assert_called_once()
    assert not redis.writes


@pytest.mark.parametrize(
    "path,field,empty", [(PRICE, "price", None), (HISTORY, "history", [])]
)
@pytest.mark.parametrize("failure", ["empty", "nonfinite", "exception"])
def test_provider_failure_is_unavailable_and_not_cached(
    api, path, field, empty, failure
):
    client, _, redis, _, upstream = api
    if failure == "exception":
        upstream.side_effect = RuntimeError("upstream rate limited")
    else:
        upstream.return_value = (
            bars()
            if failure == "empty"
            else bars("2025-11-26").assign(Close=float("nan"))
        )
    result = client.get(path).json()
    assert result[field] == empty and result["error"]
    assert result["observed_at"] is None
    assert result["data_state"] == "unavailable"
    assert not redis.writes

    upstream.side_effect = None
    upstream.return_value = bars("2025-11-26")
    assert client.get(path).json()["data_state"] == "available"
    assert len(redis.writes) == 1
    assert upstream.call_count == 2


def test_intraday_row_contract_and_corrupt_cache(api):
    client, _, redis, _, upstream = api
    upstream.return_value = bars("2025-11-26 09:30").rename_axis("Datetime")
    upstream.return_value.loc[:, "High"] = float("inf")
    key = "display:v1:history:AAPL:2025-11-26:2025-11-27:1h"
    redis.values[key] = json.dumps({"observed_at": "then", "history": []}).encode()
    result = client.get(HISTORY + "?start=2025-11-26&end=2025-11-27&interval=1h").json()
    assert result["data_state"] == "available"
    assert result["history"][0]["('Date', '')"] == "2025-11-26T14:30:00+00:00"
    assert result["history"][0]["('High', 'AAPL')"] is None
    assert result["session_state"] == "unknown"
    assert redis.writes == [(key, 600)]
    upstream.assert_called_once_with(
        period=None,
        start="2025-11-26",
        end="2025-11-27",
        interval="1h",
        actions=False,
        auto_adjust=True,
        raise_errors=True,
    )


def test_lowercase_history_preserves_legacy_keys_and_echo(api):
    client, _, _, _, upstream = api
    path = HISTORY.replace("AAPL", "aapl")
    result = client.get(path).json()
    assert result["symbol"] == "aapl"
    assert result["history"][0]["('Close', 'AAPL')"] == 123.5
    assert "('Close', 'aapl')" not in result["history"][0]
    assert client.get(path).json() == result
    upstream.assert_called_once()


@pytest.mark.parametrize(
    "corruption", ["NaN", "Infinity", "1e400", "shape", "date", "ancillary"]
)
def test_corrupt_history_rows_are_cache_misses(api, corruption):
    client, _, redis, _, upstream = api
    expected = client.get(HISTORY).json()
    key = "display:v1:history:AAPL:None:None:1d"
    cached = json.loads(redis.values[key])
    row = cached["history"][0]
    if corruption == "shape":
        del row["('Open', 'AAPL')"]
    elif corruption == "date":
        row["('Date', '')"] = "not a date"
    elif corruption == "ancillary":
        row["('Volume', 'AAPL')"] = True
    else:
        row["('Close', 'AAPL')"] = "INVALID"
    redis.values[key] = json.dumps(cached).replace('"INVALID"', corruption).encode()
    response = client.get(HISTORY)
    assert response.status_code == 200
    assert response.json() == expected
    assert upstream.call_count == 2


def test_flat_frames_and_multiindex_identity(api):
    _, stock, _, _, _ = api
    normalize = stock.display_stock.normalize
    frame = bars("2025-11-26").tz_localize(None)
    ok = {"success": True, "data": frame}
    assert normalize("AAPL", "price", ok)["price"] == 123.5
    assert normalize("AAPL", "history", ok)["history"][0] == {
        "Date": "2025-11-26T00:00:00",
        "Open": 121,
        "High": 125,
        "Low": 120,
        "Close": 123.5,
        "Volume": 200,
    }
    frame.columns = pd.MultiIndex.from_product([frame.columns, ["OTHER"]])
    assert normalize("AAPL", "price", ok)["data_state"] == "unavailable"


@pytest.mark.parametrize("kind", ["price", "history"])
def test_provider_deadline_does_not_wait_for_blocking_call(api, monkeypatch, kind):
    _, stock, redis, _, upstream = api
    started, release, finished = threading.Event(), threading.Event(), threading.Event()

    def blocked(**kwargs):
        started.set()
        try:
            release.wait(timeout=5)
            return bars("2025-11-26")
        finally:
            finished.set()

    upstream.side_effect = blocked
    monkeypatch.setattr(stock, "DISPLAY_PROVIDER_TIMEOUT_SECONDS", 0.1)
    endpoint = stock.get_stock_price if kind == "price" else stock.get_stock_history

    async def request():
        return await asyncio.wait_for(endpoint("AAPL"), timeout=1)

    try:
        result = asyncio.run(request())
        assert started.is_set() and not finished.is_set()
        assert result["data_state"] == "unavailable"
        assert result["error"] == "Market data request timed out"
        assert not redis.writes
    finally:
        release.set()
        if started.is_set():
            assert finished.wait(timeout=1)


def test_busy_workers_bound_bursts_and_share_identical_misses(api, monkeypatch):
    _, stock, redis, _, upstream = api
    release = threading.Event()
    submitted = Mock()

    def blocked(**kwargs):
        assert release.wait(timeout=5)
        return bars("2025-11-26")

    upstream.side_effect = blocked
    monkeypatch.setattr(stock, "DISPLAY_PROVIDER_TIMEOUT_SECONDS", 0.3)
    monkeypatch.setattr(stock, "_display_slots", threading.BoundedSemaphore(2))

    async def request(symbol, kind="price"):
        return await stock._load_display(
            symbol, kind, f"{kind}:{symbol}", 300, None, None, "1d"
        )

    async def exercise():
        aapl = asyncio.create_task(request("AAPL"))
        history = asyncio.create_task(request("AAPL", "history"))
        while submitted.call_count < 2:
            await asyncio.sleep(0)
        duplicates = [asyncio.create_task(request("AAPL")) for _ in range(10)]

        async def burst():
            results = await asyncio.wait_for(
                asyncio.gather(*(request(f"BURST{i}") for i in range(30))), timeout=1
            )
            assert all(
                result["error"] == "Market data provider busy" for result in results
            )
            assert submitted.call_count == 2

        await burst()
        for result in await asyncio.gather(aapl, history, *duplicates):
            assert result["error"] == "Market data request timed out"
        await burst()  # Timed-out work still occupies both slots.
        assert not redis.writes

    with ThreadPoolExecutor(max_workers=2) as executor:
        submit = executor.submit
        submitted.side_effect = submit
        monkeypatch.setattr(executor, "submit", submitted)
        monkeypatch.setattr(stock, "_display_worker", executor)
        try:
            asyncio.run(asyncio.wait_for(exercise(), timeout=3))
        finally:
            release.set()
    assert upstream.call_count == 2  # No late work from the bursts.
    assert not redis.writes

    with ThreadPoolExecutor(max_workers=2) as executor:
        monkeypatch.setattr(stock, "_display_worker", executor)
        assert asyncio.run(request("AAPL"))["price"] == 123.5
    assert upstream.call_count == 3


def test_cancelled_caller_does_not_cancel_shared_cache_fill(api, monkeypatch):
    _, stock, redis, _, upstream = api
    release = threading.Event()

    async def exercise():
        started = asyncio.Event()
        loop = asyncio.get_running_loop()

        def blocked(**kwargs):
            loop.call_soon_threadsafe(started.set)
            assert release.wait(timeout=5)
            return bars("2025-11-26")

        upstream.side_effect = blocked

        def request():
            return stock._load_display(
                "AAPL", "price", "price:AAPL", 300, None, None, "1d"
            )

        original = asyncio.create_task(request())
        await started.wait()
        original.cancel()
        with pytest.raises(asyncio.CancelledError):
            await original
        follower = asyncio.create_task(request())
        release.set()
        assert (await follower)["price"] == 123.5

    with ThreadPoolExecutor(max_workers=2) as executor:
        monkeypatch.setattr(stock, "_display_worker", executor)
        try:
            asyncio.run(asyncio.wait_for(exercise(), timeout=3))
        finally:
            release.set()
    upstream.assert_called_once()
    assert redis.writes == [("display:v1:price:AAPL", 300)]
