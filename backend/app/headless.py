"""Transcript agents: each prompt runs a CLI once, without a terminal.

Output is read as stream-json and kept as a transcript (memory + a JSONL file per
agent). With "keep conversation" on, runs resume the provider's session.
GitHub Copilot adapts its arguments and events in copilot.py.
Turn start/end feed the trigger engine directly (no hooks needed).
"""

import asyncio
import json
import logging
import os
import shlex
import time
import uuid
from pathlib import Path

from . import history, processes, providers, store
from .config import ROOT
from .sessions import clean_env, trigger_source_dirs

log = logging.getLogger("agents.headless")

TRANSCRIPTS = ROOT / "backend" / ".runtime" / "transcripts"
MAX_ENTRIES = 1000          # kept per agent (memory and file)
MAX_TEXT = 4000             # characters per tool input/result entry
_tasks: set[asyncio.Task] = set()
PERMISSION_MODES = ("acceptEdits", "auto", "dontAsk", "plan", "bypassPermissions")
_DROP_FLAGS = {"-p", "--print", "-c", "--continue"}
_DROP_WITH_VALUE = {"-r", "--resume", "--session-id", "--output-format", "--input-format", "--permission-mode"}


def _cut(text: str, limit: int = MAX_TEXT) -> str:
    return text if len(text) <= limit else text[:limit] + f"\n… ({len(text) - limit} more characters)"


def build_argv(agent: dict, resume_id: str | None, new_id: str | None) -> list[str]:
    """CLI argv for one transcript run; validates the provider's executable."""
    if agent.get("mode") == "github":
        from .copilot import build_argv as copilot_argv
        return copilot_argv(agent, resume_id, new_id)
    argv = shlex.split(agent.get("command") or "claude")
    if not argv or os.path.basename(argv[0]) != "claude":
        raise ValueError("Headless mode needs a command that starts with claude")
    out, skip = [], False
    for a in argv:
        if skip:
            skip = False
            continue
        if a in _DROP_FLAGS:
            continue
        if a in _DROP_WITH_VALUE:
            skip = True
            continue
        if a.split("=", 1)[0] in _DROP_WITH_VALUE:
            continue
        out.append(a)
    if agent.get("model") and not any(a == "--model" or a.startswith("--model=") for a in out):
        out += ["--model", agent["model"]]
    intro = (agent.get("system") or "").strip()
    if intro and "--append-system-prompt" not in out:
        out += ["--append-system-prompt", intro]
    mode = agent.get("permission_mode") or "acceptEdits"
    out += ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", mode]
    for d in trigger_source_dirs(agent) if agent.get("id") else []:
        out += ["--add-dir", d]
    if resume_id:
        out += ["--resume", resume_id]
    elif new_id:
        out += ["--session-id", new_id]
    tools = (agent.get("allowed_tools") or "").strip()
    if tools:
        out += ["--allowedTools", tools]  # variadic: keep it last
    return out


