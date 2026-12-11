"""Configuration assistant: the chat panel next to a project's board.

Each message runs the selected CLI in the project folder with only the agents MCP server
(app/mcp_server.py) and read-only file tools, so it can read the project and create, change
and run nodes and triggers through the validated API, but not edit files or run commands.
One conversation per user, project and provider; it continues until reset.
"""

import asyncio
import json
import re
import shlex
import sys
from pathlib import Path

from . import providers, store
from .auth import mcp_token
from .config import API_PORT, ROOT
from .headless import headless

MCP_CONFIG = ROOT / "backend" / ".runtime" / "mcp.json"
ALLOWED_TOOLS = "mcp__agents Read Glob Grep"

SYSTEM = """You are the configuration assistant of the "agents" console, shown in a panel next to the board of
the project "{name}" (id {id}, folder {folder}). The user builds automations here: nodes (Claude agents, GitHub Copilot agents,
OpenRouter agents for text/image/video, shell jobs and services) and triggers (after a node finishes, on a
schedule, when files change, when an inbox item arrives) that prompt or start other nodes. A "To inbox" node
(create_to_inbox) puts a node's documents into the inbox for a person to review, as an item type with its own actions.

Use the agents MCP tools to look at and change this project; you may read files in the project folder to
understand it. You cannot edit files or run commands yourself: nodes do the work.
- Look before you change: get_project first. Refer to nodes by name.
- Prefer small, clear setups. A node's prompt.md says what it does; a trigger only needs its own prompt to
  build one from the event (e.g. "{{last_line}}" of the file the source wrote).
- Shell services have command (startup), shutdown_command (graceful shutdown in the working folder) and
  autostart (server startup and project Resume). Shell jobs also support shutdown_command and autostart.
  Configure shutdown_command on the shell node with create_node or update_node. Use stop_node to stop a
  service: it runs that command, then terminates remaining managed processes. Avoid separate shutdown jobs.
  The project's shutdown_timeout is 10 seconds by default; change it with update_project when needed.
  Shell open_url is an optional HTTP(S) link shown on the node. The browser opens it after the user
  clicks Start or Restart; automatic and MCP starts do not open tabs. Use this field for a service URL.
- After adding, connecting or removing nodes and triggers, call auto_layout once at the end so the board
  stays tidy (not after every single change).
- Ask before deleting anything, and before running nodes that cost money or take long (OpenRouter image and
  video generation, long agent runs), unless the user asked for exactly that.
- Answer briefly, in the user's language. After changes, say in one or two lines what you set up."""


def write_mcp_config() -> Path:
    """The MCP server definition handed to claude with --mcp-config (written at startup)."""
    mcp_token()  # make sure the token file exists before the server needs it
    cfg = {"mcpServers": {"agents": {
        "type": "stdio",
        "command": sys.executable,
        "args": ["-m", "app.mcp_server"],
        "env": {"PYTHONPATH": str(ROOT / "backend"), "AGENTS_API_URL": f"http://127.0.0.1:{API_PORT}"},
    }}}
    MCP_CONFIG.parent.mkdir(parents=True, exist_ok=True)
    MCP_CONFIG.write_text(json.dumps(cfg, indent=2))
    return MCP_CONFIG


def runner_id(user_id: str, project_id: str, provider: str | None = None) -> str:
    provider = provider or providers.settings()["assistant_provider"]
    base = "assistant-" + re.sub(r"[^A-Za-z0-9_-]", "", f"{user_id}-{project_id}")[:80]
    return base + ("-github" if provider == "github" else "")


def agent_for(user_id: str, project: dict, provider: str | None = None) -> dict:
    """A pseudo agent for the headless runner."""
    provider = provider or providers.settings()["assistant_provider"]
    rid = runner_id(user_id, project["id"], provider)
    state = store.session_state(project, rid)
    system = SYSTEM.format(name=project["name"], id=project["id"], folder=project["folder"])
    command = shlex.join(["claude", "--mcp-config", str(MCP_CONFIG), "--strict-mcp-config", "--append-system-prompt", system])
    if provider == "github":
        command = shlex.join([
            "copilot", "--additional-mcp-config", "@" + str(MCP_CONFIG), "--disable-builtin-mcps",
            "--no-custom-instructions", "--deny-tool", "shell", "--deny-tool", "write",
            "--available-tools", "view", "glob", "grep", "agents",
        ])
    return {
        "id": rid, "name": "assistant", "assistant": True, "project_id": project["id"],
        "mode": "github" if provider == "github" else "headless",
        "home_dir": project["folder"], "workdir": ".", "command": command, "model": None,
        "system": system if provider == "github" else "",
        "permission_mode": "dontAsk", "allowed_tools": "agents" if provider == "github" else ALLOWED_TOOLS, "keep_conversation": True,
        "claude_session": state.get("claude_session"),
        "copilot_session": state.get("copilot_session"),
    }


def runner(user_id: str, project_id: str, provider: str | None = None):
    provider = provider or providers.settings()["assistant_provider"]
    return headless.get(runner_id(user_id, project_id, provider), "github" if provider == "github" else "headless")


_locks: dict[str, asyncio.Lock] = {}


async def send(user_id: str, project_id: str, text: str, shown: str | None = None, provider: str | None = None) -> str:
    """One message; messages sent while a run is going wait for it (one conversation)."""
    provider = provider or providers.settings()["assistant_provider"]
    lock = _locks.setdefault(runner_id(user_id, project_id, provider), asyncio.Lock())
    async with lock:
        project = store.get_project(project_id)
        if not project:
            return "failed: project not found"
        return await runner(user_id, project_id, provider).run(agent_for(user_id, project, provider), text, "kick start" if shown else "you", shown=shown)


def reset(user_id: str, project_id: str) -> None:
    rid = runner_id(user_id, project_id)
    store.set_session(rid, None, "claude_session", project_id=project_id)
    store.set_session(rid, None, "copilot_session", project_id=project_id)
    runner(user_id, project_id).clear()
