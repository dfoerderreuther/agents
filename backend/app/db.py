import json
import sqlite3
import time
import uuid
from contextlib import contextmanager

from .config import DB_PATH

FIELDS = [
    "id", "name", "color", "home_dir", "command", "autostart", "collapsed",
    "cron_enabled", "cron_expr", "cron_prompt", "position", "created_at", "project_id",
    "board_x", "board_y", "group_id",
    # headless agents: mode "headless" runs `claude -p` per prompt instead of a terminal
    "mode", "permission_mode", "allowed_tools", "keep_conversation", "claude_session",
    "model",  # passed as --model unless the command sets one
    "notify_input",  # "auto" (scheduled or triggered agents) | "on" | "off"
]
# Board groups: purely visual frames. Members store board_x/board_y relative to the group.
GROUP_FIELDS = ["id", "name", "color", "project_id", "x", "y", "width", "height", "created_at"]
# paused: nothing in the project starts on its own (schedules, triggers, autostart).
PROJECT_FIELDS = ["id", "name", "color", "folder", "description", "position", "created_at", "paused"]
TRIGGER_FIELDS = ["id", "source_id", "target_id", "pattern", "prompt", "enabled", "created_at"]
BOOL_FIELDS = {"autostart", "collapsed", "cron_enabled", "keep_conversation"}


@contextmanager
def conn():
    c = sqlite3.connect(DB_PATH)
    c.row_factory = sqlite3.Row
    try:
        yield c
        c.commit()
    finally:
        c.close()


