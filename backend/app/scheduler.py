"""Running nodes: the prompt queue, and cron schedules of schedule triggers.

run_prompt delivers a prompt to an agent: typed into its live Claude session (started
first if needed), or run with `claude -p` for headless agents (see headless.py). For a
shell node it starts the node: a job runs its command once (and "finishes", which fires
`after` triggers); a service is started if it isn't running.
"""

import asyncio
import logging
import time

from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.triggers.cron import CronTrigger

from . import history, providers, store
from .sessions import manager

log = logging.getLogger("agents.scheduler")
scheduler = AsyncIOScheduler()
last_runs: dict[str, dict] = {}
_locks: dict[str, asyncio.Lock] = {}
_active: dict[asyncio.Task, str] = {}
_stopping = False
_job_cron: dict[str, str] = {}  # trigger id -> cron expression of its scheduled job
JOB_WAIT = 3600  # a job that is still running delays the next run up to this long


def validate_cron(expr: str) -> CronTrigger:
    return CronTrigger.from_crontab(expr.strip())


def sync_schedules(_project_id: str | None = None) -> None:
    """Schedule jobs mirror the enabled schedule triggers of active projects."""
    from . import triggers  # circular: triggers -> scheduler

    wanted = {}
    for t in store.list_triggers():
        if t["when"] == "schedule" and t["enabled"] and t["cron"] and t["target_ids"] and not store.project_paused(t):
            wanted[t["id"]] = t
    for job in scheduler.get_jobs():
        t = wanted.get(job.id)
        if not t or _job_cron.get(job.id) != t["cron"]:
            scheduler.remove_job(job.id)
            _job_cron.pop(job.id, None)
    for tid, t in wanted.items():
        if scheduler.get_job(tid):
            continue
        try:
            cron = validate_cron(t["cron"])
        except ValueError as e:
            triggers.last_fired[tid] = {"at": time.time(), "file": None, "result": f"invalid cron: {e}"}
            log.warning("trigger %s: invalid cron %r: %s", t["name"], t["cron"], e)
            continue
        scheduler.add_job(fire_schedule, cron, id=tid, args=[tid], coalesce=True, max_instances=1, misfire_grace_time=300)
        _job_cron[tid] = t["cron"]


async def fire_schedule(trigger_id: str) -> None:
    from . import triggers

    t = store.get_trigger(trigger_id)
    if t:
        triggers.fire(t, {"source": "schedule"})


def next_run(trigger_id: str) -> float | None:
    job = scheduler.get_job(trigger_id)
    return job.next_run_time.timestamp() if job and job.next_run_time else None


NO_RUN = ("skipped", "failed", "already running")


def _record(node_id: str, source: str, result: str, ran: bool = False) -> dict:
    """Last result per node; attempts that started nothing also go to the node's history."""
    if not ran and result.startswith(NO_RUN):
        history.attempt(node_id, source, result)
    entry = {"at": time.time(), "source": source, "result": result}
    last_runs[node_id] = entry
    log.info("run of %s (%s): %s", node_id, source, result)
    return entry


async def run_prompt(node_id: str, text: str | None = None, source: str = "manual", env: dict[str, str] | None = None) -> dict:
    if _stopping:
        return _record(node_id, source, "skipped: server shutting down")
    task = asyncio.current_task()
    _active[task] = node_id
    try:
        return await _run_prompt(node_id, text, source, env)
    finally:
        _active.pop(task, None)


async def cancel_project(project_id: str) -> None:
    tasks = [task for task, node_id in list(_active.items())
             if (store.get_agent(node_id) or {}).get("project_id") == project_id and task is not asyncio.current_task()]
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)


async def stop_runs() -> None:
    global _stopping
    _stopping = True
    tasks = list(_active)
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)


async def _run_prompt(node_id: str, text: str | None, source: str, env: dict[str, str] | None) -> dict:
    # Runs of the same node are queued and delivered one after another.
    lock = _locks.setdefault(node_id, asyncio.Lock())
    async with lock:
        node = store.get_agent(node_id)
        if not node:
            return _record(node_id, source, "skipped: node deleted")
        if source not in ("manual", "typed") and store.project_paused(node):
            return _record(node_id, source, "skipped: project paused")
        if reason := providers.disabled_reason(node):
            return _record(node_id, source, f"skipped: {reason}")
        history.expect(node_id, source)
        if node["mode"] == "shell":
            return _record(node_id, source, await _run_shell(node, env))
        prompt = (text or node.get("prompt") or "").strip()
        if not prompt and node["mode"] == "openrouter" and ((node.get("system") or "").strip() or (env or {}).get("AGENTS_FILE")):
            pass  # an OpenRouter agent may run on its system prompt (and a trigger file) alone
        elif not prompt:
            return _record(node_id, source, "skipped: empty prompt (the node has no prompt.md)")

        if node["mode"] in ("headless", "github"):
            from .headless import headless
            _record(node_id, source, "running")
            return _record(node_id, source, await headless.get(node_id).run(node, prompt, source), ran=True)
        if node["mode"] == "openrouter":
            from .headless import headless
            _record(node_id, source, "running")
            env = env or {}
            result = await headless.get(node_id).run(node, prompt, source, file=env.get("AGENTS_FILE"),
                                                     attach_text=env.get("AGENTS_ATTACH") != "0")
            return _record(node_id, source, result, ran=True)

        session = manager.get(node_id)
        if not session or not session.alive:
            session = manager.start(node)
            await asyncio.sleep(2.0)
            ready = await (session.wait_ready(timeout=60) if session.hooks else session.wait_quiet(quiet=3.0, timeout=45))
            if not ready:
                return _record(node_id, source, "failed: session did not become ready")
        cli = "Copilot" if node["mode"] == "github_terminal" else "Claude"
        if session.awaiting_trust():
            return _record(node_id, source, f"skipped: {cli} is asking to trust this folder; open the terminal and confirm once")
        if session.status() == "busy":
            idle = await (session.wait_idle(timeout=600) if node["mode"] == "github_terminal"
                          else session.wait_quiet(quiet=5.0, timeout=600))
            if not idle:
                return _record(node_id, source, "skipped: agent stayed busy for 10 min")

        sent_at = time.time()
        await session.send_prompt(prompt)
        if session.hooks:
            # Confirm via the UserPromptSubmit hook; if Enter got lost, press it once more.
            for attempt in range(2):
                for _ in range(16):
                    if session.last_submit_at >= sent_at:
                        return _record(node_id, source, "sent")
                    await asyncio.sleep(0.5)
                if attempt == 0 and session.alive:
                    log.info("prompt for %s not submitted yet, pressing Enter again", node_id)
                    session.write(b"\r")
            return _record(node_id, source, f"failed: {cli.lower()} did not accept the prompt (check the terminal)")
        return _record(node_id, source, "sent")


async def _run_shell(node: dict, env: dict[str, str] | None) -> str:
    session = manager.get(node["id"])
    if node.get("run") == "job":
        if not (node.get("command") or "").strip():
            return "skipped: the job has no command"
        if session and session.alive:
            deadline = time.time() + JOB_WAIT
            while session.alive and time.time() < deadline:
                await asyncio.sleep(1.0)
            if session.alive:
                return "skipped: the previous run is still running"
        manager.start(node, env=env)
        return "started"
    if session and session.alive:
        return "already running"
    manager.start(node, env=env)
    return "started"
