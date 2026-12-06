"""Health check: watches node activity and flags what needs a look. Never stops anything.

- long run: a node's current run is longer than its project's limit (project.yaml
  `max_runtime`, minutes, default 10). Shell services are left out: they run by design.
- follow-up missing: a trigger was due to start its target(s) but didn't: it was skipped
  (loop guard, rate limit, no target), a target didn't take the prompt (failed / skipped), or the
  run is still waiting in the target's queue after the limit. A paused project is not an issue.

Each issue marks the node (or trigger) on the board, sends one neutral ntfy message and adds a
line to the node's history. It clears by itself: the run ends, or the trigger's next firing works.
"""

import asyncio
import logging
import time

from . import history, notify, store

log = logging.getLogger("agents.health")

INTERVAL = 15.0
DEFAULT_MAX_RUNTIME = 10  # minutes

issues: dict[str, dict] = {}  # node or trigger id -> {kind, message, since, key}


def max_runtime(project: dict | None) -> int:
    try:
        v = int((project or {}).get("max_runtime") or DEFAULT_MAX_RUNTIME)
    except (TypeError, ValueError):
        v = DEFAULT_MAX_RUNTIME
    return max(1, min(v, 24 * 60))


def for_node(node_id: str) -> dict | None:
    i = issues.get(node_id)
    return {k: i[k] for k in ("kind", "message", "since")} if i else None


def _minutes(seconds: float) -> str:
    m = int(seconds // 60)
    return f"{m} min" if m < 120 else f"{m // 60} h {m % 60} min"


async def _raise(node: dict, project: dict, kind: str, key: str, message: str, at: float, ntfy_text: str) -> None:
    """A new issue (once per key): mark, history line, notification."""
    if issues.get(node["id"], {}).get("key") == key:
        return
    issues[node["id"]] = {"kind": kind, "message": message, "since": time.time(), "key": key}
    log.warning("health %s: %s: %s", project.get("name"), node["name"], message)
    history.record(node["id"], at, "health check", None, f"warning: {message}")
    s = notify.settings()
    if not (s["enabled"] and s.get("notify_health", True)):
        return
    try:
        await notify.send("Health check", ntfy_text, notify.link(s, node["id"] if node["kind"] != "trigger" else None), s)
    except Exception as e:
        log.warning("ntfy failed: %s", e)


def _clear(node_id: str, kind: str) -> None:
    if issues.get(node_id, {}).get("kind") == kind:
        issues.pop(node_id, None)


async def _check_runs(now: float) -> None:
    for node in store.list_agents():
        if node["kind"] == "shell" and node.get("run") != "job":
            continue  # services run until stopped
        project = store.get_project(node["project_id"])
        run = history.running(node["id"])
        if not run or not project:
            _clear(node["id"], "long_run")
            continue
        limit = max_runtime(project)
        took = now - run["at"]
        key = f"run:{run['at']:.0f}"
        if issues.get(node["id"], {}).get("kind") == "long_run" and issues[node["id"]]["key"] != key:
            _clear(node["id"], "long_run")  # an earlier run's warning
        if took > limit * 60:
            await _raise(node, project, "long_run", key,
                         f"running for {_minutes(took)} (limit {limit} min)", run["at"],
                         f'Node "{node["name"]}" in project "{project["name"]}" has been running for {_minutes(took)}.')


def _problem(result: str) -> str | None:
    """The part of a trigger result that says a follow-up didn't happen; None when all went fine."""
    if not result or result in ("queued", "running", "sent") or "project paused" in result:
        return None
    parts = [p.strip() for p in result.split(";")]
    bad = [p for p in parts if "skipped:" in p or "failed:" in p or p.startswith(("skipped", "failed"))]
    return "; ".join(bad) or None


async def _check_triggers(now: float) -> None:
    from .triggers import last_fired

    for t in store.list_triggers():
        project = store.get_project(t["project_id"])
        lf = last_fired.get(t["id"])
        if not t["enabled"]:
            issues.pop(t["id"], None)
            continue
        from .triggers import scan_problems
        if project and t["id"] in scan_problems:
            await _raise(t, project, "watch", "scan", scan_problems[t["id"]], now,
                         f'Trigger "{t["name"]}" in project "{project["name"]}" can miss file changes: its scan is incomplete.')
            continue
        if issues.get(t["id"], {}).get("kind") == "watch":
            issues.pop(t["id"], None)
        if not lf or not project:
            continue
        key = f"fire:{lf['at']:.0f}"
        cur = issues.get(t["id"])
        result = str(lf.get("result") or "")
        problem = _problem(result)
        limit = max_runtime(project)
        if result == "queued" and now - lf["at"] > limit * 60:
            problem = f"the target hasn't started after {_minutes(now - lf['at'])}"
        if problem:
            await _raise(t, project, "follow_up", key, f"follow-up not executed: {problem}", lf["at"],
                         f'Trigger "{t["name"]}" in project "{project["name"]}" did not start its follow-up.')
        elif cur:
            issues.pop(t["id"], None)  # it went through after all, or a later firing did


async def monitor() -> None:
    while True:
        await asyncio.sleep(INTERVAL)
        try:
            now = time.time()
            await _check_runs(now)
            await _check_triggers(now)
            known = {n["id"] for n in store.list_agents()} | {t["id"] for t in store.list_triggers()}
            for gone in [i for i in issues if i not in known]:
                issues.pop(gone, None)
        except Exception:
            log.exception("health check")
