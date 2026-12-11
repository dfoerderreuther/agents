"""MCP server for the agents console: read, create, change and run a project's configuration.

Runs over stdio and calls the console's own HTTP API (so every change is validated and
written to .agentsproject exactly like changes made in the browser). It authenticates
with the token in backend/.runtime/mcp-token, which the backend creates (mode 600).

The chat panel next to the board starts it for its claude runs. To use it from your own
Claude Code on the same machine:

    claude mcp add agents -- <backend>/.venv/bin/python -m app.mcp_server   (cwd: backend/)

Nodes and triggers can be referred to by id, name or folder name (slug).
"""

import os
import sys
from pathlib import Path
from typing import Any, Literal

import httpx
from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError

BACKEND = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND))
from app.config import API_PORT  # noqa: E402

API = os.environ.get("AGENTS_API_URL") or f"http://127.0.0.1:{API_PORT}"
TOKEN_FILE = Path(os.environ.get("AGENTS_MCP_TOKEN_FILE") or BACKEND / ".runtime" / "mcp-token")

server = MCPServer(
    "agents",
    instructions=(
        "Configuration of the agents console. A project has nodes (Claude agents, GitHub Copilot agents, OpenRouter agents, "
        "shell jobs and services) and triggers (after a node finishes, on a schedule, when files change, "
        "when an inbox item arrives) that prompt or start target nodes. Start with list_projects and "
        "get_project. Refer to nodes and triggers by name or id. Shell nodes support shutdown_command "
        "and autostart; stop_node runs the shutdown command before terminating remaining processes."
    ),
)


# --- http ------------------------------------------------------------------------------
def _token() -> str:
    try:
        return TOKEN_FILE.read_text().strip()
    except OSError:
        raise ToolError(f"No MCP token at {TOKEN_FILE}: is the agents backend running?")


async def _call(method: str, path: str, body: dict | None = None, params: dict | None = None, timeout: float = 60.0) -> Any:
    async with httpx.AsyncClient(base_url=API, timeout=timeout) as c:
        try:
            r = await c.request(method, path, json=body, params=params, headers={"x-agents-mcp-token": _token()})
        except httpx.HTTPError as e:
            raise ToolError(f"The agents backend is not reachable at {API}: {e}")
    if r.status_code >= 400:
        try:
            detail = r.json().get("detail")
        except ValueError:
            detail = r.text[:300]
        if isinstance(detail, list):  # pydantic validation errors
            detail = "; ".join(f"{'.'.join(str(x) for x in d.get('loc', [])[1:])}: {d.get('msg')}" for d in detail)
        raise ToolError(f"{r.status_code}: {detail}")
    return r.json() if r.content else None


# --- lookups ---------------------------------------------------------------------------
async def _projects() -> list[dict]:
    return await _call("GET", "/api/projects")


async def _project(ref: str) -> dict:
    ps = await _projects()
    p = next((p for p in ps if p["id"] == ref), None) or next((p for p in ps if p["name"].lower() == ref.lower()), None)
    if not p:
        raise ToolError(f"No project {ref!r}. Projects: {', '.join(p['name'] for p in ps) or 'none'}")
    return p


def _match(items: list[dict], ref: str, what: str) -> dict:
    r = ref.lower()
    hits = [i for i in items if i["id"] == ref] or [i for i in items if i["name"].lower() == r or i.get("slug") == r]
    if not hits:
        raise ToolError(f"No {what} {ref!r}")
    if len(hits) > 1:
        raise ToolError(f"{ref!r} matches {len(hits)} {what}s in different projects; pass the project or the id")
    return hits[0]


async def _node(ref: str, project: str | None = None) -> dict:
    nodes = await _call("GET", "/api/agents")
    if project:
        pid = (await _project(project))["id"]
        nodes = [n for n in nodes if n["project_id"] == pid]
    return _match(nodes, ref, "node")


async def _trigger(ref: str, project: str | None = None) -> dict:
    ts = await _call("GET", "/api/triggers")
    if project:
        pid = (await _project(project))["id"]
        ts = [t for t in ts if t["project_id"] == pid]
    return _match(ts, ref, "trigger")


