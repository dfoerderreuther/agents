import asyncio
import os
import shlex
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

from fastapi.testclient import TestClient

from app import assistant, db, headless, history, main, notify, processes, providers, scheduler, store, telemetry, triggers
from app.auth import require_user
from app.sessions import manager


class LifecycleTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        for obj, name, value in (
            (db, "DB_PATH", self.root / "test.db"),
            (store, "_projects", {}),
            (store, "_listeners", []),
            (manager, "sessions", {}),
            (headless.headless, "runners", {}),
            (headless, "TRANSCRIPTS", self.root / "transcripts"),
            (history, "_open", {}),
            (history, "_expect", {}),
            (scheduler, "_active", {}),
            (scheduler, "_locks", {}),
            (scheduler, "_stopping", False),
            (scheduler, "last_runs", {}),
            (triggers, "_turn_start", {}),
            (triggers, "_depth", {}),
            (triggers, "_pending_depth", {}),
            (notify, "pending", {}),
            (main, "_project_locks", {}),
            (main, "FS_ROOT", self.root),
        ):
            p = patch.object(obj, name, value)
            p.start()
            self.addCleanup(p.stop)
        env = patch.dict(os.environ, {"SHELL": "/bin/sh", "HOME": str(self.root)})
        env.start()
        self.addCleanup(env.stop)
        db.init()
        self.project = self.project_at("project")
        self.addAsyncCleanup(manager.stop_all)

    def project_at(self, name):
        folder = self.root / name
        folder.mkdir()
        return store.create_project(str(folder), {"name": name})

    def shell(self, name="Service", project=None, **extra):
        return store.create_node((project or self.project)["id"], "shell", {
            "name": name, "command": "", "run": "service", **extra,
        })

    async def wait_for_file(self, path):
        for _ in range(100):
            if path.exists() and path.read_text().strip():
                return path.read_text().strip()
            await asyncio.sleep(0.03)
        self.fail(f"Process did not write {path}")

    async def test_configuration_round_trip_and_validation(self):
        self.assertEqual(self.project["shutdown_timeout"], 10)
        old = main.app.dependency_overrides.copy()
        self.addCleanup(lambda: setattr(main.app, "dependency_overrides", old))
        main.app.dependency_overrides[require_user] = lambda: {"id": "test", "role": "admin"}
        client = TestClient(main.app)
        self.addCleanup(client.close)
        response = client.post("/api/agents", json={
            "name": "Job", "mode": "shell", "run": "job", "command": "echo job",
            "project_id": self.project["id"], "shutdown_command": "echo stopping",
        })
        self.assertEqual(response.status_code, 201, response.text)
        node_id = response.json()["id"]
        response = client.patch(f"/api/agents/{node_id}", json={
            "autostart": True, "shutdown_command": "pwd > stopped",
        })
        self.assertEqual(response.status_code, 200, response.text)
        url = f"/api/projects/{self.project['id']}"
        self.assertEqual(client.patch(url, json={"shutdown_timeout": 23}).status_code, 200)
        for value in (0, 1441):
            self.assertEqual(client.patch(url, json={"shutdown_timeout": value}).status_code, 422)
        store.init()
        self.assertEqual(store.get_project(self.project["id"])["shutdown_timeout"], 23)
        node = store.get_agent(node_id)
        self.assertTrue(node["autostart"])
        self.assertEqual(node["shutdown_command"], "pwd > stopped")

    async def test_resume_only_starts_selected_nodes_once(self):
        service = self.shell("Selected service", autostart=True)
        job = self.shell("Selected job", run="job", command="echo job", autostart=True)
        self.shell("Manual service")
        agent = store.create_node(self.project["id"], "agent", {
            "name": "Selected agent", "mode": "terminal", "autostart": True,
        })
        self.shell("Missing folder", autostart=True, home_dir=str(self.root / "project" / "missing"))
        store.create_node(self.project["id"], "agent", {
            "name": "Per-prompt", "mode": "headless", "autostart": True,
        })
        other = self.project_at("other")
        other_node = self.shell("Other service", project=other, autostart=True)
        store.update_project(self.project["id"], {"paused": True})
        with patch.object(manager, "start") as start, patch.object(history, "expect"):
            main._start_automatic()
            self.assertEqual([call.args[0]["id"] for call in start.call_args_list], [other_node["id"]])
            start.reset_mock()
            await main.update_project(self.project["id"], main.ProjectUpdate(paused=False), {})
            self.assertEqual({call.args[0]["id"] for call in start.call_args_list},
                             {service["id"], job["id"], agent["id"]})
            start.reset_mock()
            await main.update_project(self.project["id"], main.ProjectUpdate(paused=False), {})
            await main.update_project(self.project["id"], main.ProjectUpdate(name="Renamed"), {})
            start.assert_not_called()
            providers.save({"claude_enabled": False})
            main._start_automatic(self.project["id"])
            self.assertEqual({call.args[0]["id"] for call in start.call_args_list}, {service["id"], job["id"]})

    async def test_creation_does_not_autostart_while_paused(self):
        old = main.app.dependency_overrides.copy()
        self.addCleanup(lambda: setattr(main.app, "dependency_overrides", old))
        main.app.dependency_overrides[require_user] = lambda: {"id": "test", "role": "admin"}
        client = TestClient(main.app)
        self.addCleanup(client.close)
        store.update_project(self.project["id"], {"paused": True})
        with patch.object(manager, "start") as start:
            response = client.post("/api/agents", json={
                "name": "New job", "mode": "shell", "run": "job", "command": "echo started",
                "project_id": self.project["id"], "autostart": True,
            })
            self.assertEqual(response.status_code, 201, response.text)
            start.assert_not_called()

    async def test_shell_url_persistence_validation_and_clearing(self):
        old = main.app.dependency_overrides.copy()
        self.addCleanup(lambda: setattr(main.app, "dependency_overrides", old))
        main.app.dependency_overrides[require_user] = lambda: {"id": "test", "role": "admin"}
        client = TestClient(main.app)
        self.addCleanup(client.close)
        response = client.post("/api/agents", json={
            "name": "Website", "mode": "shell", "project_id": self.project["id"],
            "open_url": " http://localhost:3000/app ",
        })
        self.assertEqual(response.status_code, 201, response.text)
        node_id = response.json()["id"]
        store.init()
        self.assertEqual(store.get_agent(node_id)["open_url"], "http://localhost:3000/app")
        for value in ("javascript:alert(1)", "file:///tmp/test", "/relative", "http://", "http://localhost:99999"):
            self.assertEqual(client.patch(f"/api/agents/{node_id}", json={"open_url": value}).status_code, 422)
        response = client.patch(f"/api/agents/{node_id}", json={"open_url": "https://example.test/"})
        self.assertEqual(response.status_code, 200, response.text)
        store.init()
        self.assertEqual(store.get_agent(node_id)["open_url"], "https://example.test/")
        response = client.patch(f"/api/agents/{node_id}", json={"open_url": ""})
        self.assertEqual(response.status_code, 200, response.text)
        store.init()
        self.assertEqual(store.get_agent(node_id)["open_url"], "")

    async def test_pause_stops_sessions_and_queued_work_without_clearing_conversations(self):
        node = self.shell(shutdown_command="pwd > stopped")
        shell_session = manager.start(node)
        agent = store.create_node(self.project["id"], "agent", {
            "name": "Agent", "mode": "terminal", "command": "exec sleep 60",
        })
        store.set_session(agent["id"], "saved-conversation")
        agent_session = manager.start(agent)
        project_shell = manager.start(node | {
            "id": main._project_shell_prefix(self.project["id"]) + "test",
            "project_shell": True, "shutdown_command": "",
        })
        other = self.project_at("other")
        other_session = manager.start(self.shell("Other", project=other))
        runner = headless.headless.get(agent["id"], mode="headless")
        runner.cancel = AsyncMock()
        lock = scheduler._locks.setdefault(node["id"], asyncio.Lock())
        await lock.acquire()
        queued = [asyncio.create_task(scheduler.run_prompt(node["id"], source=source))
                  for source in ("manual", "trigger Test")]
        await asyncio.sleep(0)
        try:
            with patch.object(triggers, "on_turn_end", AsyncMock()) as finished:
                await main.update_project(self.project["id"], main.ProjectUpdate(paused=True), {})
                finished.assert_not_awaited()
        finally:
            lock.release()
            await asyncio.gather(*queued, return_exceptions=True)
        self.assertTrue(all(task.cancelled() for task in queued))
        runner.cancel.assert_awaited_once()
        self.assertFalse(shell_session.alive)
        self.assertFalse(agent_session.alive)
        self.assertFalse(project_shell.alive)
        self.assertTrue(other_session.alive)
        self.assertEqual((self.root / "project" / "stopped").read_text().strip(), str(self.root / "project"))
        self.assertEqual(store.get_agent(agent["id"])["claude_session"], "saved-conversation")
        self.assertIs(headless.headless.runners[agent["id"]], runner)
        result = await scheduler.run_prompt(node["id"], source="trigger Test")
        self.assertEqual(result["result"], "skipped: project paused")

    async def test_stop_restart_and_stop_all_run_latest_hook_once_per_session(self):
        node = self.shell(shutdown_command="echo outdated >> stopped")
        session = manager.start(node)
        store.update_node(node["id"], {"shutdown_command": "echo stopped >> stopped"})
        await asyncio.gather(manager.stop(node["id"]), manager.stop(node["id"]))
        stopped = self.root / "project" / "stopped"
        self.assertEqual(stopped.read_text().splitlines(), ["stopped"])
        self.assertFalse(session.alive)
        await main.restart_agent(node["id"], {})
        self.assertTrue(manager.is_running(node["id"]))
        await main.restart_agent(node["id"], {})
        self.assertEqual(stopped.read_text().splitlines(), ["stopped", "stopped"])
        await manager.stop_all()
        self.assertEqual(stopped.read_text().splitlines(), ["stopped"] * 3)

    async def test_pause_cancels_running_headless_agent_and_its_children(self):
        node = store.create_node(self.project["id"], "agent", {
            "name": "Headless", "mode": "headless", "prompt": "Run",
        })
        runner = headless.headless.get(node["id"])
        code = ("import os, signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); "
                "pid = os.fork(); "
                "open('headless-child.pid' if pid == 0 else 'headless.pid', 'w').write(str(os.getpid())); "
                "time.sleep(60)")
        with patch.object(runner, "command", return_value=([sys.executable, "-c", code], "")):
            task = asyncio.create_task(scheduler.run_prompt(node["id"]))
            try:
                pid = int(await self.wait_for_file(self.root / "project" / "headless.pid"))
                child = int(await self.wait_for_file(self.root / "project" / "headless-child.pid"))
                with patch.object(triggers, "on_turn_end", AsyncMock()) as finished:
                    await main.update_project(self.project["id"], main.ProjectUpdate(paused=True), {})
                    finished.assert_not_awaited()
                await asyncio.gather(task, return_exceptions=True)
                self.assertFalse(runner.busy)
                running = await processes.snapshot()
                self.assertNotIn(pid, running)
                self.assertNotIn(child, running)
            finally:
                await runner.cancel()
                if not task.done():
                    task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def test_shutdown_timeout_kills_owned_children_in_other_process_groups(self):
        code = ("import os, signal, time; os.setpgrp(); "
                "signal.signal(signal.SIGTERM, signal.SIG_IGN); "
                "signal.signal(signal.SIGHUP, signal.SIG_IGN); "
                "open('child.pid', 'w').write(str(os.getpid())); time.sleep(60)")
        shutdown = ("import os, signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); "
                    "open('shutdown.pid', 'w').write(str(os.getpid())); time.sleep(60)")
        python = shlex.quote(sys.executable)
        node = self.shell(run="job", command=f"{python} -c {shlex.quote(code)} & wait",
                          shutdown_command=f"exec {python} -c {shlex.quote(shutdown)}")
        store.update_project(self.project["id"], {"shutdown_timeout": 1})
        session = manager.start(node)
        child_pid = int(await self.wait_for_file(self.root / "project" / "child.pid"))
        unrelated = await asyncio.create_subprocess_exec("sleep", "60")
        try:
            started = asyncio.get_running_loop().time()
            with patch.object(triggers, "on_turn_end", AsyncMock()) as finished:
                await asyncio.wait_for(manager.stop(node["id"]), 7)
                finished.assert_not_awaited()
            elapsed = asyncio.get_running_loop().time() - started
            self.assertGreaterEqual(elapsed, 1)
            self.assertLess(elapsed, 7)
            shutdown_pid = int((self.root / "project" / "shutdown.pid").read_text())
            running = await processes.snapshot()
            self.assertNotIn(child_pid, running)
            self.assertNotIn(shutdown_pid, running)
            self.assertIn(unrelated.pid, running)
            self.assertFalse(session.alive)
        finally:
            unrelated.terminate()
            await unrelated.wait()

    async def test_cancellation_during_spawn_reaps_the_new_process(self):
        node = store.create_node(self.project["id"], "agent", {"name": "Headless", "mode": "headless"})
        runner = headless.headless.get(node["id"])
        original_spawn = asyncio.create_subprocess_exec
        spawned, release = asyncio.Event(), asyncio.Event()
        children = []

        async def delayed_spawn(*args, **kwargs):
            proc = await original_spawn(*args, **kwargs)
            if args[0] == "/bin/sh":
                children.append(proc)
                spawned.set()
                await release.wait()
            return proc

        with (patch.object(runner, "command", return_value=([sys.executable, "-c", "import time; time.sleep(60)"], "")),
              patch.object(asyncio, "create_subprocess_exec", side_effect=delayed_spawn)):
            task = asyncio.create_task(runner.run(node, "Run", "manual"))
            try:
                await asyncio.wait_for(spawned.wait(), 3)
                task.cancel()
                release.set()
                await asyncio.gather(task, return_exceptions=True)
                self.assertTrue(task.cancelled())
                self.assertFalse(runner.busy)
                self.assertIsNotNone(children[0].returncode)
            finally:
                release.set()
                await runner.cancel()
                if not task.done():
                    task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def test_lifespan_autostarts_shell_and_runs_shutdown_command(self):
        self.shell(command="echo started > started", shutdown_command="echo stopped > stopped", autostart=True)
        with (patch.object(store, "init"), patch.object(main, "scheduler", Mock()),
              patch.object(main, "sync_schedules"), patch.object(telemetry, "write_settings"),
              patch.object(assistant, "write_mcp_config")):
            async with main.lifespan(main.app):
                await self.wait_for_file(self.root / "project" / "started")
                self.assertTrue(any(s.alive for s in manager.sessions.values()))
        self.assertEqual((self.root / "project" / "stopped").read_text().strip(), "stopped")
        self.assertFalse(any(s.alive for s in manager.sessions.values()))

    async def test_process_identity_prevents_signaling_reused_pids(self):
        self.assertEqual(processes.descendants(
            {123: (1, "new process"), 456: (123, "child")},
            {123: "old process"},
        ), {})
