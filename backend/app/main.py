import asyncio
import hashlib
import json
import logging
import os
import re
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

import hmac

from fastapi import Depends, FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from pydantic import BaseModel, Field, HttpUrl, field_validator

from . import apikeys, assistant, db, files, git, health, history, inbox, kickstart, notify, providers, store, telemetry, triggers
from .auth import require_user, ws_user
from .config import FS_ROOT
from .headless import PERMISSION_MODES, build_argv, headless

RUNNER_MODES = ("headless", "openrouter", "github")
from .scheduler import last_runs, next_run, run_prompt, scheduler, sync_schedules, validate_cron
from .scheduler import cancel_project as cancel_project_runs
from . import scheduler as node_scheduler
from .sessions import manager

logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
log = logging.getLogger("agents")

HEX_COLOR = re.compile(r"^#[0-9a-fA-F]{6}$")
_background: set[asyncio.Task] = set()
_project_locks: dict[str, asyncio.Lock] = {}


def _start_automatic(project_id: str | None = None) -> None:
    for node in store.list_agents():
        if project_id is not None and node["project_id"] != project_id:
            continue
        if (node["autostart"] and node["mode"] not in RUNNER_MODES and not providers.disabled_reason(node)
                and not store.project_paused(node) and Path(node["home_dir"]).is_dir()):
            history.expect(node["id"], "autostart")
            try:
                manager.start(node)
            except (OSError, store.StoreError):
                log.exception("cannot automatically start %s", node["name"])


async def _pause_project(project_id: str) -> None:
    await headless.cancel_project(project_id)
    await cancel_project_runs(project_id)
    nodes = store.list_agents()
    # Close agents before stopping the services they may be using.
    for shell in (False, True):
        ids = [n["id"] for n in nodes if n["project_id"] == project_id and (n["mode"] == "shell") == shell]
        if shell:
            ids += [sid for sid in manager.sessions if sid.startswith(_project_shell_prefix(project_id))]
        await asyncio.gather(*(manager.stop(nid) for nid in ids))


async def _poll_store() -> None:
    """Pick up configuration edited outside the app (editor, git pull, ...)."""
    while True:
        await asyncio.sleep(2.0)
        try:
            store.poll()
        except Exception:
            log.exception("store poll")


@asynccontextmanager
async def lifespan(_: FastAPI):
    db.init()
    store.init()
    store.on_change(sync_schedules)
    telemetry.write_settings()
    assistant.write_mcp_config()
    scheduler.start()
    node_scheduler._stopping = False
    sync_schedules()
    _start_automatic()
    tasks = [asyncio.create_task(c) for c in (triggers.watch_monitor(), notify.monitor(), inbox.monitor(), health.monitor(), _poll_store())]
    yield
    for t in tasks:
        t.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)
    node_scheduler._stopping = True
    scheduler.shutdown(wait=False)
    await headless.cancel_all()
    await node_scheduler.stop_runs()
    await manager.stop_all()


