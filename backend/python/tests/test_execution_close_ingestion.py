import asyncio
import json
import re
import subprocess
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest
from pymongo import AsyncMongoClient
from pymongo.errors import DuplicateKeyError, NetworkTimeout

from execution_close_ingestion import (
    CloseTarget,
    ConflictingClose,
    IngestionRetryRequired,
    InvalidClose,
    ingest_close,
)
from execution_close_reader import CloseCache, read_close
from routes.trading import parse_utc

TARGET = CloseTarget("NXS", "NYSE", "2025-11-28", "NXS:synthetic-v1")
AS_OF = "2025-11-29T01:00:00Z"
CLOSE = {
    "symbol": "NXS",
    "instrument": "EQUITY",
    "currency": "USD",
    "exchange": "NYSE",
    "status": "final",
    "sessionDate": "2025-11-28",
    "closedAt": "2025-11-28T18:00:00Z",
    "publishedAt": "2025-11-28T18:05:00.000000001Z",
    "price": "25.00",
    "splitEpoch": "NXS:synthetic-v1",
    "currentSplitEpoch": "NXS:synthetic-v1",
}


@pytest.fixture(scope="module")
def mongo_uri():
    compose = [
        "docker",
        "compose",
        "-f",
        "compose.mongo.yml",
        "-p",
        f"nexus-ingest-test-{uuid4()}",
    ]
    directory = Path(__file__).resolve().parents[2] / "test"

    def run(*args, capture=False):
        return subprocess.run(
            [*compose, *args],
            cwd=directory,
            check=True,
            timeout=120,
            text=True,
            stdout=subprocess.PIPE if capture else None,
        ).stdout

    try:
        run("up", "-d", "--wait", "--wait-timeout", "60", "mongo")
        binding = run("port", "mongo", "27017", capture=True).strip()
        assert re.fullmatch(r"127\.0\.0\.1:[1-9]\d{0,4}", binding)
    except (OSError, subprocess.SubprocessError, AssertionError):
        for command in (("ps", "--all"), ("logs", "mongo"), ("down", "--volumes")):
            try:
                run(*command)
            except (OSError, subprocess.SubprocessError) as error:
                print(f"Compose {' '.join(command)} failed: {error}")
        raise
    yield f"mongodb://{binding}/?directConnection=true"
    run("down", "--volumes")


def connect(uri):
    return AsyncMongoClient(uri, serverSelectionTimeoutMS=5000, socketTimeoutMS=5000)


def test_repeat_import_keeps_one_durable_close_and_stable_identity(mongo_uri):
    async def exercise():
        async with connect(mongo_uri) as client:
            first = await ingest_close(client.repeat_close, TARGET, CLOSE, as_of=AS_OF)
            assert first.inserted is True

        # No in-process state survives this reconnect; the cutoff is not part of identity.
        async with connect(mongo_uri) as client:
            db = client.repeat_close
            second = await ingest_close(db, TARGET, CLOSE, as_of="2025-11-29T02:00:00Z")
            assert second.inserted is False
            assert second.ingestion_id == first.ingestion_id
            assert await db.execution_closes_v1.find().to_list() == [
                {"_id": first.ingestion_id, **CLOSE}
            ]

    asyncio.run(exercise())


def test_invalid_and_conflicting_inputs_leave_verified_close_unchanged(mongo_uri):
    async def exercise():
        async with connect(mongo_uri) as client:
            db = client.protected_close
            first = await ingest_close(db, TARGET, CLOSE, as_of=AS_OF)
            for fields in (
                {"status": "provisional"},
                {
                    "sessionDate": "2025-11-26",
                    "closedAt": "2025-11-26T21:00:00Z",
                    "publishedAt": "2025-11-26T21:05:00Z",
                },
                {"closedAt": "2025-11-28T21:00:00Z"},  # Misses the early close.
                {"currentSplitEpoch": "unverified-basis"},
                {"splitEpoch": "wrong-basis", "currentSplitEpoch": "wrong-basis"},
                {"exchange": "NASDAQ"},
                {"publishedAt": "2025-11-29T02:00:00Z"},
            ):
                with pytest.raises(InvalidClose):
                    await ingest_close(db, TARGET, {**CLOSE, **fields}, as_of=AS_OF)
            with pytest.raises(InvalidClose):
                # This older quote is valid at its own cutoff, but not for this target.
                await ingest_close(
                    db,
                    TARGET,
                    {
                        **CLOSE,
                        "sessionDate": "2025-11-26",
                        "closedAt": "2025-11-26T21:00:00Z",
                        "publishedAt": "2025-11-26T21:05:00Z",
                    },
                    as_of="2025-11-27T01:00:00Z",
                )
            with pytest.raises(ConflictingClose):
                await ingest_close(
                    db, TARGET, {**CLOSE, "price": "25.001"}, as_of=AS_OF
                )
            assert await db.execution_closes_v1.find().to_list() == [
                {"_id": first.ingestion_id, **CLOSE}
            ]

    asyncio.run(exercise())


