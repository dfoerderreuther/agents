"""Terminate owned subprocess trees, including children in separate process groups."""

import asyncio
import os
import signal


async def snapshot() -> dict[int, tuple[int, str]]:
    proc = await asyncio.create_subprocess_exec(
        "ps", "-axo", "pid=,ppid=,stat=,lstart=",
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
    )
    output, _ = await proc.communicate()
    result = {}
    for line in output.decode().splitlines():
        parts = line.split(None, 3)
        if len(parts) == 4 and "Z" not in parts[2]:
            result[int(parts[0])] = (int(parts[1]), parts[3])
    return result


def descendants(table: dict[int, tuple[int, str]], roots: dict[int, str]) -> dict[int, str]:
    owned = {pid: token for pid, token in roots.items() if pid in table and table[pid][1] == token}
    while True:
        children = {pid: token for pid, (parent, token) in table.items() if parent in owned and pid not in owned}
        if not children:
            return owned
        owned.update(children)


async def owned_processes(pid: int) -> dict[int, str]:
    table = await snapshot()
    return descendants(table, {pid: table[pid][1]}) if pid in table else {}


async def terminate(owned: dict[int, str]) -> None:
    if not owned:
        return
    for sig, timeout in ((signal.SIGTERM, 1.0), (signal.SIGKILL, 1.0)):
        table = await snapshot()
        owned = descendants(table, owned)
        # Stop children first so the shell has a chance to reap them.
        for pid in reversed(list(owned)):
            try:
                os.kill(pid, sig)
            except ProcessLookupError:
                pass
        deadline = asyncio.get_running_loop().time() + timeout
        while owned and asyncio.get_running_loop().time() < deadline:
            await asyncio.sleep(0.05)
            owned = descendants(await snapshot(), owned)
        if not owned:
            return
