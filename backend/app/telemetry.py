"""Usage telemetry collected from Claude Code's statusLine hook.

There is no public API for claude.ai Pro/Max subscription usage. Claude Code
itself receives the 5-hour / 7-day utilization and hands it to the statusLine
command, so agent sessions are started with a statusLine that reports here.
"""

import json
import os
import secrets
import shlex
import sys
import time
from pathlib import Path

from .config import API_PORT, ROOT

ENABLED = os.environ.get("AGENTS_TELEMETRY", "true").lower() != "false"
TOKEN = secrets.token_urlsafe(32)  # per backend process; handed to sessions via env
URL = f"http://127.0.0.1:{API_PORT}/internal/statusline"

_HOOK = Path(__file__).with_name("statusline_hook.py")
_EVENT_HOOK = Path(__file__).with_name("event_hook.py")
EVENT_URL = f"http://127.0.0.1:{API_PORT}/internal/event"
SETTINGS_FILE = ROOT / "backend" / ".runtime" / "statusline-settings.json"
COPILOT_PLUGIN = ROOT / "backend" / ".runtime" / "copilot-plugin"

per_agent: dict[str, dict] = {}
_limits: dict = {"rate_limits": None, "at": None, "agent_id": None}


def write_settings() -> None:
    SETTINGS_FILE.parent.mkdir(exist_ok=True)
    py = shlex.quote(sys.executable)
    settings = {
        "statusLine": {"type": "command", "command": f"{py} {shlex.quote(str(_HOOK))}", "padding": 0},
        # Turn start/end for agent-to-agent triggers.
        "hooks": {
            ev: [{"hooks": [{"type": "command", "command": f"{py} {shlex.quote(str(_EVENT_HOOK))} {ev}", "timeout": 5}]}]
            for ev in ("UserPromptSubmit", "Stop", "Notification")
        },
    }
    SETTINGS_FILE.write_text(json.dumps(settings))
    manifest = COPILOT_PLUGIN / ".claude-plugin"
    hooks = COPILOT_PLUGIN / "hooks"
    manifest.mkdir(parents=True, exist_ok=True)
    hooks.mkdir(exist_ok=True)
    (manifest / "plugin.json").write_text(json.dumps({
        "name": "agents-lifecycle", "version": "1.0.0", "hooks": "./hooks/hooks.json",
    }))
    (hooks / "hooks.json").write_text(json.dumps({
        "version": 1,
        "hooks": {
            ev: [{"type": "command", "bash": f"{py} {shlex.quote(str(_EVENT_HOOK))} {event}", "timeoutSec": 5}]
            for ev, event in (
                ("sessionStart", "SessionStart"),
                ("userPromptSubmitted", "UserPromptSubmit"),
                ("agentStop", "Stop"),
                ("sessionEnd", "SessionEnd"),
                ("Notification", "Notification"),
                ("permissionRequest", "PermissionRequest"),
            )
        },
    }))


def has_model_flag(argv: list[str]) -> bool:
    return any(a == "--model" or a.startswith("--model=") for a in argv)


def wrap_command(command: str, add_dirs: list[str] | None = None, model: str | None = None) -> str:
    """When the agent command launches claude, add `--settings <statusline>`,
    `--add-dir` for folders it may read (sources of triggers that target it) and
    `--model` when the agent has one and the command doesn't set it."""
    try:
        argv = shlex.split(command)
    except ValueError:
        return command
    if not argv or os.path.basename(argv[0]) != "claude":
        return command
    extra = []
    if ENABLED and "--settings" not in argv:
        extra.append(f"--settings {shlex.quote(str(SETTINGS_FILE))}")
    extra += [f"--add-dir {shlex.quote(d)}" for d in add_dirs or []]
    if model and not has_model_flag(argv):
        extra.append(f"--model {shlex.quote(model)}")
    if not extra:
        return command
    head, _, rest = command.strip().partition(" ")
    return " ".join([head, *extra, rest]).strip()


def session_env() -> dict[str, str]:
    return {"AGENTS_TELEMETRY_URL": URL, "AGENTS_EVENT_URL": EVENT_URL, "AGENTS_TELEMETRY_TOKEN": TOKEN} if ENABLED else {}


def record(agent_id: str, data: dict) -> None:
    now = time.time()
    ctx = data.get("context_window") or {}
    per_agent[agent_id] = {
        "model": (data.get("model") or {}).get("display_name"),
        "context_pct": ctx.get("used_percentage"),
        "context_size": ctx.get("context_window_size"),
        "cost_usd": (data.get("cost") or {}).get("total_cost_usd"),
        "updated_at": now,
    }
    limits = data.get("rate_limits")
    if isinstance(limits, dict) and limits:
        _limits.update(rate_limits=limits, at=now, agent_id=agent_id)


def for_agent(agent_id: str) -> dict | None:
    return per_agent.get(agent_id)


def clear_agent(agent_id: str) -> None:
    per_agent.pop(agent_id, None)


def usage() -> dict:
    """Latest subscription utilization; windows past their reset are dropped."""
    now = time.time()
    windows = {}
    for key, w in (_limits["rate_limits"] or {}).items():
        if isinstance(w, dict) and w.get("used_percentage") is not None:
            if w.get("resets_at") and w["resets_at"] < now:
                continue
            windows[key] = w
    return {
        "enabled": ENABLED,
        "windows": windows,
        "updated_at": _limits["at"],
        "source_agent_id": _limits["agent_id"],
        "session_cost_usd": round(sum(a.get("cost_usd") or 0 for a in per_agent.values()), 4),
    }
