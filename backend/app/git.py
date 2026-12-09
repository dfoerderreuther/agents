"""Minimal git for a project folder: status, diff, commit, revert, push.

Everything else (branches, rebases, history) is left to a terminal. Paths are relative to
the project folder, which may be a sub-folder of the repository; only changes inside it
are shown or touched.
"""

import tempfile
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from .auth import require_user
from .files import _resolve, _root
from . import repositories
from .repositories import run_git as _git

router = APIRouter(prefix="/api/projects/{project_id}/git", dependencies=[Depends(require_user)])

MAX_DIFF = 512 * 1024


def _dir(project_id: str, repo: str) -> Path:
    """Folder the git commands run in: the project folder or a repository inside it."""
    _, p = _resolve(project_id, repo)
    if not p.is_dir():
        raise HTTPException(400, "Not a folder")
    return p


async def _repo(project_id: str, repo: str = "") -> tuple[Path, str] | None:
    """(working folder, its prefix inside the repo) or None when not a git repository."""
    root = _dir(project_id, repo)
    code, out, _ = await _git(root, "rev-parse", "--show-prefix", check=False)
    return (root, out.strip()) if code == 0 else None


def _rel_in(project_id: str, root: Path, path: str) -> str:
    """Path relative to the working folder; rejects anything outside it."""
    parts = [x for x in (path or "").split("/") if x not in ("", ".")]
    if not parts or ".." in parts or "\x00" in path:
        raise HTTPException(400, "Invalid path")
    p = root.joinpath(*parts[:-1]).resolve() / parts[-1]
    if root not in p.parents:
        raise HTTPException(400, "Path is outside the repository folder")
    return str(p.relative_to(root))


@router.get("/repos")
async def repos(project_id: str):
    """The agents repository and independently managed repositories below it."""
    root = _root(project_id)
    found, truncated = await repositories.discover(root)
    return {"repos": found, "truncated": truncated}


@router.post("/init")
async def init_repository(project_id: str):
    root = _root(project_id)
    owner = await repositories.git_root(root)
    if owner and owner != root:
        raise HTTPException(409, "The project is already inside another repository; initialize its own Git root in a terminal")
    repositories.ensure_project_ignore(root)
    await _git(root, "init")
    return await repos(project_id)


class RepositoryIn(BaseModel):
    repo: str = Field(min_length=1)
    untrack: bool = False


async def _nested(project_id: str, relative: str) -> tuple[Path, Path, dict]:
    root, folder = _resolve(project_id, relative)
    info = await repositories.repository_info(root, folder) if folder.is_dir() else None
    if not info:
        raise HTTPException(400, "Select a nested Git repository root")
    return root, folder, info


@router.post("/exclude")
async def exclude_repository(project_id: str, body: RepositoryIn):
    root, folder, info = await _nested(project_id, body.repo)
    if info["kind"] == "submodule":
        raise HTTPException(409, "This is an intentional submodule; its parent tracks the commit reference")
    if info["tracked"] and not body.untrack:
        raise HTTPException(409, "Files are already tracked or staged in the parent; confirm removing them from its index")
    owner = root / info["parent"]
    relative = folder.relative_to(owner).as_posix()
    repositories.append_ignore(owner, [repositories.ignore_rule(relative)], force=not info["ignored"])
    if info["tracked"]:
        await _git(owner, "rm", "--cached", "-r", "-f", "--ignore-unmatch", "--", relative)
    return await repositories.repository_info(root, folder)


@router.post("/dismiss")
async def dismiss_repository(project_id: str, body: RepositoryIn):
    root, folder, _ = await _nested(project_id, body.repo)
    repositories.dismiss_repository(root, folder.relative_to(root).as_posix())
    return await repositories.repository_info(root, folder)


async def _changes(root: Path, prefix: str) -> list[dict]:
    _, out, _ = await _git(root, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ".")
    items, parts, i = [], out.split("\0"), 0
    while i < len(parts):
        rec = parts[i]
        i += 1
        if len(rec) < 4:
            continue
        x, y, path = rec[0], rec[1], rec[3:]
        orig = None
        if x in "RC":  # rename/copy: the next field is the original path
            orig = parts[i]
            i += 1
        strip = lambda p: p[len(prefix):] if prefix and p.startswith(prefix) else p
        if x == "?":
            status = "untracked"
        elif "U" in (x, y) or (x, y) in (("A", "A"), ("D", "D")):
            status = "conflict"
        elif "D" in (x, y):
            status = "deleted"
        elif x == "A":
            status = "added"
        elif x == "R":
            status = "renamed"
        else:
            status = "modified"
        items.append({
            "path": strip(path), "orig": strip(orig) if orig else None, "status": status,
            "staged": x not in " ?", "index_removed": x == "D" and y == " ",
        })
    items.sort(key=lambda c: c["path"].lower())
    cache = {}
    for item in items:
        for path in (item["path"], item["orig"]):
            if path:
                boundary = await repositories.blocked_boundary(root, path, cache)
                if boundary:
                    if item["index_removed"]:
                        item["untracking"] = True
                    else:
                        item["blocked"] = f"Managed by repository {boundary}; select that repository in Git"
                    break
    return items