def _type_of(n: dict) -> str:
    if n["kind"] == "shell":
        return f"shell {n.get('run') or 'service'}"
    return {"headless": "claude headless", "openrouter": "openrouter", "terminal": "claude",
            "github_terminal": "github", "github": "github headless"}.get(n["mode"], n["mode"])


def _node_out(n: dict, project_folder: str | None = None) -> dict:
    out = {
        "id": n["id"], "name": n["name"], "slug": n["slug"], "type": _type_of(n), "workdir": n["workdir"],
        "status": n["runtime"]["status"], "prompt": n.get("prompt") or "",
        "last_run": n.get("last_run"), "board": {"x": n.get("board_x"), "y": n.get("board_y")},
    }
    if n["mode"] == "openrouter":
        out |= {k: n.get(k) for k in ("model", "output", "system", "output_folder", "aspect_ratio", "resolution", "duration", "api_key")}
    elif n["kind"] == "shell":
        out |= {"command": n.get("command"), "shutdown_command": n.get("shutdown_command") or "",
                "open_url": n.get("open_url") or ""}
    else:
        out |= {"model": n.get("model"), "command": n.get("command"), "system": n.get("system") or "", "greet": n.get("greet", False),
                "show_tab": n.get("show_tab", False)}
        if n["mode"] in ("headless", "github", "github_terminal"):
            out |= {"permission_mode": n.get("permission_mode"), "allowed_tools": n.get("allowed_tools")}
    if n["mode"] in ("terminal", "github_terminal", "shell"):
        out["autostart"] = n.get("autostart", False)
    return out


def _trigger_out(t: dict, names: dict[str, str]) -> dict:
    out = {"id": t["id"], "name": t["name"], "when": t["when"], "enabled": t["enabled"],
           "targets": [names.get(i, i) for i in t.get("target_ids") or []], "prompt": t.get("prompt") or ""}
    if t["when"] == "after":
        out["source"] = names.get(t.get("source_id") or "", None)
    if t["when"] in ("after", "watch", "inbox"):
        out["pattern"] = t.get("pattern") or ""
    if t["when"] == "schedule":
        out |= {"cron": t.get("cron"), "next_run": t.get("next_run")}
    if t.get("to_inbox"):
        out |= {"to_inbox": t["to_inbox"], "targets": []}
    if t.get("last_fired"):
        out["last_fired"] = t["last_fired"]
    return out


async def _free_spot(project_id: str) -> tuple[float, float]:
    """Right of the right-most node on the board."""
    nodes = [n for n in await _call("GET", "/api/agents") if n["project_id"] == project_id and n.get("board_x") is not None and not n.get("group_id")]
    ts = [t for t in await _call("GET", "/api/triggers") if t["project_id"] == project_id and t.get("board_x") is not None]
    xs = [n["board_x"] for n in nodes] + [t["board_x"] for t in ts]
    ys = [n["board_y"] for n in nodes] + [t["board_y"] for t in ts]
    return ((max(xs) + 300) if xs else 80.0, (min(ys) if ys else 80.0))


# --- read ------------------------------------------------------------------------------
@server.tool()
async def list_projects() -> list[dict]:
    """All projects: id, name, folder, paused, open inbox items."""
    return [{"id": p["id"], "name": p["name"], "folder": p["folder"], "paused": p["paused"],
             "inbox_items": p.get("inbox_count", 0), "description": p.get("description"), "error": p.get("error")}
            for p in await _projects()]


@server.tool()
async def get_project(project: str) -> dict:
    """A project with all its nodes (type, prompt, model, status, last run) and triggers
    (when, source, targets, pattern, cron, prompt). Includes shell startup/shutdown commands,
    autostart and the project's shutdown_timeout. project: name or id."""
    p = await _project(project)
    nodes = [n for n in await _call("GET", "/api/agents") if n["project_id"] == p["id"]]
    ts = [t for t in await _call("GET", "/api/triggers") if t["project_id"] == p["id"]]
    names = {n["id"]: n["name"] for n in nodes}
    return {
        "project": {k: p.get(k) for k in ("id", "name", "folder", "description", "paused", "inbox", "shutdown_timeout", "error")},
        "nodes": [_node_out(n) for n in nodes],
        "triggers": [_trigger_out(t, names) for t in ts],
    }


