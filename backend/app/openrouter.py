"""OpenRouter agents: each prompt is one generation through the OpenRouter API.

A node with `mode: openrouter` picks a model and an output: text (chat completion, saved
as .md), image (POST /images) or video (POST /videos, an async job that is polled, then
downloaded). Results are written to the node's output folder (relative to its working
folder), so `after` triggers with a pattern like *.png pick them up like any other file.

A file from a trigger ($AGENTS_FILE) goes along with the prompt: text files are appended,
images are sent as image input (reference image, or first frame of a video) when the model
takes images.

Keys come from Settings → API keys (by name, or the default), else OPENROUTER_API_KEY.
"""

import asyncio
import base64
import logging
import mimetypes
import os
import re
import time
from pathlib import Path

import httpx

from . import apikeys, history, store
from .headless import Runner, _cut

log = logging.getLogger("agents.openrouter")

API = os.environ.get("OPENROUTER_API_ORIGIN", "https://openrouter.ai").rstrip("/") + "/api/v1"
HEADERS = {"X-OpenRouter-Title": "agents"}
CATALOG_TTL = 3600
MAX_ATTACH_TEXT = 200_000
MAX_ATTACH_IMAGE = 8 * 1024 * 1024
VIDEO_POLL = 10.0
VIDEO_TIMEOUT = 45 * 60
TEXT_EXT = {".md", ".txt", ".csv", ".json", ".yaml", ".yml", ".html", ".xml", ".py", ".js", ".ts", ".log", ".tsv"}

_catalog: dict[str, tuple[float, list[dict]]] = {}
_client = httpx.AsyncClient(timeout=httpx.Timeout(300.0, connect=15.0), headers=HEADERS)


class GenerationError(Exception):
    pass


# --- model catalog -------------------------------------------------------------------
def _per_million(v: object) -> str | None:
    try:
        f = float(v)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None
    if f < 0:
        return None
    return "free" if f == 0 else f"${f * 1_000_000:.2f}/M"


def _text_model(m: dict) -> dict:
    p = m.get("pricing") or {}
    inp, out = _per_million(p.get("prompt")), _per_million(p.get("completion"))
    price = "free" if inp == out == "free" else (f"in {inp} · out {out}" if inp and out else None)
    return {"id": m["id"], "name": m.get("name") or m["id"], "description": (m.get("description") or "")[:300],
            "price": price, "inputs": (m.get("architecture") or {}).get("input_modalities") or ["text"], "options": {}}


def _enum(params: dict, key: str) -> list[str]:
    v = (params or {}).get(key) or {}
    return [str(x) for x in v.get("values") or []] if v.get("type") == "enum" else []


def _image_model(m: dict) -> dict:
    # Image prices are per image and size, only in the model's endpoint list: see image_price().
    params = m.get("supported_parameters") or {}
    arch = m.get("architecture") or {}
    return {"id": m["id"], "name": m.get("name") or m["id"], "description": (m.get("description") or "")[:300],
            "price": None, "inputs": arch.get("input_modalities") or ["text"],
            "options": {"aspect_ratio": _enum(params, "aspect_ratio"), "resolution": _enum(params, "resolution")}}


def _video_model(m: dict) -> dict:
    skus = m.get("pricing_skus") or {}
    price = None
    if skus:
        k, v = next(iter(skus.items()))
        try:
            price = f"${float(v):.3f}/s ({k.replace('duration_seconds_', '').replace('_', ' ') or 'base'})"
        except (TypeError, ValueError):
            price = None
    return {"id": m["id"], "name": m.get("name") or m["id"], "description": (m.get("description") or "")[:300],
            "price": price, "inputs": [x.get("type") for x in m.get("input_modalities") or [] if isinstance(x, dict)],
            "options": {"aspect_ratio": [str(x) for x in m.get("supported_aspect_ratios") or []],
                        "resolution": [str(x) for x in m.get("supported_resolutions") or []],
                        "duration": [str(x) for x in m.get("supported_durations") or []]}}


async def _get(path: str, key: str | None = None) -> dict:
    headers = {"Authorization": f"Bearer {key}"} if key else {}
    r = await _client.get(API + path, headers=headers)
    if r.status_code != 200:
        raise GenerationError(f"OpenRouter answered {r.status_code} for {path}")
    return r.json()


