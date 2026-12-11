"""Persistent PTY sessions, one per agent.

A session outlives websocket connections: collapsing a card or reloading the
page detaches the viewer, the shell (and Claude inside it) keeps running. A
bounded scrollback buffer is replayed to every newly attached viewer.
"""

import asyncio
import logging
import os
import re
import shlex
import signal
import time
from dataclasses import dataclass, field

import pyte
from ptyprocess import PtyProcess

from . import processes, providers, store, telemetry
from .config import SCROLLBACK_BYTES

BUSY_WINDOW = 2.5  # seconds of recent output that count as "busy"
ECHO_WINDOW = 1.0  # output this soon after input/resize is treated as echo/redraw
# Markers a parent Claude Code process sets for its own session. Leaking them into
# agent sessions makes Claude treat itself as a child (e.g. transcripts not saved).
_STRIP_ENV = {"CLAUDECODE", "CLAUDE_PID", "CLAUDE_EFFORT", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT", "CLAUDE_CODE_EXECPATH"}
_STRIP_PREFIXES = ("CLAUDE_CODE_SESSION", "CLAUDE_CODE_CHILD", "CLAUDE_CODE_MESSAGING", "CLAUDE_CODE_BRIDGE", "npm_")
_ANSI = re.compile(rb"\x1b\[[0-9;?<>=]*[a-zA-Z~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][0-9A-Za-z]")
log = logging.getLogger("agents.sessions")


@dataclass
class Session:
    agent_id: str
    proc: PtyProcess
    started_at: float = field(default_factory=time.time)
    last_output_at: float = field(default_factory=time.time)
    last_input_at: float = 0.0
    last_resize_at: float = 0.0
    # Output not caused by a keystroke echo or resize redraw: real work.
    last_active_at: float = field(default_factory=time.time)
    exit_code: int | None = None
    exited_at: float | None = None
    buffer: bytearray = field(default_factory=bytearray)
    subscribers: set[asyncio.Queue] = field(default_factory=set)
    hooks: bool = False
    provider: str = "claude"
    ready: bool = False
    turn_active: bool = False
    stopping: bool = False  # terminate() was called: the end is "stopped", not an exit code
    job: bool = False  # shell job: the session ends with its command, and that "finishes" the node
    last_submit_at: float = 0.0
    # Rendered terminal screen (Claude redraws only changed cells, so the raw output
    # stream doesn't contain dialogs as readable text).
    screen: pyte.Screen | None = None
    stream: pyte.ByteStream | None = None
    project_id: str | None = None
    home_dir: str | None = None
    shutdown_command: str = ""
    _stop_task: asyncio.Task | None = field(default=None, repr=False)

    def __post_init__(self) -> None:
        rows, cols = self.proc.getwinsize()
        self.screen = pyte.Screen(cols, rows)
        self.stream = pyte.ByteStream(self.screen)

    @property
    def alive(self) -> bool:
        return self.exited_at is None

    # -- output -------------------------------------------------------------
    def _on_readable(self) -> None:
        try:
            data = os.read(self.proc.fd, 65536)
        except OSError:
            data = b""
        if not data:
            self._on_exit()
            return
        now = time.time()
        self.last_output_at = now
        if now - max(self.last_input_at, self.last_resize_at) > ECHO_WINDOW:
            self.last_active_at = now
        self.buffer += data
        try:
            self.stream.feed(data)
        except Exception:  # never let the emulator break the session
            pass
        if self.provider == "github" and self.input_ready() and not self.awaiting_trust():
            self.ready = True
        if len(self.buffer) > SCROLLBACK_BYTES:
            cut = len(self.buffer) - SCROLLBACK_BYTES
            nl = self.buffer.find(b"\n", cut)
            del self.buffer[: nl + 1 if nl != -1 else cut]
        self._broadcast(data)

    def _on_exit(self) -> None:
        asyncio.get_running_loop().remove_reader(self.proc.fd)
        asyncio.get_running_loop().create_task(self._reap())

    async def _reap(self) -> None:
        # The pty closed; reap the child without blocking the event loop.
        for _ in range(50):
            try:
                if not self.proc.isalive():
                    break
            except Exception:
                break
            await asyncio.sleep(0.1)
        else:
            try:
                os.killpg(self.proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        self.exit_code = self.proc.exitstatus if self.proc.exitstatus is not None else self.proc.signalstatus
        try:
            self.proc.close(force=True)
        except Exception:
            pass
        self.exited_at = time.time()
        msg = f"\r\n\x1b[2m[process exited with code {self.exit_code}]\x1b[0m\r\n".encode()
        self.buffer += msg
        self._broadcast(msg)
        self._broadcast(None)  # sentinel: tell viewers the session ended
        from . import history
        history.end(self.agent_id, "stopped" if self.stopping else f"exit {self.exit_code}")
        if self.job and not self.stopping:
            from . import triggers  # circular: triggers -> scheduler -> sessions
            await triggers.on_turn_end(self.agent_id, self.exit_code)

    def _broadcast(self, item: bytes | None) -> None:
        for q in list(self.subscribers):
            try:
                q.put_nowait(item)
            except asyncio.QueueFull:
                self.subscribers.discard(q)  # slow viewer: drop it, it can reconnect

    def attach(self) -> asyncio.Queue:
        """Subscribe a viewer. Snapshot + subscribe happen atomically (no await)."""
        q: asyncio.Queue = asyncio.Queue(maxsize=2000)
        q.put_nowait(bytes(self.buffer))
        if self.alive:
            self.subscribers.add(q)
        else:
            q.put_nowait(None)
        return q

    def detach(self, q: asyncio.Queue) -> None:
        self.subscribers.discard(q)

    # -- input --------------------------------------------------------------
    def write(self, data: bytes) -> None:
        if self.alive:
            self.last_input_at = time.time()
            try:
                os.write(self.proc.fd, data)
            except OSError:
                pass  # pty is closing; _reap will finish the exit

    def resize(self, cols: int, rows: int) -> None:
        if self.alive and 0 < cols < 1000 and 0 < rows < 500:
            if self.proc.getwinsize() != (rows, cols):
                self.last_resize_at = time.time()
                self.proc.setwinsize(rows, cols)
                self.screen.resize(rows, cols)

    async def send_prompt(self, text: str) -> None:
        # Bracketed paste so multi-line prompts arrive as one message, then Enter.
        self.write(b"\x1b[200~" + text.encode() + b"\x1b[201~")
        await asyncio.sleep(0.4)
        self.write(b"\r")

    def screen_tail(self, n: int = 6000) -> str:
        """Recent output as plain text (escape codes and whitespace removed)."""
        raw = _ANSI.sub(b"", bytes(self.buffer[-n:])).decode(errors="replace")
        return re.sub(r"\s+", "", raw).lower()

    def screen_bottom(self, lines: int = 8) -> str:
        """Last non-empty lines of the rendered screen, whitespace removed, lowercase."""
        rows = [r for r in self.screen.display if r.strip()]
        return re.sub(r"\s+", "", "".join(rows[-lines:])).lower()

    def input_ready(self) -> bool:
        """The CLI's composer is on screen, excluding numbered dialog choices."""
        rows = [r.strip().strip("│").strip() for r in self.screen.display if r.strip()]
        return any(r.startswith("❯") and not (self.provider == "github" and re.match(r"^❯\s*\d+\.", r))
                   for r in rows[-12:])

    async def wait_ready(self, timeout: float = 60.0) -> bool:
        """Wait for the CLI's composer or a trust dialog, with settled output."""
        deadline = time.time() + timeout
        while time.time() < deadline:
            if not self.alive:
                return False
            ready = self.ready if self.provider == "github" else self.input_ready()
            if (ready or self.awaiting_trust()) and time.time() - self.last_output_at >= 1.5:
                return True
            await asyncio.sleep(0.5)
        return False

    def awaiting_trust(self) -> bool:
        """The CLI's folder-trust dialog is open."""
        if self.provider == "github":
            return "trust" in self.screen_bottom(12) and "folder" in self.screen_bottom(12) and not self.ready
        return "trustthisfolder" in self.screen_bottom(12) and "esctocancel" in self.screen_bottom(3)

    def awaiting_choice(self) -> bool:
        """A Claude decision dialog is open: permission prompt, question with options,
        plan approval… They all end with "Esc to cancel"; the normal input prompt and a
        working agent ("esc to interrupt") don't."""
        if self.provider == "github":
            bottom = self.screen_bottom(12)
            return self.alive and any(s in bottom for s in ("allowonce", "allowforthissession", "confirmwithenter"))
        return self.alive and self.status() == "idle" and "esctocancel" in self.screen_bottom(3)

    def status(self) -> str:
        if not self.alive:
            return "exited"
        if self.job:
            return "busy"  # a shell job works until its command ends, quiet or not
        if self.provider == "github":
            return "busy" if self.turn_active or not self.ready else "idle"
        return "busy" if time.time() - self.last_active_at < BUSY_WINDOW else "idle"

    async def wait_idle(self, timeout: float = 600.0) -> bool:
        deadline = time.time() + timeout
        while self.alive and time.time() < deadline:
            if self.status() == "idle":
                return True
            await asyncio.sleep(0.5)
        return False

    async def wait_quiet(self, quiet: float = 3.0, timeout: float = 60.0) -> bool:
        """Wait until there was no output for `quiet` seconds."""
        deadline = time.time() + timeout
        while time.time() < deadline:
            if not self.alive:
                return False
            if time.time() - self.last_output_at >= quiet:
                return True
            await asyncio.sleep(0.5)
        return False

    async def terminate(self) -> None:
        if self._stop_task is None:
            self._stop_task = asyncio.create_task(self._terminate())
        await asyncio.shield(self._stop_task)

    async def _terminate(self) -> None:
        self.stopping = True
        owned = await processes.owned_processes(self.proc.pid) if self.alive else {}
        node = store.get_agent(self.agent_id)
        command = (node.get("shutdown_command", "") if node else self.shutdown_command).strip()
        if self.alive and self.provider == "shell" and command:
            project = store.get_project(self.project_id) or {}
            timeout = project.get("shutdown_timeout", 10)
            shell = os.environ.get("SHELL") or "/bin/zsh"
            proc = None
            try:
                proc = await asyncio.create_subprocess_exec(
                    shell, "-l", "-c", command, cwd=self.home_dir, env=clean_env(),
                    stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.DEVNULL,
                    stderr=asyncio.subprocess.DEVNULL, start_new_session=True,
                )
                shutdown_owned = await processes.owned_processes(proc.pid)
                try:
                    await asyncio.wait_for(proc.wait(), timeout)
                    if proc.returncode:
                        log.warning("shutdown command for %s exited %s", self.agent_id, proc.returncode)
                except asyncio.TimeoutError:
                    log.warning("shutdown command for %s exceeded %ss", self.agent_id, timeout)
                finally:
                    shutdown_owned.update(await processes.owned_processes(proc.pid))
                    await processes.terminate(shutdown_owned)
                    if proc.returncode is None:
                        try:
                            proc.kill()
                        except ProcessLookupError:
                            pass
                    await proc.wait()
            except OSError:
                log.exception("shutdown command for %s failed", self.agent_id)
        owned.update(await processes.owned_processes(self.proc.pid) if self.alive else {})
        await processes.terminate(owned)
        # _reap owns the PTY and exit notification.
        deadline = asyncio.get_running_loop().time() + 2
        while self.alive and asyncio.get_running_loop().time() < deadline:
            await asyncio.sleep(0.05)


def trigger_source_dirs(agent: dict) -> list[str]:
    """Extra folders claude may read without asking: an agent working in a subfolder that
    is the target of a trigger gets the project folder (trigger files can be anywhere in it)."""
    if not agent.get("id") or (agent.get("workdir") or ".") == ".":
        return []
    if not any(agent["id"] in t["target_ids"] for t in store.list_triggers() if t["enabled"]):
        return []
    project = store.get_project(agent.get("project_id"))
    return [os.path.realpath(project["folder"])] if project else []


# Sessions start unattended (autostart, schedules, triggers): an interactive update
# question from the shell's rc files (oh-my-zsh) would block them before the command runs.
QUIET_RC = {"DISABLE_AUTO_UPDATE": "true", "DISABLE_UPDATE_PROMPT": "true"}


def clean_env() -> dict[str, str]:
    """The backend's environment minus variables of an enclosing Claude Code session."""
    return {
        k: v for k, v in os.environ.items()
        if k not in _STRIP_ENV and not k.startswith(_STRIP_PREFIXES) and not k.lower().startswith("npm_")
    } | QUIET_RC


GREETING = "Start the conversation now, following your instructions: introduce yourself in one or two sentences and ask for what you need first."


def with_intro(command: str, agent: dict) -> str:
    """A claude command with the agent's intro (system.md) appended to its system prompt and, with
    greet, an opening message so the agent speaks first: the standard greeting when there is an
    intro, else the agent's prompt.md (instructions written as the prompt). Other commands are left alone."""
    intro = (agent.get("system") or "").strip()
    prompt = (agent.get("prompt") or "").strip()
    try:
        argv = shlex.split(command)
    except ValueError:
        return command
    if not argv or os.path.basename(argv[0]) != "claude":
        return command
    out = command.strip()
    if intro and "--append-system-prompt" not in argv:
        head, _, rest = out.partition(" ")
        out = " ".join(x for x in (head, f"--append-system-prompt {shlex.quote(intro)}", rest) if x)
    if agent.get("greet"):
        opening = GREETING if intro else prompt
        if opening:
            out += f" {shlex.quote(opening)}"
    return out


class SessionManager:
    def __init__(self) -> None:
        self.sessions: dict[str, Session] = {}

    def get(self, agent_id: str) -> Session | None:
        return self.sessions.get(agent_id)

    def is_running(self, agent_id: str) -> bool:
        s = self.sessions.get(agent_id)
        return bool(s and s.alive)

    def start(self, agent: dict, cols: int = 120, rows: int = 32, env: dict[str, str] | None = None) -> Session:  # noqa: C901
        if reason := providers.disabled_reason(agent):
            raise store.StoreError(reason)
        existing = self.sessions.get(agent["id"])
        if existing and existing.alive:
            return existing
        shell = os.environ.get("SHELL") or "/bin/zsh"
        job = agent.get("mode") == "shell" and agent.get("run") == "job" and bool((agent.get("command") or "").strip())
        if agent.get("mode") == "shell":
            # Shell node: a service runs its (optional) startup command, e.g. ./start.sh of
            # a dev server, then leaves you a shell; a job runs its command and ends.
            raw_command = command = (agent.get("command") or "").strip()
        elif agent.get("mode") == "github_terminal":
            from .copilot import terminal_command
            raw_command = (agent.get("command") or "copilot").strip()
            command = terminal_command(agent)
        else:
            raw_command = (agent.get("command") or "claude").strip()
            command = telemetry.wrap_command(raw_command, trigger_source_dirs(agent), agent.get("model"))
            command = with_intro(command, agent)
        # Run the command inside an interactive login shell (so PATH and rc files apply).
        login_shell = f"exec {shlex.quote(shell)} -l -i"
        if agent.get("mode") == "github_terminal":
            script = f"exec {command}"
        elif job:
            script = command
        else:
            script = f"{command}; {login_shell}" if command else login_shell
        session_env = clean_env()
        session_env.update(
            TERM="xterm-256color",
            COLORTERM="truecolor",
            AGENT_ID=agent["id"],
            AGENT_NAME=agent["name"],
            **telemetry.session_env(),
        )
        session_env.update(env or {})
        if agent.get("mode") == "github_terminal":
            session_env.update(
                AGENTS_EVENT_URL=telemetry.EVENT_URL,
                AGENTS_TELEMETRY_TOKEN=telemetry.TOKEN,
                AGENTS_COPILOT_INTRO=(agent.get("system") or "").strip(),
            )
        env = session_env
        proc = PtyProcess.spawn(
            [shell, "-l", "-i", "-c", script],
            cwd=agent["home_dir"],
            env=env,
            dimensions=(rows, cols),
        )
        session = Session(agent_id=agent["id"], proc=proc, hooks=command != raw_command, job=job,
                          provider=providers.for_node(agent) or "shell", project_id=agent.get("project_id"),
                          home_dir=agent["home_dir"], shutdown_command=agent.get("shutdown_command") or "")
        asyncio.get_running_loop().add_reader(proc.fd, session._on_readable)
        self.sessions[agent["id"]] = session
        if job:
            from . import triggers
            triggers.on_turn_start(agent["id"])
        elif agent["mode"] == "shell" and not agent.get("project_shell"):  # a service: its session is the run
            from . import history
            history.begin(agent["id"], default="manual")
        return session

    async def stop(self, agent_id: str) -> None:
        s = self.sessions.get(agent_id)
        if s:
            await s.terminate()

    async def remove(self, agent_id: str) -> None:
        await self.stop(agent_id)
        self.sessions.pop(agent_id, None)

    async def stop_all(self) -> None:
        await asyncio.gather(*(s.terminate() for s in list(self.sessions.values())))

    def runtime(self, agent_id: str) -> dict:
        s = self.sessions.get(agent_id)
        if not s:
            return {"status": "stopped", "started_at": None, "exit_code": None, "last_output_at": None}
        return {
            "status": s.status(),
            "started_at": s.started_at,
            "exit_code": s.exit_code,
            "last_output_at": s.last_output_at,
        }


manager = SessionManager()
