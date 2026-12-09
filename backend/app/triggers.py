"""Trigger nodes: when something happens, prompt (or start) the trigger's target nodes.

when: after     the source node finishes: a Claude turn ends, a headless run ends, a shell
                job exits. With a pattern: one prompt per file matching it that changed
                during the run; without: one prompt per finished run.
when: schedule  a cron expression (see scheduler.py).
when: watch     files matching the pattern (relative to the project folder) change.
when: inbox     a new item appears in the project's inbox folder (pattern optional).

The prompt is the trigger's prompt.md, else the target's own prompt.md, else a default.
Placeholders: {file} (absolute path; files are never copied), {filename}, {files},
{folder}, {source}, {trigger}, {project}, {exit_code}, and from the file's text
{content} (all of it) and {last_line} (the last non-empty line). Shell job targets get the
values as environment variables (AGENTS_PROMPT, AGENTS_FILE, AGENTS_SOURCE, ...).

A trigger whose prompt builds on the file ("{last_line}") is a prompt trigger: for an
OpenRouter target its text is the user prompt, next to the target's system prompt.

Loop guard: a run started by a trigger has depth = depth of the run that fired it + 1; a
schedule, watch, inbox, manual or typed prompt starts at 0. Runs deeper than
MAX_CHAIN_DEPTH don't fire, which stops A <-> B ping-pong.
"""

import asyncio
import fnmatch
import logging
import os
import time
from collections import deque
from pathlib import Path

from . import history, store
from .scheduler import run_prompt
from .sessions import manager

log = logging.getLogger("agents.triggers")

SKIP_DIRS = {"node_modules", "__pycache__", ".venv", "venv", "dist", "build", ".git", store.DIR}
MAX_FILES_LISTED = 50
MAX_FILES_SCANNED = 20000
MAX_FIRES_PER_PASS = 5   # file events per trigger per finished run / watch pass
MAX_CHAIN_DEPTH = 10
MAX_FIRES_PER_HOUR = 300  # per trigger; last-resort guard against a runaway
PENDING_TTL = 600
WATCH_INTERVAL = 3.0

DEFAULT_FILE_PROMPT = "{source} finished a file: {file}\nPlease pick it up and continue with it."
DEFAULT_TURN_PROMPT = "{source} just finished in {folder}.\nChanged files:\n{files}\n\nPlease continue with your part."
DEFAULT_SCHEDULE_PROMPT = "Scheduled run ({trigger})."

_turn_start: dict[str, float] = {}
_last_scan: dict[str, float] = {}
_seen: dict[str, dict[str, float]] = {}   # trigger id -> {path: mtime fired}
_fires: dict[str, deque] = {}
_depth: dict[str, int] = {}
_pending_depth: dict[str, tuple[int, float]] = {}
last_fired: dict[str, dict] = {}          # trigger id -> {at, file, result}
_tasks: set[asyncio.Task] = set()


def _spawn(coro) -> None:
    task = asyncio.create_task(coro)
    _tasks.add(task)
    task.add_done_callback(_tasks.discard)


scan_problems: dict[str, str] = {}  # trigger id -> why its file scan is incomplete (health check shows it)


def scan_dirs(pattern: str | None) -> list[str]:
    """The folder a pattern can match in, relative to the root: "inbox/approved/*.md" -> "inbox/approved".
    "" (the whole root) when the pattern has no folder part ("*.md" matches at any depth)."""
    if not pattern or "/" not in pattern:
        return [""]
    fixed = []
    for part in pattern.split("/")[:-1]:
        if any(c in part for c in "*?["):
            break
        fixed.append(part)
    return ["/".join(fixed)]


def _changed_files(root: Path, since: float, sub: str = "") -> tuple[list[tuple[str, float]], bool]:
    """Files under root/sub changed after `since`: ([(path relative to root, time)], complete).
    The time is the newer of mtime and ctime: a file moved in (mv, the inbox actions) keeps its
    mtime, but the move updates its ctime."""
    out: list[tuple[str, float]] = []
    count = 0
    start = root / sub if sub else root
    for dirpath, dirnames, filenames in os.walk(start):
        dirnames[:] = [d for d in dirnames if not d.startswith(".") and d not in SKIP_DIRS]
        for name in filenames:
            count += 1
            if count > MAX_FILES_SCANNED:
                log.warning("scan of %s stopped after %d files", start, MAX_FILES_SCANNED)
                return sorted(out, key=lambda x: x[1]), False
            full = os.path.join(dirpath, name)
            try:
                st = os.stat(full)
            except OSError:
                continue
            changed = max(st.st_mtime, st.st_ctime)
            if changed > since:
                out.append((os.path.relpath(full, root), changed))
    return sorted(out, key=lambda x: x[1]), True