@router.get("/status")
async def status(project_id: str, repo: str = ""):
    info = await _repo(project_id, repo)
    if not info:
        return {"repo": False}
    root, prefix = info
    _, branch, _ = await _git(root, "rev-parse", "--abbrev-ref", "HEAD", check=False)
    code, head, _ = await _git(root, "log", "-1", "--format=%H%x00%h%x00%s%x00%an%x00%ct", check=False)
    head_info = None
    if code == 0 and head.strip():
        h, short, subject, author, ts = head.rstrip("\n").split("\0")
        head_info = {"hash": h, "short": short, "subject": subject, "author": author, "time": int(ts)}
    ahead = behind = None
    code, upstream, _ = await _git(root, "rev-parse", "--abbrev-ref", "@{upstream}", check=False)
    upstream = upstream.strip() if code == 0 else None
    if upstream:
        _, counts, _ = await _git(root, "rev-list", "--left-right", "--count", "HEAD...@{upstream}", check=False)
        if counts.strip():
            ahead, behind = (int(n) for n in counts.split())
    return {
        "repo": True,
        "branch": branch.strip(),
        "head": head_info,
        "upstream": upstream,
        "ahead": ahead,
        "behind": behind,
        "changes": await _changes(root, prefix),
    }


@router.get("/diff")
async def diff(project_id: str, path: str, repo: str = ""):
    info = await _repo(project_id, repo)
    if not info:
        raise HTTPException(400, "Not a git repository")
    root, prefix = info
    rel = _rel_in(project_id, root, path)
    change = next((c for c in await _changes(root, prefix) if c["path"] == rel), None)
    if change and change["status"] == "untracked":
        _, out, _ = await _git(root, "diff", "--no-index", "--", "/dev/null", rel, check=False)
    else:
        has_head = (await _git(root, "rev-parse", "--verify", "-q", "HEAD", check=False))[0] == 0
        args = ["diff", "HEAD", "-M"] if has_head else ["diff", "--cached"]
        paths = [rel] + ([change["orig"]] if change and change["orig"] else [])
        _, out, _ = await _git(root, *args, "--", *paths, check=False)
    truncated = len(out) > MAX_DIFF
    return {"path": rel, "diff": out[:MAX_DIFF], "truncated": truncated}


class CommitIn(BaseModel):
    repo: str = ""
    message: str = Field(min_length=1, max_length=10000)
    paths: list[str] = Field(min_length=1)


async def _selected(project_id: str, repo: str, paths: list[str]) -> tuple[Path, list[dict]]:
    info = await _repo(project_id, repo)
    if not info:
        raise HTTPException(400, "Not a git repository")
    root, prefix = info
    by_path = {c["path"]: c for c in await _changes(root, prefix)}
    picked = []
    for p in paths:
        _rel_in(project_id, root, p)  # rejects paths outside the folder
        if p not in by_path:
            raise HTTPException(409, f"{p} has no changes (refresh)")
        if by_path[p].get("blocked"):
            raise HTTPException(409, by_path[p]["blocked"])
        picked.append(by_path[p])
    return root, picked


@router.post("/commit")
async def commit(project_id: str, body: CommitIn):
    root, picked = await _selected(project_id, body.repo, body.paths)
    paths = sorted({x for c in picked for x in (c["path"], c["orig"]) if x})
    removed = [c["path"] for c in picked if c["index_removed"]]
    if removed:
        # A path-only commit reads the working tree and would re-add files kept on disk
        # after "stop tracking". A temporary index also preserves unrelated staged work.
        with tempfile.TemporaryDirectory() as temp:
            env = {"GIT_INDEX_FILE": str(Path(temp) / "index")}
            has_head = (await _git(root, "rev-parse", "--verify", "-q", "HEAD", check=False))[0] == 0
            await _git(root, "read-tree", "HEAD" if has_head else "--empty", env=env)
            normal = [p for p in paths if p not in removed]
            if normal:
                await _git(root, "add", "-A", "--", *normal, env=env)
            await _git(root, "update-index", "--force-remove", "--", *removed, env=env)
            await _git(root, "commit", "-q", "-m", body.message.strip(), env=env)
            await _git(root, "reset", "-q", "HEAD", "--", *paths)
    else:
        await _git(root, "add", "-A", "--", *paths)
        await _git(root, "commit", "-q", "-m", body.message.strip(), "--", *paths)
    return await status(project_id, body.repo)


class PathsIn(BaseModel):
    repo: str = ""
    paths: list[str] = Field(min_length=1)


@router.post("/revert")
async def revert(project_id: str, body: PathsIn):
    """Throw away uncommitted changes: tracked files go back to HEAD, new files are deleted."""
    root, picked = await _selected(project_id, body.repo, body.paths)
    for c in picked:
        if c.get("untracking"):
            await _git(root, "restore", "--source=HEAD", "--staged", "--", c["path"])
            continue
        if c["status"] in ("untracked", "added") or c["status"] == "renamed":
            await _git(root, "rm", "-q", "--cached", "--ignore-unmatch", "-f", "--", c["path"])
            f = root / c["path"]
            if f.is_file() or f.is_symlink():
                f.unlink()
        if c["status"] == "renamed" and c["orig"]:
            await _git(root, "restore", "--source=HEAD", "--staged", "--worktree", "--", c["orig"])
        elif c["status"] not in ("untracked", "added", "renamed"):
            await _git(root, "restore", "--source=HEAD", "--staged", "--worktree", "--", c["path"])
    return await status(project_id, body.repo)


@router.post("/push")
async def push(project_id: str, repo: str = ""):
    info = await _repo(project_id, repo)
    if not info:
        raise HTTPException(400, "Not a git repository")
    root, _ = info
    has_upstream = (await _git(root, "rev-parse", "--abbrev-ref", "@{upstream}", check=False))[0] == 0
    args = ["push"] if has_upstream else ["push", "-u", "origin", "HEAD"]
    _, out, err = await _git(root, *args, timeout=120)
    return {"output": (out + err).strip(), "status": await status(project_id, repo)}
