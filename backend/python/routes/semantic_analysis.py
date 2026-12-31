import asyncio
import json
import os
from concurrent.futures import Future
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from itertools import islice
from math import isclose
from threading import Lock, Thread
from time import monotonic
from urllib.parse import urlsplit

import httpx
from dotenv import load_dotenv
from fastapi import APIRouter, Query
from fastapi.responses import JSONResponse

load_dotenv()

router = APIRouter()

FINNHUB_API_KEY = os.getenv("FINNHUB_API_KEY")
FINNHUB_NEWS_URL = "https://finnhub.io/api/v1/company-news"
NEWS_TIMEOUT_SECONDS = 5.0
NEWS_MAX_BYTES = 4 * 1024 * 1024
SCORING_TIMEOUT_SECONDS = 2.0
SCORING_RETRY_SECONDS = 30.0
MAX_SCORING_ARTICLES = 40
SENTIMENT_LABELS = ("negative", "neutral", "positive")
_scoring_slot = Lock()
_scoring_retry_at = 0.0


class NewsUnavailable(Exception):
    def __init__(self, message: str, status_code: int = 502):
        super().__init__(message)
        self.status_code = status_code


async def fetch_news(client: httpx.AsyncClient, symbol: str, start: str, end: str):
    async def read_body():
        async with client.stream(
            "GET",
            FINNHUB_NEWS_URL,
            params={
                "symbol": symbol,
                "from": start,
                "to": end,
                "token": FINNHUB_API_KEY,
            },
            headers={"Accept-Encoding": "identity"},
        ) as response:
            if response.status_code != 200:
                raise NewsUnavailable("Failed to fetch news")
            if (
                response.headers.get("Content-Encoding", "identity").strip().lower()
                != "identity"
            ):
                raise NewsUnavailable("Unexpected news response encoding")
            body = bytearray()
            async for chunk in response.aiter_raw():
                if len(body) + len(chunk) > NEWS_MAX_BYTES:
                    raise NewsUnavailable("News response too large")
                body.extend(chunk)
            return body

    try:
        body = await asyncio.wait_for(read_body(), timeout=NEWS_TIMEOUT_SECONDS)
    except (asyncio.TimeoutError, httpx.TimeoutException):
        raise NewsUnavailable("News provider timed out", 504) from None
    except httpx.RequestError:
        raise NewsUnavailable("Failed to fetch news") from None

    try:
        payload = json.loads(body)
    except (ValueError, RecursionError):
        raise NewsUnavailable("Malformed news response") from None
    if not isinstance(payload, list):
        raise NewsUnavailable("Malformed news response")
    return payload


def is_raw_article(item):
    if not isinstance(item, dict) or not item.keys() & {
        "headline",
        "id",
        "summary",
        "url",
    }:
        return False
    try:
        json.dumps(item, ensure_ascii=False, allow_nan=False).encode("utf-8")
    except (ValueError, RecursionError):
        return False
    return True


def normalize_article(item):
    headline, timestamp = item.get("headline"), item.get("datetime")
    source, url = item.get("source"), item.get("url")
    if (
        not isinstance(headline, str)
        or not headline.strip()
        or type(timestamp) is not int
        or abs(timestamp) > 8_640_000_000_000
        or not isinstance(source, str)
        or not isinstance(url, str)
    ):
        return None
    try:
        link = urlsplit(url)
        if link.scheme not in ("http", "https") or not link.hostname:
            return None
    except ValueError:
        return None
    return {"headline": headline, "datetime": timestamp, "source": source, "url": url}


@lru_cache(maxsize=1)
def create_analyzer():
    from strategy.finbert import FinBERTSentimentAnalyzer

    return FinBERTSentimentAnalyzer()


def score_articles(articles, analyzer, deadline):
    scored = []
    for article in articles:
        if monotonic() >= deadline:
            break
        try:
            sentiment = analyzer.analyze(article["headline"])
        except Exception:  # noqa: BLE001, S112 — one model failure must not discard other articles.
            continue
        if (
            not isinstance(sentiment, dict)
            or sentiment.get("sentiment") not in SENTIMENT_LABELS
        ):
            continue
        scores = sentiment.get("scores")
        if not isinstance(scores, dict) or not all(
            type(scores.get(label)) in (int, float) and 0 <= scores[label] <= 1
            for label in SENTIMENT_LABELS
        ):
            continue
        scores = {label: scores[label] for label in SENTIMENT_LABELS}
        if not isclose(sum(scores.values()), 1.0, rel_tol=1e-5):
            continue
        scored.append(
            {
                **article,
                "finbert_sentiment": {
                    "sentiment": sentiment["sentiment"],
                    "scores": scores,
                },
            }
        )
    return scored