async def models(output: str) -> list[dict]:
    """Models that produce this output, sorted by name; cached for an hour."""
    hit = _catalog.get(output)
    if hit and hit[0] > time.time():
        return hit[1]
    if output == "image":
        out = [_image_model(m) for m in (await _get("/images/models"))["data"]]
    elif output == "video":
        out = [_video_model(m) for m in (await _get("/videos/models"))["data"]]
    else:
        data = (await _get("/models?output_modalities=text"))["data"]
        out = [_text_model(m) for m in data
               if "text" in ((m.get("architecture") or {}).get("output_modalities") or ["text"])
               and "/api/v1/chat/completions" in (m.get("endpoints") or ["/api/v1/chat/completions"])]
    out.sort(key=lambda m: m["name"].lower())
    _catalog[output] = (time.time() + CATALOG_TTL, out)
    return out


_prices: dict[str, tuple[float, str | None]] = {}


async def image_price(model_id: str) -> str | None:
    """Per-image price of an image model, e.g. "$0.041 (768) … $0.607 (4k) per image"."""
    hit = _prices.get(model_id)
    if hit and hit[0] > time.time():
        return hit[1]
    if not re.fullmatch(r"[\w.-]+/[\w.:-]+", model_id):
        return None
    data = await _get(f"/images/models/{model_id}/endpoints")
    rows = [p for e in data.get("endpoints") or [] for p in e.get("pricing") or []
            if isinstance(p, dict) and p.get("billable") == "output_image" and p.get("cost_usd") is not None]
    tokens = [p for p in rows if p.get("unit") == "token"]
    rows = [p for p in rows if p.get("unit") == "image"]
    text = None
    if not rows and tokens:
        text = f"{_per_million(tokens[0]['cost_usd'])} image output tokens"
    if rows:
        rows.sort(key=lambda p: float(p["cost_usd"]))
        fmt = lambda p: f"${float(p['cost_usd']):.3f}" + (f" ({p['variant']})" if p.get("variant") else "")
        lo, hi = rows[0], rows[-1]
        text = (fmt(lo) if float(lo["cost_usd"]) == float(hi["cost_usd"]) else f"{fmt(lo)} … {fmt(hi)}") + " per image"
    _prices[model_id] = (time.time() + CATALOG_TTL, text)
    return text


async def _model_info(output: str, model_id: str) -> dict | None:
    try:
        return next((m for m in await models(output) if m["id"] == model_id), None)
    except (httpx.HTTPError, GenerationError, KeyError):
        return None


# --- generation ----------------------------------------------------------------------
def _error(r: httpx.Response) -> GenerationError:
    try:
        err = r.json().get("error") or {}
        msg = err.get("message") if isinstance(err, dict) else str(err)
    except ValueError:
        msg = r.text[:300]
    return GenerationError(f"OpenRouter {r.status_code}: {msg or r.reason_phrase}")


def _attachment(path: str | None) -> tuple[str, str, bytes] | None:
    """(kind, mime, bytes) of a trigger file: kind is 'text' or 'image'; None otherwise."""
    if not path:
        return None
    p = Path(path)
    if not p.is_file():
        return None
    mime = mimetypes.guess_type(p.name)[0] or ""
    size = p.stat().st_size
    if mime.startswith("image/") and mime != "image/svg+xml" and size <= MAX_ATTACH_IMAGE:
        return "image", mime, p.read_bytes()
    if (mime.startswith("text/") or p.suffix.lower() in TEXT_EXT) and size <= MAX_ATTACH_TEXT:
        return "text", mime or "text/plain", p.read_bytes()
    return None


def _media_prompt(agent: dict, prompt: str) -> str:
    """Image and video APIs take one prompt: the system prompt, then the user prompt."""
    parts = [(agent.get("system") or "").strip(), prompt.strip()]
    text = "\n\n".join(p for p in parts if p)
    if not text:
        raise GenerationError("Nothing to generate: the system prompt and the prompt are empty")
    return text


def _data_url(mime: str, data: bytes) -> str:
    return f"data:{mime};base64,{base64.b64encode(data).decode()}"


