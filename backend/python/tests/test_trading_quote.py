import asyncio
import importlib.util
import sys
from datetime import datetime
from pathlib import Path
from types import ModuleType
from unittest.mock import Mock

import httpx
import pytest
from fastapi import APIRouter
from fastapi.testclient import TestClient


URL = "/api/v1/trading/quote/"
FEED_PATH = "/market-data/v1/equities/AAPL/execution-close"


def utc(value):
    return datetime.fromisoformat(value.removesuffix("Z") + "+00:00")


def final_close(**fields):
    return {
        "symbol": "AAPL",
        "instrument": "EQUITY",
        "currency": "USD",
        "exchange": "NASDAQ",
        "sessionDate": "2025-11-28",
        "closedAt": "2025-11-28T18:00:00Z",
        "price": "123.456789",
        "status": "final",
        "publishedAt": "2025-11-28T18:00:02Z",
        "splitEpoch": "basis:AAPL.2_0-1",
        "currentSplitEpoch": "basis:AAPL.2_0-1",
        **fields,
    }


@pytest.fixture
def quote_api(monkeypatch):
    # Exercise actual app registration, isolating unrelated router dependencies.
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

    monkeypatch.setenv("EXECUTION_FEED_URL", "https://execution.example/market-data/")
    monkeypatch.setattr(trading, "utc_now", lambda: utc("2025-11-29T01:00:00Z"))
    upstream = Mock(return_value=httpx.Response(200, json=final_close()))
    transport = httpx.MockTransport(upstream)
    make_client = httpx.AsyncClient
    monkeypatch.setattr(
        trading.httpx,
        "AsyncClient",
        lambda **kwargs: make_client(transport=transport, **kwargs),
    )
    with TestClient(module.app) as client:
        yield client, trading, upstream


@pytest.mark.parametrize(
    "now,session,close,exchange",
    [
        ("2025-11-28T17:59:59Z", "2025-11-26", "2025-11-26T21:00:00Z", "NASDAQ"),
        ("2025-11-28T18:00:00Z", "2025-11-28", "2025-11-28T18:00:00Z", "NASDAQ"),
        ("2025-11-29T01:00:00Z", "2025-11-28", "2025-11-28T18:00:00Z", "NYSE"),
        ("2025-11-30T12:00:00Z", "2025-11-28", "2025-11-28T18:00:00Z", "NASDAQ"),
        ("2025-11-27T23:00:00Z", "2025-11-26", "2025-11-26T21:00:00Z", "NYSE"),
        ("2025-03-10T20:01:00Z", "2025-03-10", "2025-03-10T20:00:00Z", "NASDAQ"),
        ("2025-03-07T21:01:00Z", "2025-03-07", "2025-03-07T21:00:00Z", "NYSE"),
    ],
)
def test_only_latest_completed_session(
    quote_api, monkeypatch, now, session, close, exchange
):
    client, trading, upstream = quote_api
    monkeypatch.setattr(trading, "utc_now", lambda: utc(now))
    upstream.return_value = httpx.Response(
        200,
        json=final_close(
            exchange=exchange, sessionDate=session, closedAt=close, publishedAt=close
        ),
    )

    response = client.get(URL + "aapl")

    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "no-store"
    assert response.json() == {
        "symbol": "AAPL",
        "price": "123.456789",
        "sessionDate": session,
        "closedAt": close,
        "asOf": now,
        "splitEpoch": "basis:AAPL.2_0-1",
    }
    upstream.assert_called_once()
    request = upstream.call_args.args[0]
    assert request.method == "GET"
    assert request.url.host == "execution.example"
    assert request.url.path == FEED_PATH
    assert dict(request.url.params) == {"asOf": now}
    assert all(0 < value <= 10 for value in request.extensions["timeout"].values())


