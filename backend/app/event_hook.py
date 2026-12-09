"""CLI hook command for agent sessions (stdlib only).

Registered for UserPromptSubmit (a turn starts), Stop (a turn ends) and
Notification (Claude waits for the user: permission prompt, question, idle).
Tells the Agents backend; only the event name and notification type are sent. Always exits 0 without output, so
it never blocks a turn. Copilot prompt hooks also return the node's intro as context.
"""

import json
import os
import sys
import urllib.request


def main() -> None:
    event = sys.argv[1] if len(sys.argv) > 1 else "unknown"
    payload = {}
    try:
        payload = json.loads(sys.stdin.read() or "{}")
    except Exception:
        pass
    if not isinstance(payload, dict):
        payload = {}
    if payload.get("agentId") or payload.get("agent_id"):
        return
    if event == "UserPromptSubmit" and os.environ.get("AGENTS_COPILOT_INTRO"):
        print(json.dumps({"additionalContext": os.environ["AGENTS_COPILOT_INTRO"]}))
    url = os.environ.get("AGENTS_EVENT_URL")
    token = os.environ.get("AGENTS_TELEMETRY_TOKEN")
    agent_id = os.environ.get("AGENT_ID")
    if not (url and token and agent_id):
        return
    req = urllib.request.Request(
        url,
        data=json.dumps({
            "agent_id": agent_id,
            "event": event,
            "notification_type": payload.get("notification_type") or payload.get("notificationType"),
            "session_id": payload.get("sessionId") or payload.get("session_id"),
        }).encode(),
        headers={"content-type": "application/json", "x-agents-token": token},
        method="POST",
    )
    try:
        urllib.request.urlopen(req, timeout=2).close()
    except Exception:
        pass


if __name__ == "__main__":
    main()