@server.tool()
async def get_history(project: str, node: str | None = None, limit: int = 30) -> list[dict]:
    """Recent runs, newest first: time, what started it, run time (s), end event. Optionally of one node."""
    p = await _project(project)
    if node:
        n = await _node(node, p["id"])
        return (await _call("GET", f"/api/nodes/{n['id']}/history", params={"limit": limit}))["entries"]
    nodes = await _call("GET", "/api/agents") + await _call("GET", "/api/triggers")
    names = {n["id"]: n["name"] for n in nodes}
    rows = (await _call("GET", f"/api/projects/{p['id']}/history", params={"limit": limit}))["entries"]
    return [r | {"node": names.get(r.pop("node_id"), "?")} for r in rows]


@server.tool()
async def get_transcript(node: str, limit: int = 30) -> list[dict]:
    """The last entries of a headless Claude, GitHub Copilot or OpenRouter transcript (prompts, replies,
    tool calls, files written, results)."""
    n = await _node(node)
    t = await _call("GET", f"/api/agents/{n['id']}/transcript")
    return [{k: v for k, v in e.items() if k != "seq"} for e in t["entries"][-limit:]]


@server.tool()
async def list_openrouter_models(output: Literal["text", "image", "video"] = "text", search: str | None = None, limit: int = 25) -> list[dict]:
    """OpenRouter models that produce this output, with price and options (aspect ratios, resolutions,
    durations). Use search to filter by name or id, e.g. "flux" or "gpt-5"."""
    ms = (await _call("GET", "/api/openrouter/models", params={"output": output}))["models"]
    if search:
        s = search.lower()
        ms = [m for m in ms if s in m["id"].lower() or s in m["name"].lower()]
    return [{k: m[k] for k in ("id", "name", "price", "inputs", "options")} for m in ms[:limit]]


@server.tool()
async def preview_trigger_prompt(project: str, prompt: str, when: Literal["after", "schedule", "watch", "inbox"] = "after",
                                 source: str | None = None, pattern: str = "") -> dict:
    """What a trigger prompt would look like now, with the newest file matching the pattern
    (placeholders like {last_line}, {content}, {file} filled in)."""
    p = await _project(project)
    sid = (await _node(source, p["id"]))["id"] if source else None
    return await _call("POST", "/api/triggers/preview", {"project_id": p["id"], "when": when, "source_id": sid, "pattern": pattern, "prompt": prompt})


# --- change ----------------------------------------------------------------------------
NodeType = Literal["claude", "claude_headless", "github", "github_headless", "openrouter", "shell_job", "shell_service"]


def _mode_fields(type_: NodeType) -> dict:
    return {
        "claude": {"mode": "terminal", "run": None},
        "claude_headless": {"mode": "headless", "run": None},
        "github": {"mode": "github_terminal", "run": None, "command": "copilot"},
        "github_headless": {"mode": "github", "run": None, "command": "copilot"},
        "openrouter": {"mode": "openrouter", "run": None, "command": ""},
        "shell_job": {"mode": "shell", "run": "job"},
        "shell_service": {"mode": "shell", "run": "service"},
    }[type_]


def _clean(d: dict) -> dict:
    return {k: v for k, v in d.items() if v is not None}


@server.tool()
async def update_project(project: str, shutdown_timeout: int) -> dict:
    """Set the project's shell shutdown command timeout in seconds (1..1440, default 10).
    Applies on project Pause, manual Stop/Restart and server shutdown."""
    p = await _project(project)
    return await _call("PATCH", f"/api/projects/{p['id']}", {"shutdown_timeout": shutdown_timeout})


