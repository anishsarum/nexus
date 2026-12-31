import asyncio
import sys
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from types import ModuleType
from unittest.mock import Mock

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from routes import semantic_analysis as route

URL = "/api/semantic-analysis?symbol=AAPL&start_date=2025-11-21&end_date=2025-11-28"
PRODUCTION_FACTORY = route.create_analyzer


class NewsStream(httpx.AsyncByteStream):
    def __init__(self, chunks, *, stall=False):
        self.chunks = chunks
        self.stall = stall
        self.closed = False
        self.read_count = 0

    async def __aiter__(self):
        for chunk in self.chunks:
            self.read_count += 1
            yield chunk
        if self.stall:
            await asyncio.sleep(60)

    async def aclose(self):
        self.closed = True


def article(headline):
    return {
        "headline": headline,
        "datetime": 1764352800,
        "source": "Example Publisher",
        "url": "https://news.example/story",
        "id": 123,
        "summary": "Original provider metadata",
    }


def sentiment(negative, neutral, positive):
    scores = {"negative": negative, "neutral": neutral, "positive": positive}
    return {"sentiment": max(scores, key=scores.__getitem__), "scores": scores}


@pytest.fixture
def news_api(monkeypatch):
    upstream = Mock()
    factory = Mock(side_effect=AssertionError("should not load FinBERT"))

    def respond(request):
        response = upstream(request)
        if response.is_stream_consumed:
            return httpx.Response(
                response.status_code,
                headers=response.headers,
                stream=NewsStream([response.content]),
            )
        return response

    make_client = httpx.AsyncClient
    monkeypatch.setattr(route, "FINNHUB_API_KEY", "test-token")
    monkeypatch.setattr(route, "_scoring_retry_at", 0.0)
    monkeypatch.setattr(route, "create_analyzer", factory)
    monkeypatch.setattr(
        route.httpx,
        "AsyncClient",
        lambda **kwargs: make_client(transport=httpx.MockTransport(respond), **kwargs),
    )
    app = FastAPI()
    app.include_router(route.router)
    with TestClient(app) as client:
        yield client, upstream, factory


def assert_no_sentiment(body):
    assert body["news"] == body["recent_news"] == []
    assert body["overall_sentiment"] is None


def test_empty_news_does_not_load_model(news_api):
    client, upstream, factory = news_api
    upstream.return_value = httpx.Response(200, json=[])
    response = client.get(URL)
    assert response.status_code == 200
    body = response.json()
    assert body["news_source"] == "finnhub"
    assert body["news_availability"] == "empty"
    assert body["sentiment_availability"] == "not_attempted"
    assert body["raw_news"] == []
    assert "error" not in body
    assert_no_sentiment(body)
    factory.assert_not_called()


@pytest.mark.parametrize(
    "response",
    [
        httpx.Response(200, content=b"not JSON"),
        httpx.Response(200, json={"error": "private upstream detail"}),
        httpx.Response(200, json=[None, {"unexpected": "Not an article"}]),
        httpx.Response(
            200,
            content=(
                b'[{"headline":"Headline","datetime":1,"source":"Publisher",'
                b'"url":"https://news.example/","extra":NaN}]'
            ),
        ),
        httpx.Response(429, text="private upstream detail"),
    ],
)
def test_unavailable_news_does_not_load_model(news_api, response):
    client, upstream, factory = news_api
    upstream.return_value = response
    result = client.get(URL)
    assert result.status_code == 502
    body = result.json()
    assert body["news_availability"] == "unavailable"
    assert body["sentiment_availability"] == "not_attempted"
    assert body["raw_news"] == []
    assert "private upstream detail" not in result.text
    assert body["error"]
    assert_no_sentiment(body)
    factory.assert_not_called()


def test_rejects_oversized_news_response(news_api, monkeypatch):
    client, upstream, factory = news_api
    monkeypatch.setattr(route, "NEWS_MAX_BYTES", 2)
    stream = NewsStream([b"[ ", b"]", b"should not be read"])
    upstream.return_value = httpx.Response(200, stream=stream)
    result = client.get(URL)
    assert result.status_code == 502
    assert result.json()["error"] == "News response too large"
    assert stream.closed and stream.read_count == 2
    factory.assert_not_called()


