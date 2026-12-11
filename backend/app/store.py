"""Project configuration stored in the project folder.

    <project>/.agentsproject/
        project.yaml          name, color, description, paused, inbox (folder, actions, item types)
        board.yaml            board layout: node positions, groups, list order
        <node-slug>/
            config.yaml       kind: agent | shell | trigger, and its settings
            prompt.md         default prompt (agents) / prompt to send (triggers)

The files are the configuration: the app keeps a cache, writes through it and reloads a
project when its files change on disk (edited by hand, git checkout, ...). The database
only remembers which folders are projects. Conversation state stays in
.agentsproject/.runtime/conversations/.

Nodes are agents (Claude in a terminal or headless), shells (a service or a job) and
triggers. Triggers reference other nodes by folder name (slug); every node also has a
stable random id in its config.yaml, used for sessions, links and the API.
"""

from __future__ import annotations

import logging
import os
import re
import shutil
import threading
import unicodedata
import uuid
from pathlib import Path
from typing import Callable

import yaml

from . import db, repositories

log = logging.getLogger("agents.store")

DIR = ".agentsproject"
_session_lock = threading.Lock()
KINDS = ("agent", "shell", "trigger")
OPENROUTER_OUTPUTS = ("text", "image", "video")
TRIGGER_WHEN = ("after", "schedule", "watch", "inbox")
DEFAULT_INBOX = {
    "folder": "inbox/open",
    "actions": [{"name": "Approve", "folder": "inbox/approved"}, {"name": "Reject", "folder": "inbox/rejected"}],
}

_projects: dict[str, dict] = {}   # project id -> project (incl. "_nodes", "_board", "_sig")
_listeners: list[Callable[[str], None]] = []  # called with a project id after it (re)loaded


class StoreError(ValueError):
    pass


# --- helpers ---------------------------------------------------------------------------
_TRANSLIT = {"ä": "ae", "ö": "oe", "ü": "ue", "ß": "ss", "Ä": "ae", "Ö": "oe", "Ü": "ue", "æ": "ae", "ø": "oe", "å": "aa"}


def slugify(name: str) -> str:
    """"My Ägent" -> "my-aegent"."""
    s = "".join(_TRANSLIT.get(c, c) for c in name)
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode()
    s = re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")
    return s[:60].strip("-") or "node"


def new_id() -> str:
    return uuid.uuid4().hex[:12]


def _read_yaml(p: Path) -> dict:
    try:
        data = yaml.safe_load(p.read_text(encoding="utf-8")) or {}
    except FileNotFoundError:
        return {}
    except yaml.YAMLError as e:
        raise StoreError(f"{p}: invalid YAML: {e}")
    if not isinstance(data, dict):
        raise StoreError(f"{p}: expected a mapping")
    return data