async def score_with_budget(articles):
    # Fail open rather than queuing behind another request. The slot stays held until
    # the actual worker exits, even if its caller times out or is cancelled.
    if not _scoring_slot.acquire(blocking=False):
        return []
    if monotonic() < _scoring_retry_at:
        _scoring_slot.release()
        return []

    deadline = monotonic() + SCORING_TIMEOUT_SECONDS
    result = Future()
    result.set_running_or_notify_cancel()

    def run():
        global _scoring_retry_at
        scored = []
        try:
            if monotonic() < deadline:
                try:
                    analyzer = create_analyzer()
                except Exception:  # noqa: BLE001 — model initialization is optional for news.
                    _scoring_retry_at = monotonic() + SCORING_RETRY_SECONDS
                else:
                    scored = score_articles(articles, analyzer, deadline)
        finally:
            _scoring_slot.release()
            result.set_result(scored)

    try:
        # A stuck model must not hold up server shutdown, either.
        Thread(target=run, name="news-sentiment", daemon=True).start()
    except RuntimeError:
        _scoring_slot.release()
        return []
    try:
        return await asyncio.wait_for(
            asyncio.wrap_future(result), max(0, deadline - monotonic())
        )
    except asyncio.TimeoutError:
        return []


def aggregate_sentiment(articles):
    if not articles:
        return None
    scores = {
        label: sum(
            article["finbert_sentiment"]["scores"][label] for article in articles
        )
        / len(articles)
        for label in SENTIMENT_LABELS
    }
    return {"label": max(scores, key=scores.__getitem__), "scores": scores}


@router.get("/api/semantic-analysis")
async def semantic_analysis(
    symbol: str = Query(..., description="Stock symbol, e.g. AAPL"),
    recent_count: int = Query(
        5, ge=1, description="Number of news items to show in recent_news"
    ),
    overall_count: int = Query(
        20, ge=1, description="Number of news items to use for overall sentiment"
    ),
    start_date: str | None = Query(None, description="Start date in YYYY-MM-DD format"),
    end_date: str | None = Query(None, description="End date in YYYY-MM-DD format"),
) -> JSONResponse:
    """Return raw news even without scores; an empty aggregate is null.

    Upstream failures map to gateway errors (502, or 504 on timeout), not provider statuses.
    """
    result = {
        "symbol": symbol,
        "news_source": "finnhub",
        "news_availability": "unavailable",
        "sentiment_availability": "not_attempted",
        "raw_news": [],
        "news": [],
        "recent_news": [],
        "overall_sentiment": None,
    }
    today = datetime.now(timezone.utc).date()
    try:
        if not FINNHUB_API_KEY:
            raise NewsUnavailable("Finnhub API key not set", 500)
        async with httpx.AsyncClient(timeout=NEWS_TIMEOUT_SECONDS) as client:
            payload = await fetch_news(
                client,
                symbol,
                start_date or (today - timedelta(days=7)).isoformat(),
                end_date or today.isoformat(),
            )
        raw_news = [item for item in payload if is_raw_article(item)]
        if payload and not raw_news:
            raise NewsUnavailable("Malformed news response")
    except NewsUnavailable as exc:
        return JSONResponse({**result, "error": str(exc)}, status_code=exc.status_code)

    if not raw_news:
        return JSONResponse({**result, "news_availability": "empty"})

    candidates = (normalize_article(item) for item in raw_news)
    articles = list(
        islice((item for item in candidates if item is not None), MAX_SCORING_ARTICLES)
    )
    scored = await score_with_budget(articles) if articles else []
    if not articles:
        sentiment_availability = "not_attempted"
    elif not scored:
        sentiment_availability = "unavailable"
    elif len(scored) < len(raw_news):
        sentiment_availability = "partial"
    else:
        sentiment_availability = "available"
    return JSONResponse(
        {
            **result,
            "news_availability": "available",
            "sentiment_availability": sentiment_availability,
            "raw_news": raw_news,
            "news": scored,
            "recent_news": scored[:recent_count],
            "overall_sentiment": aggregate_sentiment(scored[:overall_count]),
        }
    )
