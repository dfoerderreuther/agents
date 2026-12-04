"""Dev entry point: `python -m app` runs uvicorn on AGENTS_API_PORT (from .env)."""

import uvicorn

from .config import API_PORT

if __name__ == "__main__":
    uvicorn.run("app.main:app", host="127.0.0.1", port=API_PORT, reload=True, reload_dirs=["app"])
