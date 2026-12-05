"""One-line run history per node: .agentsproject/<node>/runtime/history.log

Each line, tab-separated: start time, what started it, run time in seconds ("-" when nothing
ran), end event. Runs are Claude turns (terminal or headless), shell job runs and service
sessions; skipped or failed attempts from triggers are recorded too, with no run time.
"""
import logging
import time
from datetime import datetime
from pathlib import Path

from . import store

log = logging.getLogger("agents.history")

RUNTIME_DIR = "runtime"   # per-node runtime data, not configuration: ignored by git and the store
FILE = "history.log"
KEEP_LINES = 1000          # trimmed to this when the file grows past MAX_BYTES
MAX_BYTES = 256 * 1024
EXPECT_TTL = 600           # a queued start reason is used for a run starting within 10 min

_open: dict[str, tuple[float, str]] = {}       # node id -> (started, source)
_expect: dict[str, tuple[str, float]] = {}     # node id -> (source, when queued)


def _path(node_id: str) -> Path | None:
    n = store.get_node(node_id)
    p = store.get_project(n["project_id"]) if n else None
    if not (n and p):
        return None
    return Path(p["folder"]) / ".agentsproject" / n["slug"] / RUNTIME_DIR / FILE


def _clean(s: str) -> str:
    return " ".join(str(s).split())[:300]


def _append(node_id: str, started: float, source: str, duration: float | None, event: str) -> None:
    path = _path(node_id)
    if not path or not path.parent.parent.is_dir():  # the node's folder must exist
        return
    line = "\t".join([
        datetime.fromtimestamp(started).strftime("%Y-%m-%d %H:%M:%S"),
        _clean(source),
        "-" if duration is None else f"{duration:.1f}",
        _clean(event),
    ]) + "\n"
    try:
        path.parent.mkdir(exist_ok=True)
        with path.open("a", encoding="utf-8") as f:
            f.write(line)
        if path.stat().st_size > MAX_BYTES:
            lines = path.read_text(encoding="utf-8").splitlines(keepends=True)
            path.write_text("".join(lines[-KEEP_LINES:]), encoding="utf-8")
        _ensure_gitignore(path.parent.parent.parent)
    except OSError as e:
        log.warning("cannot write %s: %s", path, e)


def _ensure_gitignore(apdir: Path) -> None:
    """History is runtime data: keep it out of git next to the versioned configuration."""
    gi = apdir / ".gitignore"
    rule = f"*/{RUNTIME_DIR}/"   # only <node>/runtime, not a node that happens to be called "runtime"
    try:
        text = gi.read_text(encoding="utf-8") if gi.exists() else ""
        if rule not in text.split():
            old = {f"*/{FILE}", ".runtime/"}  # earlier rules
            text = "".join(l for l in text.splitlines(keepends=True) if l.strip() not in old)
            gi.write_text(text + ("" if not text or text.endswith("\n") else "\n") + rule + "\n", encoding="utf-8")
    except OSError:
        pass


def record(node_id: str, started: float, source: str, duration: float | None, event: str) -> None:
    """A complete line at once, e.g. a trigger firing."""
    _append(node_id, started, source, duration, event)


def expect(node_id: str, source: str) -> None:
    """The next run of this node is started by `source` (a trigger, schedule or the Run button)."""
    _expect[node_id] = (source, time.time())


def begin(node_id: str, default: str = "typed") -> None:
    now = time.time()
    if node_id in _open:  # a new run while one is open: the old one never reported its end
        end(node_id, "no end event")
    source, at = _expect.pop(node_id, (default, 0.0))
    _open[node_id] = (now, source if now - at < EXPECT_TTL else default)


def end(node_id: str, event: str) -> None:
    run = _open.pop(node_id, None)
    if run:
        started, source = run
        _append(node_id, started, source, time.time() - started, event)


def attempt(node_id: str, source: str, result: str) -> None:
    """A run that never started (skipped, failed before sending)."""
    _expect.pop(node_id, None)
    _append(node_id, time.time(), source, None, result)


def running(node_id: str) -> dict | None:
    run = _open.get(node_id)
    return {"at": run[0], "source": run[1]} if run else None


def read(node_id: str, limit: int = 100) -> list[dict]:
    """Newest first; the run in progress (if any) comes first with duration None and end None."""
    out: list[dict] = []
    path = _path(node_id)
    if path and path.exists():
        try:
            lines = path.read_text(encoding="utf-8").splitlines()[-limit:]
        except OSError:
            lines = []
        for line in reversed(lines):
            parts = line.split("\t")
            if len(parts) != 4:
                continue
            try:
                at = datetime.strptime(parts[0], "%Y-%m-%d %H:%M:%S").timestamp()
            except ValueError:
                continue
            out.append({"at": at, "source": parts[1], "duration": None if parts[2] == "-" else float(parts[2]), "end": parts[3]})
    run = running(node_id)
    if run:
        out.insert(0, run | {"duration": None, "end": None})
    return out[:limit]