@pytest.mark.parametrize(
    "received,as_of",
    [
        ("2025-11-28T18:00:01Z", "2025-11-28T17:59:59Z"),
        ("2025-11-28T17:59:59Z", "2025-11-28T18:00:01Z"),
    ],
)
def test_uses_earlier_of_order_time_and_server_time(
    quote_api, monkeypatch, received, as_of
):
    client, trading, upstream = quote_api
    monkeypatch.setattr(trading, "utc_now", lambda: utc(received))
    close = "2025-11-26T21:00:00Z"
    upstream.return_value = httpx.Response(
        200,
        json=final_close(sessionDate="2025-11-26", closedAt=close, publishedAt=close),
    )

    response = client.get(URL + "AAPL", params={"asOf": as_of})

    assert response.status_code == 200
    assert response.json()["sessionDate"] == "2025-11-26"
    assert response.json()["asOf"] == "2025-11-28T17:59:59Z"
    assert upstream.call_args.args[0].url.params["asOf"] == "2025-11-28T17:59:59Z"


@pytest.mark.parametrize(
    "received,as_of,published_at,expected",
    [
        ("18:00:04Z", "18:00:01Z", "18:00:02Z", 503),
        ("18:00:01Z", "18:00:03Z", "18:00:02Z", 503),
        ("18:00:01Z", "18:00:03Z", "18:00:01.000000001Z", 503),
        ("18:00:02Z", "18:00:01Z", "18:00:01.000000000Z", 200),
        ("18:00:02Z", "18:00:01.000000001Z", "18:00:01.000000001Z", 200),
    ],
)
def test_publication_must_be_at_or_before_cutoff(
    quote_api, monkeypatch, received, as_of, published_at, expected
):
    client, trading, upstream = quote_api
    day = "2025-11-28T"
    monkeypatch.setattr(trading, "utc_now", lambda: utc(day + received))
    upstream.return_value = httpx.Response(
        200, json=final_close(publishedAt=day + published_at)
    )
    assert (
        client.get(URL + "AAPL", params={"asOf": day + as_of}).status_code == expected
    )
    upstream.assert_called_once()


def test_rejects_stale_or_future_order_times_before_provider(quote_api):
    client, _, upstream = quote_api
    for as_of in (
        "2025-11-28T23:59:00Z",
        "2025-11-29T01:00:03Z",
        "2025-11-29T01:00:00",
        "2025-11-28T20:00:00-05:00",
    ):
        assert client.get(URL + "AAPL", params={"asOf": as_of}).status_code == 503
    upstream.assert_not_called()


@pytest.mark.parametrize("symbol", ["BTC-USD=F", "%5EGSPC", "BAD%20TICKER"])
def test_rejects_bad_symbol_before_provider(quote_api, symbol):
    client, _, upstream = quote_api
    assert client.get(URL + symbol).status_code == 404
    upstream.assert_not_called()


@pytest.mark.parametrize(
    "fields", [{"currency": "EUR"}, {"instrument": "ETF"}, {"exchange": "OTC"}]
)
def test_rejects_explicitly_unsupported_instrument(quote_api, fields):
    client, _, upstream = quote_api
    upstream.return_value = httpx.Response(200, json=final_close(**fields))
    assert client.get(URL + "AAPL").status_code == 404


@pytest.mark.parametrize(
    "fields",
    [
        {"status": "provisional"},
        {"status": None},
        {"symbol": "MSFT"},
        {"currency": None},
        {"exchange": []},
        {"sessionDate": "2025-11-27"},
        {"closedAt": "2025-11-28T21:00:00Z"},  # Regular close on an early-close day.
        {"closedAt": "2025-11-28T13:00:00-05:00"},
        {"closedAt": "2025-11-28T18:00:00.000000001Z"},
        {"publishedAt": "2025-11-28T17:59:59.999999999Z"},
        {"publishedAt": "2025-11-28T13:00:02-05:00"},
        {"publishedAt": None},
        {"currentSplitEpoch": "different-basis"},
        {"currentSplitEpoch": None},
        {"splitEpoch": "", "currentSplitEpoch": ""},
        {"splitEpoch": "é", "currentSplitEpoch": "é"},
        {"splitEpoch": "x" * 129, "currentSplitEpoch": "x" * 129},
    ],
)
def test_rejects_unverified_close(quote_api, fields):
    client, _, upstream = quote_api
    upstream.return_value = httpx.Response(200, json=final_close(**fields))
    assert client.get(URL + "AAPL").status_code == 503
    upstream.assert_called_once()


