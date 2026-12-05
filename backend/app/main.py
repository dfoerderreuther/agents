import asyncio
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
from pydantic import BaseModel, Field, field_validator

from . import db, files, git, notify, telemetry, triggers
from .auth import require_user, ws_user
from .config import FS_ROOT
from .headless import PERMISSION_MODES, build_argv, headless
from .scheduler import last_runs, next_run, remove_job, run_prompt, scheduler, sync_job, validate_cron
from .sessions import manager

logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
log = logging.getLogger("agents")

HEX_COLOR = re.compile(r"^#[0-9a-fA-F]{6}$")
_background: set[asyncio.Task] = set()


@asynccontextmanager
async def lifespan(_: FastAPI):
    db.init()
    telemetry.write_settings()
    scheduler.start()
    for agent in db.list_agents():
        try:
            sync_job(agent)
        except ValueError as e:
            log.warning("invalid cron for %s: %s", agent["name"], e)
        if agent["autostart"] and agent["mode"] != "headless" and not db.project_paused(agent) and Path(agent["home_dir"]).is_dir():
            manager.start(agent)
    monitor = asyncio.create_task(triggers.idle_monitor())
    notifier = asyncio.create_task(notify.monitor())
    yield
    monitor.cancel()
    notifier.cancel()
    scheduler.shutdown(wait=False)
    await headless.cancel_all()
    await manager.stop_all()


