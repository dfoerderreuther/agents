"""Session validation against the better-auth service.

The browser holds the better-auth session cookie. We forward it to the auth
service's /get-session endpoint and cache the answer briefly.
"""

import asyncio
import hmac
import os
import re
import secrets
import time
from pathlib import Path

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


# auth/src/index.ts sets cookiePrefix "agents" (cookies are per host, not per port, so other
# better-auth apps on the same host must not share the default name). Matches __Secure-agents.… too.
SESSION_COOKIE = "agents.session_token"


async def _lookup(cookie_header: str) -> dict | None:
    if SESSION_COOKIE not in cookie_header:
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


# Collaborators only work in project inboxes: list items, read and edit them, apply inbox actions.
COLLABORATOR = "collaborator"
_INBOX_PATH = re.compile(r"^/api/projects/(?P<pid>[^/]+)/inbox(?P<action>/action)?$")
_FILE_PATH = re.compile(r"^/api/projects/(?P<pid>[^/]+)/(?P<kind>file|raw)$")


def _inbox_item(project_id: str, rel: object) -> bool:
    """True if rel is a file directly inside the project's inbox folder."""
    from . import store  # circular at import time: store -> db -> ... -> auth

    project = store.get_project(project_id)
    if not project or not isinstance(rel, str) or not rel:
        return False
    root = Path(project["folder"]).resolve()
    inbox = (root / project["inbox"]["folder"]).resolve()
    target = (root / rel).resolve()
    return target.parent == inbox and root in inbox.parents


async def _collaborator_gate(request: Request) -> None:
    path, method = request.url.path, request.method
    if method == "GET" and path in ("/api/me", "/api/projects"):
        return
    m = _INBOX_PATH.match(path)
    if m and (method == "GET" if not m["action"] else method == "POST"):
        return
    m = _FILE_PATH.match(path)
    if m and method == "GET" and _inbox_item(m["pid"], request.query_params.get("path")):
        return
    if m and m["kind"] == "file" and method == "PUT":
        try:
            body = await request.json()  # cached on the request: the endpoint reads it again
        except ValueError:
            body = {}
        if _inbox_item(m["pid"], body.get("path") if isinstance(body, dict) else None):
            return
    raise HTTPException(403, "Collaborators can only work in the inbox")


# The MCP server (app/mcp_server.py) calls this API with a token from a file only the
# local user can read. It acts as a regular user (no settings, no user management).
MCP_TOKEN_FILE = Path(__file__).resolve().parents[1] / ".runtime" / "mcp-token"
MCP_USER = {"id": "mcp", "name": "MCP", "username": "mcp", "role": "user"}


def mcp_token() -> str:
    try:
        token = MCP_TOKEN_FILE.read_text().strip()
        if len(token) >= 32:
            return token
    except FileNotFoundError:
        pass
    MCP_TOKEN_FILE.parent.mkdir(parents=True, exist_ok=True)
    token = secrets.token_urlsafe(32)
    fd = os.open(MCP_TOKEN_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(token + "\n")
    return token


def _mcp_user(request: Request) -> dict | None:
    sent = request.headers.get("x-agents-mcp-token")
    if not sent or request.client is None or request.client.host not in {"127.0.0.1", "::1"}:
        return None
    return MCP_USER if hmac.compare_digest(sent, mcp_token()) else None


async def require_user(request: Request) -> dict:
    mcp = _mcp_user(request)
    if mcp:
        return mcp
    user = await _lookup(request.headers.get("cookie", ""))
    if not user:
        raise HTTPException(401, "Not authenticated")
    if user.get("role") == COLLABORATOR:
        await _collaborator_gate(request)
    return user


async def ws_user(ws: WebSocket) -> dict | None:
    """Validate a websocket handshake: same-origin + valid session."""
    origin = (ws.headers.get("origin") or "").rstrip("/")
    if origin not in ALLOWED_ORIGINS:
        return None
    try:
        user = await _lookup(ws.headers.get("cookie", ""))
    except HTTPException:
        return None
    if user and user.get("role") == COLLABORATOR:
        return None  # no terminals for collaborators
    return user