@pytest.mark.parametrize(
    "price", [None, True, 42, "NaN", "Infinity", "0.00", "-42", "1e2", " 42", "42_00"]
)
def test_requires_positive_decimal_string(quote_api, price):
    client, _, upstream = quote_api
    upstream.return_value = httpx.Response(200, json=final_close(price=price))
    assert client.get(URL + "AAPL").status_code == 503


@pytest.mark.parametrize(
    "price,status",
    [
        ("0.004999", 503),
        ("0.005", 200),
        ("90071992547409.914", 200),
        ("90071992547409.915", 503),
        ("0" * 39 + "1", 200),
        ("0" * 40 + "1", 503),
    ],
)
def test_price_must_round_to_safe_positive_cents(quote_api, price, status):
    client, _, upstream = quote_api
    upstream.return_value = httpx.Response(200, json=final_close(price=price))
    assert client.get(URL + "AAPL").status_code == status


def test_does_not_use_prior_final_row_when_latest_close_is_unavailable(quote_api):
    client, _, upstream = quote_api
    close = "2025-11-26T21:00:00Z"
    upstream.return_value = httpx.Response(
        200,
        json=final_close(sessionDate="2025-11-26", closedAt=close, publishedAt=close),
    )
    assert client.get(URL + "AAPL").status_code == 503
    upstream.assert_called_once()


@pytest.mark.parametrize(
    "base",
    [
        None,
        "",
        "execution.example",
        "http://execution.example",
        "https://execution.example?token=secret",
    ],
)
def test_requires_configured_feed(quote_api, monkeypatch, base):
    client, _, upstream = quote_api
    if base is None:
        monkeypatch.delenv("EXECUTION_FEED_URL")
    else:
        monkeypatch.setenv("EXECUTION_FEED_URL", base)
    assert client.get(URL + "AAPL").status_code == 503
    upstream.assert_not_called()


@pytest.mark.parametrize("status", [204, 302, 404, 429, 500])
def test_upstream_http_errors_are_unavailable_and_redirects_not_followed(
    quote_api, status
):
    client, _, upstream = quote_api
    upstream.return_value = httpx.Response(
        status, headers={"Location": "https://other.example/close"}
    )
    assert client.get(URL + "AAPL").status_code == 503
    upstream.assert_called_once()


@pytest.mark.parametrize("content", [b"not json", b"[]", b"{}"])
def test_bad_feed_body_is_unavailable(quote_api, content):
    client, _, upstream = quote_api
    upstream.return_value = httpx.Response(200, content=content)
    assert client.get(URL + "AAPL").status_code == 503


def test_provider_error_is_unavailable(quote_api):
    client, _, upstream = quote_api
    upstream.side_effect = httpx.ReadTimeout("provider internal details")
    response = client.get(URL + "AAPL")
    assert response.status_code == 503
    assert "provider internal details" not in response.text


def test_request_deadline_is_unavailable(quote_api, monkeypatch):
    client, trading, upstream = quote_api

    async def slow_provider(_):
        await asyncio.sleep(2)
        return httpx.Response(200, json=final_close())

    upstream.side_effect = slow_provider
    monkeypatch.setattr(trading, "REQUEST_TIMEOUT_SECONDS", 0.01)
    assert client.get(URL + "AAPL").status_code == 503
    upstream.assert_called_once()