@server.tool()
async def create_node(
    project: str,
    name: str,
    type: NodeType,
    prompt: str | None = None,
    system: str | None = None,
    model: str | None = None,
    command: str | None = None,
    shutdown_command: str | None = None,
    open_url: str | None = None,
    autostart: bool | None = None,
    output: Literal["text", "image", "video"] | None = None,
    output_folder: str | None = None,
    aspect_ratio: str | None = None,
    resolution: str | None = None,
    duration: int | None = None,
    permission_mode: Literal["acceptEdits", "auto", "dontAsk", "plan", "bypassPermissions"] | None = None,
    allowed_tools: str | None = None,
    greet: bool | None = None,
    show_tab: bool | None = None,
    workdir: str | None = None,
    color: str | None = None,
    x: float | None = None,
    y: float | None = None,
) -> dict:
    """Create a node.
    type: claude (live terminal session), claude_headless (claude -p per prompt), github (GitHub Copilot
    in a live terminal), github_headless (Copilot per prompt with a transcript and optional conversation reuse), openrouter (one
    OpenRouter generation per prompt: needs model and output; system = system prompt, prompt = user
    prompt), shell_job (runs command once per trigger), shell_service (keeps running, e.g. a server).
    prompt: the node's prompt.md (what it does when run). system: for CLI agents the intro (system.md),
    added as instructions: who the agent is, what it asks the user for and in which format, what
    the result is and where it goes (e.g. a file in ./inbox/open). greet: a terminal agent opens the
    conversation itself when its session starts (with an intro: greets and asks; without: prompt.md is the
    first message). show_tab: an agent people talk to (e.g. a change-request interviewer) gets its own
    project tab next to Inbox. model: Claude alias (opus, sonnet, haiku) or
    a Copilot model id (empty uses its configured default), or an OpenRouter model id (see list_openrouter_models).
    GitHub permissions: acceptEdits allows file writes, auto uses assisted approval, dontAsk allows only
    read-only and listed tools, plan uses plan mode, bypassPermissions allows all. allowed_tools: one
    native Copilot rule per line (e.g. shell(npm test)); Claude uses space-separated rules.
    command: shell command / CLI command line.
    shutdown_command: shells only; runs in the working folder on Pause, Stop/Restart and server
    shutdown, before remaining managed processes are terminated. Use this for graceful server
    shutdown. Empty disables it. The project shutdown_timeout limits it (default 10 seconds).
    autostart: terminal agents and shell jobs/services start on server startup and project Resume.
    open_url: shells only; optional HTTP(S) URL linked on the node and opened in a new browser tab
    after the user clicks Start or Restart. Automatic and MCP starts do not open it. "" disables it.
    workdir: subfolder of the project folder (created if missing); default the project folder.
    x, y: board position; default right of the existing nodes."""
    p = await _project(project)
    if x is None or y is None:
        x, y = await _free_spot(p["id"])
    body = _clean({
        "project_id": p["id"], "name": name, "prompt": prompt, "system": system, "model": model, "command": command,
        "shutdown_command": shutdown_command, "autostart": autostart, "open_url": open_url,
        "output": output, "output_folder": output_folder, "aspect_ratio": aspect_ratio, "resolution": resolution,
        "duration": duration, "permission_mode": permission_mode, "allowed_tools": allowed_tools, "color": color,
        "greet": greet, "show_tab": show_tab, "board_x": x, "board_y": y,
    }) | _mode_fields(type)
    if command is not None:
        body["command"] = command
    if type.startswith("shell") and command is None:
        body["command"] = ""
    if workdir and workdir.strip("./"):
        body["home_dir"] = str(Path(p["folder"]) / workdir.strip("/"))
        body["create_home"] = True
    return _node_out(await _call("POST", "/api/agents", body))


@server.tool()
async def update_node(
    node: str,
    project: str | None = None,
    name: str | None = None,
    prompt: str | None = None,
    system: str | None = None,
    model: str | None = None,
    command: str | None = None,
    shutdown_command: str | None = None,
    open_url: str | None = None,
    autostart: bool | None = None,
    output: Literal["text", "image", "video"] | None = None,
    output_folder: str | None = None,
    aspect_ratio: str | None = None,
    resolution: str | None = None,
    duration: int | None = None,
    permission_mode: Literal["acceptEdits", "auto", "dontAsk", "plan", "bypassPermissions"] | None = None,
    allowed_tools: str | None = None,
    greet: bool | None = None,
    show_tab: bool | None = None,
    color: str | None = None,
    x: float | None = None,
    y: float | None = None,
) -> dict:
    """Change a node. Only the given fields change; "" clears a text field (e.g. prompt="").
    shutdown_command: shells only; the graceful shutdown command for Pause, Stop/Restart and server
    shutdown, run in the working folder before remaining processes are terminated. "" disables it.
    autostart: start terminal agents or shell jobs/services on server startup and project Resume.
    open_url: shells only; optional HTTP(S) URL linked on the node, opened in a new tab after a
    browser Start/Restart click. Automatic and MCP starts do not open it. "" disables it."""
    n = await _node(node, project)
    body = _clean({
        "name": name, "prompt": prompt, "system": system, "model": model, "command": command, "output": output,
        "shutdown_command": shutdown_command, "autostart": autostart, "open_url": open_url,
        "output_folder": output_folder, "aspect_ratio": aspect_ratio, "resolution": resolution, "duration": duration,
        "permission_mode": permission_mode, "allowed_tools": allowed_tools, "greet": greet, "show_tab": show_tab, "color": color,
        "board_x": x, "board_y": y,
    })
    if not body:
        raise ToolError("Nothing to change")
    return _node_out(await _call("PATCH", f"/api/agents/{n['id']}", body))


