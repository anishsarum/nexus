"""Isolated interview app; never imported by the normal market-data service."""

import asyncio
import json
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi import FastAPI, HTTPException, Request
from pymongo import AsyncMongoClient
from pymongo.errors import PyMongoError
from redis.asyncio import Redis
from redis.exceptions import RedisError
from routes import trading

NOW = datetime.fromisoformat("2025-11-29T16:00:00+00:00")
CLOSE = json.loads(Path("/app/close.json").read_text(encoding="utf-8"))
CACHE_PREFIX = "interview:execution-close:"
stats = {"redisHits": 0, "mongoReads": 0, "upstreamRequests": 0}


@asynccontextmanager
async def lifespan(app):
    async with (
        AsyncMongoClient(
            "mongodb://mongo:27017/?directConnection=true",
            serverSelectionTimeoutMS=5000,
        ) as mongo,
        Redis(host="redis", socket_timeout=5) as cache,
    ):
        closes = mongo.interview.execution_closes
        await cache.ping()
        await closes.update_one(
            {"_id": CLOSE["symbol"]}, {"$setOnInsert": CLOSE}, upsert=True
        )
        await cache.delete(f"{CACHE_PREFIX}{CLOSE['symbol']}")
        app.state.mongo = mongo
        app.state.cache = cache

        async def read_close(symbol, _cutoff):
            key = f"{CACHE_PREFIX}{symbol}"
            cached = await cache.get(key)
            if cached is not None:
                stats["redisHits"] += 1
                return json.loads(cached)
            stats["mongoReads"] += 1
            payload = await closes.find_one({"_id": symbol}, {"_id": 0})
            if payload is not None:
                await cache.set(key, json.dumps(payload))
            return payload

        async def block_upstream(_client, _request, **_kwargs):
            # The real provider uses HTTPX. Count and deny sends before any network I/O.
            stats["upstreamRequests"] += 1
            raise RuntimeError("Outbound HTTP is disabled in the interview demo")

        with (
            patch.object(trading, "utc_now", lambda: NOW),
            patch.object(trading, "fetch_execution_close", read_close),
            patch.object(httpx.AsyncClient, "send", block_upstream),
        ):
            yield


app = FastAPI(lifespan=lifespan)
app.include_router(trading.router)


@app.get("/ready")
async def ready(request: Request):
    state = request.app.state

    async def check_dependencies():
        await state.cache.ping()
        await state.mongo.admin.command("ping")

    try:
        await asyncio.wait_for(check_dependencies(), timeout=2)
    except (asyncio.TimeoutError, PyMongoError, RedisError):
        raise HTTPException(503, "Demo dependencies unavailable") from None
    return {"status": "ok"}


@app.get("/demo/stats")
async def demo_stats():
    return stats
