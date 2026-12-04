"""Agent-to-agent triggers.

A trigger says: when SOURCE finishes a turn, prompt TARGET with PROMPT.

- With a PATTERN, one prompt per file matching it that changed during the turn.
  Placeholders: {file} (absolute path of the original file; nothing is copied),
  {filename}, {folder} (SOURCE's folder), {source}.
- With an empty pattern, one prompt per finished turn, file or not ("A finished a
  change, B runs the tests"). Placeholders: {source}, {folder}, {files} (files
  changed during the turn, one per line, or "(none)").

"Finished a turn" comes from Claude Code's Stop hook (claude agents) or, for other
commands, from the session going from busy to idle. Changed files are those modified
since the turn started (UserPromptSubmit hook / idle -> busy), which keeps agents that
share a folder from picking up each other's older changes; changes another agent makes
in the same folder during the same time window are still seen.

TARGET is started with --add-dir for the folders of its sources, so claude can read
the files without a permission prompt.
"""

import asyncio
import fnmatch
import logging
import os
import time
from collections import deque
from pathlib import Path

from . import db
from .scheduler import run_prompt
from .sessions import manager

log = logging.getLogger("agents.triggers")

SKIP_DIRS = {"node_modules", "__pycache__", ".venv", "venv", "dist", "build", ".git"}
MAX_FILES_LISTED = 50  # in {files}
MAX_FILES_SCANNED = 20000
MAX_FIRES_PER_TURN = 5
# Loop guard: a turn started by a trigger prompt has depth = depth of the sending turn + 1;
# a cron, manual or typed prompt starts at 0. Turns deeper than this don't fire triggers,
# which stops A <-> B ping-pong without limiting legit frequent triggers (cron every minute).
MAX_CHAIN_DEPTH = 10
MAX_FIRES_PER_HOUR = 300  # per trigger; last-resort guard against a runaway
PENDING_TTL = 600  # s a trigger prompt may wait for its turn to start

DEFAULT_PROMPT = "{source} finished a new file: {file}\nPlease pick it up and continue with it."
DEFAULT_TURN_PROMPT = "{source} just finished a change in {folder}.\nChanged files:\n{files}\n\nPlease continue with your part."

_last_scan: dict[str, float] = {}        # source agent id -> timestamp of last check
_turn_start: dict[str, float] = {}       # source agent id -> start of the running turn
_seen: dict[str, dict[str, float]] = {}  # trigger id -> {path: mtime already fired}
_fires: dict[str, deque] = {}            # trigger id -> recent fire timestamps
_depth: dict[str, int] = {}              # agent id -> chain depth of its current turn
_pending_depth: dict[str, tuple[int, float]] = {}  # agent id -> (depth, sent at) of a trigger prompt
last_fired: dict[str, dict] = {}         # trigger id -> {at, file, result}
_tasks: set[asyncio.Task] = set()


def _changed_files(root: Path, since: float) -> list[tuple[str, float]]:
    out: list[tuple[str, float]] = []
    count = 0
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if not d.startswith(".") and d not in SKIP_DIRS]
        for name in filenames:
            count += 1
            if count > MAX_FILES_SCANNED:
                log.warning("trigger scan of %s stopped after %d files", root, MAX_FILES_SCANNED)
                return out
            full = os.path.join(dirpath, name)
            try:
                mtime = os.stat(full).st_mtime
            except OSError:
                continue
            if mtime > since:
                out.append((os.path.relpath(full, root), mtime))
    return sorted(out, key=lambda x: x[1])


def _matches(rel: str, pattern: str) -> bool:
    # fnmatch's * also matches "/", so "*.md" matches at any depth; also try the basename.
    return fnmatch.fnmatch(rel, pattern) or fnmatch.fnmatch(os.path.basename(rel), pattern)


def _render(template: str, values: dict[str, str]) -> str:
    out = template
    for k, v in values.items():
        out = out.replace("{" + k + "}", v)
    return out


async def _send(trigger: dict, source: dict, target: dict, label: str | None, values: dict[str, str], depth: int) -> None:
    template = trigger["prompt"] or (DEFAULT_PROMPT if trigger["pattern"] else DEFAULT_TURN_PROMPT)
    prompt = _render(template, values | {"source": source["name"], "folder": source["home_dir"]})
    last_fired[trigger["id"]] = {"at": time.time(), "file": label, "result": "queued"}
    _pending_depth[target["id"]] = (depth, time.time())
    entry = await run_prompt(target["id"], prompt, f"trigger from {source['name']}")
    last_fired[trigger["id"]] = {"at": time.time(), "file": label, "result": entry["result"]}


