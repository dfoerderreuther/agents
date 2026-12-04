"""Cron-triggered prompts.

When a schedule fires, the prompt is typed into the agent's live Claude
session, so you can watch (and continue) the conversation in its terminal.
If the agent isn't running it is started first. Headless agents run the
prompt with `claude -p` instead (see headless.py).
"""

import asyncio
import logging
import time

from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.triggers.cron import CronTrigger

from . import db
from .sessions import manager

log = logging.getLogger("agents.scheduler")
scheduler = AsyncIOScheduler()
last_runs: dict[str, dict] = {}
_locks: dict[str, asyncio.Lock] = {}


def validate_cron(expr: str) -> CronTrigger:
    return CronTrigger.from_crontab(expr.strip())


def sync_job(agent: dict) -> None:
    job_id = agent["id"]
    if scheduler.get_job(job_id):
        scheduler.remove_job(job_id)
    if agent.get("cron_enabled") and agent.get("cron_expr") and agent.get("cron_prompt") and not db.project_paused(agent):
        scheduler.add_job(
            run_prompt,
            validate_cron(agent["cron_expr"]),
            id=job_id,
            args=[job_id, None, "cron"],
            coalesce=True,
            max_instances=1,
            misfire_grace_time=300,
        )


def remove_job(agent_id: str) -> None:
    if scheduler.get_job(agent_id):
        scheduler.remove_job(agent_id)


def next_run(agent_id: str) -> float | None:
    job = scheduler.get_job(agent_id)
    return job.next_run_time.timestamp() if job and job.next_run_time else None


def _record(agent_id: str, source: str, result: str) -> dict:
    entry = {"at": time.time(), "source": source, "result": result}
    last_runs[agent_id] = entry
    log.info("prompt for %s (%s): %s", agent_id, source, result)
    return entry


async def run_prompt(agent_id: str, text: str | None = None, source: str = "manual") -> dict:
    # Prompts for the same agent are queued and delivered one after another.
    lock = _locks.setdefault(agent_id, asyncio.Lock())
    async with lock:
        agent = db.get_agent(agent_id)
        if not agent:
            return _record(agent_id, source, "skipped: agent deleted")
        if source != "manual" and db.project_paused(agent):
            return _record(agent_id, source, "skipped: project paused")
        prompt = (text or agent.get("cron_prompt") or "").strip()
        if not prompt:
            return _record(agent_id, source, "skipped: empty prompt")

        if agent.get("mode") == "headless":
            from .headless import headless
            _record(agent_id, source, "running")
            return _record(agent_id, source, await headless.get(agent_id).run(agent, prompt, source))

        session = manager.get(agent_id)
        if not session or not session.alive:
            session = manager.start(agent)
            await asyncio.sleep(2.0)
            ready = await (session.wait_ready(timeout=60) if session.hooks else session.wait_quiet(quiet=3.0, timeout=45))
            if not ready:
                return _record(agent_id, source, "failed: session did not become ready")
        elif session.status() == "busy":
            if not await session.wait_quiet(quiet=5.0, timeout=600):
                return _record(agent_id, source, "skipped: agent stayed busy for 10 min")

        if session.awaiting_trust():
            return _record(agent_id, source, "skipped: Claude is asking to trust this folder; open the terminal and confirm once")
        sent_at = time.time()
        await session.send_prompt(prompt)
        if session.hooks:
            # Confirm via the UserPromptSubmit hook; if Enter got lost, press it once more.
            for attempt in range(2):
                for _ in range(16):
                    if session.last_submit_at >= sent_at:
                        return _record(agent_id, source, "sent")
                    await asyncio.sleep(0.5)
                if attempt == 0 and session.alive:
                    log.info("prompt for %s not submitted yet, pressing Enter again", agent_id)
                    session.write(b"\r")
            return _record(agent_id, source, "failed: claude did not accept the prompt (check the terminal)")
        return _record(agent_id, source, "sent")