def test_rejects_encoded_news_before_reading_body(news_api):
    client, upstream, factory = news_api
    stream = NewsStream([b"compressed data"])
    upstream.return_value = httpx.Response(
        200, headers={"Content-Encoding": "gzip"}, stream=stream
    )
    result = client.get(URL)
    assert result.status_code == 502
    assert result.json()["error"] == "Unexpected news response encoding"
    assert upstream.call_args.args[0].headers["Accept-Encoding"] == "identity"
    assert stream.closed and stream.read_count == 0
    factory.assert_not_called()


@pytest.mark.parametrize("transport_timeout", [True, False])
def test_news_timeout_is_bounded(news_api, monkeypatch, transport_timeout):
    client, upstream, factory = news_api
    stream = None
    if transport_timeout:
        upstream.side_effect = httpx.ReadTimeout("private upstream detail")
    else:
        stream = NewsStream([b"["], stall=True)
        upstream.return_value = httpx.Response(200, stream=stream)
        monkeypatch.setattr(route, "NEWS_TIMEOUT_SECONDS", 0.05)
    response = client.get(URL)
    assert response.status_code == 504
    if stream is not None:
        assert stream.closed and stream.read_count == 1
    assert response.json()["error"] == "News provider timed out"
    assert response.json()["news_availability"] == "unavailable"
    assert_no_sentiment(response.json())
    factory.assert_not_called()


def test_model_initialization_failure_preserves_raw_news(news_api):
    client, upstream, factory = news_api
    raw = [article("Unscored")]
    upstream.return_value = httpx.Response(200, json=raw)
    factory.side_effect = RuntimeError("private model detail")
    response = client.get(URL)
    assert response.status_code == 200
    body = response.json()
    assert body["news_availability"] == "available"
    assert body["sentiment_availability"] == "unavailable"
    assert body["raw_news"] == raw
    assert "error" not in body
    assert_no_sentiment(body)
    assert client.get(URL).json()["raw_news"] == raw
    factory.assert_called_once_with()  # A failed load backs off rather than retrying now.


def test_keeps_raw_articles_that_are_not_eligible_for_display_scoring(news_api):
    client, upstream, factory = news_api
    raw = [
        {"headline": "No date", "id": 7},
        {**article("Invalid timestamp"), "datetime": None},
    ]
    upstream.return_value = httpx.Response(200, json=raw)
    response = client.get(URL)
    assert response.status_code == 200
    body = response.json()
    assert body["raw_news"] == raw
    assert body["news_availability"] == "available"
    assert body["sentiment_availability"] == "not_attempted"
    assert_no_sentiment(body)
    factory.assert_not_called()


@pytest.mark.parametrize("scores_valid", [True, False])
def test_sentiment_availability_for_single_article(news_api, scores_valid):
    client, upstream, factory = news_api
    raw = [article("Headline")]
    upstream.return_value = httpx.Response(200, json=raw)
    factory.side_effect = None
    factory.return_value.analyze.return_value = (
        sentiment(0, 0, 1) if scores_valid else sentiment(0, 0, 0)
    )
    response = client.get(URL)
    assert response.status_code == 200
    body = response.json()
    assert body["raw_news"] == raw
    assert body["news_availability"] == "available"
    if scores_valid:
        assert body["sentiment_availability"] == "available"
        assert body["overall_sentiment"]["label"] == "positive"
        assert len(body["news"]) == len(body["recent_news"]) == 1
    else:
        assert body["sentiment_availability"] == "unavailable"
        assert_no_sentiment(body)


def test_production_loader_is_lazy_single_flight_and_reused(news_api, monkeypatch):
    client, upstream, _ = news_api
    started, release = Event(), Event()
    analyzer = Mock()
    analyzer.analyze.return_value = sentiment(0, 0, 1)

    def load_model():
        started.set()
        if not release.wait(5):
            raise RuntimeError("stub was not released")
        return analyzer

    constructor = Mock(side_effect=load_model)
    stub = ModuleType("strategy.finbert")
    import_model = Mock(return_value=constructor)
    stub.__getattr__ = import_model
    monkeypatch.setitem(sys.modules, "strategy.finbert", stub)
    monkeypatch.setattr(route, "create_analyzer", PRODUCTION_FACTORY)
    monkeypatch.setattr(route, "SCORING_TIMEOUT_SECONDS", 0.2)
    PRODUCTION_FACTORY.cache_clear()
    try:
        upstream.return_value = httpx.Response(200, json=[])
        assert client.get(URL).json()["news_availability"] == "empty"
        import_model.assert_not_called()

        raw = [article("Headline")]
        upstream.return_value = httpx.Response(200, json=raw)
        with ThreadPoolExecutor(max_workers=1) as callers:
            first = callers.submit(client.get, URL)
            assert started.wait(3)
            body = client.get(URL).json()
            assert body["raw_news"] == raw
            assert_no_sentiment(body)
            body = first.result(timeout=3).json()
            assert body["raw_news"] == raw
            assert body["sentiment_availability"] == "unavailable"
            assert_no_sentiment(body)

        # An expired request still owns the slot until the stalled load exits.
        assert_no_sentiment(client.get(URL).json())
        constructor.assert_called_once_with()
        analyzer.analyze.assert_not_called()
        release.set()
        assert route._scoring_slot.acquire(timeout=3)
        route._scoring_slot.release()
        monkeypatch.setattr(route, "SCORING_TIMEOUT_SECONDS", 2.0)
        assert client.get(URL).json()["sentiment_availability"] == "available"
        constructor.assert_called_once_with()
        analyzer.analyze.assert_called_once_with("Headline")
    finally:
        release.set()
        if route._scoring_slot.acquire(timeout=5):
            PRODUCTION_FACTORY.cache_clear()
            route._scoring_slot.release()


