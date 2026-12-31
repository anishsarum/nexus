import asyncio
import json
import logging

import numpy as np
import pandas as pd
import redis.asyncio as redis

redis_client = redis.Redis(host="redis", port=6379, db=0)
DISPLAY_CACHE_TIMEOUT_SECONDS = 0.25
logger = logging.getLogger(__name__)


def to_jsonable(obj):
    if isinstance(obj, pd.DataFrame):
        return obj.to_dict(orient="records")
    elif isinstance(obj, pd.Series):
        return obj.to_dict()
    elif isinstance(obj, np.generic):
        return obj.item()
    elif isinstance(obj, pd.Timestamp):
        return obj.isoformat()
    elif isinstance(obj, dict):
        return {str(k): to_jsonable(v) for k, v in obj.items()}
    elif isinstance(obj, list):
        return [to_jsonable(v) for v in obj]
    else:
        return obj


async def get_or_set_cache(key, fetch_func, expire=300):
    cached = await redis_client.get(key)
    if cached:
        return json.loads(cached.decode("utf-8"))
    result = await fetch_func()
    result_jsonable = to_jsonable(result)
    await redis_client.setex(key, expire, json.dumps(result_jsonable))
    return result_jsonable


def _reject_json_constant(value):
    raise ValueError(f"Invalid JSON constant: {value}")


async def get_display_cache(key, valid_entry):
    # Legacy display entries can contain cached errors.
    try:
        cached = await asyncio.wait_for(
            redis_client.get(f"display:v1:{key}"), timeout=DISPLAY_CACHE_TIMEOUT_SECONDS
        )
        if cached:
            result = json.loads(cached, parse_constant=_reject_json_constant)
            if valid_entry(result):
                return result
    except Exception as exc:
        logger.warning("Display cache read failed: %s", exc)
    return None


async def set_display_cache(key, result, expire):
    try:
        encoded = json.dumps(result, allow_nan=False)
        await asyncio.wait_for(
            redis_client.setex(f"display:v1:{key}", expire, encoded),
            timeout=DISPLAY_CACHE_TIMEOUT_SECONDS,
        )
    except Exception as exc:
        logger.warning("Display cache write failed: %s", exc)
