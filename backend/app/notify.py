"""Push notifications via ntfy.

- Agents waiting for the user get one notification per wait, after a short delay so
  nothing is sent while someone is watching. "Waiting" is any Claude decision dialog
  (permission prompt, question with options, plan approval; reported by the
  Notification hook and recognised on screen), the folder-trust dialog, optionally
  "finished and idle", and for headless agents a run that failed or had tools denied.
  Per agent: notify_input "on", "off" or "auto" (only agents that are a trigger's
  target, which run unattended).
- New items in a project's inbox (see inbox.py). The text is deliberately neutral:
  only the agent's name and a link, never prompt content or tool details.
- The claude CLI login is checked periodically; while it is missing, a reminder is
  sent every few hours.
"""

import asyncio
import json
import logging
import os
import shutil
import time

import httpx

from . import db, providers, store
from .config import PUBLIC_URL
from .sessions import clean_env, manager

log = logging.getLogger("agents.notify")

DEFAULTS = {
    "enabled": False,
    "server": "https://ntfy.sh",
    "topic": "",
    "token": "",
    "priority": 4,          # ntfy 1..5
    "delay_s": 30,          # wait this long before notifying (answered in time: no message)
    "notify_idle": False,   # also when an agent finished its turn and waits for the next prompt
    "public_url": PUBLIC_URL,
    "login_check": True,
    "login_remind_h": 6,
    "notify_inbox": True,   # new items in a project's inbox
    "notify_health": True,  # health check: long runs, follow-ups that didn't run
}
WAIT_KINDS = {"permission_prompt", "elicitation_dialog"}  # Claude Code notification types
LOGIN_CHECK_EVERY = 600

pending: dict[str, dict] = {}   # agent id -> {kind, since, sent}
login: dict = {"logged_in": None, "checked_at": None, "detail": None, "error": None, "reminded_at": None}
last_send: dict = {"at": None, "ok": None, "error": None}


def settings() -> dict:
    return DEFAULTS | (db.get_setting("ntfy") or {})


def public_settings() -> dict:
    s = settings()
    return {k: v for k, v in s.items() if k != "token"} | {"token_set": bool(s.get("token"))}


def save_settings(data: dict) -> dict:
    s = settings()
    token = data.pop("token", None)
    if token is not None:  # None: keep the stored token; "": clear it
        s["token"] = token
    s.update({k: v for k, v in data.items() if k in DEFAULTS and v is not None})
    db.set_setting("ntfy", s)
    return public_settings()


async def send(title: str, message: str, click: str | None = None, s: dict | None = None) -> None:
    """Publish one message (JSON publishing, so non-ASCII names are fine). Raises on failure."""
    s = s or settings()
    if not (s.get("server") and s.get("topic")):
        raise ValueError("ntfy server and topic are required")
    body = {"topic": s["topic"], "title": title, "message": message, "priority": int(s.get("priority") or 3)}
    if click:
        body["click"] = click
        body["actions"] = [{"action": "view", "label": "Open", "url": click}]
    headers = {"Authorization": f"Bearer {s['token']}"} if s.get("token") else {}
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            r = await client.post(s["server"].rstrip("/"), json=body, headers=headers)
        if r.status_code >= 300:
            raise RuntimeError(f"ntfy answered {r.status_code}: {r.text[:200]}")
        last_send.update(at=time.time(), ok=True, error=None)
    except Exception as e:
        last_send.update(at=time.time(), ok=False, error=str(e))
        raise


def _link(s: dict, agent_id: str | None = None) -> str:
    base = (s.get("public_url") or PUBLIC_URL).rstrip("/")
    return f"{base}/?agent={agent_id}" if agent_id else f"{base}/"


link = _link


async def inbox_item(project: dict) -> None:
    """A new inbox item. Neutral text: the project name and a link to its inbox, no file name."""
    s = settings()
    if not (s["enabled"] and s.get("notify_inbox", True)):
        return
    base = (s.get("public_url") or PUBLIC_URL).rstrip("/")
    try:
        await send("New inbox item", f'Project "{project["name"]}" has a new item for review.', f"{base}/?inbox={project['id']}", s)
        log.info("notified: new inbox item in %s", project["name"])
    except Exception as e:
        log.warning("ntfy failed: %s", e)