class Runner:
    session_key = "claude_session"

    def __init__(self, agent_id: str) -> None:
        self.agent_id = agent_id
        self.project_id: str | None = None
        self.entries: list[dict] = []
        self.seq = 0
        self.proc: asyncio.subprocess.Process | None = None
        self.started_at: float | None = None
        self.last_output_at: float | None = None
        self.exit_code: int | None = None
        self.cancelled = False
        self.run_error: str | None = None
        self._load()

    # --- transcript ---------------------------------------------------------
    @property
    def file(self) -> Path:
        return TRANSCRIPTS / f"{self.agent_id}.jsonl"

    def _load(self) -> None:
        try:
            lines = self.file.read_text().splitlines()[-MAX_ENTRIES:]
            self.entries = [json.loads(line) for line in lines if line.strip()]
            self.seq = self.entries[-1]["seq"] if self.entries else 0
        except (OSError, ValueError, KeyError):
            self.entries, self.seq = [], 0

    def add(self, kind: str, **data) -> None:
        self.seq += 1
        entry = {"seq": self.seq, "at": time.time(), "kind": kind, **data}
        self.entries.append(entry)
        self.last_output_at = entry["at"]
        TRANSCRIPTS.mkdir(parents=True, exist_ok=True)
        if len(self.entries) > MAX_ENTRIES * 1.2:
            self.entries = self.entries[-MAX_ENTRIES:]
            self.file.write_text("".join(json.dumps(e) + "\n" for e in self.entries))
        else:
            with self.file.open("a") as f:
                f.write(json.dumps(entry) + "\n")

    def since(self, after: int) -> list[dict]:
        return [e for e in self.entries if e["seq"] > after]

    def clear(self) -> None:
        self.entries, self.seq = [], 0
        self.file.unlink(missing_ok=True)

    # --- state --------------------------------------------------------------
    @property
    def busy(self) -> bool:
        return self.proc is not None and self.proc.returncode is None

    def runtime(self) -> dict:
        return {
            "status": "busy" if self.busy else "idle",
            "started_at": self.started_at,
            "exit_code": self.exit_code,
            "last_output_at": self.last_output_at,
        }

    # --- stream-json --------------------------------------------------------
    def _event(self, ev: dict) -> str | None:
        """Record one stream-json event; returns the Claude session id if it carries one."""
        t = ev.get("type")
        if t == "system" and ev.get("subtype") == "init":
            self.add("info", text=f"{ev.get('model', 'claude')} · {ev.get('permissionMode', '')} · {ev.get('cwd', '')}")
        elif t == "assistant":
            for block in (ev.get("message") or {}).get("content") or []:
                if block.get("type") == "text" and block.get("text", "").strip():
                    self.add("text", text=block["text"])
                elif block.get("type") == "tool_use":
                    self.add("tool", name=block.get("name"), id=block.get("id"),
                             input=_cut(json.dumps(block.get("input"), ensure_ascii=False)))
        elif t == "user":
            content = (ev.get("message") or {}).get("content")
            for block in content if isinstance(content, list) else []:
                if block.get("type") != "tool_result":
                    continue
                c = block.get("content")
                if isinstance(c, list):
                    c = "\n".join(x.get("text", "") for x in c if isinstance(x, dict))
                self.add("tool_result", id=block.get("tool_use_id"), text=_cut(str(c or "")),
                         error=bool(block.get("is_error")))
        elif t == "result":
            self.add("result", ok=not ev.get("is_error"), subtype=ev.get("subtype"),
                     text=_cut(str(ev.get("result") or ""), 2000), cost_usd=ev.get("total_cost_usd"),
                     duration_ms=ev.get("duration_ms"), turns=ev.get("num_turns"),
                     denied=[d.get("tool_name") for d in ev.get("permission_denials") or []])
        return ev.get("session_id")

    # --- run ----------------------------------------------------------------
    def command(self, agent: dict, prompt: str, resume_id: str | None, new_id: str | None) -> tuple[list[str], str]:
        return build_argv(agent, resume_id, new_id), prompt

    async def run(self, agent: dict, prompt: str, source: str, shown: str | None = None) -> str:
        """shown: what the transcript shows instead of a long prompt (e.g. a kick-start task)."""
        from . import triggers  # circular: triggers -> scheduler -> headless

        self.project_id = agent.get("project_id")
        # The configuration assistant (assistant.py) uses this runner too: it is no node,
        # so no history, triggers or notifications, and its session id lives in its own state.
        quiet = bool(agent.get("assistant"))
        reason = providers.disabled_reason(agent)
        if reason:
            self.add("error", text=reason)
            return f"failed: {reason}"
        keep = agent.get("keep_conversation", True)
        resume_id = agent.get(self.session_key) if keep else None
        new_id = None if resume_id else str(uuid.uuid4())
        try:
            argv, stdin = self.command(agent, prompt, resume_id, new_id)
        except ValueError as e:
            self.add("error", text=str(e))
            return f"failed: {e}"
        if not Path(agent["home_dir"]).is_dir():
            self.add("error", text="Working folder does not exist")
            return "failed: working folder does not exist"

        self.add("prompt", text=shown or prompt, source=source, resumed=bool(resume_id))
        shell = os.environ.get("SHELL") or "/bin/zsh"
        env = clean_env() | {"AGENT_ID": agent["id"], "AGENT_NAME": agent["name"]}
        self.cancelled = False
        self.run_error = None
        self.started_at = time.time()
        self.exit_code = None
        if not quiet:
            triggers.on_turn_start(agent["id"])
        session_id = None
        stderr_tail: list[str] = []
        err_task = None
        try:
            # Login shell, like terminal agents, so PATH and rc files apply.
            spawn = asyncio.create_task(asyncio.create_subprocess_exec(
                shell, "-l", "-c", 'exec "$@"', "agent", *argv,
                cwd=agent["home_dir"], env=env, limit=16 * 1024 * 1024,
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                start_new_session=True,
            ))
            try:
                self.proc = await asyncio.shield(spawn)
            except asyncio.CancelledError:
                self.proc = await spawn
                raise
            self.proc.stdin.write(stdin.encode())
            await self.proc.stdin.drain()
            self.proc.stdin.close()

            async def read_err():
                async for line in self.proc.stderr:
                    text = line.decode(errors="replace").rstrip()
                    if text:
                        stderr_tail.append(text)
                        del stderr_tail[:-20]

            err_task = asyncio.create_task(read_err())
            async for line in self.proc.stdout:
                try:
                    ev = json.loads(line)
                except ValueError:
                    text = line.decode(errors="replace").strip()
                    if text:
                        self.add("info", text=_cut(text))
                    continue
                if isinstance(ev, dict):
                    session_id = self._event(ev) or session_id
            self.exit_code = await self.proc.wait()
            await err_task
        except asyncio.CancelledError:
            await self.cancel()
            self.add("error", text="Cancelled")
            if not quiet:
                history.end(agent["id"], "cancelled")
            raise
        except Exception as e:  # spawn failure etc.
            log.exception("headless run for %s failed", agent["name"])
            self.add("error", text=f"{type(e).__name__}: {e}")
            if not quiet:
                history.end(agent["id"], f"failed: {e}")
            return f"failed: {e}"
        finally:
            if err_task and not err_task.done():
                err_task.cancel()
                await asyncio.gather(err_task, return_exceptions=True)
            self.proc = None

        if self.cancelled:
            self.add("error", text="Cancelled")
            result = "cancelled"
        elif self.run_error:
            result = f"failed: {self.run_error}"
        elif self.exit_code == 0:
            result = "sent"
        else:
            detail = "\n".join(stderr_tail[-8:]) or f"exit code {self.exit_code}"
            self.add("error", text=detail)
            result = f"failed: {stderr_tail[-1] if stderr_tail else f'exit code {self.exit_code}'}"
        denied = any(e["kind"] == "result" and e.get("denied") for e in self.entries[-50:] if e["at"] >= self.started_at)
        if quiet:
            if keep and session_id and session_id != agent.get(self.session_key):
                store.set_session(agent["id"], session_id, self.session_key, project_id=agent["project_id"])
            return result
        if result.startswith("failed") or denied:
            from . import notify
            task = asyncio.create_task(notify.agent_needs_input(agent, "denied" if denied else "failed"))
            _tasks.add(task)
            task.add_done_callback(_tasks.discard)
        if keep and session_id and session_id != agent.get(self.session_key):
            store.set_session(agent["id"], session_id, self.session_key)
        history.end(agent["id"], "finished" if result == "sent" else result)
        if not self.cancelled:
            await triggers.on_turn_end(agent["id"])
        return result

    async def cancel(self) -> None:
        if self.busy:
            self.cancelled = True
            proc = self.proc
            owned = await processes.owned_processes(proc.pid) if isinstance(proc.pid, int) else {}
            try:
                proc.terminate()
            except ProcessLookupError:
                pass
            await processes.terminate(owned)
            try:
                await asyncio.wait_for(proc.wait(), 5)
            except asyncio.TimeoutError:
                proc.kill()
                await proc.wait()


