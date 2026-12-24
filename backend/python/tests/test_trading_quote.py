import importlib.util
import sys
from datetime import datetime
from pathlib import Path
from threading import Event
from types import ModuleType, SimpleNamespace
from unittest.mock import Mock

import pandas as pd
import pytest
from fastapi import APIRouter
from fastapi.testclient import TestClient


URL = "/api/v1/trading/quote/"


@pytest.fixture
def quote_api(monkeypatch):
    # Load the actual app registration without importing unrelated routers or their
    # model/cache dependencies. Every test replaces the quote provider itself.
    for name in ("portfolio", "semantic_analysis", "stock", "strategy", "tickers"):
        module = ModuleType(f"routes.{name}")
        vars(module)["router"] = APIRouter()
        monkeypatch.setitem(sys.modules, module.__name__, module)

    spec = importlib.util.spec_from_file_location(
        "quote_test_app", Path(__file__).resolve().parents[1] / "app.py"
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    from routes import trading

    monkeypatch.setattr(
        trading, "utc_now", lambda: datetime.fromisoformat("2025-11-29T01:00:00+00:00")
    )
    upstream = Mock()
    monkeypatch.setattr(trading, "fetch_daily_history", upstream)
    with TestClient(module.app) as client:
        yield client, trading, upstream


def history(*rows, exchange="NMS", **metadata):
    # yfinance labels daily candles at exchange-local midnight.
    index = pd.DatetimeIndex([day for day, _ in rows], tz="America/New_York")
    return pd.DataFrame(
        {"Close": [price for _, price in rows], "Adj Close": [1] * len(rows)},
        index=index,
    ), {
        "symbol": "AAPL",
        "instrumentType": "EQUITY",
        "currency": "USD",
        "exchangeName": exchange,
        "exchangeTimezoneName": "America/New_York",
        "dataGranularity": "1d",
        "regularMarketTime": int(
            datetime.fromisoformat("2025-11-28T18:00:00+00:00").timestamp()
        ),
        **metadata,
    }


@pytest.mark.parametrize(
    "now,session,close,exchange",
    [
        ("2025-11-28T17:59:59", "2025-11-26", "2025-11-26T21:00:00", "NMS"),
        ("2025-11-28T18:00:00", "2025-11-28", "2025-11-28T18:00:00", "NMS"),
        ("2025-11-29T01:00:00", "2025-11-28", "2025-11-28T18:00:00", "NYQ"),
        ("2025-11-30T12:00:00", "2025-11-28", "2025-11-28T18:00:00", "NMS"),
        ("2025-11-27T23:00:00", "2025-11-26", "2025-11-26T21:00:00", "NYQ"),
        ("2025-03-10T20:01:00", "2025-03-10", "2025-03-10T20:00:00", "NMS"),
        ("2025-03-07T21:01:00", "2025-03-07", "2025-03-07T21:00:00", "NYQ"),
    ],
)
def test_only_latest_completed_session(
    quote_api, monkeypatch, now, session, close, exchange
):
    client, trading, upstream = quote_api
    observed = datetime.fromisoformat(now + "+00:00")
    monkeypatch.setattr(trading, "utc_now", lambda: observed)
    rows = {"2025-11-28": 900, "2025-11-26": 800, session: 123.456789}
    candles, metadata = history(
        *rows.items(), exchange=exchange, regularMarketTime=pd.Timestamp(observed)
    )
    # Local labels may be presented in another timezone, even on a different date.
    candles.index = pd.DatetimeIndex(candles.index).tz_convert("Pacific/Honolulu")
    upstream.return_value = candles, metadata

    response = client.get(URL + "aapl")

    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "no-store"
    assert response.json() == {
        "symbol": "AAPL",
        "price": "123.456789",
        "sessionDate": session,
        "closedAt": close + "Z",
    }
    upstream.assert_called_once_with("AAPL")


def test_request_that_spans_close_uses_the_order_time(quote_api, monkeypatch):
    client, trading, upstream = quote_api
    received_at = datetime.fromisoformat("2025-11-28T18:00:01+00:00")
    monkeypatch.setattr(trading, "utc_now", lambda: received_at)
    upstream.return_value = history(("2025-11-26", 42), ("2025-11-28", 99))
    response = client.get(URL + "AAPL", params={"asOf": "2025-11-28T17:59:59Z"})
    assert response.status_code == 200
    assert response.json()["sessionDate"] == "2025-11-26"
    assert response.json()["price"] == "42"


def test_small_clock_skew_does_not_enable_an_uncompleted_close(quote_api, monkeypatch):
    client, trading, upstream = quote_api
    received_at = datetime.fromisoformat("2025-11-28T17:59:59+00:00")
    monkeypatch.setattr(trading, "utc_now", lambda: received_at)
    upstream.return_value = history(
        ("2025-11-26", 42), ("2025-11-28", 99), regularMarketTime=received_at
    )
    response = client.get(URL + "AAPL", params={"asOf": "2025-11-28T18:00:01Z"})
    assert response.status_code == 200
    assert response.json()["sessionDate"] == "2025-11-26"


def test_rejects_stale_or_future_order_times_before_provider(quote_api):
    client, _, upstream = quote_api
    for as_of in ("2025-11-28T23:59:00Z", "2025-11-29T01:00:03Z", "2025-11-29T01:00:00"):
        assert client.get(URL + "AAPL", params={"asOf": as_of}).status_code == 503
    upstream.assert_not_called()


@pytest.mark.parametrize("symbol", ["BTC-USD=F", "%5EGSPC", "BAD%20TICKER"])
def test_rejects_bad_symbol_before_provider(quote_api, symbol):
    client, _, upstream = quote_api
    assert client.get(URL + symbol).status_code == 404
    upstream.assert_not_called()


@pytest.mark.parametrize(
    "fields",
    [
        {"currency": "EUR"},
        {"instrumentType": "ETF"},
        {"exchangeName": "PNK"},
        {"exchangeTimezoneName": "Europe/London"},
    ],
)
def test_rejects_unsupported_instrument(quote_api, fields):
    client, _, upstream = quote_api
    upstream.return_value = history(("2025-11-28", 42), **fields)
    assert client.get(URL + "AAPL").status_code == 404


@pytest.mark.parametrize(
    "fields",
    [
        {"currency": None},
        {"symbol": "MSFT"},
        {"dataGranularity": "1m"},
        {"regularMarketTime": None},
        # The target daily candle exists, but the upstream snapshot is still intraday.
        {"regularMarketTime": 1764352799},
    ],
)
def test_rejects_unverified_metadata(quote_api, fields):
    client, _, upstream = quote_api
    upstream.return_value = history(("2025-11-28", 42), **fields)
    assert client.get(URL + "AAPL").status_code == 503


@pytest.mark.parametrize(
    "rows",
    [
        [],
        [("2025-11-26", 42)],
        [("2025-11-28", None)],
        [("2025-11-28", float("nan"))],
        [("2025-11-28", float("inf"))],
        [("2025-11-28", 0)],
        [("2025-11-28", -42)],
        [("2025-11-28", 42), ("2025-11-28", 43)],
    ],
)
def test_no_fallback_for_missing_or_invalid_close(quote_api, rows):
    client, _, upstream = quote_api
    upstream.return_value = history(*rows)
    assert client.get(URL + "AAPL").status_code == 503


@pytest.mark.parametrize("index_kind", ["naive", "intraday"])
def test_rejects_mislabeled_daily_index(quote_api, index_kind):
    client, _, upstream = quote_api
    candles, metadata = history(("2025-11-28", 42))
    if index_kind == "naive":
        candles.index = pd.DatetimeIndex(candles.index).tz_localize(None)
    else:
        candles.index = candles.index + pd.Timedelta(hours=11)
    upstream.return_value = candles, metadata
    assert client.get(URL + "AAPL").status_code == 503


def test_rejects_close_that_yahoo_may_have_adjusted_for_a_later_split(quote_api):
    client, _, upstream = quote_api
    candles, metadata = history(("2025-11-28", 42), ("2025-12-01", 43))
    candles["Stock Splits"] = [0, 2]
    upstream.return_value = candles, metadata
    assert client.get(URL + "AAPL").status_code == 503


def test_provider_error_is_unavailable(quote_api):
    client, _, upstream = quote_api
    upstream.side_effect = TimeoutError("provider internal details")
    response = client.get(URL + "AAPL")
    assert response.status_code == 503
    assert "provider internal details" not in response.text


def test_request_deadline_is_unavailable(quote_api, monkeypatch):
    client, trading, upstream = quote_api
    release = Event()

    def slow_provider(_):
        release.wait(timeout=2)
        return history(("2025-11-28", 42))

    upstream.side_effect = slow_provider
    monkeypatch.setattr(trading, "REQUEST_TIMEOUT_SECONDS", 0.01)
    try:
        response = client.get(URL + "AAPL")
        assert response.status_code == 503
    finally:
        release.set()


def test_yfinance_adapter_requests_unadjusted_daily_candles(monkeypatch):
    import yfinance

    from routes.trading import fetch_daily_history

    candles, metadata = history(("2025-11-28", 42))

    class TickerStub(SimpleNamespace):
        @property
        def history_metadata(self):
            pytest.fail("older yfinance versions may fetch intraday metadata here")

    ticker = TickerStub(
        history=Mock(return_value=candles),
        _price_history=SimpleNamespace(_history_metadata=metadata),
    )
    constructor = Mock(return_value=ticker)
    monkeypatch.setattr(yfinance, "Ticker", constructor)

    actual_candles, actual_metadata = fetch_daily_history("AAPL")

    assert actual_candles is candles
    assert actual_metadata == metadata
    constructor.assert_called_once_with("AAPL")
    kwargs = ticker.history.call_args.kwargs
    assert kwargs["interval"] == "1d"
    assert kwargs["auto_adjust"] is False
    assert kwargs["back_adjust"] is False
    assert kwargs["repair"] is False
    assert kwargs["prepost"] is False
    assert 0 < kwargs["timeout"] <= 10


def test_yfinance_parses_one_chart_response_offline(monkeypatch):
    import yfinance as yf
    from yfinance.data import YfData

    from routes.trading import fetch_daily_history, select_quote

    _, metadata = history(("2025-11-28", 42))
    metadata.update(
        validRanges=["1mo"],
        priceHint=2,
        currentTradingPeriod={
            "regular": {
                "start": 1764340200,
                "end": 1764352800,
                "gmtoffset": -18000,
                "timezone": "EST",
            }
        },
    )
    result = {
        "meta": metadata,
        "timestamp": [
            1764340200
        ],  # 09:30 New York; daily labels are normalized by yfinance.
        "indicators": {
            "adjclose": [{"adjclose": [21]}],
            "quote": [
                {
                    "open": [40],
                    "high": [43],
                    "low": [39],
                    "close": [42.125],
                    "volume": [100],
                }
            ],
        },
    }
    get = Mock(
        return_value=SimpleNamespace(
            text="", json=lambda: {"chart": {"result": [result], "error": None}}
        )
    )
    monkeypatch.setattr(
        yf.Ticker, "_get_ticker_tz", lambda *_args, **_kwargs: "America/New_York"
    )
    monkeypatch.setattr(YfData, "get", get)
    monkeypatch.setattr(YfData, "cache_get", get)

    candles, chart_metadata = fetch_daily_history("AAPL")
    now = datetime.fromisoformat("2025-11-28T18:01:00+00:00")
    quote = select_quote("AAPL", candles, chart_metadata, now)

    assert quote.price == "42.125"
    assert quote.closedAt == "2025-11-28T18:00:00Z"
    get.assert_called_once()
