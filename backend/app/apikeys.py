"""Program-wide API keys (OpenRouter), stored in the settings table of agents.db.

Keys are write-only: the API returns a name, a short hint (last 4 characters) and timestamps,
never the key itself. `secret(id)` is for backend code that calls the provider.
"""
import time
import uuid

from . import db

SETTING = "openrouter_keys"


def _all() -> list[dict]:
    return db.get_setting(SETTING) or []


def _save(keys: list[dict]) -> None:
    db.set_setting(SETTING, keys)


def _public(k: dict) -> dict:
    return {"id": k["id"], "name": k["name"], "hint": "…" + k["key"][-4:], "created_at": k["created_at"],
            "updated_at": k.get("updated_at"), "default": k.get("default", False)}


def public() -> list[dict]:
    return [_public(k) for k in _all()]


def secret(key_id: str | None = None) -> str | None:
    """The key with this id, or the default key (the first one if none is marked)."""
    keys = _all()
    if key_id:
        return next((k["key"] for k in keys if k["id"] == key_id), None)
    k = next((k for k in keys if k.get("default")), keys[0] if keys else None)
    return k["key"] if k else None


def add(name: str, key: str) -> dict:
    keys = _all()
    if any(k["name"].lower() == name.lower() for k in keys):
        raise ValueError(f'A key named "{name}" already exists')
    k = {"id": uuid.uuid4().hex[:12], "name": name, "key": key, "created_at": time.time(), "default": not keys}
    _save(keys + [k])
    return _public(k)


def update(key_id: str, name: str | None = None, key: str | None = None, default: bool | None = None) -> dict:
    keys = _all()
    k = next((k for k in keys if k["id"] == key_id), None)
    if not k:
        raise KeyError(key_id)
    if name is not None:
        if any(o["id"] != key_id and o["name"].lower() == name.lower() for o in keys):
            raise ValueError(f'A key named "{name}" already exists')
        k["name"] = name
    if key is not None:
        k["key"] = key
        k["updated_at"] = time.time()
    if default:
        for o in keys:
            o["default"] = o["id"] == key_id
    _save(keys)
    return _public(k)


def remove(key_id: str) -> None:
    keys = [k for k in _all() if k["id"] != key_id]
    if keys and not any(k.get("default") for k in keys):
        keys[0]["default"] = True
    _save(keys)
