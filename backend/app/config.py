import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def _load_env() -> None:
    env = ROOT / ".env"
    if not env.exists():
        return
    for line in env.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        if value and key.strip() not in os.environ:
            os.environ[key.strip()] = value.strip()


_load_env()

AUTH_URL = os.environ.get("AUTH_INTERNAL_URL", "http://127.0.0.1:3001")
PUBLIC_URL = os.environ.get("PUBLIC_URL", "http://localhost:5173")
ALLOWED_ORIGINS = {PUBLIC_URL.rstrip("/")}
FS_ROOT = Path(os.environ.get("AGENTS_FS_ROOT") or Path.home()).expanduser().resolve()
DB_PATH = ROOT / "backend" / "agents.db"
SCROLLBACK_BYTES = int(os.environ.get("AGENTS_SCROLLBACK_BYTES", 512 * 1024))
