"""Claude Code statusLine command for agent sessions (stdlib only, must be fast).

Claude Code pipes session JSON to this script on stdin: model, context window,
session cost, and, for Pro/Max subscribers, `rate_limits` (5-hour / 7-day
utilization). We forward it to the Agents backend and print a compact status line.
See https://code.claude.com/docs/en/statusline
"""

import json
import os
import sys
import urllib.request


def main() -> None:
    raw = sys.stdin.read()
    try:
        data = json.loads(raw)
    except ValueError:
        return

    url = os.environ.get("AGENTS_TELEMETRY_URL")
    token = os.environ.get("AGENTS_TELEMETRY_TOKEN")
    agent_id = os.environ.get("AGENT_ID")
    if url and token and agent_id:
        req = urllib.request.Request(
            url,
            data=json.dumps({"agent_id": agent_id, "data": data}).encode(),
            headers={"content-type": "application/json", "x-agents-token": token},
            method="POST",
        )
        try:
            urllib.request.urlopen(req, timeout=0.8).close()
        except Exception:
            pass  # never break the status line because the backend is away

    parts = [(data.get("model") or {}).get("display_name") or "claude"]
    ctx = (data.get("context_window") or {}).get("used_percentage")
    if ctx is not None:
        parts.append(f"ctx {round(ctx)}%")
    limits = data.get("rate_limits") or {}
    for key, label in (("five_hour", "5h"), ("seven_day", "7d")):
        pct = (limits.get(key) or {}).get("used_percentage")
        if pct is not None:
            parts.append(f"{label} {round(pct)}%")
    cost = (data.get("cost") or {}).get("total_cost_usd")
    if cost:
        parts.append(f"${cost:.2f}")
    print("\x1b[2m" + " · ".join(parts) + "\x1b[0m")


if __name__ == "__main__":
    main()
