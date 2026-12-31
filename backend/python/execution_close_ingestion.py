"""Insert-only ingestion for the validated execution-feed close contract."""

import asyncio
import json
from dataclasses import dataclass
from decimal import Decimal

from fastapi import HTTPException
from pymongo import timeout
from pymongo.asynchronous.database import AsyncDatabase
from pymongo.errors import DuplicateKeyError, PyMongoError
from pymongo.read_concern import ReadConcern
from pymongo.read_preferences import ReadPreference
from pymongo.write_concern import WriteConcern

from routes.trading import (
    SYMBOL,
    ExecutionQuote,
    UtcInstant,
    format_utc,
    parse_utc,
    select_quote,
)


@dataclass(frozen=True)
class CloseTarget:
    """Expected listing, session, and basis from outside the candidate payload."""

    symbol: str
    exchange: str
    session_date: str
    split_epoch: str


@dataclass(frozen=True)
class IngestionReceipt:
    ingestion_id: str
    inserted: bool


class InvalidClose(ValueError):
    pass


class ConflictingClose(ValueError):
    pass


class IngestionRetryRequired(RuntimeError):
    """Mongo could not confirm the outcome; retry the same validated input."""


def select_target_quote(
    target: CloseTarget, candidate: object, cutoff: UtcInstant
) -> ExecutionQuote:
    if (
        not SYMBOL.fullmatch(target.symbol)
        or target.symbol != target.symbol.upper()
        or not isinstance(candidate, dict)
        or candidate.get("exchange") != target.exchange
    ):
        raise InvalidClose("Close does not match the expected listing")
    try:
        quote = select_quote(target.symbol, candidate, cutoff)
    except HTTPException as error:
        raise InvalidClose("Close failed execution-feed validation") from error
    if (
        quote.sessionDate != target.session_date
        or quote.splitEpoch != target.split_epoch
    ):
        raise InvalidClose("Close does not match the expected session and share basis")
    return quote


def _verified_record(
    target: CloseTarget, candidate: dict[str, str], as_of: str
) -> dict[str, str]:
    try:
        quote = select_target_quote(target, candidate, parse_utc(as_of))
        published_at = format_utc(parse_utc(candidate.get("publishedAt")))
    except HTTPException as error:
        raise InvalidClose("Close failed execution-feed validation") from error

    # Use the feed's field names, but persist only verified facts, not the request cutoff.
    return {
        "symbol": quote.symbol,
        "instrument": "EQUITY",
        "currency": "USD",
        "exchange": target.exchange,
        "status": "final",
        "sessionDate": quote.sessionDate,
        "closedAt": quote.closedAt,
        "publishedAt": published_at,
        "price": quote.price,
        "splitEpoch": quote.splitEpoch,
        "currentSplitEpoch": quote.splitEpoch,
    }


def close_identity(target: CloseTarget) -> str:
    # JSON array boundaries make this collision-free without a hash or a separator convention.
    return json.dumps(
        [
            "execution-close-v1",
            target.exchange,
            target.symbol,
            target.session_date,
            target.split_epoch,
        ],
        separators=(",", ":"),
    )


def close_collection(database: AsyncDatabase[dict[str, str]]):
    return database.get_collection(
        "execution_closes_v1",
        read_preference=ReadPreference.PRIMARY,
        read_concern=ReadConcern("majority"),
        write_concern=WriteConcern("majority"),
    )


async def ingest_close(
    database: AsyncDatabase[dict[str, str]],
    target: CloseTarget,
    candidate: object,
    *,
    as_of: str,
) -> IngestionReceipt:
    """Validate using an explicit cutoff and insert once, without fetching quotes."""
    if not isinstance(candidate, dict):
        raise InvalidClose("Close does not match the expected listing")
    row = await asyncio.to_thread(_verified_record, target, candidate, as_of)
    ingestion_id = close_identity(target)
    row["_id"] = ingestion_id
    closes = close_collection(database)
    try:
        with timeout(5):
            async with database.client.start_session(
                causal_consistency=True
            ) as session:
                for _ in range(2):
                    try:
                        await closes.insert_one(row, session=session)
                        return IngestionReceipt(
                            ingestion_id=ingestion_id, inserted=True
                        )
                    except DuplicateKeyError:
                        # A racing insert must be majority-visible before it can be replayed.
                        previous = await closes.find_one(
                            {"_id": ingestion_id}, session=session
                        )
                        if previous is not None:
                            return _replay_receipt(ingestion_id, row, previous)
    except PyMongoError as error:
        if error.timeout:
            raise IngestionRetryRequired(
                "Mongo timed out confirming the close"
            ) from error
        raise
    raise IngestionRetryRequired(
        "Mongo reported a duplicate but no committed close was visible"
    )


def _replay_receipt(
    ingestion_id: str, row: dict[str, str], previous: dict[str, str]
) -> IngestionReceipt:
    previous_price = previous.get("price")
    if (
        previous_price is None
        or previous != {**row, "price": previous_price}
        or Decimal(previous_price) != Decimal(row["price"])
    ):
        raise ConflictingClose("A different verified close already has this identity")
    return IngestionReceipt(ingestion_id=ingestion_id, inserted=False)
