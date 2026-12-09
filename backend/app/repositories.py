"""Repository boundaries and local exclusion preferences for a project."""

import asyncio
import json
import os
import tempfile
import threading
from pathlib import Path

from fastapi import HTTPException

ENV = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GIT_OPTIONAL_LOCKS": "0", "GIT_LITERAL_PATHSPECS": "1", "LC_ALL": "C"}
SKIP = {".git", ".agentsproject", "node_modules", ".venv", "venv", "__pycache__", "dist", "build", "target", ".cache", ".next"}
MAX_DIRS = 5000
_write_lock = threading.Lock()
DEFAULT_IGNORE = ("/.agentsproject/.runtime/", "/.agentsproject/*/runtime/")


async def run_git(root: Path, *args: str, timeout: float = 20, check: bool = True, env: dict | None = None) -> tuple[int, str, str]:
    command_env = ENV | (env or {})
    if args[0] == "check-ignore":
        command_env["GIT_LITERAL_PATHSPECS"] = "0"  # check-ignore accepts filenames, not pathspecs
    proc = await asyncio.create_subprocess_exec(
        "git", *args, cwd=root, env=command_env, stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    try:
        out, err = await asyncio.wait_for(proc.communicate(), timeout)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.communicate()
        raise HTTPException(504, f"git {args[0]} timed out")
    o, e = out.decode("utf-8", "replace"), err.decode("utf-8", "replace")
    if check and proc.returncode != 0:
        raise HTTPException(400, (e or o).strip() or f"git {args[0]} failed")
    return proc.returncode, o, e


async def git_root(folder: Path) -> Path | None:
    code, out, _ = await run_git(folder, "rev-parse", "--show-toplevel", check=False)
    return Path(out.rstrip("\n")).resolve() if code == 0 else None


def append_ignore(folder: Path, rules: list[str] | tuple[str, ...], *, force: bool = False) -> None:
    path = folder / ".gitignore"
    if path.is_symlink():
        raise HTTPException(400, "Cannot manage a symlinked .gitignore")
    with _write_lock:
        text = path.read_text(encoding="utf-8") if path.exists() else ""
        missing = [r for r in rules if force or r not in text.splitlines()]
        if missing:
            with path.open("a", encoding="utf-8") as f:
                f.write(("" if not text or text.endswith("\n") else "\n") + "\n".join(missing) + "\n")


def ensure_project_ignore(folder: str | Path) -> None:
    append_ignore(Path(folder), DEFAULT_IGNORE)


def ignore_rule(relative: str) -> str:
    if "\n" in relative or "\r" in relative:
        raise HTTPException(400, "Repository paths containing line breaks cannot be added to .gitignore")
    escaped = "".join("\\" + c if c in "\\*?[] " else c for c in relative)
    return "/" + escaped + "/"


def _preferences_path(root: Path) -> Path:
    path = root / ".agentsproject" / ".runtime" / "repositories.json"
    if root not in path.resolve().parents:
        raise HTTPException(400, "Repository preferences are outside the project")
    return path


def dismissed_repositories(root: Path) -> list[str]:
    path = _preferences_path(root)
    if not path.exists():
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (ValueError, OSError):
        return []
    return [p for p in data if isinstance(p, str)] if isinstance(data, list) else []


def dismiss_repository(root: Path, relative: str) -> None:
    ensure_project_ignore(root)
    with _write_lock:
        data = sorted(set(dismissed_repositories(root)) | {relative})
        path = _preferences_path(root)
        path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as f:
            temp = Path(f.name)
            try:
                json.dump(data, f)
                f.close()
                os.replace(temp, path)
            finally:
                temp.unlink(missing_ok=True)


async def is_submodule(parent: Path, relative: str) -> bool:
    _, entries, _ = await run_git(parent, "ls-files", "--stage", "-z", "--", relative)
    if not any(e.startswith("160000 ") and e.split("\t", 1)[-1] == relative for e in entries.split("\0") if e):
        return False
    code, config, _ = await run_git(
        parent, "config", "--file", ".gitmodules", "--null", "--get-regexp", r"^submodule\..*\.path$", check=False,
    )
    return code == 0 and any(e.partition("\n")[2] == relative for e in config.split("\0") if e)


async def repository_info(root: Path, folder: Path) -> dict | None:
    if folder == root or folder != folder.resolve() or not (folder / ".git").exists() or await git_root(folder) != folder:
        return None
    parent = await git_root(folder.parent)
    owner = parent if parent and (parent == root or root in parent.parents) else root
    relative = folder.relative_to(owner).as_posix()
    tracked = submodule = ignored = False
    if parent:
        parent_relative = folder.relative_to(parent).as_posix()
        submodule = await is_submodule(parent, parent_relative)
        _, files, _ = await run_git(parent, "ls-files", "-z", "--", parent_relative)
        tracked = bool(files)
        ignored = (await run_git(parent, "check-ignore", "-q", "--no-index", "--", parent_relative + "/", check=False))[0] == 0
    else:
        gi = owner / ".gitignore"
        rule = ignore_rule(relative)
        lines = gi.read_text(encoding="utf-8").splitlines() if gi.exists() else []
        ignored = next((line == rule for line in reversed(lines) if line in (rule, "!" + rule)), False)
    return {
        "kind": "submodule" if submodule else "repository",
        "parent": owner.relative_to(root).as_posix() if owner != root else "",
        "ignored": ignored,
        "tracked": tracked,
        "dismissed": folder.relative_to(root).as_posix() in dismissed_repositories(root),
    }


async def discover(root: Path) -> tuple[list[str], bool]:
    def candidates():
        found, count = [], 0
        for folder, dirs, _ in os.walk(root, followlinks=False):
            count += 1
            if count > MAX_DIRS:
                return found, True
            dirs[:] = sorted(d for d in dirs if d not in SKIP and not (Path(folder) / d).is_symlink())
            p = Path(folder)
            if p != root and (p / ".git").exists():
                found.append(p)
        return found, False

    folders, truncated = await asyncio.to_thread(candidates)
    found = [""] if await git_root(root) else []
    for folder in folders:
        if await git_root(folder) == folder.resolve():
            found.append(folder.relative_to(root).as_posix())
    return found, truncated


async def blocked_boundary(root: Path, relative: str, cache: dict | None = None) -> str | None:
    """Allow an intentional submodule's gitlink, never files inside another repository."""
    cache = cache if cache is not None else {}
    target = root / relative
    folder = target if target.is_dir() and not target.is_symlink() else target.parent
    while not folder.is_dir() and folder != root:
        folder = folder.parent
    if folder not in cache:
        cache[folder] = await git_root(folder)
    if root not in cache:
        cache[root] = await git_root(root)
    owner = cache[folder]
    if not owner or owner == cache[root]:
        return None
    if owner != root and root not in owner.parents:
        return "outside the selected repository"
    boundary = owner.relative_to(root).as_posix()
    if target == owner and await is_submodule(cache[root], owner.relative_to(cache[root]).as_posix()):
        return None
    return boundary