def _scan_for(triggers: list[dict], root: Path, since: float) -> dict[str, list[tuple[str, float]]]:
    """Changed files per trigger, walking only the folders the triggers' patterns can match in."""
    cache: dict[str, tuple[list, bool]] = {}
    out = {}
    for t in triggers:
        files: list = []
        complete = True
        for sub in scan_dirs(t.get("pattern")):
            if sub not in cache:
                cache[sub] = _changed_files(root, since, sub)
            files += cache[sub][0]
            complete = complete and cache[sub][1]
        out[t["id"]] = files
        if complete:
            scan_problems.pop(t["id"], None)
        else:
            where = f"{root.name}/{scan_dirs(t.get('pattern'))[0]}".rstrip("/")
            scan_problems[t["id"]] = (f"file scan of {where} stops after {MAX_FILES_SCANNED} files, so changes can be missed: "
                                      "give the pattern a folder (like inbox/approved/*.md)")
    return out


def matches(rel: str, pattern: str) -> bool:
    # fnmatch's * also matches "/", so "*.md" matches at any depth; also try the basename.
    return fnmatch.fnmatch(rel, pattern) or fnmatch.fnmatch(os.path.basename(rel), pattern)


MAX_CONTENT = 200_000
CONTENT_KEYS = ("{content}", "{last_line}")


def file_values(path: str | None, template: str) -> dict[str, str]:
    """{content} and {last_line} of a text file, read only when the template uses them."""
    if not path or not any(k in template for k in CONTENT_KEYS):
        return {}
    try:
        p = Path(path)
        if p.stat().st_size > MAX_CONTENT:
            text = p.read_bytes()[-MAX_CONTENT:].decode("utf-8", errors="replace")
        else:
            text = p.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return {"content": "", "last_line": ""}
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    return {"content": text, "last_line": lines[-1] if lines else ""}


def _render(template: str, values: dict[str, str]) -> str:
    out = template
    for k, v in values.items():
        out = out.replace("{" + k + "}", v)
    return out


def _allow(t: dict, now: float, label: str | None) -> bool:
    fires = _fires.setdefault(t["id"], deque())
    while fires and fires[0] < now - 3600:
        fires.popleft()
    if len(fires) >= MAX_FIRES_PER_HOUR:
        last_fired[t["id"]] = {"at": now, "file": label, "result": f"skipped: more than {MAX_FIRES_PER_HOUR} fires in the last hour"}
        log.warning("trigger %s skipped: more than %d fires in the last hour", t["name"], MAX_FIRES_PER_HOUR)
        return False
    fires.append(now)
    return True


def _template(t: dict, target: dict, has_file: bool) -> str:
    if (t.get("prompt") or "").strip():
        return t["prompt"]
    if (target.get("prompt") or "").strip():
        return target["prompt"]
    if target.get("mode") == "openrouter":
        return ""  # system prompt (+ the file, if any) is the whole request
    if t["when"] == "schedule":
        return DEFAULT_SCHEDULE_PROMPT
    return DEFAULT_FILE_PROMPT if has_file else DEFAULT_TURN_PROMPT


async def _send_one(t: dict, target: dict, values: dict[str, str], depth: int) -> str:
    template = _template(t, target, "file" in values)
    values = values | file_values(values.get("file"), template)
    prompt = _render(template, values)
    _pending_depth[target["id"]] = (depth, time.time())
    env = {f"AGENTS_{k.upper()}": v for k, v in values.items() if k != "content"} | {"AGENTS_PROMPT": prompt}
    if any(k in template for k in CONTENT_KEYS):
        env["AGENTS_ATTACH"] = "0"  # the prompt already carries the file's text
    entry = await run_prompt(target["id"], prompt, f"trigger {t['name']}", env=env)
    return entry["result"]