def init() -> None:
    with conn() as c:
        c.execute(
            """CREATE TABLE IF NOT EXISTS agents (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                color TEXT NOT NULL,
                home_dir TEXT NOT NULL,
                command TEXT NOT NULL DEFAULT 'claude',
                autostart INTEGER NOT NULL DEFAULT 0,
                collapsed INTEGER NOT NULL DEFAULT 0,
                cron_enabled INTEGER NOT NULL DEFAULT 0,
                cron_expr TEXT,
                cron_prompt TEXT,
                position INTEGER NOT NULL DEFAULT 0,
                created_at REAL NOT NULL
            )"""
        )
        c.execute(
            """CREATE TABLE IF NOT EXISTS projects (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                color TEXT NOT NULL,
                folder TEXT NOT NULL UNIQUE,
                description TEXT,
                position INTEGER NOT NULL DEFAULT 0,
                created_at REAL NOT NULL
            )"""
        )
        c.execute(
            """CREATE TABLE IF NOT EXISTS triggers (
                id TEXT PRIMARY KEY,
                source_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
                target_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
                pattern TEXT NOT NULL,
                prompt TEXT NOT NULL,
                copy_to_inbox INTEGER NOT NULL DEFAULT 1,
                enabled INTEGER NOT NULL DEFAULT 1,
                created_at REAL NOT NULL
            )"""
        )
        c.execute(
            """CREATE TABLE IF NOT EXISTS groups (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                color TEXT NOT NULL,
                project_id TEXT REFERENCES projects(id),
                x REAL NOT NULL, y REAL NOT NULL,
                width REAL NOT NULL, height REAL NOT NULL,
                created_at REAL NOT NULL
            )"""
        )
        c.execute("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
        # migrations for databases created by earlier versions
        cols = {r["name"] for r in c.execute("PRAGMA table_info(agents)")}
        if "project_id" not in cols:
            c.execute("ALTER TABLE agents ADD COLUMN project_id TEXT REFERENCES projects(id)")
        if "board_x" not in cols:
            c.execute("ALTER TABLE agents ADD COLUMN board_x REAL")
            c.execute("ALTER TABLE agents ADD COLUMN board_y REAL")
        if "group_id" not in cols:
            c.execute("ALTER TABLE agents ADD COLUMN group_id TEXT REFERENCES groups(id)")
        if "mode" not in cols:
            c.execute("ALTER TABLE agents ADD COLUMN mode TEXT NOT NULL DEFAULT 'terminal'")
            c.execute("ALTER TABLE agents ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'acceptEdits'")
            c.execute("ALTER TABLE agents ADD COLUMN allowed_tools TEXT")
            c.execute("ALTER TABLE agents ADD COLUMN keep_conversation INTEGER NOT NULL DEFAULT 1")
            c.execute("ALTER TABLE agents ADD COLUMN claude_session TEXT")
        if "model" not in cols:
            c.execute("ALTER TABLE agents ADD COLUMN model TEXT")
        pcols = {r["name"] for r in c.execute("PRAGMA table_info(projects)")}
        if "paused" not in pcols:
            c.execute("ALTER TABLE projects ADD COLUMN paused INTEGER NOT NULL DEFAULT 0")
        if "notify_input" not in cols:
            c.execute("ALTER TABLE agents ADD COLUMN notify_input TEXT NOT NULL DEFAULT 'auto'")


def get_setting(key: str, default=None):
    with conn() as c:
        row = c.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
    return json.loads(row["value"]) if row else default


def set_setting(key: str, value) -> None:
    with conn() as c:
        c.execute(
            "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, json.dumps(value)),
        )


def _row(r: sqlite3.Row | None) -> dict | None:
    if r is None:
        return None
    d = dict(r)
    for f in BOOL_FIELDS:
        d[f] = bool(d[f])
    return d


def list_agents() -> list[dict]:
    with conn() as c:
        return [_row(r) for r in c.execute("SELECT * FROM agents ORDER BY position, created_at")]


def get_agent(agent_id: str) -> dict | None:
    with conn() as c:
        return _row(c.execute("SELECT * FROM agents WHERE id = ?", (agent_id,)).fetchone())


def create_agent(data: dict) -> dict:
    with conn() as c:
        pos = c.execute("SELECT COALESCE(MAX(position), -1) + 1 FROM agents").fetchone()[0]
    defaults = {"mode": "terminal", "permission_mode": "acceptEdits", "keep_conversation": True, "notify_input": "auto"}
    row = {f: None for f in FIELDS} | defaults | {k: v for k, v in data.items() if v is not None or k not in defaults}
    row.update(id=uuid.uuid4().hex[:12], position=pos, created_at=time.time())
    with conn() as c:
        c.execute(
            f"INSERT INTO agents ({', '.join(FIELDS)}) VALUES ({', '.join('?' * len(FIELDS))})",
            [int(bool(row[f])) if f in BOOL_FIELDS else row[f] for f in FIELDS],
        )
    return get_agent(row["id"])


def update_agent(agent_id: str, data: dict) -> dict | None:
    data = {k: v for k, v in data.items() if k in FIELDS and k not in {"id", "created_at"}}
    if data:
        sets = ", ".join(f"{k} = ?" for k in data)
        vals = [int(bool(v)) if k in BOOL_FIELDS else v for k, v in data.items()]
        with conn() as c:
            c.execute(f"UPDATE agents SET {sets} WHERE id = ?", [*vals, agent_id])
    return get_agent(agent_id)


def delete_agent(agent_id: str) -> None:
    with conn() as c:
        c.execute("DELETE FROM agents WHERE id = ?", (agent_id,))


# --- projects ------------------------------------------------------------------
def list_projects() -> list[dict]:
    with conn() as c:
        return [_project(r) for r in c.execute("SELECT * FROM projects ORDER BY position, created_at")]


def get_project(project_id: str) -> dict | None:
    with conn() as c:
        return _project(c.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone())


def _project(r: sqlite3.Row | None) -> dict | None:
    if r is None:
        return None
    d = dict(r)
    d["paused"] = bool(d.get("paused"))
    return d


def project_paused(agent: dict | None) -> bool:
    """True when the agent belongs to a paused project."""
    if not agent or not agent.get("project_id"):
        return False
    p = get_project(agent["project_id"])
    return bool(p and p["paused"])


def create_project(data: dict) -> dict:
    with conn() as c:
        pos = c.execute("SELECT COALESCE(MAX(position), -1) + 1 FROM projects").fetchone()[0]
        row = {f: None for f in PROJECT_FIELDS} | {"paused": 0} | data
        row.update(id=uuid.uuid4().hex[:12], position=pos, created_at=time.time())
        c.execute(
            f"INSERT INTO projects ({', '.join(PROJECT_FIELDS)}) VALUES ({', '.join('?' * len(PROJECT_FIELDS))})",
            [row[f] for f in PROJECT_FIELDS],
        )
    return get_project(row["id"])


def update_project(project_id: str, data: dict) -> dict | None:
    data = {k: v for k, v in data.items() if k in PROJECT_FIELDS and k not in {"id", "created_at"}}
    if data:
        with conn() as c:
            c.execute(
                f"UPDATE projects SET {', '.join(f'{k} = ?' for k in data)} WHERE id = ?",
                [int(v) if k == "paused" else v for k, v in data.items()] + [project_id],
            )
    return get_project(project_id)


def delete_project(project_id: str) -> None:
    with conn() as c:
        c.execute("DELETE FROM projects WHERE id = ?", (project_id,))


def project_agent_count(project_id: str) -> int:
    with conn() as c:
        return c.execute("SELECT COUNT(*) FROM agents WHERE project_id = ?", (project_id,)).fetchone()[0]


# --- triggers --------------------------------------------------------------------
def _trigger(r: sqlite3.Row | None) -> dict | None:
    if r is None:
        return None
    d = dict(r)
    d["enabled"] = bool(d["enabled"])
    return d


def list_triggers(source_id: str | None = None) -> list[dict]:
    with conn() as c:
        if source_id:
            rows = c.execute("SELECT * FROM triggers WHERE source_id = ? ORDER BY created_at", (source_id,))
        else:
            rows = c.execute("SELECT * FROM triggers ORDER BY created_at")
        return [_trigger(r) for r in rows]


def get_trigger(trigger_id: str) -> dict | None:
    with conn() as c:
        return _trigger(c.execute("SELECT * FROM triggers WHERE id = ?", (trigger_id,)).fetchone())


def create_trigger(data: dict) -> dict:
    row = {f: None for f in TRIGGER_FIELDS} | data
    row.update(id=uuid.uuid4().hex[:12], created_at=time.time())
    with conn() as c:
        c.execute(
            f"INSERT INTO triggers ({', '.join(TRIGGER_FIELDS)}) VALUES ({', '.join('?' * len(TRIGGER_FIELDS))})",
            [int(bool(row[f])) if f == "enabled" else row[f] for f in TRIGGER_FIELDS],
        )
    return get_trigger(row["id"])


def update_trigger(trigger_id: str, data: dict) -> dict | None:
    data = {k: v for k, v in data.items() if k in {"pattern", "prompt", "enabled"}}
    if data:
        vals = [int(bool(v)) if k == "enabled" else v for k, v in data.items()]
        with conn() as c:
            c.execute(f"UPDATE triggers SET {', '.join(f'{k} = ?' for k in data)} WHERE id = ?", [*vals, trigger_id])
    return get_trigger(trigger_id)


def delete_trigger(trigger_id: str) -> None:
    with conn() as c:
        c.execute("DELETE FROM triggers WHERE id = ?", (trigger_id,))


def delete_triggers_for_agent(agent_id: str) -> None:
    with conn() as c:
        c.execute("DELETE FROM triggers WHERE source_id = ? OR target_id = ?", (agent_id, agent_id))


# --- groups ----------------------------------------------------------------------------
def list_groups() -> list[dict]:
    with conn() as c:
        return [dict(r) for r in c.execute("SELECT * FROM groups ORDER BY created_at")]


def get_group(group_id: str) -> dict | None:
    with conn() as c:
        r = c.execute("SELECT * FROM groups WHERE id = ?", (group_id,)).fetchone()
    return dict(r) if r else None


def create_group(data: dict) -> dict:
    row = {f: None for f in GROUP_FIELDS} | data
    row["id"] = uuid.uuid4().hex[:12]
    row["created_at"] = time.time()
    with conn() as c:
        c.execute(
            f"INSERT INTO groups ({', '.join(GROUP_FIELDS)}) VALUES ({', '.join('?' * len(GROUP_FIELDS))})",
            [row[f] for f in GROUP_FIELDS],
        )
    return get_group(row["id"])


def update_group(group_id: str, data: dict) -> dict | None:
    data = {k: v for k, v in data.items() if k in GROUP_FIELDS and k not in {"id", "created_at"}}
    if data:
        with conn() as c:
            c.execute(f"UPDATE groups SET {', '.join(f'{k} = ?' for k in data)} WHERE id = ?", [*data.values(), group_id])
    return get_group(group_id)


def delete_group(group_id: str) -> None:
    """Remove the frame; members stay where they are on the board (positions made absolute)."""
    with conn() as c:
        g = c.execute("SELECT x, y FROM groups WHERE id = ?", (group_id,)).fetchone()
        if g is None:
            return
        c.execute(
            "UPDATE agents SET board_x = board_x + ?, board_y = board_y + ?, group_id = NULL WHERE group_id = ?",
            (g["x"], g["y"], group_id),
        )
        c.execute("DELETE FROM groups WHERE id = ?", (group_id,))


def delete_groups_for_project(project_id: str) -> None:
    for g in [g for g in list_groups() if g["project_id"] == project_id]:
        delete_group(g["id"])