async def _fire_file(trigger: dict, source: dict, target: dict, rel: str, depth: int) -> None:
    src = Path(source["home_dir"]) / rel
    if not src.is_file():
        last_fired[trigger["id"]] = {"at": time.time(), "file": rel, "result": "failed: file no longer exists"}
        return
    await _send(trigger, source, target, rel, {"file": str(src), "path": str(src), "filename": src.name}, depth)


async def _fire_turn(trigger: dict, source: dict, target: dict, changed: list[str], depth: int) -> None:
    root = Path(source["home_dir"])
    files = [str(root / rel) for rel in changed[:MAX_FILES_LISTED]]
    if len(changed) > MAX_FILES_LISTED:
        files.append(f"... and {len(changed) - MAX_FILES_LISTED} more")
    await _send(trigger, source, target, None, {"files": "\n".join(files) or "(none)"}, depth)


def _spawn(coro) -> None:
    task = asyncio.create_task(coro)
    _tasks.add(task)
    task.add_done_callback(_tasks.discard)


def on_turn_start(agent_id: str) -> None:
    now = time.time()
    _turn_start[agent_id] = now
    depth, sent = _pending_depth.pop(agent_id, (0, 0.0))
    _depth[agent_id] = depth if now - sent < PENDING_TTL else 0


def _allow(t: dict, now: float, label: str | None) -> bool:
    fires = _fires.setdefault(t["id"], deque())
    while fires and fires[0] < now - 3600:
        fires.popleft()
    if len(fires) >= MAX_FIRES_PER_HOUR:
        last_fired[t["id"]] = {"at": now, "file": label, "result": f"skipped: more than {MAX_FIRES_PER_HOUR} fires in the last hour"}
        log.warning("trigger %s skipped: more than %d fires in the last hour", t["id"], MAX_FIRES_PER_HOUR)
        return False
    fires.append(now)
    return True


async def on_turn_end(agent_id: str) -> None:
    now = time.time()
    session = manager.get(agent_id)
    started = _turn_start.pop(agent_id, None)
    since = started or _last_scan.get(agent_id) or (session.started_at if session else now)
    _last_scan[agent_id] = now
    triggers = [t for t in db.list_triggers(agent_id) if t["enabled"]]
    source = db.get_agent(agent_id)
    if not triggers or not source:
        return
    depth = _depth.pop(agent_id, 0)
    if depth >= MAX_CHAIN_DEPTH:
        for t in triggers:
            last_fired[t["id"]] = {"at": now, "file": None, "result": f"skipped: {depth} triggers in a row (loop?). A cron, manual or typed prompt starts a new chain."}
        log.warning("triggers of %s skipped: chain depth %d", source["name"], depth)
        return
    changed = await asyncio.to_thread(_changed_files, Path(source["home_dir"]), since - 1.0)
    for t in triggers:
        target = db.get_agent(t["target_id"])
        if not target:
            continue
        if db.project_paused(source) or db.project_paused(target):
            last_fired[t["id"]] = {"at": now, "file": None, "result": "skipped: project paused"}
            continue
        if not t["pattern"]:
            if _allow(t, now, None):
                log.info("trigger %s: %s -> %s (turn end)", t["id"], source["name"], target["name"])
                _spawn(_fire_turn(t, source, target, [rel for rel, _ in changed], depth + 1))
            continue
        seen = _seen.setdefault(t["id"], {})
        matched = [(rel, m) for rel, m in changed if _matches(rel, t["pattern"]) and seen.get(rel) != m]
        for rel, mtime in matched[:MAX_FIRES_PER_TURN]:
            if not _allow(t, now, rel):
                break
            seen[rel] = mtime
            log.info("trigger %s: %s -> %s (%s)", t["id"], source["name"], target["name"], rel)
            _spawn(_fire_file(t, source, target, rel, depth + 1))


async def idle_monitor() -> None:
    """Turn-end detection for sessions without the Stop hook (non-claude commands)."""
    previous: dict[str, str] = {}
    while True:
        await asyncio.sleep(1.0)
        for agent_id, s in list(manager.sessions.items()):
            status = s.status()
            if not s.hooks and previous.get(agent_id) != "busy" and status == "busy":
                on_turn_start(agent_id)
            if not s.hooks and previous.get(agent_id) == "busy" and status == "idle":
                await on_turn_end(agent_id)
            previous[agent_id] = status