def _why(t: dict, values: dict[str, str], label: str | None) -> str:
    """What made a trigger fire, for its history line."""
    if values.get("source") == "manual":
        why = "manual"
    elif t["when"] == "after":
        why = f"after {values.get('source', '?')}"
    elif t["when"] == "schedule":
        why = "schedule"
    else:
        why = t["when"]
    return f"{why}: {label}" if label else why


async def _fire(t: dict, values: dict[str, str], label: str | None, depth: int) -> None:
    started = time.time()
    why = _why(t, values, label)
    project = store.get_project(t["project_id"]) or {}
    values = {"trigger": t["name"], "project": project.get("name", ""), "folder": project.get("folder", "")} | values
    if t.get("to_inbox"):
        from . import inbox

        try:
            result = await asyncio.to_thread(inbox.deliver, project, t, values.get("file") or "")
        except Exception as e:  # noqa: BLE001 - reported on the node and in its history
            result = f"failed: {e}"
        last_fired[t["id"]] = {"at": time.time(), "file": label, "result": result}
        history.record(t["id"], started, why, None, result)
        return
    targets = [n for n in (store.get_agent(i) for i in t["target_ids"]) if n]
    if not targets:
        last_fired[t["id"]] = {"at": time.time(), "file": label, "result": "skipped: no target"}
        history.record(t["id"], started, why, None, "skipped: no target")
        return
    last_fired[t["id"]] = {"at": time.time(), "file": label, "result": "queued"}
    results = await asyncio.gather(*(_send_one(t, n, values, depth) for n in targets))
    if len(targets) == 1:
        result = results[0]
    else:
        result = "; ".join(f"{n['name']}: {r}" for n, r in zip(targets, results))
    last_fired[t["id"]] = {"at": time.time(), "file": label, "result": result}
    history.record(t["id"], started, why, None, result)


def fire(t: dict, values: dict[str, str], label: str | None = None, depth: int = 0, now: float | None = None) -> bool:
    """Fire a trigger in the background. False when it is off or a guard stopped it."""
    now = now or time.time()
    if not t["enabled"]:
        return False
    if store.project_paused(t):
        last_fired[t["id"]] = {"at": now, "file": label, "result": "skipped: project paused"}
        history.record(t["id"], now, _why(t, values, label), None, "skipped: project paused")
        return False
    if not _allow(t, now, label):
        return False
    log.info("trigger %s fired%s", t["name"], f" ({label})" if label else "")
    _spawn(_fire(t, values, label, depth))
    return True


def newest_file(project_id: str, when: str, source_id: str | None, pattern: str) -> Path | None:
    """The newest file matching a trigger's pattern: in the source node's folder for `after`,
    the inbox folder for `inbox`, the project folder for `watch`."""
    if not pattern or when not in ("after", "watch", "inbox"):
        return None
    project = store.get_project(project_id) or {}
    source = store.get_agent(source_id) if source_id else None
    if when == "after":
        if not source:
            return None
        root = Path(source["home_dir"])
    elif when == "inbox":
        root = Path(project.get("folder") or ".") / project.get("inbox", {}).get("folder", "inbox/open")
    else:
        root = Path(project.get("folder") or ".")
    sub = scan_dirs(pattern)[0] if when != "inbox" else ""
    hits = [rel for rel, _ in _changed_files(root, 0, sub)[0] if matches(rel, pattern)]
    return root / hits[-1] if hits else None


def preview(project_id: str, when: str, source_id: str | None, pattern: str, prompt: str) -> dict:
    """The prompt a trigger would send now, rendered with the newest file matching its pattern."""
    project = store.get_project(project_id) or {}
    source = store.get_agent(source_id) if source_id else None
    folder = source["home_dir"] if when == "after" and source else project.get("folder") or "."
    values = {"trigger": "(this trigger)", "project": project.get("name", ""), "folder": str(folder),
              "source": source["name"] if source else ("schedule" if when == "schedule" else when)}
    file = newest_file(project_id, when, source_id, pattern)
    if file:
        values |= {"file": str(file), "filename": file.name}
    values |= file_values(str(file) if file else None, prompt)
    return {"prompt": _render(prompt, values), "file": str(file) if file else None,
            "needs_file": any(k in prompt for k in (*CONTENT_KEYS, "{file}", "{filename}")) and file is None}


# --- after: a node finished ----------------------------------------------------------------
def on_turn_start(node_id: str) -> None:
    history.begin(node_id)
    now = time.time()
    _turn_start[node_id] = now
    depth, sent = _pending_depth.pop(node_id, (0, 0.0))
    _depth[node_id] = depth if now - sent < PENDING_TTL else 0