class HeadlessManager:
    def __init__(self) -> None:
        self.runners: dict[str, Runner] = {}

    def get(self, agent_id: str, mode: str | None = None) -> Runner:
        """One transcript runner per node or configuration assistant."""
        node = store.get_agent(agent_id)
        mode = mode or (node or {}).get("mode")
        if mode == "openrouter":
            from .openrouter import OpenRouterRunner
            runner_type = OpenRouterRunner
        elif mode == "github":
            from .copilot import CopilotRunner
            runner_type = CopilotRunner
        else:
            runner_type = Runner
        r = self.runners.get(agent_id)
        if r is not None and type(r) is not runner_type and not r.busy:
            r = None
        if r is None:
            r = runner_type(agent_id)
            self.runners[agent_id] = r
        if node:
            r.project_id = node["project_id"]
        return r

    async def cancel_project(self, project_id: str) -> None:
        await asyncio.gather(*(r.cancel() for r in list(self.runners.values()) if r.project_id == project_id))

    def runtime(self, agent_id: str) -> dict:
        return self.get(agent_id).runtime()

    async def remove(self, agent_id: str) -> None:
        r = self.runners.pop(agent_id, None) or Runner(agent_id)
        await r.cancel()
        r.clear()

    async def cancel_all(self) -> None:
        for r in list(self.runners.values()):
            await r.cancel()


headless = HeadlessManager()
