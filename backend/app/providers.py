"""System-wide assistant selection and CLI agent switches."""

from . import db

DEFAULTS = {"assistant_provider": "claude", "claude_enabled": True, "github_enabled": True}


def settings() -> dict:
    return DEFAULTS | (db.get_setting("agents") or {})


def save(data: dict) -> None:
    db.set_setting("agents", settings() | {k: v for k, v in data.items() if k in DEFAULTS and v is not None})


def enabled(provider: str) -> bool:
    return bool(settings()[f"{provider}_enabled"])


def for_node(node: dict) -> str | None:
    mode = node.get("mode") or "terminal"
    return "github" if mode in ("github", "github_terminal") else "claude" if mode in ("terminal", "headless") else None


def disabled_reason(node: dict) -> str | None:
    provider = for_node(node)
    if provider and not enabled(provider):
        return f"{'GitHub Copilot' if provider == 'github' else 'Claude'} agents are disabled in Settings → Agents"
    return None