@pytest.mark.parametrize(
    "failure", [DuplicateKeyError("duplicate"), NetworkTimeout("timeout")]
)
def test_unconfirmed_write_never_returns_a_replay_receipt(failure):
    database = MagicMock()
    closes = database.get_collection.return_value
    closes.insert_one = AsyncMock(side_effect=failure)
    closes.find_one = AsyncMock(return_value=None)

    with pytest.raises(IngestionRetryRequired):
        asyncio.run(ingest_close(database, TARGET, CLOSE, as_of=AS_OF))

    if isinstance(failure, DuplicateKeyError):
        assert closes.insert_one.await_count == 2
        assert closes.find_one.await_count == 2
    else:
        closes.insert_one.assert_awaited_once()
        closes.find_one.assert_not_awaited()


def test_warm_cache_cannot_move_publish_time_earlier(mongo_uri):
    async def exercise():
        async with connect(mongo_uri) as client:
            db = client.cutoff_close
            await ingest_close(db, TARGET, CLOSE, as_of=AS_OF)
            client_cache = MagicMock()
            client_cache.get = AsyncMock(return_value=json.dumps(CLOSE))
            client_cache.set = AsyncMock()
            cache = CloseCache(client_cache, "cutoff-test")
            before_publication = parse_utc("2025-11-28T18:05:00Z")
            at_publication = parse_utc(CLOSE["publishedAt"])
            assert await read_close(db, TARGET, before_publication, cache=cache) is None
            assert await read_close(db, TARGET, before_publication) is None
            cold = await read_close(db, TARGET, at_publication)
            warm = await read_close(db, TARGET, at_publication, cache=cache)
            assert cold and cold.source == "mongo"
            assert warm and warm.source == "redis"
            assert cold.quote == warm.quote
            client_cache.set.assert_not_awaited()

    asyncio.run(exercise())


def test_cache_isolates_databases_and_deeply_nested_payloads(mongo_uri):
    async def exercise():
        async with connect(mongo_uri) as client:
            db = client.cache_scope_close
            await ingest_close(db, TARGET, CLOSE, as_of=AS_OF)
            records = {}

            async def set_record(key, value, *, ex):
                records[key] = value

            client_cache = MagicMock()
            client_cache.get = AsyncMock(side_effect=records.get)
            client_cache.set = AsyncMock(side_effect=set_record)
            cache = CloseCache(client_cache, "scope-test")
            cutoff = parse_utc(AS_OF)
            first = await read_close(db, TARGET, cutoff, cache=cache)
            assert first and first.source == "mongo"
            assert (
                await read_close(client.no_closes, TARGET, cutoff, cache=cache) is None
            )
            records[cache.key(db.name, TARGET)] = "[" * 1100 + "]" * 1100
            repaired = await read_close(db, TARGET, cutoff, cache=cache)
            assert repaired == first
            assert json.loads(records[cache.key(db.name, TARGET)]) == CLOSE

    asyncio.run(exercise())


def test_concurrent_imports_return_one_insert_for_the_same_identity(mongo_uri):
    async def exercise():
        async with connect(mongo_uri) as client:
            db = client.concurrent_close
            receipts = await asyncio.gather(
                *(ingest_close(db, TARGET, CLOSE, as_of=AS_OF) for _ in range(4))
            )
            assert sum(receipt.inserted for receipt in receipts) == 1
            assert {receipt.ingestion_id for receipt in receipts} == {
                receipts[0].ingestion_id
            }
            assert await db.execution_closes_v1.find().to_list() == [
                {"_id": receipts[0].ingestion_id, **CLOSE}
            ]

    asyncio.run(exercise())