app = FastAPI(title="Agents", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
app.include_router(files.router)
app.include_router(git.router)
app.include_router(inbox.router)


@app.exception_handler(store.StoreError)
async def _store_error(_: Request, exc: store.StoreError):
    from fastapi.responses import JSONResponse
    return JSONResponse({"detail": str(exc)}, status_code=400)


# --- helpers -----------------------------------------------------------------
def inside_root(path: str) -> Path:
    p = Path(path).expanduser().resolve()
    if p != FS_ROOT and FS_ROOT not in p.parents:
        raise HTTPException(400, f"Path must be inside {FS_ROOT}")
    return p


def _next_scheduled(node_id: str) -> float | None:
    times = [next_run(t["id"]) for t in store.list_triggers() if t["when"] == "schedule" and node_id in t["target_ids"]]
    times = [t for t in times if t]
    return min(times) if times else None


def serialize(node: dict) -> dict:
    return node | {
        "runtime": headless.runtime(node["id"]) if node["mode"] in RUNNER_MODES else manager.runtime(node["id"]),
        "next_run": _next_scheduled(node["id"]),
        "last_run": last_runs.get(node["id"]),
        "telemetry": telemetry.for_agent(node["id"]),
        "health": health.for_node(node["id"]),
    }


def get_or_404(node_id: str) -> dict:
    node = store.get_agent(node_id)
    if not node:
        raise HTTPException(404, "Node not found")
    return node


def _color(v):
    if v is not None and not HEX_COLOR.match(v):
        raise ValueError("color must be #rrggbb")
    return v


# --- models ------------------------------------------------------------------
NAME = Field(min_length=1, max_length=60)
MODEL = Field(default=None, max_length=100, pattern=r"^[A-Za-z0-9._:/\[\]-]*$")  # claude aliases, OpenRouter ids
PROMPT = Field(default=None, max_length=50000)


class NodeBase(BaseModel):
    @field_validator("color", check_fields=False)
    @classmethod
    def _c(cls, v):
        return _color(v)

    @field_validator("command", check_fields=False)
    @classmethod
    def _command(cls, v):
        # Empty is allowed: a shell service without a startup command is just a shell.
        if v is not None and "\n" in v:
            raise ValueError("command must be a single line")
        return v.strip() if v is not None else v

    @field_validator("open_url", check_fields=False)
    @classmethod
    def _open_url(cls, v):
        if v is None:
            return None
        return str(HttpUrl(v.strip())) if v.strip() else ""

    @field_validator("name", check_fields=False)
    @classmethod
    def _name(cls, v):
        if v is not None and not store.slugify(v).strip("-"):
            raise ValueError("name needs at least one letter or digit")
        return v.strip() if v is not None else v


class AgentCreate(NodeBase):
    name: str = NAME
    color: str = "#7c9cff"
    project_id: str
    home_dir: str | None = None  # the project folder (default) or a folder inside it
    create_home: bool = False
    command: str = "claude"
    shutdown_command: str = Field(default="", max_length=10000)
    open_url: str = Field(default="", max_length=2048)
    autostart: bool = False
    mode: Literal["terminal", "headless", "shell", "openrouter", "github", "github_terminal"] = "terminal"
    output: Literal["text", "image", "video"] = "text"  # openrouter nodes
    system: str | None = PROMPT  # system.md
    output_folder: str = Field(default="output", max_length=200)
    api_key: str | None = Field(default=None, max_length=60)
    aspect_ratio: str | None = Field(default=None, max_length=20)
    resolution: str | None = Field(default=None, max_length=20)
    duration: int | None = Field(default=None, ge=1, le=600)
    run: Literal["service", "job"] | None = "service"  # shell nodes; agents send none
    prompt: str | None = PROMPT
    permission_mode: Literal[PERMISSION_MODES] = "acceptEdits"
    allowed_tools: str | None = Field(default=None, max_length=2000)
    keep_conversation: bool = True
    notify_input: Literal["auto", "on", "off"] = "auto"
    greet: bool = False  # terminal Claude agent with an intro: it opens the conversation
    show_tab: bool = False  # Claude agent: own project tab next to Inbox
    model: str | None = MODEL
    board_x: float | None = None
    board_y: float | None = None


class AgentUpdate(NodeBase):
    name: str | None = Field(default=None, min_length=1, max_length=60)
    color: str | None = None
    home_dir: str | None = None
    create_home: bool = False
    command: str | None = None
    shutdown_command: str | None = Field(default=None, max_length=10000)
    open_url: str | None = Field(default=None, max_length=2048)
    autostart: bool | None = None
    collapsed: bool | None = None
    board_x: float | None = None
    board_y: float | None = None
    group_id: str | None = None
    mode: Literal["terminal", "headless", "shell", "openrouter", "github", "github_terminal"] | None = None
    output: Literal["text", "image", "video"] | None = None
    system: str | None = PROMPT
    greet: bool | None = None
    show_tab: bool | None = None
    output_folder: str | None = Field(default=None, max_length=200)
    api_key: str | None = Field(default=None, max_length=60)
    aspect_ratio: str | None = Field(default=None, max_length=20)
    resolution: str | None = Field(default=None, max_length=20)
    duration: int | None = Field(default=None, ge=1, le=600)
    run: Literal["service", "job"] | None = None
    prompt: str | None = PROMPT
    permission_mode: Literal[PERMISSION_MODES] | None = None
    allowed_tools: str | None = Field(default=None, max_length=2000)
    keep_conversation: bool | None = None
    notify_input: Literal["auto", "on", "off"] | None = None
    model: str | None = MODEL


class ToInbox(BaseModel):
    """A "To inbox" node: files the source's matching documents into the inbox as this item type."""
    type: str = Field(min_length=1, max_length=40)
    actions: list["InboxAction"] = Field(default_factory=list, max_length=12)


class TriggerCreate(NodeBase):
    project_id: str
    name: str | None = Field(default=None, max_length=60)
    color: str | None = None
    when: Literal["after", "schedule", "watch", "inbox"] = "after"
    source_id: str | None = None
    target_ids: list[str] = Field(default_factory=list, max_length=50)
    pattern: str = Field(default="", max_length=200)
    cron: str = Field(default="", max_length=100)
    prompt: str | None = PROMPT
    enabled: bool = True
    to_inbox: ToInbox | None = None
    board_x: float | None = None
    board_y: float | None = None


class TriggerUpdate(NodeBase):
    name: str | None = Field(default=None, min_length=1, max_length=60)
    color: str | None = None
    when: Literal["after", "schedule", "watch", "inbox"] | None = None
    source_id: str | None = None
    target_ids: list[str] | None = Field(default=None, max_length=50)
    pattern: str | None = Field(default=None, max_length=200)
    cron: str | None = Field(default=None, max_length=100)
    prompt: str | None = PROMPT
    enabled: bool | None = None
    to_inbox: ToInbox | None = None
    board_x: float | None = None
    board_y: float | None = None
    group_id: str | None = None


class InboxAction(BaseModel):
    name: str = Field(min_length=1, max_length=40)
    folder: str = Field(min_length=1, max_length=300)


ToInbox.model_rebuild()
TriggerCreate.model_rebuild()
TriggerUpdate.model_rebuild()


class InboxType(BaseModel):
    name: str = Field(min_length=1, max_length=40)  # also matched against `type:` in an item's front matter
    pattern: str = Field(default="", max_length=120)  # file name glob, e.g. CR-*.md
    actions: list[InboxAction] = Field(default_factory=list, max_length=12)


class InboxConfig(BaseModel):
    folder: str = Field(min_length=1, max_length=300)
    actions: list[InboxAction] = Field(default_factory=list, max_length=12)  # items without a type
    types: list[InboxType] = Field(default_factory=list, max_length=30)


class KickstartIn(BaseModel):
    type: str = Field(min_length=1, max_length=40)
    params: dict[str, str] = Field(default_factory=dict)


class ProjectCreate(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    color: str = "#d4ff5c"
    folder: str
    description: str | None = Field(default=None, max_length=5000)
    create_folder: bool = False
    kickstart: KickstartIn | None = None  # fill the folder (e.g. git clone), then the assistant sets it up

    @field_validator("color")
    @classmethod
    def _c(cls, v):
        return _color(v)


class ProjectUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=80)
    color: str | None = None
    description: str | None = Field(default=None, max_length=5000)
    paused: bool | None = None
    inbox: InboxConfig | None = None
    max_runtime: int | None = Field(default=None, ge=1, le=1440)  # minutes: health check warns after this
    shutdown_timeout: int | None = Field(default=None, ge=1, le=1440)

    @field_validator("color")
    @classmethod
    def _c(cls, v):
        return _color(v)


class GroupCreate(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    color: str
    project_id: str
    x: float
    y: float
    width: float = Field(default=560, ge=120, le=20000)
    height: float = Field(default=360, ge=80, le=20000)
    description: str | None = Field(default=None, max_length=2000)

    @field_validator("color")
    @classmethod
    def _c(cls, v):
        return _color(v)


class GroupUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=60)
    color: str | None = None
    x: float | None = None
    y: float | None = None
    width: float | None = Field(default=None, ge=120, le=20000)
    height: float | None = Field(default=None, ge=80, le=20000)
    collapsed: bool | None = None  # shown as one small card; links attach to it
    description: str | None = Field(default=None, max_length=2000)  # shown at the top of the group

    @field_validator("color")
    @classmethod
    def _c(cls, v):
        return _color(v)


class PromptIn(BaseModel):
    text: str | None = Field(default=None, max_length=50000)


class ReorderIn(BaseModel):
    ids: list[str]


class MkdirIn(BaseModel):
    path: str


def check_home(path: str) -> str:
    p = Path(path)
    if not p.is_dir():
        raise HTTPException(400, "Working folder does not exist")
    return str(p)


def resolve_home(path: str | None, project_id: str, create: bool) -> str:
    """The project folder or a folder inside it."""
    project = store.get_project(project_id)
    if not project:
        raise HTTPException(400, "Project not found")
    folder = Path(project["folder"]).resolve()
    p = inside_root(path) if path else folder
    if p != folder and folder not in p.parents:
        raise HTTPException(400, f"The working folder must be the project folder {folder} or a folder inside it")
    if store.DIR in p.relative_to(folder).parts:
        raise HTTPException(400, f"{store.DIR} holds the configuration, pick another folder")
    if not p.exists() and create:
        p.mkdir(parents=True)
    if not p.is_dir():
        raise HTTPException(400, "Working folder does not exist")
    return str(p)


def resolve_project_folder(path: str, create: bool) -> str:
    p = inside_root(path)
    if p == FS_ROOT:
        raise HTTPException(400, "Pick a folder below the root, not the root itself")
    for other in store.list_projects():
        if Path(other["folder"]).resolve() == p:
            raise HTTPException(409, f"Project '{other['name']}' already uses this folder")
    if not p.exists() and create:
        p.mkdir(parents=True)
    if not p.is_dir():
        raise HTTPException(400, "Project folder does not exist")
    return str(p)


def check_headless(node: dict) -> None:
    if node.get("mode") == "openrouter":
        if not (node.get("model") or "").strip():
            raise HTTPException(400, "Pick an OpenRouter model")
        if node.get("api_key") and not any(k["name"].lower() == node["api_key"].lower() for k in apikeys.public()):
            raise HTTPException(400, f'There is no API key named "{node["api_key"]}"')
        folder = (node.get("output_folder") or "").strip()
        if folder.startswith("/") or ".." in Path(folder).parts:
            raise HTTPException(400, "The output folder must be a folder inside the working folder")
    if node.get("mode") in ("headless", "github"):
        try:
            build_argv(node, None, None)
        except ValueError as e:
            raise HTTPException(400, str(e))
    if node.get("mode") == "github_terminal":
        from .copilot import build_argv as copilot_argv
        try:
            copilot_argv(node, None, None, terminal=True)
        except ValueError as e:
            raise HTTPException(400, str(e))


# --- api ---------------------------------------------------------------------
@app.get("/api/me")
async def me(user: dict = Depends(require_user)):
    # Which kinds of agent can be created: Claude needs a claude login on this machine,
    # OpenRouter an API key. Unknown (not checked yet) counts as available.
    available = {"claude": providers.enabled("claude") and notify.login["logged_in"] is not False,
                 "github": providers.enabled("github"), "openrouter": apikeys.available()}
    return {"user": user, "fs_root": str(FS_ROOT), "shell": os.environ.get("SHELL", "/bin/zsh"), "providers": available,
            "assistant_provider": providers.settings()["assistant_provider"],
            "openrouter_keys": [k["name"] for k in apikeys.public()]}  # names only, for node config


@app.get("/api/openrouter/models")
async def openrouter_models(output: Literal["text", "image", "video"] = "text", _: dict = Depends(require_user)):
    """OpenRouter models for an output type: id, name, short description, price, inputs, options."""
    from . import openrouter

    try:
        return {"models": await openrouter.models(output)}
    except Exception as e:  # network or catalog format
        raise HTTPException(502, f"Could not load the OpenRouter model list: {e}")


@app.get("/api/openrouter/image-price")
async def openrouter_image_price(model: str, _: dict = Depends(require_user)):
    from . import openrouter

    try:
        return {"price": await openrouter.image_price(model)}
    except Exception:
        return {"price": None}


@app.get("/api/agents")
async def list_agents(_: dict = Depends(require_user)):
    return [serialize(a) for a in store.list_agents()]


@app.post("/api/agents", status_code=201)
async def create_agent(body: AgentCreate, _: dict = Depends(require_user)):
    data = body.model_dump()
    if data["mode"] in ("github", "github_terminal") and "command" not in body.model_fields_set:
        data["command"] = "copilot"
    if reason := providers.disabled_reason(data):
        raise HTTPException(400, reason)
    data["home_dir"] = resolve_home(data["home_dir"], data["project_id"], data.pop("create_home"))
    check_headless(data)
    node = store.create_node(data["project_id"], "shell" if data["mode"] == "shell" else "agent", data)
    if node["autostart"] and node["mode"] not in RUNNER_MODES and not store.project_paused(node):
        manager.start(node)
    return serialize(node)


@app.post("/api/agents/reorder")
async def reorder(body: ReorderIn, _: dict = Depends(require_user)):
    store.reorder_nodes(body.ids)
    return {"ok": True}


@app.patch("/api/agents/{agent_id}")
async def update_agent(agent_id: str, body: AgentUpdate, _: dict = Depends(require_user)):
    current = get_or_404(agent_id)
    data = body.model_dump(exclude_unset=True)
    create = data.pop("create_home", False)
    if "home_dir" in data:
        data["home_dir"] = resolve_home(data["home_dir"], current["project_id"], create)
    if data.get("group_id") and not store.get_group(data["group_id"]):
        raise HTTPException(400, "Group not found")
    if "mode" in data and (data["mode"] == "shell") != (current["mode"] == "shell"):
        raise HTTPException(400, "A node can't switch between agent and shell; create a new node instead")
    if data.get("mode") and data["mode"] != current["mode"]:
        if (providers.for_node(data) == "github") != (providers.for_node(current) == "github"):
            raise HTTPException(400, "Create a separate node to switch between GitHub Copilot and other providers")
        if reason := providers.disabled_reason(current | data):
            raise HTTPException(400, reason)
    check_headless(current | data)
    if data.get("mode") in RUNNER_MODES and current["mode"] not in RUNNER_MODES:
        await manager.stop(agent_id)  # the terminal session is not used any more
    elif data.get("mode") and data["mode"] not in RUNNER_MODES and current["mode"] in RUNNER_MODES:
        await headless.get(agent_id).cancel()
        headless.runners.pop(agent_id, None)
    return serialize(store.update_node(agent_id, data))


@app.delete("/api/agents/{agent_id}", status_code=204)
async def delete_agent(agent_id: str, _: dict = Depends(require_user)):
    get_or_404(agent_id)
    await manager.remove(agent_id)
    await headless.remove(agent_id)
    telemetry.clear_agent(agent_id)
    store.delete_node(agent_id)


def terminal_agent_or_400(agent_id: str) -> dict:
    agent = get_or_404(agent_id)
    if agent["mode"] in RUNNER_MODES:
        raise HTTPException(400, "This agent has no terminal session; send a prompt instead")
    return agent


@app.post("/api/agents/{agent_id}/start")
async def start_agent(agent_id: str, _: dict = Depends(require_user)):
    agent = terminal_agent_or_400(agent_id)
    check_home(agent["home_dir"])
    manager.start(agent)
    return serialize(agent)


@app.post("/api/agents/{agent_id}/stop")
async def stop_agent(agent_id: str, _: dict = Depends(require_user)):
    agent = get_or_404(agent_id)
    await manager.stop(agent_id)
    return serialize(agent)


@app.post("/api/agents/{agent_id}/restart")
async def restart_agent(agent_id: str, _: dict = Depends(require_user)):
    agent = terminal_agent_or_400(agent_id)
    check_home(agent["home_dir"])
    await manager.stop(agent_id)
    manager.start(agent)
    return serialize(agent)


@app.post("/api/agents/{agent_id}/prompt")
async def prompt_agent(agent_id: str, body: PromptIn, _: dict = Depends(require_user)):
    get_or_404(agent_id)
    task = asyncio.create_task(run_prompt(agent_id, body.text, "typed" if body.text else "manual"))
    _background.add(task)
    task.add_done_callback(_background.discard)
    return {"ok": True}


@app.get("/api/nodes/{node_id}/history")
async def node_history(node_id: str, limit: int = 100, _: dict = Depends(require_user)):
    """One line per run, newest first: start, what started it, run time, end event."""
    if not store.get_node(node_id):
        raise HTTPException(404, "node not found")
    return {"entries": history.read(node_id, max(1, min(limit, 1000)))}


@app.get("/api/projects/{project_id}/history")
async def project_history(project_id: str, limit: int = 300, _: dict = Depends(require_user)):
    """Runs of all nodes of a project, newest first (runs in progress on top)."""
    if not store.get_project(project_id):
        raise HTTPException(404, "project not found")
    limit = max(1, min(limit, 2000))
    nodes = [n for n in store.list_agents() + store.list_triggers() if n["project_id"] == project_id]
    entries = [e | {"node_id": n["id"]} for n in nodes for e in history.read(n["id"], limit)]
    entries.sort(key=lambda e: (e["end"] is None, e["at"]), reverse=True)
    return {"entries": entries[:limit]}


# --- configuration assistant (chat panel) -------------------------------------------------
def _assistant_project(project_id: str) -> dict:
    p = store.get_project(project_id)
    if not p:
        raise HTTPException(404, "Project not found")
    return p


@app.get("/api/projects/{project_id}/assistant")
async def assistant_transcript(project_id: str, after: int = 0, user: dict = Depends(require_user)):
    _assistant_project(project_id)
    r = assistant.runner(user["id"], project_id)
    return {"entries": r.since(after), "seq": r.seq, "runtime": r.runtime(),
            "provider": providers.settings()["assistant_provider"]}


@app.post("/api/projects/{project_id}/assistant")
async def assistant_send(project_id: str, body: PromptIn, user: dict = Depends(require_user)):
    _assistant_project(project_id)
    if not (body.text or "").strip():
        raise HTTPException(400, "Empty message")
    provider = providers.settings()["assistant_provider"]
    if not providers.enabled(provider):
        raise HTTPException(400, f"The {provider} assistant is disabled in Settings → Agents (Settings → Assistant picks the other provider)")
    task = asyncio.create_task(assistant.send(user["id"], project_id, body.text.strip(), provider=provider))
    _background.add(task)
    task.add_done_callback(_background.discard)
    return {"ok": True}


@app.post("/api/projects/{project_id}/assistant/cancel")
async def assistant_cancel(project_id: str, user: dict = Depends(require_user)):
    _assistant_project(project_id)
    await assistant.runner(user["id"], project_id).cancel()
    return {"ok": True}


@app.post("/api/projects/{project_id}/assistant/reset")
async def assistant_reset(project_id: str, user: dict = Depends(require_user)):
    """New conversation: forget the claude session and clear the chat."""
    _assistant_project(project_id)
    await assistant.runner(user["id"], project_id).cancel()
    assistant.reset(user["id"], project_id)
    return {"ok": True}


# --- headless agents --------------------------------------------------------------
@app.get("/api/agents/{agent_id}/transcript")
async def transcript(agent_id: str, after: int = 0, _: dict = Depends(require_user)):
    agent = get_or_404(agent_id)
    runner = headless.get(agent_id)
    return {"entries": runner.since(after), "seq": runner.seq, "runtime": runner.runtime(),
            "last_run": last_runs.get(agent_id), "session": agent.get("copilot_session" if providers.for_node(agent) == "github" else "claude_session")}


@app.post("/api/agents/{agent_id}/cancel")
async def cancel_run(agent_id: str, _: dict = Depends(require_user)):
    get_or_404(agent_id)
    await headless.get(agent_id).cancel()
    return {"ok": True}


@app.post("/api/agents/{agent_id}/new-conversation")
async def new_conversation(agent_id: str, _: dict = Depends(require_user)):
    """Forget the Claude session: the next run starts fresh. The transcript gets a marker."""
    agent = get_or_404(agent_id)
    store.set_session(agent_id, None, "copilot_session" if providers.for_node(agent) == "github" else "claude_session")
    headless.get(agent_id).add("info", text="New conversation: the next prompt starts fresh")
    return {"ok": True}


# --- settings (admins) ----------------------------------------------------------------
async def require_admin(user: dict = Depends(require_user)) -> dict:
    if user.get("role") != "admin":
        raise HTTPException(403, "Only admins can change settings")
    return user


class AgentSettings(BaseModel):
    assistant_provider: Literal["claude", "github"] | None = None
    claude_enabled: bool | None = None
    github_enabled: bool | None = None


class NtfySettings(BaseModel):
    agents: AgentSettings | None = None
    enabled: bool | None = None
    server: str | None = Field(default=None, max_length=300, pattern=r"^https?://")
    topic: str | None = Field(default=None, max_length=64, pattern=r"^[A-Za-z0-9_-]*$")
    token: str | None = Field(default=None, max_length=300)  # omitted/null: keep; "": clear
    priority: int | None = Field(default=None, ge=1, le=5)
    delay_s: int | None = Field(default=None, ge=0, le=3600)
    notify_idle: bool | None = None
    public_url: str | None = Field(default=None, max_length=300, pattern=r"^https?://")
    login_check: bool | None = None
    login_remind_h: float | None = Field(default=None, ge=0.5, le=168)
    notify_inbox: bool | None = None
    notify_health: bool | None = None


def _settings_out() -> dict:
    return {"ntfy": notify.public_settings(), "login": notify.login, "last_send": notify.last_send,
            "openrouter_keys": apikeys.public(), "agents": providers.settings()}


@app.get("/api/settings")
async def get_settings(_: dict = Depends(require_admin)):
    return _settings_out()


@app.put("/api/settings")
async def put_settings(body: NtfySettings, _: dict = Depends(require_admin)):
    data = body.model_dump(exclude_unset=True)
    if agents := data.pop("agents", None):
        providers.save(agents)
    notify.save_settings(data)
    return _settings_out()


@app.post("/api/settings/test-ntfy")
async def test_ntfy(_: dict = Depends(require_admin)):
    s = notify.settings()
    try:
        await notify.send("Test", "Notifications from Agents work.", notify._link(s), s)
    except Exception as e:
        raise HTTPException(400, f"Sending failed: {e}")
    return _settings_out()


class ApiKeyIn(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    key: str = Field(min_length=8, max_length=300, pattern=r"^\S+$")


class ApiKeyUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=60)
    key: str | None = Field(default=None, min_length=8, max_length=300, pattern=r"^\S+$")  # omitted: keep
    default: bool | None = None


@app.post("/api/settings/openrouter-keys")
async def add_openrouter_key(body: ApiKeyIn, _: dict = Depends(require_admin)):
    try:
        apikeys.add(body.name.strip(), body.key.strip())
    except ValueError as e:
        raise HTTPException(400, str(e))
    return _settings_out()


@app.patch("/api/settings/openrouter-keys/{key_id}")
async def update_openrouter_key(key_id: str, body: ApiKeyUpdate, _: dict = Depends(require_admin)):
    try:
        apikeys.update(key_id, body.name.strip() if body.name else None, body.key.strip() if body.key else None, body.default)
    except KeyError:
        raise HTTPException(404, "Key not found")
    except ValueError as e:
        raise HTTPException(400, str(e))
    return _settings_out()


@app.delete("/api/settings/openrouter-keys/{key_id}")
async def delete_openrouter_key(key_id: str, _: dict = Depends(require_admin)):
    apikeys.remove(key_id)
    return _settings_out()


@app.post("/api/settings/check-login")
async def check_login(_: dict = Depends(require_admin)):
    await notify.check_login()
    return _settings_out()


# --- usage -------------------------------------------------------------------------
@app.get("/api/usage")
async def usage(_: dict = Depends(require_user)):
    return telemetry.usage()


def _internal_auth(request: Request) -> None:
    if request.client is None or request.client.host not in {"127.0.0.1", "::1"}:
        raise HTTPException(403)
    if not hmac.compare_digest(request.headers.get("x-agents-token", ""), telemetry.TOKEN):
        raise HTTPException(403)


@app.post("/internal/event", include_in_schema=False)
async def hook_event(request: Request):
    """Called by hooks inside CLI agent sessions: UserPromptSubmit when a turn
    starts, Stop when it ends."""
    _internal_auth(request)
    body = await request.json()
    agent_id = body.get("agent_id")
    if not (isinstance(agent_id, str) and manager.get(agent_id)):
        return {"ok": True}
    session = manager.get(agent_id)
    if session.provider == "github" and not session.alive:
        return {"ok": True}
    if session.provider == "github" and isinstance(body.get("session_id"), str):
        store.set_session(agent_id, body["session_id"], "copilot_session")
    if body.get("event") == "Notification":
        notify.on_notification(agent_id, body.get("notification_type"))
    elif body.get("event") == "PermissionRequest":
        notify.on_notification(agent_id, "permission_prompt")
    elif body.get("event") == "SessionStart":
        session.ready = True
    elif body.get("event") == "UserPromptSubmit":
        session.last_submit_at = time.time()
        session.turn_active = True
        notify.clear(agent_id)
        triggers.on_turn_start(agent_id)
    elif body.get("event") == "Stop":
        if session.provider == "github" and not history.running(agent_id):
            session.turn_active = False
            return {"ok": True}

        async def finish_turn():
            try:
                await triggers.on_turn_end(agent_id)
            finally:
                session.turn_active = False

        task = asyncio.create_task(finish_turn())
        _background.add(task)
        task.add_done_callback(_background.discard)
    elif body.get("event") == "SessionEnd":
        session.turn_active = False
        history.end(agent_id, "stopped")
    return {"ok": True}


@app.post("/internal/statusline", include_in_schema=False)
async def statusline(request: Request):
    """Called by the statusLine hook inside agent sessions (localhost + per-process token)."""
    _internal_auth(request)
    body = await request.json()
    agent_id, data = body.get("agent_id"), body.get("data")
    if isinstance(agent_id, str) and isinstance(data, dict) and manager.get(agent_id):
        telemetry.record(agent_id, data)
    return {"ok": True}


# --- triggers ------------------------------------------------------------------------
def _trigger_out(t: dict) -> dict:
    return t | {"last_fired": triggers.last_fired.get(t["id"]), "next_run": next_run(t["id"]), "health": health.for_node(t["id"])}


def _clean_to_inbox(ti: dict, project_id: str, self_id: str | None = None) -> dict:
    project = store.get_project(project_id) or {}
    inbox_folder = (project.get("inbox") or {}).get("folder", "inbox/open")
    tname = ti["type"].strip()
    if not tname or "/" in tname:
        raise HTTPException(400, "The item type needs a name without '/', e.g. change-request")
    other = next((x for x in store.list_triggers() if x["project_id"] == project_id and x["id"] != self_id
                  and (x.get("to_inbox") or {}).get("type", "").lower() == tname.lower()), None)
    if other:
        raise HTTPException(400, f"'{other['name']}' already files items as {tname}: pick another type name")
    names, actions = set(), []
    for a in ti.get("actions") or []:
        name = a["name"].strip()
        if not name or name.lower() in names:
            raise HTTPException(400, f"Action names must be unique and not empty ({name!r})")
        names.add(name.lower())
        folder = _clean_rel(a["folder"], f"The folder of '{name}'")
        if folder == inbox_folder:
            raise HTTPException(400, f"'{name}' must move items out of the inbox folder")
        actions.append({"name": name, "folder": folder})
    return {"type": tname, "actions": actions}


def _check_trigger(t: dict) -> None:
    """References must be runnable nodes of the trigger's project."""
    def runnable(node_id: str, what: str) -> dict:
        n = store.get_agent(node_id)
        if not n or n["project_id"] != t["project_id"]:
            raise HTTPException(400, f"The {what} must be an agent or shell of the same project")
        return n

    if t["when"] == "after":
        if not t.get("source_id"):
            raise HTTPException(400, "An 'after' trigger needs a source node")
        runnable(t["source_id"], "source")
        if t["source_id"] in t["target_ids"]:
            raise HTTPException(400, "A node can't trigger itself")
    if t.get("to_inbox"):
        if t["when"] != "after":
            raise HTTPException(400, "A To inbox node follows a node: it is an 'after' trigger")
        if not (t.get("pattern") or "").strip():
            raise HTTPException(400, "A To inbox node needs a file pattern, e.g. *.md or out/*.md")
        t["target_ids"] = []  # an end node
        t["to_inbox"] = _clean_to_inbox(t["to_inbox"], t["project_id"], t.get("id"))
    for tid in t["target_ids"]:
        runnable(tid, "target")
    if t["when"] == "schedule":
        try:
            validate_cron(t.get("cron") or "")
        except ValueError as e:
            raise HTTPException(400, f"invalid cron expression: {e}")
    if t["when"] == "watch" and not (t.get("pattern") or "").strip():
        raise HTTPException(400, "A watch trigger needs a file pattern, e.g. docs/*.md")


@app.get("/api/triggers")
async def list_triggers(_: dict = Depends(require_user)):
    return [_trigger_out(t) for t in store.list_triggers()]


@app.post("/api/triggers", status_code=201)
async def create_trigger(body: TriggerCreate, _: dict = Depends(require_user)):
    data = body.model_dump()
    if not store.get_project(data["project_id"]):
        raise HTTPException(400, "Project not found")
    data["pattern"] = data["pattern"].strip()
    data["cron"] = data["cron"].strip()
    if data["when"] != "after":
        data["source_id"] = None
    _check_trigger(data)
    if not data.get("name") and data.get("to_inbox"):
        data["name"] = f"To inbox: {data['to_inbox']['type']}"
    if not data.get("name"):
        src = store.get_agent(data["source_id"]) if data["source_id"] else None
        tgt = store.get_agent(data["target_ids"][0]) if data["target_ids"] else None
        data["name"] = {"after": f"after {src['name'] if src else 'node'}", "schedule": "schedule",
                        "watch": "file watch", "inbox": "inbox"}[data["when"]] + (f" to {tgt['name']}" if tgt else "")
    return _trigger_out(store.create_node(data["project_id"], "trigger", data))


@app.patch("/api/triggers/{trigger_id}")
async def update_trigger(trigger_id: str, body: TriggerUpdate, _: dict = Depends(require_user)):
    current = store.get_trigger(trigger_id)
    if not current:
        raise HTTPException(404, "Trigger not found")
    data = body.model_dump(exclude_unset=True)
    for k in ("pattern", "cron"):
        if data.get(k) is not None:
            data[k] = data[k].strip()
    merged = current | data
    if merged["when"] != "after":
        data["source_id"] = merged["source_id"] = None
    if data.get("group_id") and not store.get_group(data["group_id"]):
        raise HTTPException(400, "Group not found")
    if set(data) - {"board_x", "board_y", "group_id"}:
        _check_trigger(merged)
        if merged.get("to_inbox"):
            data["to_inbox"], data["target_ids"] = merged["to_inbox"], []
    return _trigger_out(store.update_node(trigger_id, data))


@app.delete("/api/triggers/{trigger_id}", status_code=204)
async def delete_trigger(trigger_id: str, _: dict = Depends(require_user)):
    if store.get_trigger(trigger_id):
        store.delete_node(trigger_id)


class TriggerPreviewIn(BaseModel):
    project_id: str
    when: Literal["after", "schedule", "watch", "inbox"] = "after"
    source_id: str | None = None
    pattern: str = Field(default="", max_length=200)
    prompt: str = Field(default="", max_length=50000)


@app.post("/api/triggers/preview")
async def preview_trigger(body: TriggerPreviewIn, _: dict = Depends(require_user)):
    """Render a trigger prompt with the newest matching file, for the trigger dialog."""
    if not store.get_project(body.project_id):
        raise HTTPException(404, "Project not found")
    return await asyncio.to_thread(triggers.preview, body.project_id, body.when, body.source_id, body.pattern, body.prompt)


@app.post("/api/triggers/{trigger_id}/fire")
async def fire_trigger(trigger_id: str, _: dict = Depends(require_user)):
    """Run a trigger now (for testing): as if its event happened, with the newest file that
    matches its pattern (if it has one)."""
    t = store.get_trigger(trigger_id)
    if not t:
        raise HTTPException(404, "Trigger not found")
    if not t["enabled"]:
        raise HTTPException(400, "The trigger is disabled")
    f = await asyncio.to_thread(triggers.newest_file, t["project_id"], t["when"], t.get("source_id"), t.get("pattern") or "")
    if f:
        triggers.fire(t, {"source": "manual", "file": str(f), "filename": f.name}, f.name)
    else:
        triggers.fire(t, {"source": "manual", "files": "(none)"})
    return _trigger_out(t)


# --- board groups ----------------------------------------------------------------------
@app.get("/api/groups")
async def list_groups(_: dict = Depends(require_user)):
    return store.list_groups()


class LayoutIn(BaseModel):
    # node id -> [width, height] as measured on the board (optional; defaults otherwise)
    sizes: dict[str, tuple[float, float]] = Field(default_factory=dict, max_length=2000)


@app.post("/api/projects/{project_id}/layout")
async def auto_layout(project_id: str, body: LayoutIn | None = None, _: dict = Depends(require_user)):
    """Arrange the board: layered along the triggers, nodes stay in their groups."""
    sizes = {k: (min(max(w, 40), 2000), min(max(h, 30), 2000)) for k, (w, h) in (body.sizes if body else {}).items()}
    try:
        return store.auto_layout(project_id, sizes)
    except store.StoreError as e:
        raise HTTPException(404, str(e))


@app.post("/api/groups", status_code=201)
async def create_group(body: GroupCreate, _: dict = Depends(require_user)):
    data = body.model_dump()
    return store.create_group(data.pop("project_id"), data)


@app.patch("/api/groups/{group_id}")
async def update_group(group_id: str, body: GroupUpdate, _: dict = Depends(require_user)):
    g = store.update_group(group_id, body.model_dump(exclude_unset=True))
    if not g:
        raise HTTPException(404, "Group not found")
    return g


@app.delete("/api/groups/{group_id}", status_code=204)
async def delete_group(group_id: str, _: dict = Depends(require_user)):
    store.delete_group(group_id)


# --- projects --------------------------------------------------------------------
def _project_out(p: dict) -> dict:
    return p | {"inbox_count": inbox.count(p)}


@app.get("/api/projects")
async def list_projects(_: dict = Depends(require_user)):
    return [_project_out(p) for p in store.list_projects()]


@app.post("/api/projects", status_code=201)
async def create_project(body: ProjectCreate, user: dict = Depends(require_user)):
    data = body.model_dump()
    ks = data.pop("kickstart")
    if not ks:
        folder = resolve_project_folder(data.pop("folder"), data.pop("create_folder"))
        return _project_out(store.create_project(folder, data))
    # Kick start: the folder is new (or empty); prepare fills it, then the assistant takes over.
    data.pop("create_folder")
    p = inside_root(data.pop("folder"))
    if p == FS_ROOT or not p.parent.is_dir():
        raise HTTPException(400, "Pick a folder inside an existing folder")
    for other in store.list_projects():
        if Path(other["folder"]).resolve() == p:
            raise HTTPException(409, f"Project '{other['name']}' already uses this folder")
    try:
        await kickstart.prepare(ks["type"], ks["params"], p)
        prompt, shown = kickstart.task(ks["type"], ks["params"], {"folder": str(p)})
    except kickstart.KickstartError as e:
        raise HTTPException(400, str(e))
    project = store.create_project(str(p), data)
    task = asyncio.create_task(assistant.send(user["id"], project["id"], prompt, shown=shown))
    _background.add(task)
    task.add_done_callback(_background.discard)
    return _project_out(project)


@app.get("/api/kickstarts")
async def list_kickstarts(_: dict = Depends(require_user)):
    """Kick starts for new projects: id, title, description, form fields."""
    return {"kickstarts": kickstart.KICKSTARTS}


def _clean_rel(path: str, what: str) -> str:
    parts = [x for x in path.strip().strip("/").split("/") if x not in ("", ".")]
    if not parts or ".." in parts or "\x00" in path:
        raise HTTPException(400, f"{what} must be a folder inside the project, e.g. inbox/open")
    if parts[0] == store.DIR:
        raise HTTPException(400, f"{what} can't be inside {store.DIR}")
    return "/".join(parts)


@app.patch("/api/projects/{project_id}")
async def update_project(project_id: str, body: ProjectUpdate, _: dict = Depends(require_user)):
    current = store.get_project(project_id)
    if not current:
        raise HTTPException(404, "Project not found")
    data = body.model_dump(exclude_unset=True)
    if data.get("inbox") is not None:
        ib = data["inbox"]
        folder = _clean_rel(ib["folder"], "The inbox folder")

        def clean_actions(raw: list[dict], where: str) -> list[dict]:
            names, actions = set(), []
            for a in raw:
                name = a["name"].strip()
                if not name or name.lower() in names:
                    raise HTTPException(400, f"Inbox action names must be unique and not empty ({name!r}{where})")
                names.add(name.lower())
                target = _clean_rel(a["folder"], f"The folder of '{name}'{where}")
                if target == folder:
                    raise HTTPException(400, f"'{name}'{where} must move items out of the inbox folder")
                actions.append({"name": name, "folder": target})
            return actions

        types, type_names = [], set()
        for t in ib.get("types") or []:
            tname = t["name"].strip()
            if not tname or tname.lower() in type_names:
                raise HTTPException(400, f"Inbox type names must be unique and not empty ({tname!r})")
            type_names.add(tname.lower())
            pattern = t["pattern"].strip()
            if "/" in pattern or ".." in pattern:
                raise HTTPException(400, f"The pattern of '{tname}' is a file name pattern, e.g. CR-*.md")
            types.append({"name": tname, "pattern": pattern, "actions": clean_actions(t["actions"], f" in type {tname}")})
        data["inbox"] = {"folder": folder, "actions": clean_actions(ib["actions"], ""), "types": types}
    async with _project_locks.setdefault(project_id, asyncio.Lock()):
        was_paused = store.get_project(project_id)["paused"]
        project = store.update_project(project_id, data)
        if project["paused"] and not was_paused:
            await _pause_project(project_id)
        elif was_paused and not project["paused"]:
            _start_automatic(project_id)
        if "paused" in data:
            log.info("project %s %s", project["name"], "paused" if project["paused"] else "resumed")
    return _project_out(project)


@app.delete("/api/projects/{project_id}", status_code=204)
async def delete_project(project_id: str, _: dict = Depends(require_user)):
    """Remove the project from the app. Its folder, including .agentsproject, stays on disk:
    adding the folder again brings the project back."""
    if not store.get_project(project_id):
        raise HTTPException(404, "Project not found")
    for n in store.list_agents():
        if n["project_id"] == project_id:
            await manager.remove(n["id"])
            await headless.remove(n["id"])
    for session_id in list(manager.sessions):
        if session_id.startswith(_project_shell_prefix(project_id)):
            await manager.remove(session_id)
    store.unregister_project(project_id)
    sync_schedules()


@app.post("/api/projects/reorder")
async def reorder_projects(body: ReorderIn, _: dict = Depends(require_user)):
    store.reorder_projects(body.ids)
    return {"ok": True}


# --- folder browser ------------------------------------------------------------
@app.get("/api/fs/list")
async def fs_list(
    path: str | None = None, base: str | None = None, hidden: bool = False, _: dict = Depends(require_user)
):
    """List subfolders. `base` (e.g. a project folder) limits upward navigation."""
    top = inside_root(base) if base else FS_ROOT
    p = inside_root(path or str(top))
    if p != top and top not in p.parents:
        p = top
    if not p.is_dir():
        raise HTTPException(404, "Not a directory")
    entries = []
    try:
        for child in sorted(p.iterdir(), key=lambda c: c.name.lower()):
            if not hidden and child.name.startswith("."):
                continue
            try:
                if child.is_dir():
                    entries.append({"name": child.name, "path": str(child)})
            except OSError:
                continue
    except PermissionError:
        raise HTTPException(403, "Permission denied")
    parent = str(p.parent) if p != top else None
    return {"path": str(p), "parent": parent, "root": str(top), "entries": entries}


@app.post("/api/fs/mkdir", status_code=201)
async def fs_mkdir(body: MkdirIn, _: dict = Depends(require_user)):
    p = inside_root(body.path)
    if p.exists():
        raise HTTPException(409, "Folder already exists")
    p.mkdir(parents=True)
    return {"path": str(p)}


# --- terminal websocket ----------------------------------------------------------
def _project_shell_prefix(project_id: str) -> str:
    return "project-shell-" + hashlib.sha256(project_id.encode()).hexdigest()[:24] + "-"


@app.websocket("/ws/projects/{project_id}/shell")
async def project_shell(ws: WebSocket, project_id: str):
    user = await ws_user(ws)
    if not user or not user.get("id"):
        await ws.close(code=4401)
        return
    try:
        root = files._root(project_id)
    except HTTPException:
        await ws.close(code=4404)
        return
    session_id = _project_shell_prefix(project_id) + hashlib.sha256(str(user["id"]).encode()).hexdigest()[:24]
    try:
        session = manager.start({
            "id": session_id, "name": "Project shell", "project_id": project_id,
            "mode": "shell", "run": "service", "command": "", "home_dir": str(root),
            "project_shell": True,
        })
    except (OSError, store.StoreError):
        log.exception("cannot start shell for project %s", project_id)
        await ws.close(code=4500)
        return
    await _terminal_connection(ws, session, close_on_exit=True)


@app.websocket("/ws/agents/{agent_id}/terminal")
async def terminal(ws: WebSocket, agent_id: str):
    if not await ws_user(ws):
        await ws.close(code=4401)
        return
    session = manager.get(agent_id)
    if not session:
        await ws.close(code=4404)
        return
    await _terminal_connection(ws, session)


async def _terminal_connection(ws: WebSocket, session, *, close_on_exit: bool = False):
    await ws.accept()
    queue = session.attach()

    async def pump():
        while True:
            item = await queue.get()
            if item is None:
                await ws.send_text(json.dumps({"type": "exit", "code": session.exit_code}))
                if close_on_exit:
                    await ws.close()
                return
            await ws.send_bytes(item)

    pump_task = asyncio.create_task(pump())
    try:
        while True:
            msg = json.loads(await ws.receive_text())
            if msg.get("type") == "input" and isinstance(msg.get("data"), str):
                session.write(msg["data"].encode())
            elif msg.get("type") == "resize":
                session.resize(int(msg.get("cols", 0)), int(msg.get("rows", 0)))
    except (WebSocketDisconnect, json.JSONDecodeError, ValueError, RuntimeError):
        pass
    finally:
        session.detach(queue)
        pump_task.cancel()
