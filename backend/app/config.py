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

API_PORT = int(os.environ.get("AGENTS_API_PORT", 8710))
AUTH_PORT = int(os.environ.get("AUTH_PORT", 8711))
WEB_PORT = int(os.environ.get("WEB_PORT", 8700))
PUBLIC_HOST = os.environ.get("PUBLIC_HOST") or "localhost"
AUTH_URL = os.environ.get("AUTH_INTERNAL_URL", f"http://127.0.0.1:{AUTH_PORT}")
HTTPS = bool(os.environ.get("HTTPS_CERT") and os.environ.get("HTTPS_KEY"))
PUBLIC_URL = os.environ.get("PUBLIC_URL") or f"{'https' if HTTPS else 'http'}://{PUBLIC_HOST}:{WEB_PORT}"
ALLOWED_ORIGINS = {PUBLIC_URL.rstrip("/")}
FS_ROOT = Path(os.environ.get("AGENTS_FS_ROOT") or Path.home()).expanduser().resolve()
DB_PATH = ROOT / "backend" / "agents.db"
SCROLLBACK_BYTES = int(os.environ.get("AGENTS_SCROLLBACK_BYTES", 512 * 1024))
