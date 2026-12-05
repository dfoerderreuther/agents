import json
import sqlite3
import time
from contextlib import contextmanager

from .config import DB_PATH

# Legacy tables: agents, triggers and groups lived here before the configuration moved
# into <project>/.agentsproject (see store.py). They are only read for the migration.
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
        c.execute(
            "CREATE TABLE IF NOT EXISTS node_state (node_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (node_id, key))"
        )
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


# --- project registry: which folders are projects (configuration is in the folders) ---------
def list_project_registry() -> list[dict]:
    with conn() as c:
        return [dict(r) for r in c.execute("SELECT id, folder, position FROM projects ORDER BY position, created_at")]


def register_project(project_id: str, folder: str) -> None:
    with conn() as c:
        pos = c.execute("SELECT COALESCE(MAX(position), -1) + 1 FROM projects").fetchone()[0]
        c.execute(
            "INSERT INTO projects (id, name, color, folder, position, created_at) VALUES (?, ?, '', ?, ?, ?)",
            (project_id, folder.rstrip("/").rsplit("/", 1)[-1], folder, pos, time.time()),
        )


def unregister_project(project_id: str) -> None:
    with conn() as c:
        c.execute("DELETE FROM projects WHERE id = ?", (project_id,))


def set_project_position(project_id: str, position: int) -> None:
    with conn() as c:
        c.execute("UPDATE projects SET position = ? WHERE id = ?", (position, project_id))


# --- runtime state per node (not configuration: stays out of the project folder) --------------
def get_state(node_id: str, key: str):
    with conn() as c:
        row = c.execute("SELECT value FROM node_state WHERE node_id = ? AND key = ?", (node_id, key)).fetchone()
    return json.loads(row["value"]) if row else None


def set_state(node_id: str, key: str, value) -> None:
    with conn() as c:
        if value is None:
            c.execute("DELETE FROM node_state WHERE node_id = ? AND key = ?", (node_id, key))
        else:
            c.execute(
                "INSERT INTO node_state (node_id, key, value) VALUES (?, ?, ?) "
                "ON CONFLICT(node_id, key) DO UPDATE SET value = excluded.value",
                (node_id, key, json.dumps(value)),
            )


# --- legacy tables (before .agentsproject), read once for the migration ------------------------
def legacy_project(project_id: str) -> dict | None:
    with conn() as c:
        p = c.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
        if not p or not p["color"]:
            return None
        agents = [dict(r) for r in c.execute("SELECT * FROM agents WHERE project_id = ?", (project_id,))]
        ids = {a["id"] for a in agents}
        triggers = [dict(r) for r in c.execute("SELECT * FROM triggers") if r["source_id"] in ids and r["target_id"] in ids]
        group_ids = {a["group_id"] for a in agents if a["group_id"]}
        groups = [dict(r) for r in c.execute("SELECT * FROM groups") if r["project_id"] == project_id or r["id"] in group_ids]
    return {"project": dict(p), "agents": agents, "triggers": triggers, "groups": groups}
