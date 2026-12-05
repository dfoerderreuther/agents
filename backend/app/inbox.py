"""Project inbox: documents waiting for review.

Agents or scripts write files (usually markdown) into the project's inbox folder (project
setting, default inbox/open). The user reviews them in the Inbox tab and applies an inbox
action, which moves the file into the action's folder (e.g. Approve -> inbox/approved).
Item types (e.g. change-request, change-log) have their own actions: an item's type is the
`type:` in its markdown front matter, else the first type whose file name pattern matches;
items without a type get the inbox's default actions.
New items send a neutral ntfy notification and fire `when: inbox` triggers.
"""

import asyncio
import fnmatch
import logging
import os
import re
import shutil
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from . import notify, store
from .auth import require_user

log = logging.getLogger("agents.inbox")
router = APIRouter(prefix="/api/projects/{project_id}/inbox", dependencies=[Depends(require_user)])
POLL = 3.0
MAX_ITEMS = 2000


def _inside(root: Path, rel: str) -> Path:
    p = (root / rel).resolve()
    if p != root and root not in p.parents:
        raise HTTPException(400, f"{rel} is outside the project folder")
    return p


def _project(project_id: str) -> tuple[dict, Path]:
    project = store.get_project(project_id)
    if not project:
        raise HTTPException(404, "Project not found")
    root = Path(project["folder"]).resolve()
    if not root.is_dir():
        raise HTTPException(404, "Project folder does not exist")
    return project, root


_FRONT_TYPE = re.compile(r"^type:\s*['\"]?([^'\"\n]+?)['\"]?\s*$", re.M)


def _front_type(path: str) -> str | None:
    """`type:` from a markdown file's front matter (--- ... ---)."""
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            head = f.read(4096)
    except OSError:
        return None
    if not head.startswith("---"):
        return None
    end = head.find("\n---", 3)
    m = _FRONT_TYPE.search(head[3:end] if end > 0 else "")
    return m.group(1).strip() if m else None


def item_type(project: dict, name: str, path: str) -> dict | None:
    types = project["inbox"].get("types") or []
    if not types:
        return None
    if name.lower().endswith((".md", ".markdown")):
        declared = _front_type(path)
        if declared:
            t = next((t for t in types if t["name"].lower() == declared.lower()), None)
            if t:
                return t
    return next((t for t in types if t["pattern"] and fnmatch.fnmatch(name.lower(), t["pattern"].lower())), None)


def actions_for(project: dict, t: dict | None) -> list[dict]:
    return t["actions"] if t else project["inbox"]["actions"]


def items(project: dict, typed: bool = False) -> list[dict]:
    root = Path(project["folder"]).resolve()
    try:
        folder = _inside(root, project["inbox"]["folder"])
    except HTTPException:
        return []
    if not folder.is_dir():
        return []
    out = []
    for e in os.scandir(folder):
        if e.name.startswith(".") or not e.is_file():
            continue
        st = e.stat()
        item = {"name": e.name, "path": str(Path(e.path).relative_to(root)), "mtime": st.st_mtime, "size": st.st_size}
        if typed:
            t = item_type(project, e.name, e.path)
            item["type"] = t["name"] if t else None
        out.append(item)
        if len(out) >= MAX_ITEMS:
            break
    return sorted(out, key=lambda i: -i["mtime"])


def count(project: dict) -> int:
    try:
        return len(items(project))
    except OSError:
        return 0


@router.get("")
async def list_inbox(project_id: str):
    project, _ = _project(project_id)
    return {"folder": project["inbox"]["folder"], "actions": project["inbox"]["actions"],
            "types": project["inbox"].get("types") or [], "items": items(project, typed=True)}


class ActionIn(BaseModel):
    path: str = Field(min_length=1)
    action: str = Field(min_length=1)


@router.post("/action")
async def apply_action(project_id: str, body: ActionIn):
    project, root = _project(project_id)
    inbox = _inside(root, project["inbox"]["folder"])
    src = _inside(root, body.path)
    if src.parent != inbox or not src.is_file():
        raise HTTPException(404, "Not an item of this inbox")
    t = item_type(project, src.name, str(src))
    action = next((a for a in actions_for(project, t) if a["name"] == body.action), None)
    if not action:
        raise HTTPException(400, f"{body.action!r} is not an action for {t['name'] if t else 'this item'}")
    dest_dir = _inside(root, action["folder"])
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / src.name
    i = 2
    while dest.exists():
        dest = dest_dir / f"{src.stem}-{i}{src.suffix}"
        i += 1
    shutil.move(str(src), str(dest))
    _known.setdefault(project_id, set()).discard(body.path)
    log.info("inbox %s: %s -> %s", project["name"], body.path, dest.relative_to(root))
    return {"path": str(dest.relative_to(root)), "action": action["name"]}


_known: dict[str, set[str]] = {}  # project id -> inbox items seen


async def monitor() -> None:
    from . import triggers

    while True:
        await asyncio.sleep(POLL)
        try:
            for project in store.list_projects():
                pid = project["id"]
                if project.get("error") == "Project folder does not exist":
                    continue
                current = {i["path"] for i in await asyncio.to_thread(items, project)}
                known = _known.get(pid)
                _known[pid] = current
                if known is None:
                    continue  # first pass: what is there already doesn't count as new
                new = sorted(current - known)
                if not new:
                    continue
                log.info("inbox %s: %d new item(s)", project["name"], len(new))
                await notify.inbox_item(project)
                for rel in new:
                    triggers.on_inbox_item(pid, rel)
        except Exception:
            log.exception("inbox monitor")