async def on_turn_end(node_id: str, exit_code: int | None = None) -> None:
    history.end(node_id, "finished")  # no-op when the caller already recorded a more precise end
    now = time.time()
    session = manager.get(node_id)
    started = _turn_start.pop(node_id, None)
    since = started or _last_scan.get(node_id) or (session.started_at if session else now)
    _last_scan[node_id] = now
    depth = _depth.pop(node_id, 0)
    triggers = [t for t in store.list_triggers(node_id) if t["when"] == "after" and t["enabled"]]
    source = store.get_agent(node_id)
    if not triggers or not source:
        return
    if depth >= MAX_CHAIN_DEPTH:
        for t in triggers:
            last_fired[t["id"]] = {"at": now, "file": None, "result": f"skipped: {depth} triggers in a row (loop?). A schedule, manual or typed prompt starts a new chain."}
        log.warning("triggers after %s skipped: chain depth %d", source["name"], depth)
        return
    root = Path(source["home_dir"])
    with_pattern = [t for t in triggers if t["pattern"]]
    per_trigger = await asyncio.to_thread(_scan_for, with_pattern, root, since - 1.0)
    changed = (await asyncio.to_thread(_changed_files, root, since - 1.0))[0] if len(with_pattern) < len(triggers) else []
    base = {"source": source["name"], "folder": str(root)}
    if exit_code is not None:
        base["exit_code"] = str(exit_code)
    for t in triggers:
        if not t["pattern"]:
            files = [str(root / rel) for rel, _ in changed[:MAX_FILES_LISTED]]
            if len(changed) > MAX_FILES_LISTED:
                files.append(f"... and {len(changed) - MAX_FILES_LISTED} more")
            fire(t, base | {"files": "\n".join(files) or "(none)"}, None, depth + 1, now)
            continue
        seen = _seen.setdefault(t["id"], {})
        matched = [(rel, m) for rel, m in per_trigger[t["id"]] if matches(rel, t["pattern"]) and seen.get(rel) != m]
        for rel, mtime in matched[:MAX_FIRES_PER_PASS]:
            seen[rel] = mtime
            f = root / rel
            if not fire(t, base | {"file": str(f), "filename": f.name}, rel, depth + 1, now):
                break


# --- watch: files in the project change ----------------------------------------------------------
async def watch_monitor() -> None:
    last: dict[str, float] = {}  # project id -> time of the previous scan
    while True:
        await asyncio.sleep(WATCH_INTERVAL)
        by_project: dict[str, list[dict]] = {}
        for t in store.list_triggers():
            if t["when"] == "watch" and t["enabled"] and t["pattern"] and not store.project_paused(t):
                by_project.setdefault(t["project_id"], []).append(t)
        for pid in list(last):
            if pid not in by_project:
                del last[pid]  # watching stopped; the next start takes a fresh baseline
        for pid, ts in by_project.items():
            project = store.get_project(pid)
            if not project or project.get("error") == "Project folder does not exist":
                continue
            now = time.time()
            since = last.get(pid)
            last[pid] = now
            if since is None:
                continue  # first pass: baseline only, existing files don't fire
            root = Path(project["folder"])
            per_trigger = await asyncio.to_thread(_scan_for, ts, root, since - 1.0)
            for t in ts:
                seen = _seen.setdefault(t["id"], {})
                hits = [(rel, m) for rel, m in per_trigger[t["id"]] if matches(rel, t["pattern"]) and seen.get(rel) != m]
                for rel, mtime in hits[:MAX_FIRES_PER_PASS]:
                    seen[rel] = mtime
                    f = root / rel
                    if not fire(t, {"source": "file watch", "file": str(f), "filename": f.name}, rel, 0, now):
                        break


# --- inbox: a new item arrived -------------------------------------------------------------------
def on_inbox_item(project_id: str, rel: str) -> None:
    project = store.get_project(project_id)
    if not project:
        return
    f = Path(project["folder"]) / rel
    for t in store.list_triggers():
        if t["project_id"] == project_id and t["when"] == "inbox" and (not t["pattern"] or matches(rel, t["pattern"])):
            fire(t, {"source": "inbox", "file": str(f), "filename": f.name}, rel, 0)