# --- agents waiting for input ------------------------------------------------------
def on_notification(agent_id: str, ntype: str | None) -> None:
    kinds = WAIT_KINDS | ({"idle_prompt"} if settings()["notify_idle"] else set())
    if ntype in kinds and agent_id not in pending:
        pending[agent_id] = {"kind": ntype, "since": time.time(), "sent": False}


def wants(agent: dict) -> bool:
    mode = agent.get("notify_input") or "auto"
    if mode != "auto":
        return mode == "on"
    return any(agent["id"] in t["target_ids"] for t in store.list_triggers() if t["enabled"])


async def agent_needs_input(agent: dict, kind: str) -> None:
    """Immediate notification (headless runs: there is nobody to answer in the moment)."""
    s = settings()
    if not (s["enabled"] and wants(agent)):
        return
    try:
        await send("Input required", f'Agent "{agent["name"]}" requires your input.', _link(s, agent["id"]), s)
        log.info("notified: %s needs input (%s)", agent["name"], kind)
    except Exception as e:
        log.warning("ntfy failed: %s", e)


def clear(agent_id: str) -> None:
    pending.pop(agent_id, None)


async def _check_waiting(s: dict) -> None:
    now = time.time()
    for agent_id, session in list(manager.sessions.items()):
        if session.alive and agent_id not in pending:
            if session.awaiting_trust():
                pending[agent_id] = {"kind": "trust", "since": now, "sent": False}
            elif session.awaiting_choice():
                pending[agent_id] = {"kind": "decision", "since": now, "sent": False}
    for agent_id, p in list(pending.items()):
        session = manager.get(agent_id)
        answered = session and session.last_input_at and session.last_input_at > p["since"]
        if not session or not session.alive or answered:
            pending.pop(agent_id, None)
            continue
        if p["sent"] or now - p["since"] < float(s.get("delay_s") or 0):
            continue
        p["sent"] = True
        agent = store.get_agent(agent_id)
        if not agent or agent["mode"] == "shell" or not s["enabled"] or not wants(agent):
            continue
        try:
            await send("Input required", f'Agent "{agent["name"]}" requires your input.', _link(s, agent_id), s)
            log.info("notified: %s waits (%s)", agent["name"], p["kind"])
        except Exception as e:
            log.warning("ntfy failed: %s", e)


# --- claude login ---------------------------------------------------------------------
async def check_login() -> dict:
    claude = shutil.which("claude")
    shell = os.environ.get("SHELL") or "/bin/zsh"
    argv = [claude, "auth", "status"] if claude else [shell, "-l", "-c", "claude auth status"]
    try:
        proc = await asyncio.create_subprocess_exec(
            *argv, env=clean_env(), stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        out, err = await asyncio.wait_for(proc.communicate(), 30)
        data = json.loads(out.decode() or "{}")
        login.update(
            logged_in=bool(data.get("loggedIn")), checked_at=time.time(), error=None,
            detail=" · ".join(str(x) for x in (data.get("authMethod"), data.get("subscriptionType")) if x) or None,
        )
    except Exception as e:  # CLI missing, timeout, unexpected output
        login.update(logged_in=None, checked_at=time.time(), error=f"{type(e).__name__}: {e}"[:300])
    if login["logged_in"]:
        login["reminded_at"] = None
    return login


async def _remind_login(s: dict) -> None:
    if not providers.enabled("claude") or login["logged_in"] is not False or not (s["enabled"] and s["login_check"]):
        return
    every = float(s.get("login_remind_h") or 6) * 3600
    if login["reminded_at"] and time.time() - login["reminded_at"] < every:
        return
    login["reminded_at"] = time.time()
    try:
        await send("Sign-in required", "The Claude login on the agents host has expired. Please sign in again.", _link(s), s)
        log.info("notified: claude login missing")
    except Exception as e:
        log.warning("ntfy failed: %s", e)


async def monitor() -> None:
    next_login = 0.0
    while True:
        await asyncio.sleep(5)
        try:
            s = settings()
            await _check_waiting(s)
            if time.time() >= next_login and s["login_check"] and providers.enabled("claude"):
                next_login = time.time() + LOGIN_CHECK_EVERY
                await check_login()
                await _remind_login(s)
        except Exception:
            log.exception("notify monitor")
