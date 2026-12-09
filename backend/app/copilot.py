"""GitHub Copilot CLI runs using the shared transcript and trigger lifecycle."""

import json
import os
import shlex

from .headless import Runner, _cut
from .sessions import trigger_source_dirs

_DROP_FLAGS = {"--continue", "--silent", "-s", "--autopilot", "--plan"}
_DROP_VALUES = {"-p", "--prompt", "-i", "--interactive", "-r", "--resume", "--session-id", "--output-format", "--stream", "--mode"}


def build_argv(agent: dict, resume_id: str | None, new_id: str | None, *, terminal: bool = False) -> list[str]:
    argv = shlex.split(agent.get("command") or "copilot")
    if not argv or os.path.basename(argv[0]) != "copilot":
        raise ValueError("GitHub mode needs a command that starts with copilot")
    out, i = [], 0
    while i < len(argv):
        arg = argv[i]
        i += 1
        if arg in _DROP_VALUES:
            if i < len(argv) and not argv[i].startswith("-"):
                i += 1
        elif arg not in _DROP_FLAGS and arg.split("=", 1)[0] not in _DROP_VALUES:
            out.append(arg)
    if agent.get("model") and not any(a == "--model" or a.startswith("--model=") for a in out):
        out += ["--model", agent["model"]]
    if not terminal:
        out += ["--output-format", "json", "--stream", "off", "--no-ask-user"]
    mode = agent.get("permission_mode") or "acceptEdits"
    out += ["--allow-tool", "read"]
    if mode == "acceptEdits":
        out += ["--allow-tool", "write"]
    elif mode == "auto":
        out += ["--assisted-approval"]
    elif mode == "plan":
        out += ["--mode", "plan", "--deny-tool", "write", "--deny-tool", "shell"]
    elif mode == "bypassPermissions":
        out += ["--allow-all"]
    for rule in (agent.get("allowed_tools") or "").splitlines():
        if rule.strip():
            out += ["--allow-tool", rule.strip()]
    for directory in trigger_source_dirs(agent):
        out += ["--add-dir", directory]
    if resume_id:
        out += ["--resume", resume_id]
    elif new_id:
        out += ["--session-id", new_id]
    return out


def terminal_command(agent: dict) -> str:
    from . import telemetry
    from .sessions import GREETING

    resume_id = agent.get("copilot_session") if agent.get("keep_conversation", True) else None
    argv = build_argv(agent, resume_id, None, terminal=True)
    argv += ["--plugin-dir", str(telemetry.COPILOT_PLUGIN)]
    if agent.get("greet"):
        opening = GREETING if (agent.get("system") or "").strip() else (agent.get("prompt") or "").strip()
        if opening:
            argv += ["--interactive", opening]
    return shlex.join(argv)


class CopilotRunner(Runner):
    session_key = "copilot_session"

    def __init__(self, agent_id: str) -> None:
        super().__init__(agent_id)
        self.denied: list[str] = []
        self.tool_names: dict[str, str] = {}

    def command(self, agent: dict, prompt: str, resume_id: str | None, new_id: str | None) -> tuple[list[str], str]:
        self.denied = []
        self.tool_names = {}
        intro = (agent.get("system") or "").strip()
        request = f"Instructions:\n{intro}\n\nRequest:\n{prompt}" if intro else prompt
        return build_argv(agent, resume_id, new_id) + ["--prompt", request], ""

    def _event(self, ev: dict) -> str | None:
        kind, data = ev.get("type"), ev.get("data") or {}
        if not isinstance(data, dict):
            return None
        if kind in ("session.start", "session.resume"):
            self.add("info", text=f"GitHub Copilot · {data.get('selectedModel') or 'default model'}")
            return data.get("sessionId")
        if kind == "assistant.message" and data.get("content", "").strip():
            self.add("text", text=data["content"])
        elif kind == "tool.execution_start":
            self.tool_names[data.get("toolCallId")] = data.get("toolName") or "tool"
            self.add("tool", name=data.get("toolName"), id=data.get("toolCallId"),
                     input=_cut(json.dumps(data.get("arguments") or {}, ensure_ascii=False)))
        elif kind == "tool.execution_complete":
            result = data.get("result") or data.get("error") or {}
            text = (result.get("content") or result.get("message") or result) if isinstance(result, dict) else result
            self.add("tool_result", id=data.get("toolCallId"), text=_cut(str(text)), error=not data.get("success", True))
            if not data.get("success", True) and any(word in str(text).lower() for word in ("denied", "not allowed")):
                self.denied.append(self.tool_names.get(data.get("toolCallId"), "tool"))
        elif kind == "session.error":
            self.run_error = str(data.get("message") or "Copilot session failed")
            self.add("error", text=self.run_error)
        elif kind == "result":
            failed = bool(ev.get("exitCode"))
            if failed:
                self.run_error = self.run_error or str(ev.get("error") or f"Copilot exited with code {ev['exitCode']}")
            self.add("result", ok=not (failed or self.run_error), subtype="error" if failed or self.run_error else "completed",
                     text="", cost_usd=None, duration_ms=(ev.get("usage") or {}).get("sessionDurationMs"),
                     turns=None, denied=self.denied[:])
            return ev.get("sessionId")
        return None