app = FastAPI(title="Agents", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
app.include_router(files.router)
app.include_router(git.router)


# --- helpers -----------------------------------------------------------------
def inside_root(path: str) -> Path:
    p = Path(path).expanduser().resolve()
    if p != FS_ROOT and FS_ROOT not in p.parents:
        raise HTTPException(400, f"Path must be inside {FS_ROOT}")
    return p


def serialize(agent: dict) -> dict:
    return agent | {
        "runtime": headless.runtime(agent["id"]) if agent["mode"] == "headless" else manager.runtime(agent["id"]),
        "next_run": next_run(agent["id"]),
        "last_run": last_runs.get(agent["id"]),
        "telemetry": telemetry.for_agent(agent["id"]),
    }


def get_or_404(agent_id: str) -> dict:
    agent = db.get_agent(agent_id)
    if not agent:
        raise HTTPException(404, "Agent not found")
    return agent


# --- models ------------------------------------------------------------------
class AgentBase(BaseModel):
    @field_validator("color", check_fields=False)
    @classmethod
    def _color(cls, v):
        if v is not None and not HEX_COLOR.match(v):
            raise ValueError("color must be #rrggbb")
        return v

    @field_validator("command", check_fields=False)
    @classmethod
    def _command(cls, v):
        # Empty is allowed: a shell agent without a startup command is just a shell.
        if v is not None and "\n" in v:
            raise ValueError("command must be a single line")
        return v.strip() if v is not None else v

    @field_validator("cron_expr", check_fields=False)
    @classmethod
    def _cron(cls, v):
        if v:
            try:
                validate_cron(v)
            except ValueError as e:
                raise ValueError(f"invalid cron expression: {e}")
        return v or None


class AgentCreate(AgentBase):
    name: str = Field(min_length=1, max_length=60)
    color: str = "#7c9cff"
    home_dir: str
    command: str = "claude"
    autostart: bool = False
    cron_enabled: bool = False
    cron_expr: str | None = None
    cron_prompt: str | None = Field(default=None, max_length=20000)
    project_id: str | None = None
    create_home: bool = False
    mode: Literal["terminal", "headless", "shell"] = "terminal"
    permission_mode: Literal[PERMISSION_MODES] = "acceptEdits"
    allowed_tools: str | None = Field(default=None, max_length=2000)
    keep_conversation: bool = True
    notify_input: Literal["auto", "on", "off"] = "auto"
    model: str | None = Field(default=None, max_length=100, pattern=r"^[A-Za-z0-9._\[\]-]*$")


class AgentUpdate(AgentBase):
    name: str | None = Field(default=None, min_length=1, max_length=60)
    color: str | None = None
    home_dir: str | None = None
    command: str | None = None
    autostart: bool | None = None
    collapsed: bool | None = None
    board_x: float | None = None
    board_y: float | None = None
    group_id: str | None = None
    cron_enabled: bool | None = None
    cron_expr: str | None = None
    cron_prompt: str | None = Field(default=None, max_length=20000)
    project_id: str | None = None
    create_home: bool = False
    mode: Literal["terminal", "headless", "shell"] | None = None
    permission_mode: Literal[PERMISSION_MODES] | None = None
    allowed_tools: str | None = Field(default=None, max_length=2000)
    keep_conversation: bool | None = None
    notify_input: Literal["auto", "on", "off"] | None = None
    model: str | None = Field(default=None, max_length=100, pattern=r"^[A-Za-z0-9._\[\]-]*$")


class ProjectBase(BaseModel):
    @field_validator("color", check_fields=False)
    @classmethod
    def _color(cls, v):
        if v is not None and not HEX_COLOR.match(v):
            raise ValueError("color must be #rrggbb")
        return v


class ProjectCreate(ProjectBase):
    name: str = Field(min_length=1, max_length=80)
    color: str = "#d4ff5c"
    folder: str
    description: str | None = Field(default=None, max_length=5000)
    create_folder: bool = False


class ProjectUpdate(ProjectBase):
    name: str | None = Field(default=None, min_length=1, max_length=80)
    color: str | None = None
    folder: str | None = None
    description: str | None = Field(default=None, max_length=5000)
    create_folder: bool = False
    paused: bool | None = None


class TriggerCreate(BaseModel):
    source_id: str
    target_id: str
    # Empty pattern: fire whenever the source finishes a turn, without a file.
    pattern: str = Field(default="*.md", max_length=200)
    prompt: str = Field(default=triggers.DEFAULT_PROMPT, min_length=1, max_length=20000)
    enabled: bool = True


class TriggerUpdate(BaseModel):
    pattern: str | None = Field(default=None, max_length=200)
    prompt: str | None = Field(default=None, min_length=1, max_length=20000)
    enabled: bool | None = None


class GroupBase(BaseModel):
    @field_validator("color", check_fields=False)
    @classmethod
    def _color(cls, v):
        if v is not None and not HEX_COLOR.match(v):
            raise ValueError("color must be #rrggbb")
        return v


class GroupCreate(GroupBase):
    name: str = Field(min_length=1, max_length=60)
    color: str
    project_id: str | None = None
    x: float
    y: float
    width: float = Field(default=560, ge=120, le=20000)
    height: float = Field(default=360, ge=80, le=20000)


class GroupUpdate(GroupBase):
    name: str | None = Field(default=None, min_length=1, max_length=60)
    color: str | None = None
    x: float | None = None
    y: float | None = None
    width: float | None = Field(default=None, ge=120, le=20000)
    height: float | None = Field(default=None, ge=80, le=20000)


class PromptIn(BaseModel):
    text: str | None = Field(default=None, max_length=20000)


class ReorderIn(BaseModel):
    ids: list[str]


class MkdirIn(BaseModel):
    path: str


def check_home(path: str) -> str:
    p = inside_root(path)
    if not p.is_dir():
        raise HTTPException(400, "Home folder does not exist")
    return str(p)


def resolve_home(path: str, project_id: str | None, create: bool) -> str:
    """Validate an agent folder; inside a project it is the project folder or a folder below it."""
    p = inside_root(path)
    if project_id:
        project = db.get_project(project_id)
        if not project:
            raise HTTPException(400, "Project not found")
        folder = Path(project["folder"])
        if p != folder and folder not in p.parents:
            raise HTTPException(400, f"The agent folder must be the project folder {folder} or a folder inside it")
    if not p.exists() and create:
        p.mkdir(parents=True)
    if not p.is_dir():
        raise HTTPException(400, "Home folder does not exist")
    return str(p)


def resolve_project_folder(path: str, create: bool, exclude_id: str | None = None) -> str:
    p = inside_root(path)
    if p == FS_ROOT:
        raise HTTPException(400, "Pick a folder below the root, not the root itself")
    for other in db.list_projects():
        if other["id"] != exclude_id and other["folder"] == str(p):
            raise HTTPException(409, f"Project '{other['name']}' already uses this folder")
    if not p.exists() and create:
        p.mkdir(parents=True)
    if not p.is_dir():
        raise HTTPException(400, "Project folder does not exist")
    return str(p)


def check_headless(agent: dict) -> None:
    if agent.get("mode") == "headless":
        try:
            build_argv(agent, None, None)
        except ValueError as e:
            raise HTTPException(400, str(e))


def check_cron_complete(agent: dict) -> None:
    if agent.get("cron_enabled") and not (agent.get("cron_expr") and (agent.get("cron_prompt") or "").strip()):
        raise HTTPException(400, "A schedule needs both a cron expression and a prompt")


# --- api ---------------------------------------------------------------------
@app.get("/api/me")
async def me(user: dict = Depends(require_user)):
    return {"user": user, "fs_root": str(FS_ROOT), "shell": os.environ.get("SHELL", "/bin/zsh")}


@app.get("/api/agents")
async def list_agents(_: dict = Depends(require_user)):
    return [serialize(a) for a in db.list_agents()]


@app.post("/api/agents", status_code=201)
async def create_agent(body: AgentCreate, _: dict = Depends(require_user)):
    data = body.model_dump()
    create = data.pop("create_home")
    data["home_dir"] = resolve_home(data["home_dir"], data["project_id"], create)
    check_cron_complete(data)
    check_headless(data)
    agent = db.create_agent(data)
    sync_job(agent)
    if agent["autostart"] and agent["mode"] != "headless":
        manager.start(agent)
    return serialize(agent)


@app.post("/api/agents/reorder")
async def reorder(body: ReorderIn, _: dict = Depends(require_user)):
    for i, agent_id in enumerate(body.ids):
        db.update_agent(agent_id, {"position": i})
    return {"ok": True}


@app.patch("/api/agents/{agent_id}")
async def update_agent(agent_id: str, body: AgentUpdate, _: dict = Depends(require_user)):
    current = get_or_404(agent_id)
    data = body.model_dump(exclude_unset=True)
    create = data.pop("create_home", False)
    if "home_dir" in data or "project_id" in data:
        merged = current | data
        data["home_dir"] = resolve_home(merged["home_dir"], merged["project_id"], create)
    if data.get("group_id") and not db.get_group(data["group_id"]):
        raise HTTPException(400, "Group not found")
    check_cron_complete(current | data)
    check_headless(current | data)
    if data.get("mode") == "headless" and current["mode"] != "headless":
        await manager.stop(agent_id)  # the terminal session is not used any more
    agent = db.update_agent(agent_id, data)
    sync_job(agent)
    return serialize(agent)


@app.delete("/api/agents/{agent_id}", status_code=204)
async def delete_agent(agent_id: str, _: dict = Depends(require_user)):
    get_or_404(agent_id)
    remove_job(agent_id)
    await manager.remove(agent_id)
    await headless.remove(agent_id)
    telemetry.clear_agent(agent_id)
    db.delete_triggers_for_agent(agent_id)
    db.delete_agent(agent_id)


def terminal_agent_or_400(agent_id: str) -> dict:
    agent = get_or_404(agent_id)
    if agent["mode"] == "headless":
        raise HTTPException(400, "Headless agents have no terminal session; send a prompt instead")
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
    task = asyncio.create_task(run_prompt(agent_id, body.text, "manual"))
    _background.add(task)
    task.add_done_callback(_background.discard)
    return {"ok": True}


# --- headless agents --------------------------------------------------------------
@app.get("/api/agents/{agent_id}/transcript")
async def transcript(agent_id: str, after: int = 0, _: dict = Depends(require_user)):
    agent = get_or_404(agent_id)
    runner = headless.get(agent_id)
    return {"entries": runner.since(after), "seq": runner.seq, "runtime": runner.runtime(),
            "last_run": last_runs.get(agent_id), "session": agent["claude_session"]}


@app.post("/api/agents/{agent_id}/cancel")
async def cancel_run(agent_id: str, _: dict = Depends(require_user)):
    get_or_404(agent_id)
    await headless.get(agent_id).cancel()
    return {"ok": True}


@app.post("/api/agents/{agent_id}/new-conversation")
async def new_conversation(agent_id: str, _: dict = Depends(require_user)):
    """Forget the Claude session: the next run starts fresh. The transcript gets a marker."""
    get_or_404(agent_id)
    db.update_agent(agent_id, {"claude_session": None})
    headless.get(agent_id).add("info", text="New conversation: the next prompt starts fresh")
    return {"ok": True}


# --- settings (admins) ----------------------------------------------------------------
async def require_admin(user: dict = Depends(require_user)) -> dict:
    if user.get("role") != "admin":
        raise HTTPException(403, "Only admins can change settings")
    return user


class NtfySettings(BaseModel):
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


def _settings_out() -> dict:
    return {"ntfy": notify.public_settings(), "login": notify.login, "last_send": notify.last_send}


@app.get("/api/settings")
async def get_settings(_: dict = Depends(require_admin)):
    return _settings_out()


@app.put("/api/settings")
async def put_settings(body: NtfySettings, _: dict = Depends(require_admin)):
    notify.save_settings(body.model_dump(exclude_unset=True))
    return _settings_out()


@app.post("/api/settings/test-ntfy")
async def test_ntfy(_: dict = Depends(require_admin)):
    s = notify.settings()
    try:
        await notify.send("Test", "Notifications from Agents work.", notify._link(s), s)
    except Exception as e:
        raise HTTPException(400, f"Sending failed: {e}")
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
    """Called by hooks inside claude agent sessions: UserPromptSubmit when a turn
    starts, Stop when it ends."""
    _internal_auth(request)
    body = await request.json()
    agent_id = body.get("agent_id")
    if not (isinstance(agent_id, str) and manager.get(agent_id)):
        return {"ok": True}
    if body.get("event") == "Notification":
        notify.on_notification(agent_id, body.get("notification_type"))
    elif body.get("event") == "UserPromptSubmit":
        manager.get(agent_id).last_submit_at = time.time()
        notify.clear(agent_id)
        triggers.on_turn_start(agent_id)
    elif body.get("event") == "Stop":
        task = asyncio.create_task(triggers.on_turn_end(agent_id))
        _background.add(task)
        task.add_done_callback(_background.discard)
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
    return t | {"last_fired": triggers.last_fired.get(t["id"])}


@app.get("/api/triggers")
async def list_triggers(_: dict = Depends(require_user)):
    return [_trigger_out(t) for t in db.list_triggers()]


@app.post("/api/triggers", status_code=201)
async def create_trigger(body: TriggerCreate, _: dict = Depends(require_user)):
    if body.source_id == body.target_id:
        raise HTTPException(400, "An agent can't trigger itself")
    get_or_404(body.source_id)
    get_or_404(body.target_id)
    return _trigger_out(db.create_trigger(body.model_dump() | {"pattern": body.pattern.strip()}))


@app.patch("/api/triggers/{trigger_id}")
async def update_trigger(trigger_id: str, body: TriggerUpdate, _: dict = Depends(require_user)):
    if not db.get_trigger(trigger_id):
        raise HTTPException(404, "Trigger not found")
    data = body.model_dump(exclude_unset=True)
    if data.get("pattern") is not None:
        data["pattern"] = data["pattern"].strip()
    return _trigger_out(db.update_trigger(trigger_id, data))


@app.delete("/api/triggers/{trigger_id}", status_code=204)
async def delete_trigger(trigger_id: str, _: dict = Depends(require_user)):
    db.delete_trigger(trigger_id)


# --- board groups ----------------------------------------------------------------------
@app.get("/api/groups")
async def list_groups(_: dict = Depends(require_user)):
    return db.list_groups()


@app.post("/api/groups", status_code=201)
async def create_group(body: GroupCreate, _: dict = Depends(require_user)):
    if body.project_id and not db.get_project(body.project_id):
        raise HTTPException(400, "Project not found")
    return db.create_group(body.model_dump())


@app.patch("/api/groups/{group_id}")
async def update_group(group_id: str, body: GroupUpdate, _: dict = Depends(require_user)):
    if not db.get_group(group_id):
        raise HTTPException(404, "Group not found")
    return db.update_group(group_id, body.model_dump(exclude_unset=True))


@app.delete("/api/groups/{group_id}", status_code=204)
async def delete_group(group_id: str, _: dict = Depends(require_user)):
    db.delete_group(group_id)


# --- projects --------------------------------------------------------------------
@app.get("/api/projects")
async def list_projects(_: dict = Depends(require_user)):
    return db.list_projects()


@app.post("/api/projects", status_code=201)
async def create_project(body: ProjectCreate, _: dict = Depends(require_user)):
    data = body.model_dump()
    data["folder"] = resolve_project_folder(data["folder"], data.pop("create_folder"))
    return db.create_project(data)


@app.patch("/api/projects/{project_id}")
async def update_project(project_id: str, body: ProjectUpdate, _: dict = Depends(require_user)):
    current = db.get_project(project_id)
    if not current:
        raise HTTPException(404, "Project not found")
    data = body.model_dump(exclude_unset=True)
    create = data.pop("create_folder", False)
    if "folder" in data:
        folder = resolve_project_folder(data["folder"], create, exclude_id=project_id)
        if folder != current["folder"] and db.project_agent_count(project_id):
            raise HTTPException(409, "Move or delete the project's agents before changing its folder")
        data["folder"] = folder
    project = db.update_project(project_id, data)
    if "paused" in data:
        # schedules of the project's agents are removed while paused, restored on activate
        for agent in db.list_agents():
            if agent["project_id"] == project_id:
                sync_job(agent)
        log.info("project %s %s", project["name"], "paused" if project["paused"] else "activated")
    return project


@app.delete("/api/projects/{project_id}", status_code=204)
async def delete_project(project_id: str, _: dict = Depends(require_user)):
    if not db.get_project(project_id):
        raise HTTPException(404, "Project not found")
    if db.project_agent_count(project_id):
        raise HTTPException(409, "Delete or move the project's agents first")
    db.delete_groups_for_project(project_id)
    db.delete_project(project_id)  # the folder on disk is left untouched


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
@app.websocket("/ws/agents/{agent_id}/terminal")
async def terminal(ws: WebSocket, agent_id: str):
    if not await ws_user(ws):
        await ws.close(code=4401)
        return
    session = manager.get(agent_id)
    if not session:
        await ws.close(code=4404)
        return
    await ws.accept()
    queue = session.attach()

    async def pump():
        while True:
            item = await queue.get()
            if item is None:
                await ws.send_text(json.dumps({"type": "exit", "code": session.exit_code}))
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