def _write(p: Path, text: str) -> None:
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(f".{p.name}.tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, p)


def _write_yaml(p: Path, data: dict, header: str | None = None) -> None:
    body = yaml.safe_dump(data, sort_keys=False, allow_unicode=True, default_flow_style=False, width=100)
    _write(p, (f"# {header}\n" if header else "") + body)


def _signature(root: Path) -> tuple:
    """Cheap change detection: (path, mtime, size) of every file below .agentsproject."""
    out = []
    for dirpath, dirnames, filenames in os.walk(root):
        inside_node = dirpath != str(root)
        # <node>/runtime holds run history etc.: not configuration
        dirnames[:] = sorted(d for d in dirnames if not d.startswith(".") and not (inside_node and d == "runtime"))
        for f in sorted(filenames):
            if f.startswith("."):
                continue
            try:
                st = os.stat(os.path.join(dirpath, f))
            except OSError:
                continue
            out.append((os.path.relpath(os.path.join(dirpath, f), root), st.st_mtime_ns, st.st_size))
    return tuple(out)


def _bool(v, default=False) -> bool:
    return default if v is None else bool(v)


# --- loading -------------------------------------------------------------------------
def _apdir(folder: str | Path) -> Path:
    return Path(folder) / DIR


def _load(project_id: str, folder: str, position: int) -> dict:
    root = _apdir(folder)
    p: dict = {"id": project_id, "folder": folder, "position": position, "error": None, "_nodes": {}, "_board": {}}
    if not Path(folder).is_dir():
        p.update(name=Path(folder).name, color="#5d6576", description=None, paused=False, inbox=DEFAULT_INBOX,
                 error="Project folder does not exist")
        p["_sig"] = None
        return p
    try:
        cfg = _read_yaml(root / "project.yaml")
    except StoreError as e:
        cfg = {}
        p["error"] = str(e)
    inbox = cfg.get("inbox") if isinstance(cfg.get("inbox"), dict) else {}
    actions = [a for a in (inbox.get("actions") or []) if isinstance(a, dict) and a.get("name") and a.get("folder")]
    p.update(
        name=str(cfg.get("name") or Path(folder).name),
        color=str(cfg.get("color") or "#d4ff5c"),
        description=cfg.get("description") or None,
        paused=_bool(cfg.get("paused")),
        max_runtime=_int(cfg.get("max_runtime"), 10),
        shutdown_timeout=_int(cfg.get("shutdown_timeout"), 10),
        inbox={"folder": str(inbox.get("folder") or DEFAULT_INBOX["folder"]).strip("/"),
               "actions": [{"name": str(a["name"]), "folder": str(a["folder"]).strip("/")} for a in actions],
               "types": _inbox_types(inbox.get("types"))},
    )
    try:
        board = _read_yaml(root / "board.yaml")
    except StoreError as e:
        board, p["error"] = {}, str(e)
    p["_board"] = {
        "nodes": board.get("nodes") if isinstance(board.get("nodes"), dict) else {},
        "groups": [g for g in (board.get("groups") or []) if isinstance(g, dict) and g.get("id")],
        "order": [s for s in (board.get("order") or []) if isinstance(s, str)],
    }
    errors = []
    if root.is_dir():
        for d in sorted(root.iterdir()):
            if not d.is_dir() or d.name.startswith(".") or not (d / "config.yaml").exists():
                continue
            try:
                node = _load_node(p, d)
            except StoreError as e:
                errors.append(str(e))
                continue
            if node["id"] in p["_nodes"]:  # copied folder: give the copy its own id
                node["id"] = new_id()
                cfg = _read_yaml(d / "config.yaml") | {"id": node["id"]}
                _write_yaml(d / "config.yaml", cfg)
            p["_nodes"][node["id"]] = node
    if errors:
        p["error"] = "; ".join(errors)
    # resolve trigger references (slugs) to ids
    by_slug = {n["slug"]: n["id"] for n in p["_nodes"].values()}
    for n in p["_nodes"].values():
        if n["kind"] == "trigger":
            n["source_id"] = by_slug.get(n.pop("_source") or "")
            n["target_ids"] = [by_slug[s] for s in n.pop("_targets") if s in by_slug]
    p["_sig"] = _signature(root)
    return p


def _read_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return ""


def _load_node(project: dict, d: Path) -> dict:
    cfg = _read_yaml(d / "config.yaml")
    kind = cfg.get("kind") or "agent"
    if kind not in KINDS:
        raise StoreError(f"{d.name}/config.yaml: unknown kind {kind!r}")
    try:
        prompt = (d / "prompt.md").read_text(encoding="utf-8")
    except FileNotFoundError:
        prompt = ""
    node_id = str(cfg.get("id") or "")
    if not re.fullmatch(r"[A-Za-z0-9_-]{4,40}", node_id):
        node_id = new_id()
        cfg["id"] = node_id
        _write_yaml(d / "config.yaml", cfg)
    layout = project["_board"]["nodes"].get(d.name) or {}
    base = {
        "id": node_id,
        "slug": d.name,
        "kind": kind,
        "name": str(cfg.get("name") or d.name),
        "project_id": project["id"],
        "prompt": prompt,
        "board_x": layout.get("x"),
        "board_y": layout.get("y"),
        "group_id": layout.get("group"),
        "collapsed": _bool(layout.get("collapsed")),
        "position": project["_board"]["order"].index(d.name) if d.name in project["_board"]["order"] else 10_000,
    }
    if kind == "trigger":
        when = cfg.get("when") or "after"
        if when not in TRIGGER_WHEN:
            raise StoreError(f"{d.name}/config.yaml: unknown trigger 'when: {when}'")
        targets = cfg.get("targets") or []
        if isinstance(targets, str):
            targets = [targets]
        return base | {
            "color": str(cfg.get("color") or "#ffb84d"),
            "when": when,
            "_source": cfg.get("source"),
            "_targets": [str(t) for t in targets],
            "pattern": str(cfg.get("pattern") or ""),
            "cron": str(cfg.get("cron") or ""),
            "enabled": _bool(cfg.get("enabled"), True),
            "to_inbox": _to_inbox(cfg.get("to_inbox")) if when == "after" else None,
        }
    workdir = str(cfg.get("workdir") or ".").strip("/") or "."
    home = (Path(project["folder"]) / workdir).resolve() if workdir != "." else Path(project["folder"])
    state = session_state(project, node_id)
    node = base | {
        "color": str(cfg.get("color") or "#7c9cff"),
        "workdir": workdir,
        "home_dir": str(home),
        "command": str(cfg.get("command") if cfg.get("command") is not None else ("" if kind == "shell" else "copilot" if cfg.get("mode") in ("github", "github_terminal") else "claude")),
        "autostart": _bool(cfg.get("autostart")),
        "claude_session": state.get("claude_session"),
        "copilot_session": state.get("copilot_session"),
    }
    if kind == "shell":
        run = cfg.get("run") or "service"
        return node | {"mode": "shell", "run": run if run in ("service", "job") else "service",
                       "shutdown_command": str(cfg.get("shutdown_command") or ""),
                       "open_url": str(cfg.get("open_url") or "")}
    mode = cfg.get("mode") or "terminal"
    if mode == "openrouter":
        output = cfg.get("output") or "text"
        return node | {
            "mode": "openrouter",
            "system": _read_text(d / "system.md"),
            "run": None,
            "command": "",
            "autostart": False,
            "model": cfg.get("model") or None,
            "output": output if output in OPENROUTER_OUTPUTS else "text",
            "output_folder": str(cfg.get("output_folder") or "output").strip("/") or ".",
            "api_key": cfg.get("api_key") or None,
            "aspect_ratio": str(cfg["aspect_ratio"]) if cfg.get("aspect_ratio") else None,
            "resolution": str(cfg["resolution"]) if cfg.get("resolution") else None,
            "duration": int(cfg["duration"]) if str(cfg.get("duration") or "").isdigit() else None,
            "permission_mode": "acceptEdits",
            "allowed_tools": None,
            "keep_conversation": False,
            "notify_input": cfg.get("notify_input") if cfg.get("notify_input") in ("auto", "on", "off") else "auto",
        }
    return node | {
        "mode": mode if mode in ("terminal", "headless", "github", "github_terminal") else "terminal",
        "run": None,
        "model": cfg.get("model") or None,
        "permission_mode": cfg.get("permission_mode") or "acceptEdits",
        "allowed_tools": cfg.get("allowed_tools") or None,
        "keep_conversation": _bool(cfg.get("keep_conversation"), True),
        "notify_input": cfg.get("notify_input") if cfg.get("notify_input") in ("auto", "on", "off") else "auto",
        "system": _read_text(d / "system.md"),  # intro: appended to Claude's system prompt
        "greet": _bool(cfg.get("greet")),  # terminal: the agent opens the conversation
        "show_tab": _bool(cfg.get("show_tab")),  # a project tab next to Inbox (an input point)
    }


def init() -> None:
    for row in db.list_project_registry():
        _migrate_legacy(row)
        _projects[row["id"]] = _load(row["id"], row["folder"], row["position"])
        _adopt_id(row["id"])
    _notify_all()


def _adopt_id(registry_id: str) -> None:
    """project.yaml carries the project id; keep it in step with the registry."""
    p = _projects[registry_id]
    root = _apdir(p["folder"])
    if Path(p["folder"]).is_dir() and not (root / "project.yaml").exists():
        _save_project(p)


def on_change(fn: Callable[[str], None]) -> None:
    _listeners.append(fn)


def _notify(project_id: str) -> None:
    for fn in _listeners:
        try:
            fn(project_id)
        except Exception:
            log.exception("store listener failed")


def _notify_all() -> None:
    for pid in list(_projects):
        _notify(pid)


def poll() -> list[str]:
    """Reload projects whose files changed on disk. Returns the reloaded project ids."""
    changed = []
    for pid, p in list(_projects.items()):
        root = _apdir(p["folder"])
        sig = _signature(root) if Path(p["folder"]).is_dir() else None
        if sig != p["_sig"]:
            log.info("project %s changed on disk, reloading", p["name"])
            _projects[pid] = _load(pid, p["folder"], p["position"])
            changed.append(pid)
    for pid in changed:
        _notify(pid)
    return changed


def _int(v, default: int) -> int:
    try:
        return max(1, min(int(v), 1440))
    except (TypeError, ValueError):
        return default


def _to_inbox(raw) -> dict | None:
    """A "To inbox" node: the item type it files documents as, and that type's actions."""
    if not isinstance(raw, dict) or not str(raw.get("type") or "").strip():
        return None
    actions = [a for a in (raw.get("actions") or []) if isinstance(a, dict) and a.get("name") and a.get("folder")]
    return {"type": str(raw["type"]).strip(),
            "actions": [{"name": str(a["name"]), "folder": str(a["folder"]).strip("/")} for a in actions]}


def _inbox_types(raw) -> list[dict]:
    """Inbox item types: name, file name pattern (optional), own actions."""
    out = []
    for t in raw if isinstance(raw, list) else []:
        if not isinstance(t, dict) or not t.get("name"):
            continue
        acts = [{"name": str(a["name"]), "folder": str(a["folder"]).strip("/")}
                for a in (t.get("actions") or []) if isinstance(a, dict) and a.get("name") and a.get("folder")]
        out.append({"name": str(t["name"]), "pattern": str(t.get("pattern") or ""), "actions": acts})
    return out


def _reload(project_id: str) -> dict:
    p = _projects[project_id]
    _projects[project_id] = _load(project_id, p["folder"], p["position"])
    _notify(project_id)
    return _projects[project_id]


# --- projects --------------------------------------------------------------------------
def _public_project(p: dict) -> dict:
    return {k: v for k, v in p.items() if not k.startswith("_")}


def list_projects() -> list[dict]:
    return [_public_project(p) for p in sorted(_projects.values(), key=lambda p: (p["position"], p["name"].lower()))]


def get_project(project_id: str | None) -> dict | None:
    p = _projects.get(project_id or "")
    return _public_project(p) if p else None


def project_paused(node: dict | None) -> bool:
    p = _projects.get((node or {}).get("project_id") or "")
    return bool(p and p["paused"])


def _save_project(p: dict) -> None:
    data = {"id": p["id"], "name": p["name"], "color": p["color"]}
    if p.get("description"):
        data["description"] = p["description"]
    data["paused"] = bool(p.get("paused"))
    if p.get("max_runtime") and p["max_runtime"] != 10:
        data["max_runtime"] = p["max_runtime"]  # minutes; the health check warns after this
    if p.get("shutdown_timeout") and p["shutdown_timeout"] != 10:
        data["shutdown_timeout"] = p["shutdown_timeout"]
    data["inbox"] = p.get("inbox") or DEFAULT_INBOX
    _write_yaml(_apdir(p["folder"]) / "project.yaml", data, "Agents project: https://github.com/dfoerderreuther/agents")


def _save_board(p: dict) -> None:
    b = p["_board"]
    data = {"nodes": b["nodes"], "groups": b["groups"]}
    if b["order"]:
        data["order"] = b["order"]
    _write_yaml(_apdir(p["folder"]) / "board.yaml", data, "Board layout (positions, groups). Safe to delete.")


def ensure_project_readme(project: dict) -> None:
    try:
        with (Path(project["folder"]) / "README.md").open("x", encoding="utf-8") as f:
            f.write(f"# {project['name']}\n")
    except FileExistsError:
        pass


def create_project(folder: str, data: dict) -> dict:
    """Register a folder as project. A folder that already has .agentsproject (e.g. a
    cloned repository) is adopted with its nodes; `data` only fills what is missing."""
    repositories.ensure_project_ignore(folder)
    existing = _read_yaml(_apdir(folder) / "project.yaml") if (_apdir(folder) / "project.yaml").exists() else None
    pid = str(existing.get("id")) if existing and existing.get("id") else new_id()
    if pid in _projects:
        pid = new_id()
    db.register_project(pid, folder)
    if existing is None or existing.get("id") != pid:
        cfg = (existing or {}) | {"id": pid}
        for k in ("name", "color", "description"):
            if not cfg.get(k) and data.get(k):
                cfg[k] = data[k]
        cfg.setdefault("paused", False)
        cfg.setdefault("inbox", DEFAULT_INBOX)
        _write_yaml(_apdir(folder) / "project.yaml", cfg, "Agents project: https://github.com/dfoerderreuther/agents")
    row = next(r for r in db.list_project_registry() if r["id"] == pid)
    _projects[pid] = _load(pid, folder, row["position"])
    ensure_project_readme(_projects[pid])
    _notify(pid)
    return get_project(pid)


def update_project(project_id: str, data: dict) -> dict:
    p = _projects[project_id]
    for k in ("name", "color", "description", "paused", "inbox", "max_runtime", "shutdown_timeout"):
        if k in data:
            p[k] = data[k]
    _save_project(p)
    _reload(project_id)
    return get_project(project_id)


def unregister_project(project_id: str) -> None:
    """Forget the project; its folder and .agentsproject stay on disk."""
    db.unregister_project(project_id)
    _projects.pop(project_id, None)


def reorder_projects(ids: list[str]) -> None:
    for i, pid in enumerate(ids):
        if pid in _projects:
            _projects[pid]["position"] = i
            db.set_project_position(pid, i)


# --- nodes -----------------------------------------------------------------------------
def _nodes(kind: str | None = None) -> list[dict]:
    out = [n for p in _projects.values() for n in p["_nodes"].values() if kind is None or (n["kind"] == "trigger") == (kind == "trigger")]
    return sorted(out, key=lambda n: (_projects[n["project_id"]]["position"], n["position"], n["name"].lower()))


def list_agents() -> list[dict]:
    """Agent and shell nodes (everything that runs)."""
    return [dict(n) for n in _nodes("runnable")]


def list_triggers(source_id: str | None = None) -> list[dict]:
    return [dict(n) for n in _nodes("trigger") if source_id is None or n["source_id"] == source_id]


def get_node(node_id: str | None) -> dict | None:
    for p in _projects.values():
        n = p["_nodes"].get(node_id or "")
        if n:
            return dict(n)
    return None


def get_agent(node_id: str | None) -> dict | None:
    n = get_node(node_id)
    return n if n and n["kind"] != "trigger" else None


def get_trigger(node_id: str | None) -> dict | None:
    n = get_node(node_id)
    return n if n and n["kind"] == "trigger" else None


def _unique_slug(p: dict, name: str, exclude_id: str | None = None) -> str:
    base = slugify(name)
    taken = {n["slug"] for n in p["_nodes"].values() if n["id"] != exclude_id}
    slug, i = base, 2
    while slug in taken:
        slug, i = f"{base}-{i}", i + 1
    return slug


_RUNNABLE_KEYS = ("name", "color", "workdir", "command", "autostart", "shutdown_command", "open_url")
_AGENT_KEYS = ("mode", "model", "permission_mode", "allowed_tools", "keep_conversation", "notify_input", "greet", "show_tab")
_OPENROUTER_KEYS = ("output", "output_folder", "api_key", "aspect_ratio", "resolution", "duration")
_TRIGGER_KEYS = ("name", "color", "when", "pattern", "cron", "enabled")


def _config_of(p: dict, n: dict) -> dict:
    cfg: dict = {"id": n["id"], "kind": n["kind"]}
    if n["kind"] == "trigger":
        slug_of = {x["id"]: x["slug"] for x in p["_nodes"].values()}
        cfg |= {"name": n["name"], "color": n.get("color"), "when": n["when"]}
        if n["when"] == "after":
            cfg["source"] = slug_of.get(n.get("source_id") or "")
        if n["when"] in ("after", "watch", "inbox") and n.get("pattern"):
            cfg["pattern"] = n["pattern"]
        if n["when"] == "schedule":
            cfg["cron"] = n.get("cron") or ""
        if n.get("to_inbox") and n["when"] == "after":
            cfg["to_inbox"] = n["to_inbox"]  # an end node: files go into the inbox, no targets
        else:
            cfg["targets"] = [slug_of[t] for t in n.get("target_ids") or [] if t in slug_of]
        cfg["enabled"] = bool(n.get("enabled", True))
        return {k: v for k, v in cfg.items() if v is not None}
    for k in _RUNNABLE_KEYS:
        cfg[k] = n.get(k)
    if n["kind"] == "shell":
        cfg["run"] = n.get("run") or "service"
    elif n.get("mode") == "openrouter":
        for k in ("command", "autostart", "shutdown_command", "open_url"):
            cfg.pop(k, None)
        for k in ("mode", "model", "notify_input", *_OPENROUTER_KEYS):
            cfg[k] = n.get(k)
    else:
        cfg.pop("shutdown_command", None)
        cfg.pop("open_url", None)
        for k in _AGENT_KEYS:
            cfg[k] = n.get(k)
        if cfg.get("mode") not in ("headless", "github", "github_terminal"):
            for k in ("permission_mode", "allowed_tools", "keep_conversation"):
                cfg.pop(k, None)
        if cfg.get("mode") in ("headless", "github"):
            cfg.pop("greet", None)  # terminal only
        for k in ("greet", "show_tab"):
            if not cfg.get(k):
                cfg.pop(k, None)
    return {k: v for k, v in cfg.items() if v is not None}


def _save_node_config(p: dict, n: dict) -> None:
    _write_yaml(_apdir(p["folder"]) / n["slug"] / "config.yaml", _config_of(p, n))


def _save_prompt(p: dict, n: dict, field: str = "prompt") -> None:
    """prompt.md (every runnable node) or system.md (OpenRouter agents); empty removes the file."""
    path = _apdir(p["folder"]) / n["slug"] / f"{field}.md"
    text = n.get(field) or ""
    if text.strip():
        _write(path, text if text.endswith("\n") else text + "\n")
    elif path.exists():
        path.unlink()


def _workdir_of(p: dict, home_dir: str | None) -> str:
    if not home_dir:
        return "."
    folder = Path(p["folder"]).resolve()
    home = Path(home_dir).resolve()
    if home == folder:
        return "."
    if folder not in home.parents:
        raise StoreError(f"The working folder must be the project folder {folder} or a folder inside it")
    return str(home.relative_to(folder))


def create_node(project_id: str, kind: str, data: dict) -> dict:
    p = _projects.get(project_id)
    if not p:
        raise StoreError("Project not found")
    if p["error"] == "Project folder does not exist":
        raise StoreError(p["error"])
    n = {"id": new_id(), "kind": kind, "project_id": project_id, "prompt": data.get("prompt") or "",
         "system": data.get("system") or ""}
    if kind == "trigger":
        n |= {"name": data.get("name") or "trigger", "color": data.get("color"), "when": data.get("when") or "after",
              "source_id": data.get("source_id"), "target_ids": list(data.get("target_ids") or []),
              "pattern": data.get("pattern") or "", "cron": data.get("cron") or "", "enabled": data.get("enabled", True),
              "to_inbox": data.get("to_inbox")}
    else:
        n |= {k: data.get(k) for k in (*_RUNNABLE_KEYS, *_AGENT_KEYS, *_OPENROUTER_KEYS, "run")}
        n["workdir"] = _workdir_of(p, data.get("home_dir"))
    n["slug"] = _unique_slug(p, n["name"])
    _save_node_config(p, n)
    _save_prompt(p, n)
    if kind == "agent":
        _save_prompt(p, n, "system")
    if data.get("board_x") is not None:
        p["_board"]["nodes"][n["slug"]] = {"x": data["board_x"], "y": data["board_y"]}
        _save_board(p)
    _reload(project_id)
    return get_node(n["id"])


def update_node(node_id: str, data: dict) -> dict:
    cur = get_node(node_id)
    if not cur:
        raise StoreError("Node not found")
    p = _projects[cur["project_id"]]
    n = dict(p["_nodes"][node_id])
    layout_keys = {"board_x": "x", "board_y": "y", "group_id": "group", "collapsed": "collapsed"}
    layout = {layout_keys[k]: v for k, v in data.items() if k in layout_keys}
    data = {k: v for k, v in data.items() if k not in layout_keys}
    if "home_dir" in data:
        data["workdir"] = _workdir_of(p, data.pop("home_dir"))
    keys = (*_TRIGGER_KEYS, "source_id", "target_ids", "to_inbox") if n["kind"] == "trigger" else (*_RUNNABLE_KEYS, *_AGENT_KEYS, *_OPENROUTER_KEYS, "run")
    config_changed = any(k in data and data[k] != n.get(k) for k in keys)
    for k in keys:
        if k in data:
            n[k] = data[k]
    old_slug = n["slug"]
    if "name" in data and slugify(data["name"]) != slugify(cur["name"]):
        n["slug"] = _unique_slug(p, n["name"], exclude_id=node_id)
    if n["slug"] != old_slug:
        os.replace(_apdir(p["folder"]) / old_slug, _apdir(p["folder"]) / n["slug"])
        b = p["_board"]
        if old_slug in b["nodes"]:
            b["nodes"][n["slug"]] = b["nodes"].pop(old_slug)
        b["order"] = [n["slug"] if s == old_slug else s for s in b["order"]]
        p["_nodes"][node_id] = n
        _save_board(p)
        # triggers refer to nodes by slug: rewrite those that point here
        for t in p["_nodes"].values():
            if t["kind"] == "trigger" and t["id"] != node_id and (t.get("source_id") == node_id or node_id in (t.get("target_ids") or [])):
                _save_node_config(p, t)
        config_changed = True
    p["_nodes"][node_id] = n
    if config_changed:
        _save_node_config(p, n)
    if "prompt" in data and data["prompt"] != cur.get("prompt"):
        n["prompt"] = data["prompt"] or ""
        _save_prompt(p, n)
    if "system" in data and data["system"] != cur.get("system"):
        n["system"] = data["system"] or ""
        _save_prompt(p, n, "system")
    if layout:
        entry = p["_board"]["nodes"].setdefault(n["slug"], {})
        for k, v in layout.items():
            if v is None:
                entry.pop(k, None)
            else:
                entry[k] = round(v) if isinstance(v, float) else v
        _save_board(p)
    _reload(cur["project_id"])
    return get_node(node_id)


def delete_node(node_id: str) -> None:
    cur = get_node(node_id)
    if not cur:
        return
    p = _projects[cur["project_id"]]
    shutil.rmtree(_apdir(p["folder"]) / cur["slug"], ignore_errors=True)
    p["_nodes"].pop(node_id, None)
    p["_board"]["nodes"].pop(cur["slug"], None)
    p["_board"]["order"] = [s for s in p["_board"]["order"] if s != cur["slug"]]
    _save_board(p)
    # drop references from triggers (a trigger without source or targets stays, inert)
    for t in p["_nodes"].values():
        if t["kind"] == "trigger" and (t.get("source_id") == node_id or node_id in (t.get("target_ids") or [])):
            t["source_id"] = None if t.get("source_id") == node_id else t.get("source_id")
            t["target_ids"] = [x for x in t.get("target_ids") or [] if x != node_id]
            _save_node_config(p, t)
    _session_path(p, node_id).unlink(missing_ok=True)
    _reload(cur["project_id"])


def reorder_nodes(ids: list[str]) -> None:
    by_project: dict[str, list[str]] = {}
    for nid in ids:
        n = get_node(nid)
        if n:
            by_project.setdefault(n["project_id"], []).append(n["slug"])
    for pid, slugs in by_project.items():
        _projects[pid]["_board"]["order"] = slugs
        _save_board(_projects[pid])
        _reload(pid)


def set_claude_session(node_id: str, session: str | None) -> None:
    set_session(node_id, session)


def _session_path(project: dict, node_id: str) -> Path:
    return _apdir(project["folder"]) / ".runtime" / "conversations" / f"{node_id}.yaml"


def runtime_dir(project: dict) -> Path:
    """.agentsproject/.runtime: run state, kept out of git."""
    root = _apdir(project["folder"])
    gi = root / ".gitignore"
    text = _read_text(gi)
    if ".runtime/" not in text.splitlines():
        _write(gi, text + ("" if not text or text.endswith("\n") else "\n") + ".runtime/\n")
    return root / ".runtime"


def session_state(project: dict, node_id: str) -> dict:
    return _read_yaml(_session_path(project, node_id))


def set_session(node_id: str, session: str | None, key: str = "claude_session", *, project_id: str | None = None) -> None:
    p = _projects.get(project_id) if project_id else next((p for p in _projects.values() if node_id in p["_nodes"]), None)
    if not p:
        return
    with _session_lock:
        state = session_state(p, node_id)
        if session is None:
            state.pop(key, None)
        else:
            state[key] = session
        path = _session_path(p, node_id)
        if state:
            root = _apdir(p["folder"])
            gi = root / ".gitignore"
            text = _read_text(gi)
            if ".runtime/" not in text.splitlines():
                _write(gi, text + ("" if not text or text.endswith("\n") else "\n") + ".runtime/\n")
            _write_yaml(path, state)
        else:
            path.unlink(missing_ok=True)
        if node_id in p["_nodes"]:
            p["_nodes"][node_id][key] = session


# --- auto layout -----------------------------------------------------------------------
def auto_layout(project_id: str, sizes: dict[str, tuple[float, float]] | None = None) -> dict:
    """Arrange the nodes outside groups (app/layout.py); groups and their members are left as they are.
    sizes: node id -> (width, height) as measured by the board, where known."""
    from .layout import layout

    p = _projects.get(project_id)
    if not p:
        raise StoreError("Project not found")
    nodes = [{"id": n["id"], "kind": n["kind"], "group_id": n.get("group_id"), "source_id": n.get("source_id"),
              "target_ids": n.get("target_ids") or []}
             for n in sorted(p["_nodes"].values(), key=lambda n: (n.get("position", 10_000), n["name"].lower()))]
    board = p["_board"]
    node_pos = layout(nodes, board["groups"], sizes)
    for n in p["_nodes"].values():
        if n["id"] in node_pos:
            entry = board["nodes"].setdefault(n["slug"], {})
            entry["x"], entry["y"] = node_pos[n["id"]]
            entry.pop("group", None)  # only loose nodes (or members of a group that no longer exists) move
    _save_board(p)
    _reload(project_id)
    return {"nodes": len(node_pos), "groups": 0}


# --- board groups ----------------------------------------------------------------------
def list_groups() -> list[dict]:
    return [g | {"project_id": p["id"]} for p in _projects.values() for g in p["_board"]["groups"]]


def get_group(group_id: str) -> dict | None:
    return next((g for g in list_groups() if g["id"] == group_id), None)


def create_group(project_id: str, data: dict) -> dict:
    p = _projects.get(project_id)
    if not p:
        raise StoreError("Project not found")
    g = {"id": new_id(), **{k: data[k] for k in ("name", "color", "x", "y", "width", "height")}}
    if (data.get("description") or "").strip():
        g["description"] = data["description"].strip()
    p["_board"]["groups"].append(g)
    _save_board(p)
    _reload(project_id)
    return g | {"project_id": project_id}


def update_group(group_id: str, data: dict) -> dict | None:
    for p in _projects.values():
        for g in p["_board"]["groups"]:
            if g["id"] == group_id:
                # collapsing or expanding leaves the neighbours where they are: an open group lies on top
                # of the collapsed ones next to it
                g.update({k: v for k, v in data.items() if k in ("name", "color", "description", "x", "y", "width", "height", "collapsed")})
                if not g.get("collapsed"):
                    g.pop("collapsed", None)
                if "description" in g:
                    g["description"] = (g["description"] or "").strip()
                    if not g["description"]:
                        g.pop("description")
                _save_board(p)
                _reload(p["id"])
                return g | {"project_id": p["id"]}
    return None


def delete_group(group_id: str) -> None:
    """Remove the frame; members keep their place (positions made absolute)."""
    for p in _projects.values():
        g = next((g for g in p["_board"]["groups"] if g["id"] == group_id), None)
        if not g:
            continue
        for entry in p["_board"]["nodes"].values():
            if entry.get("group") == group_id:
                entry["x"] = (entry.get("x") or 0) + g["x"]
                entry["y"] = (entry.get("y") or 0) + g["y"]
                entry.pop("group", None)
        p["_board"]["groups"].remove(g)
        _save_board(p)
        _reload(p["id"])
        return


# --- migration from the database (versions before .agentsproject) -------------------------
def _migrate_legacy(row: dict) -> None:
    pid, folder = row["id"], row["folder"]
    done = set(db.get_setting("migrated_projects", []))
    if pid in done or not Path(folder).is_dir():
        return
    if (_apdir(folder) / "project.yaml").exists():
        db.set_setting("migrated_projects", sorted(done | {pid}))
        return
    legacy = db.legacy_project(pid)
    if not legacy:
        return
    log.info("migrating project %s to %s", legacy["project"]["name"], _apdir(folder))
    proj = legacy["project"]
    p = {"id": pid, "folder": folder, "position": row["position"], "_nodes": {}, "_board": {"nodes": {}, "groups": [], "order": []},
         "name": proj["name"], "color": proj["color"], "description": proj.get("description"), "paused": bool(proj.get("paused")),
         "inbox": DEFAULT_INBOX}
    _save_project(p)
    for g in legacy["groups"]:
        p["_board"]["groups"].append({k: g[k] for k in ("id", "name", "color", "x", "y", "width", "height")})
    for a in legacy["agents"]:
        kind = "shell" if a["mode"] == "shell" else "agent"
        n = {"id": a["id"], "kind": kind, "project_id": pid, "name": a["name"], "color": a["color"],
             "workdir": _legacy_workdir(p, a["home_dir"]), "command": a["command"],
             "autostart": bool(a["autostart"]), "prompt": "",
             "mode": a["mode"] if kind == "agent" else "shell", "run": "service", "model": a.get("model"),
             "permission_mode": a.get("permission_mode"), "allowed_tools": a.get("allowed_tools"),
             "keep_conversation": bool(a.get("keep_conversation", 1)), "notify_input": a.get("notify_input") or "auto"}
        n["slug"] = _unique_slug(p, n["name"])
        p["_nodes"][n["id"]] = n
        layout = {"x": round(a["board_x"]) if a["board_x"] is not None else None, "y": round(a["board_y"]) if a["board_y"] is not None else None, "group": a["group_id"], "collapsed": bool(a["collapsed"]) or None}
        p["_board"]["nodes"][n["slug"]] = {k: v for k, v in layout.items() if v is not None}
    for a in legacy["agents"]:
        if a["cron_expr"] and (a["cron_prompt"] or "").strip():  # the schedule becomes a trigger node
            # The scheduled prompt is the agent's work: it becomes the agent's prompt.md, and the
            # trigger just runs it (unless the agent already has a prompt of its own).
            agent = p["_nodes"].get(a["id"])
            own = agent is not None and not (agent.get("prompt") or "").strip()
            if own:
                agent["prompt"] = a["cron_prompt"]
            t = {"id": new_id(), "kind": "trigger", "project_id": pid, "name": f"{a['name']} schedule", "when": "schedule",
                 "cron": a["cron_expr"], "target_ids": [a["id"]], "enabled": bool(a["cron_enabled"]),
                 "prompt": "" if own else a["cron_prompt"]}
            t["slug"] = _unique_slug(p, t["name"])
            p["_nodes"][t["id"]] = t
            if a["board_x"] is not None and not a["group_id"]:
                p["_board"]["nodes"][t["slug"]] = {"x": round(a["board_x"]) - 260, "y": round(a["board_y"]) + 10}
    for tr in legacy["triggers"]:
        srcn, tgtn = p["_nodes"].get(tr["source_id"]), p["_nodes"].get(tr["target_id"])
        if not srcn or not tgtn:
            continue
        t = {"id": tr["id"], "kind": "trigger", "project_id": pid, "name": f"{srcn['name']} to {tgtn['name']}", "when": "after",
             "source_id": srcn["id"], "target_ids": [tgtn["id"]], "pattern": tr["pattern"], "enabled": bool(tr["enabled"]),
             "prompt": tr["prompt"]}
        t["slug"] = _unique_slug(p, t["name"])
        p["_nodes"][t["id"]] = t
        a, b = legacy_agent_pos(legacy, srcn["id"]), legacy_agent_pos(legacy, tgtn["id"])
        if a and b:
            p["_board"]["nodes"][t["slug"]] = {"x": round((a[0] + b[0]) / 2), "y": round((a[1] + b[1]) / 2) + 130}
    for n in p["_nodes"].values():
        _save_node_config(p, n)
        _save_prompt(p, n)
    _save_board(p)
    db.set_setting("migrated_projects", sorted(done | {pid}))


def _legacy_workdir(p: dict, home_dir: str | None) -> str:
    try:
        return _workdir_of(p, home_dir)
    except StoreError:
        log.warning("agent folder %s is outside project %s; using the project folder", home_dir, p["folder"])
        return "."


def legacy_agent_pos(legacy: dict, agent_id: str) -> tuple[float, float] | None:
    a = next((a for a in legacy["agents"] if a["id"] == agent_id), None)
    if not a or a["board_x"] is None or a["group_id"]:
        return None
    return a["board_x"], a["board_y"]

