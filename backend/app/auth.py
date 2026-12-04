"""Session validation against the better-auth service.

The browser holds the better-auth session cookie. We forward it to the auth
service's /get-session endpoint and cache the answer briefly.
"""

import asyncio
import time

import httpx
from fastapi import HTTPException, Request, WebSocket

from .config import ALLOWED_ORIGINS, AUTH_URL

_CACHE_TTL = 30.0
_cache: dict[str, tuple[float, dict | None]] = {}
_inflight: dict[str, asyncio.Future] = {}
_client = httpx.AsyncClient(base_url=AUTH_URL, timeout=5.0)


async def _fetch(cookie_header: str) -> dict | None:
    try:
        r = await _client.get("/api/auth/get-session", headers={"cookie": cookie_header})
    except httpx.HTTPError:
        raise HTTPException(503, "Auth service unavailable")
    if r.status_code != 200:
        # 429/5xx says nothing about the session: fail this request, don't cache "signed out"
        raise HTTPException(503, f"Auth service answered {r.status_code}")
    data = r.json()
    user = data.get("user") if isinstance(data, dict) else None
    if len(_cache) > 1000:
        _cache.clear()
    _cache[cookie_header] = (time.monotonic() + _CACHE_TTL, user)
    return user


async def _lookup(cookie_header: str) -> dict | None:
    if "better-auth.session_token" not in cookie_header:
        return None
    hit = _cache.get(cookie_header)
    if hit and hit[0] > time.monotonic():
        return hit[1]
    # parallel requests after the cache expires share one lookup
    fut = _inflight.get(cookie_header)
    if fut is None:
        fut = asyncio.ensure_future(_fetch(cookie_header))
        _inflight[cookie_header] = fut
        fut.add_done_callback(lambda _: _inflight.pop(cookie_header, None))
    return await asyncio.shield(fut)


async def require_user(request: Request) -> dict:
    user = await _lookup(request.headers.get("cookie", ""))
    if not user:
        raise HTTPException(401, "Not authenticated")
    return user


async def ws_user(ws: WebSocket) -> dict | None:
    """Validate a websocket handshake: same-origin + valid session."""
    origin = (ws.headers.get("origin") or "").rstrip("/")
    if origin not in ALLOWED_ORIGINS:
        return None
    try:
        return await _lookup(ws.headers.get("cookie", ""))
    except HTTPException:
        return None