class OpenRouterRunner(Runner):
    """Same transcript and state as a headless Claude runner, but runs an API call."""

    def __init__(self, agent_id: str) -> None:
        super().__init__(agent_id)
        self._job: asyncio.Task | None = None

    @property
    def busy(self) -> bool:
        return self._job is not None and not self._job.done()

    async def cancel(self) -> None:
        if self.busy:
            self.cancelled = True
            self._job.cancel()

    def _out_dir(self, agent: dict) -> Path:
        project = store.get_project(agent["project_id"])
        root = Path(project["folder"]).resolve() if project else Path(agent["home_dir"]).resolve()
        d = (Path(agent["home_dir"]) / (agent.get("output_folder") or "output")).resolve()
        if d != root and root not in d.parents:
            raise GenerationError("The output folder must be inside the project folder")
        d.mkdir(parents=True, exist_ok=True)
        return d

    def _save(self, agent: dict, data: bytes, ext: str, index: int = 0) -> Path:
        d = self._out_dir(agent)
        stamp = time.strftime("%Y-%m-%d_%H%M%S")
        base = f"{agent['slug']}_{stamp}" + (f"_{index + 1}" if index else "")
        p, i = d / f"{base}{ext}", 2
        while p.exists():
            p, i = d / f"{base}-{i}{ext}", i + 1
        p.write_bytes(data)
        project = store.get_project(agent["project_id"])
        rel = os.path.relpath(p, project["folder"]) if project else p.name
        mime = mimetypes.guess_type(p.name)[0] or ""
        self.add("file", path=rel, mime=mime, size=len(data))
        return p

    async def _text(self, agent: dict, key: str, prompt: str, att, info: dict | None) -> list[Path]:
        system = (agent.get("system") or "").strip()
        if not prompt:  # system prompt only: send it as the request itself
            system, prompt = "", system
        content: str | list = prompt
        if att and att[0] == "image" and info and "image" in info["inputs"]:
            content = [{"type": "text", "text": prompt}, {"type": "image_url", "image_url": {"url": _data_url(att[1], att[2])}}]
        messages = ([{"role": "system", "content": system}] if system else []) + [{"role": "user", "content": content}]
        r = await _client.post(API + "/chat/completions", headers={"Authorization": f"Bearer {key}"},
                               json={"model": agent["model"], "messages": messages})
        if r.status_code != 200:
            raise _error(r)
        body = r.json()
        if body.get("error"):
            raise GenerationError(f"OpenRouter: {(body['error'] or {}).get('message', body['error'])}")
        text = ((body.get("choices") or [{}])[0].get("message") or {}).get("content") or ""
        if not text.strip():
            raise GenerationError("The model returned no text")
        self.add("text", text=_cut(text, 20_000))
        self._usage = body.get("usage") or {}
        return [self._save(agent, text.encode() if text.endswith("\n") else (text + "\n").encode(), ".md")]

    async def _image(self, agent: dict, key: str, prompt: str, att, info: dict | None) -> list[Path]:
        req: dict = {"model": agent["model"], "prompt": _media_prompt(agent, prompt), "response_format": "b64_json"}
        for k in ("aspect_ratio", "resolution"):
            if agent.get(k):
                req[k] = agent[k]
        if att and att[0] == "image" and (not info or "image" in info["inputs"]):
            req["input_references"] = [{"type": "image_url", "image_url": {"url": _data_url(att[1], att[2])}}]
        r = await _client.post(API + "/images", headers={"Authorization": f"Bearer {key}"}, json=req)
        if r.status_code != 200:
            raise _error(r)
        body = r.json()
        self._usage = body.get("usage") or {}
        out = []
        for i, item in enumerate(body.get("data") or []):
            if item.get("b64_json"):
                data = base64.b64decode(item["b64_json"])
            elif item.get("url"):
                dl = await _client.get(item["url"])
                if dl.status_code != 200:
                    raise GenerationError(f"Downloading the image failed ({dl.status_code})")
                data = dl.content
            else:
                continue
            ext = mimetypes.guess_extension(item.get("media_type") or "image/png") or ".png"
            out.append(self._save(agent, data, ".jpg" if ext == ".jpe" else ext, i))
        if not out:
            raise GenerationError("The model returned no image")
        return out

    async def _video(self, agent: dict, key: str, prompt: str, att, info: dict | None) -> list[Path]:
        auth = {"Authorization": f"Bearer {key}"}
        req: dict = {"model": agent["model"], "prompt": _media_prompt(agent, prompt)}
        for k in ("aspect_ratio", "resolution", "duration"):
            if agent.get(k):
                req[k] = agent[k]
        if att and att[0] == "image" and (not info or "image" in info["inputs"]):
            req["frame_images"] = [{"type": "image_url", "image_url": {"url": _data_url(att[1], att[2])}, "frame_type": "first_frame"}]
        r = await _client.post(API + "/videos", headers=auth, json=req)
        if r.status_code not in (200, 202):
            raise _error(r)
        job = r.json()
        poll = job.get("polling_url") or f"{API}/videos/{job['id']}"
        self.add("info", text=f"Video job {job.get('id')} submitted; checking every {int(VIDEO_POLL)} s")
        deadline = time.time() + VIDEO_TIMEOUT
        status = job.get("status")
        while status not in ("completed", "failed", "cancelled", "expired"):
            if time.time() > deadline:
                raise GenerationError(f"The video was not ready after {VIDEO_TIMEOUT // 60} min")
            await asyncio.sleep(VIDEO_POLL)
            pr = await _client.get(poll, headers=auth)
            if pr.status_code != 200:
                raise _error(pr)
            job = pr.json()
            if job.get("status") != status:
                status = job.get("status")
                self.add("info", text=f"Video {status}")
        if status != "completed":
            err = job.get("error")
            raise GenerationError(f"Video {status}" + (f": {err.get('message', err) if isinstance(err, dict) else err}" if err else ""))
        self._usage = job.get("usage") or {}
        out = []
        for i, url in enumerate(job.get("unsigned_urls") or job.get("urls") or []):
            dl = await _client.get(url, headers=auth, follow_redirects=True)
            if dl.status_code != 200:
                raise GenerationError(f"Downloading the video failed ({dl.status_code})")
            mime = dl.headers.get("content-type", "video/mp4").split(";")[0]
            ext = mimetypes.guess_extension(mime) or ".mp4"
            out.append(self._save(agent, dl.content, ext, i))
        if not out:
            raise GenerationError("The video job finished without a file")
        return out

    async def run(self, agent: dict, prompt: str, source: str, file: str | None = None, attach_text: bool = True) -> str:
        """prompt is the user prompt (from a trigger, typed, or prompt.md); the node's system
        prompt goes with it: as the system message for text, in front of it for image/video."""
        from . import notify, triggers  # circular

        self.project_id = agent.get("project_id")
        self.add("prompt", text=prompt or "(no user prompt: system prompt only)", source=source, resumed=False)
        if (agent.get("system") or "").strip():
            self.add("info", text=f"system: {_cut(agent['system'].strip(), 160)}")
        output = agent.get("output") or "text"
        key = apikeys.secret_named(agent.get("api_key"))
        error = None
        if not agent.get("model"):
            error = "no model selected"
        elif not key:
            error = f'API key "{agent["api_key"]}" not found' if agent.get("api_key") else "no OpenRouter API key (Settings → API keys)"
        if error:
            self.add("error", text=error.capitalize())
            history.attempt(agent["id"], source, f"failed: {error}")
            return f"failed: {error}"

        att = _attachment(file)
        if att and att[0] == "text":
            if attach_text:
                text = att[2].decode("utf-8", errors="replace")
                prompt = f"{prompt}\n\n--- {Path(file).name} ---\n{text}" if prompt else text
            att = None
        if att:
            self.add("info", text=f"Image input: {Path(file).name}")
        self.add("info", text=f"{agent['model']} · {output}")
        self.cancelled = False
        self.started_at = time.time()
        self.exit_code = None
        self._usage: dict = {}
        triggers.on_turn_start(agent["id"])
        gen = {"text": self._text, "image": self._image, "video": self._video}[output]
        try:
            info = await _model_info(output, agent["model"])
            self._job = asyncio.ensure_future(gen(agent, key, prompt, att, info))
            files = await self._job
            cost = self._usage.get("cost")
            self.add("result", ok=True, subtype="success", text=", ".join(p.name for p in files), cost_usd=cost,
                     duration_ms=int((time.time() - self.started_at) * 1000), turns=None, denied=[])
            self.exit_code, result = 0, "sent"
        except asyncio.CancelledError:
            self.add("error", text="Cancelled")
            self.exit_code, result = 1, "cancelled"
        except (GenerationError, httpx.HTTPError, OSError, ValueError, KeyError) as e:
            msg = str(e) or type(e).__name__
            log.warning("openrouter run for %s failed: %s", agent["name"], msg)
            self.add("error", text=msg)
            self.exit_code, result = 1, f"failed: {msg}"
        finally:
            self._job = None
        if result.startswith("failed"):
            t = asyncio.create_task(notify.agent_needs_input(agent, "failed"))
            _tasks.add(t)
            t.add_done_callback(_tasks.discard)
        history.end(agent["id"], "finished" if result == "sent" else result)
        if result != "cancelled":
            await triggers.on_turn_end(agent["id"])
        return result


_tasks: set[asyncio.Task] = set()