@server.tool()
async def delete_node(node: str, project: str | None = None) -> str:
    """Delete a node: its session is stopped and its folder in .agentsproject is removed (other files
    stay). Triggers pointing at it lose it as source/target. Ask the user before deleting."""
    n = await _node(node, project)
    await _call("DELETE", f"/api/agents/{n['id']}")
    return f"Deleted {n['name']}"


@server.tool()
async def create_trigger(
    project: str,
    when: Literal["after", "schedule", "watch", "inbox"],
    targets: list[str],
    source: str | None = None,
    pattern: str = "",
    cron: str = "",
    prompt: str = "",
    name: str | None = None,
    enabled: bool = True,
    x: float | None = None,
    y: float | None = None,
) -> dict:
    """Create a trigger that prompts (agents) or starts (shell nodes) its targets.
    when: after (source node finishes; with a pattern one prompt per changed file matching it),
    schedule (cron, e.g. "0 8 * * 1-5"), watch (files matching pattern change), inbox (new inbox item).
    prompt: optional; empty = each target runs its own prompt.md. With placeholders it builds the
    prompt from the event: {file}, {filename}, {last_line} and {content} of the file, {files},
    {source}, {project}. For OpenRouter targets it is the user prompt next to their system prompt."""
    p = await _project(project)
    nodes = [n for n in await _call("GET", "/api/agents") if n["project_id"] == p["id"]]
    target_ids = [_match(nodes, t, "node")["id"] for t in targets]
    source_id = _match(nodes, source, "node")["id"] if source else None
    if x is None or y is None:
        pos = [(n["board_x"], n["board_y"]) for n in nodes if n["id"] in [source_id, *target_ids] and n.get("board_x") is not None]
        if len(pos) >= 2:
            x, y = sum(p_[0] for p_ in pos) / len(pos), sum(p_[1] for p_ in pos) / len(pos) + 10
        else:
            x, y = await _free_spot(p["id"])
    body = _clean({"project_id": p["id"], "when": when, "target_ids": target_ids, "source_id": source_id, "pattern": pattern,
                   "cron": cron, "prompt": prompt, "name": name, "enabled": enabled, "board_x": x, "board_y": y})
    t = await _call("POST", "/api/triggers", body)
    return _trigger_out(t, {n["id"]: n["name"] for n in nodes})


@server.tool()
async def create_to_inbox(
    project: str,
    source: str,
    item_type: str,
    actions: list[dict] | None = None,
    pattern: str = "*.md",
    name: str | None = None,
    x: float | None = None,
    y: float | None = None,
) -> dict:
    """Create a "To inbox" node: after the source node finishes, each file it created or changed that
    matches pattern becomes an inbox item of item_type, for a person to review. It is an end node (no
    targets). actions: what the reviewer can do with an item, e.g.
    [{"name": "Approve", "folder": "inbox/approved"}, {"name": "Move to backlog", "folder": "backlog"}];
    each moves the file to its folder (a watch trigger on that folder can start follow-up work).
    Prefer this over telling an agent to write into the inbox folder itself."""
    p = await _project(project)
    nodes = [n for n in await _call("GET", "/api/agents") if n["project_id"] == p["id"]]
    src = _match(nodes, source, "node")
    if x is None or y is None:
        if src.get("board_x") is not None:
            x, y = src["board_x"] + 300, src["board_y"] + 20
        else:
            x, y = await _free_spot(p["id"])
    acts = [{"name": str(a.get("name", "")), "folder": str(a.get("folder", ""))} for a in (actions or [])] or [
        {"name": "Approve", "folder": "inbox/approved"}, {"name": "Reject", "folder": "inbox/rejected"}]
    body = _clean({"project_id": p["id"], "when": "after", "source_id": src["id"], "target_ids": [], "pattern": pattern,
                   "name": name, "to_inbox": {"type": item_type, "actions": acts}, "board_x": x, "board_y": y})
    t = await _call("POST", "/api/triggers", body)
    return _trigger_out(t, {n["id"]: n["name"] for n in nodes})