def test_stalled_prediction_returns_raw_news_and_stops_before_next_headline(
    news_api, monkeypatch
):
    client, upstream, factory = news_api
    started, release = Event(), Event()
    factory.side_effect = None

    def predict(_):
        started.set()
        release.wait(5)
        return sentiment(0, 0, 1)

    factory.return_value.analyze.side_effect = predict
    raw = [article("First"), article("Second")]
    upstream.return_value = httpx.Response(200, json=raw)
    monkeypatch.setattr(route, "SCORING_TIMEOUT_SECONDS", 0.2)
    try:
        with ThreadPoolExecutor(max_workers=1) as callers:
            first = callers.submit(client.get, URL)
            assert started.wait(3)
            body = first.result(timeout=3).json()
            assert body["raw_news"] == raw
            assert_no_sentiment(body)
            assert_no_sentiment(client.get(URL).json())
    finally:
        release.set()
        assert route._scoring_slot.acquire(timeout=3)
        route._scoring_slot.release()
    factory.return_value.analyze.assert_called_once_with("First")


def test_caps_scoring_work_without_truncating_raw_news(news_api, monkeypatch):
    client, upstream, factory = news_api
    monkeypatch.setattr(route, "MAX_SCORING_ARTICLES", 2)
    raw = [article(title) for title in ("First", "Second", "Third")]
    upstream.return_value = httpx.Response(200, json=raw)
    factory.side_effect = None
    factory.return_value.analyze.return_value = sentiment(0, 0, 1)
    body = client.get(URL).json()
    assert body["raw_news"] == raw
    assert body["sentiment_availability"] == "partial"
    assert [item["headline"] for item in body["news"]] == ["First", "Second"]
    assert factory.return_value.analyze.call_count == 2


def test_scores_only_successful_articles_and_applies_legacy_counts(news_api):
    client, upstream, factory = news_api
    raw = [
        article(title)
        for title in (
            "Raises",
            "Positive",
            "Returns an error",
            "Invalid scores",
            "Neutral",
            "Negative",
        )
    ]
    upstream.return_value = httpx.Response(200, json=[None, *raw])
    factory.side_effect = None
    factory.return_value.analyze.side_effect = [
        RuntimeError("headline failed"),
        sentiment(0, 0, 1),
        {"error": "headline failed"},
        sentiment(float("nan"), 0, 1),
        sentiment(0, 0.75, 0.25),
        sentiment(1, 0, 0),
    ]
    response = client.get(f"{URL}&recent_count=1&overall_count=2")
    assert response.status_code == 200
    request = upstream.call_args.args[0]
    assert request.url.path == "/api/v1/company-news"
    assert dict(request.url.params) == {
        "symbol": "AAPL",
        "from": "2025-11-21",
        "to": "2025-11-28",
        "token": "test-token",
    }
    body = response.json()
    assert body["news_availability"] == "available"
    assert body["sentiment_availability"] == "partial"
    assert body["raw_news"] == raw
    assert [item["headline"] for item in body["news"]] == [
        "Positive",
        "Neutral",
        "Negative",
    ]
    assert body["recent_news"] == [
        {
            **{key: raw[1][key] for key in ("headline", "datetime", "source", "url")},
            "finbert_sentiment": sentiment(0, 0, 1),
        }
    ]
    assert body["overall_sentiment"] == {
        "label": "positive",
        "scores": {"negative": 0.0, "neutral": 0.375, "positive": 0.625},
    }
