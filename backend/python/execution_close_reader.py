"""Read immutable verified closes from Mongo with an optional read-through cache."""

import asyncio
import json
from dataclasses import dataclass
from typing import Literal

from pymongo import timeout
from pymongo.asynchronous.database import AsyncDatabase
from redis.asyncio import Redis
from redis.exceptions import RedisError

from execution_close_ingestion import (
    CloseTarget,
    InvalidClose,
    close_collection,
    close_identity,
    select_target_quote,
)
from routes.trading import ExecutionQuote, UtcInstant

_CACHE_TTL_SECONDS = 300
_CACHE_TIMEOUT_SECONDS = 0.25
_MAX_CACHE_BYTES = 4096


@dataclass(frozen=True)
class CloseRead:
    quote: ExecutionQuote
    source: Literal["mongo", "redis"]


@dataclass(frozen=True)
class CloseCache:
    client: Redis
    dataset: str  # Unique to the authoritative deployment using this Redis instance.

    def __post_init__(self):
        if not self.dataset or self.dataset != self.dataset.strip():
            raise ValueError(
                "A verified close cache needs a nonempty dataset namespace"
            )

    def key(self, database_name: str, target: CloseTarget) -> str:
        scope = json.dumps([self.dataset, database_name], separators=(",", ":"))
        return f"nexus:verified-close:{scope}:{close_identity(target)}"


async def _eligible(
    target: CloseTarget, candidate: object, cutoff: UtcInstant
) -> ExecutionQuote | None:
    try:
        return await asyncio.to_thread(select_target_quote, target, candidate, cutoff)
    except InvalidClose:
        return None


async def read_close(
    database: AsyncDatabase[dict[str, str]],
    target: CloseTarget,
    cutoff: UtcInstant,
    *,
    cache: CloseCache | None = None,
) -> CloseRead | None:
    """Recheck eligibility at each cutoff; never fetch from a market provider."""
    if cache is not None:
        key = cache.key(database.name, target)
        try:
            raw = await asyncio.wait_for(cache.client.get(key), _CACHE_TIMEOUT_SECONDS)
            if raw and len(raw) <= _MAX_CACHE_BYTES:
                quote = await _eligible(target, json.loads(raw), cutoff)
                if quote is not None:
                    return CloseRead(quote, "redis")
        except (RedisError, asyncio.TimeoutError, ValueError, RecursionError):
            pass  # A broken cache or invalid cache record is a miss, not a quote decision.

    with timeout(5):
        record = await close_collection(database).find_one(
            {"_id": close_identity(target)}, {"_id": 0}
        )
    quote = await _eligible(target, record, cutoff)
    if quote is None:
        return None
    if cache is not None:
        try:
            await asyncio.wait_for(
                cache.client.set(
                    cache.key(database.name, target),
                    json.dumps(record),
                    ex=_CACHE_TTL_SECONDS,
                ),
                _CACHE_TIMEOUT_SECONDS,
            )
        except (RedisError, asyncio.TimeoutError):
            pass  # Mongo already supplied the eligible quote.
    return CloseRead(quote, "mongo")
