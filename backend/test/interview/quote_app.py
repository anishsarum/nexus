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

from execution_close_ingestion import CloseTarget, ingest_close
from execution_close_reader import CloseCache, read_close
from routes import trading

NOW = datetime.fromisoformat("2025-11-29T16:00:00+00:00")
CLOSE = json.loads(Path("/app/close.json").read_text(encoding="utf-8"))
TARGET = CloseTarget("NXS", "NYSE", "2025-11-28", "NXS:synthetic-v1")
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
        await ingest_close(
            mongo.interview,
            TARGET,
            CLOSE,
            as_of=trading.format_utc(trading.utc_instant(NOW)),
        )
        app.state.mongo = mongo

        async def load_recorded_close(symbol, cutoff):
            if symbol != TARGET.symbol:
                raise trading.unsupported()
            result = await read_close(
                mongo.interview, TARGET, cutoff, cache=CloseCache(cache, "keyless-demo")
            )
            if result is None:
                raise trading.unavailable()
            stats["redisHits" if result.source == "redis" else "mongoReads"] += 1
            return result.quote

        async def block_upstream(*_args, **_kwargs):
            # Count attempted provider calls even if an unconfigured feed never sends HTTP.
            stats["upstreamRequests"] += 1
            raise RuntimeError(
                "Outbound provider access is disabled in the interview demo"
            )

        with (
            patch.object(trading, "utc_now", lambda: NOW),
            patch.object(trading, "load_quote", load_recorded_close),
            patch.object(trading, "fetch_execution_close", block_upstream),
            patch.object(httpx.AsyncClient, "send", block_upstream),
        ):
            yield


app = FastAPI(lifespan=lifespan)
app.include_router(trading.router)


@app.get("/ready")
async def ready(request: Request):
    try:
        await asyncio.wait_for(request.app.state.mongo.admin.command("ping"), timeout=2)
    except (asyncio.TimeoutError, PyMongoError):
        raise HTTPException(503, "Demo dependencies unavailable") from None
    return {"status": "ok"}


@app.get("/demo/stats")
async def demo_stats():
    return stats