@server.tool()
async def update_trigger(
    trigger: str,
    project: str | None = None,
    when: Literal["after", "schedule", "watch", "inbox"] | None = None,
    targets: list[str] | None = None,
    source: str | None = None,
    pattern: str | None = None,
    cron: str | None = None,
    prompt: str | None = None,
    name: str | None = None,
    enabled: bool | None = None,
) -> dict:
    """Change a trigger. Only the given fields change; prompt="" removes its own prompt."""
    t = await _trigger(trigger, project)
    nodes = [n for n in await _call("GET", "/api/agents") if n["project_id"] == t["project_id"]]
    body = _clean({"when": when, "pattern": pattern, "cron": cron, "prompt": prompt, "name": name, "enabled": enabled})
    if targets is not None:
        body["target_ids"] = [_match(nodes, x, "node")["id"] for x in targets]
    if source is not None:
        body["source_id"] = _match(nodes, source, "node")["id"]
    if not body:
        raise ToolError("Nothing to change")
    out = await _call("PATCH", f"/api/triggers/{t['id']}", body)
    return _trigger_out(out, {n["id"]: n["name"] for n in nodes})


@server.tool()
async def delete_trigger(trigger: str, project: str | None = None) -> str:
    """Delete a trigger. Ask the user before deleting."""
    t = await _trigger(trigger, project)
    await _call("DELETE", f"/api/triggers/{t['id']}")
    return f"Deleted {t['name']}"


# --- run -------------------------------------------------------------------------------
@server.tool()
async def run_node(node: str, project: str | None = None, prompt: str | None = None) -> str:
    """Run a node now: agents get the prompt (default: their prompt.md), shell jobs run, services start.
    OpenRouter runs cost money. Check the outcome with get_history or get_transcript."""
    n = await _node(node, project)
    if n["kind"] == "shell":
        await _call("POST", f"/api/agents/{n['id']}/start")
        return f"Started {n['name']}"
    await _call("POST", f"/api/agents/{n['id']}/prompt", {"text": prompt} if prompt else {})
    return f"Queued a run of {n['name']}"


@server.tool()
async def fire_trigger(trigger: str, project: str | None = None) -> str:
    """Fire a trigger now, as if its event happened (with the newest file matching its pattern)."""
    t = await _trigger(trigger, project)
    await _call("POST", f"/api/triggers/{t['id']}/fire")
    return f"Fired {t['name']}"


@server.tool()
async def auto_layout(project: str) -> str:
    """Arrange the project's board neatly: nodes outside groups go left to right along the triggers and are
    kept clear of groups; groups (position, size, members) are left as they are. Call it once after adding,
    connecting or removing nodes and triggers."""
    p = await _project(project)
    r = await _call("POST", f"/api/projects/{p['id']}/layout", {})
    return f"Arranged {r['nodes']} nodes outside groups"


@server.tool()
async def stop_node(node: str, project: str | None = None) -> str:
    """Stop a node's session (terminal agents, shells) or cancel its current run (headless, OpenRouter).
    For a running shell, executes its shutdown_command in its working folder, waits up to the
    project's shutdown_timeout, then terminates remaining managed processes. Use this to stop
    a service; configure its shutdown_command with update_node, not a separate shutdown job."""
    n = await _node(node, project)
    if n["mode"] in ("headless", "openrouter", "github"):
        await _call("POST", f"/api/agents/{n['id']}/cancel")
        return f"Cancelled the run of {n['name']}"
    timeout = 60.0
    if n["kind"] == "shell":
        p = await _project(n["project_id"])
        timeout = max(timeout, (p.get("shutdown_timeout") or 10) + 10)
    await _call("POST", f"/api/agents/{n['id']}/stop", timeout=timeout)
    return f"Stopped {n['name']}"


if __name__ == "__main__":
    server.run("stdio")
