import asyncio
import io
import json
import shlex
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

from fastapi.testclient import TestClient

from app import assistant, db, event_hook, headless, history, main, notify, providers, scheduler, sessions, store, telemetry, triggers
from app.auth import require_user
from app.copilot import CopilotRunner, build_argv, terminal_command
from app.sessions import manager


class CopilotTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        for obj, name, value in (
            (db, "DB_PATH", self.root / "test.db"),
            (store, "_projects", {}),
            (store, "_listeners", []),
            (headless, "TRANSCRIPTS", self.root / "transcripts"),
            (headless.headless, "runners", {}),
            (history, "_open", {}),
            (history, "_expect", {}),
            (scheduler, "last_runs", {}),
            (scheduler, "_locks", {}),
            (manager, "sessions", {}),
            (notify, "pending", {}),
            (triggers, "_turn_start", {}),
            (triggers, "_last_scan", {}),
            (triggers, "_depth", {}),
            (triggers, "_pending_depth", {}),
            (assistant, "_locks", {}),
            (main, "FS_ROOT", self.root),
        ):
            p = patch.object(obj, name, value)
            p.start()
            self.addCleanup(p.stop)
        db.init()
        folder = self.root / "project"
        folder.mkdir()
        self.project = store.create_project(str(folder), {"name": "Test"})
        self.client = TestClient(main.app)
        self.addCleanup(self.client.close)
        old_overrides = main.app.dependency_overrides.copy()
        self.addCleanup(lambda: setattr(main.app, "dependency_overrides", old_overrides))
        main.app.dependency_overrides[require_user] = lambda: {"id": "test", "role": "admin"}

    def node(self, **extra):
        return store.create_node(self.project["id"], "agent", {
            "name": "GitHub", "mode": "github", "command": "copilot",
            "prompt": "Do the task", "keep_conversation": True,
            "permission_mode": "dontAsk", **extra,
        })

    def process(self, events, code=0, stderr=""):
        proc = Mock(returncode=None)
        proc.stdin = Mock(drain=AsyncMock())
        proc.stdout = asyncio.StreamReader()
        proc.stdout.feed_data("".join(json.dumps(e) + "\n" for e in events).encode())
        proc.stdout.feed_eof()
        proc.stderr = asyncio.StreamReader()
        proc.stderr.feed_data(stderr.encode())
        proc.stderr.feed_eof()

        async def wait():
            proc.returncode = code
            return code

        proc.wait = AsyncMock(side_effect=wait)
        return proc

    def test_settings_defaults_persistence_and_partial_updates(self):
        response = self.client.get("/api/settings")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["agents"], {
            "assistant_provider": "claude", "claude_enabled": True, "github_enabled": True,
        })
        response = self.client.put("/api/settings", json={
            "agents": {"assistant_provider": "github", "claude_enabled": False}, "priority": 2,
        })
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["ntfy"]["priority"], 2)
        self.assertFalse(response.json()["agents"]["claude_enabled"])
        self.assertTrue(response.json()["agents"]["github_enabled"])
        self.client.put("/api/settings", json={"topic": "test"})
        self.assertEqual(providers.settings()["assistant_provider"], "github")
        me = self.client.get("/api/me").json()
        self.assertEqual(me["assistant_provider"], "github")
        self.assertFalse(me["providers"]["claude"])
        self.assertTrue(me["providers"]["github"])
        self.assertEqual(self.client.put("/api/settings", json={"agents": {"assistant_provider": "other"}}).status_code, 422)

    def test_settings_require_admin(self):
        main.app.dependency_overrides[require_user] = lambda: {"id": "test", "role": "user"}
        self.assertEqual(self.client.put("/api/settings", json={"agents": {"github_enabled": False}}).status_code, 403)
        self.assertTrue(providers.enabled("github"))

    def test_node_creation_round_trip_and_disabled_provider(self):
        response = self.client.post("/api/agents", json={
            "name": "GitHub", "project_id": self.project["id"], "mode": "github",
            "system": "Be concise", "allowed_tools": "shell(npm test)", "keep_conversation": False,
            "model": "auto", "show_tab": True,
        })
        self.assertEqual(response.status_code, 201, response.text)
        node = response.json()
        self.assertEqual(node["command"], "copilot")
        store.init()
        loaded = store.get_agent(node["id"])
        self.assertEqual(loaded["mode"], "github")
        self.assertEqual(loaded["allowed_tools"], "shell(npm test)")
        self.assertFalse(loaded["keep_conversation"])
        self.assertEqual(loaded["system"].strip(), "Be concise")
        self.assertTrue(loaded["show_tab"])
        self.assertEqual(self.client.post(f"/api/agents/{node['id']}/start").status_code, 400)
        self.assertEqual(self.client.patch(f"/api/agents/{node['id']}", json={"mode": "headless"}).status_code, 400)
        providers.save({"github_enabled": False})
        self.assertEqual(self.client.post("/api/agents", json={
            "name": "Blocked", "project_id": self.project["id"], "mode": "github",
        }).status_code, 400)
        self.assertIsNotNone(store.get_agent(node["id"]))
        self.assertEqual(self.client.patch(f"/api/agents/{node['id']}", json={"name": "Still editable"}).status_code, 200)
        providers.save({"claude_enabled": False})
        self.assertEqual(self.client.post("/api/agents", json={
            "name": "Claude", "project_id": self.project["id"],
        }).status_code, 400)

    def test_command_flags_and_native_permissions(self):
        argv = build_argv({
            "command": "copilot --resume --model=auto --output-format=text -p old --stream=on",
            "permission_mode": "dontAsk", "model": "ignored",
            "allowed_tools": "shell(npm test)\nshell(git diff)",
        }, "saved", None)
        self.assertIn("--model=auto", argv)
        self.assertNotIn("old", argv)
        self.assertNotIn("--model", argv)
        self.assertIn("shell(npm test)", argv)
        self.assertEqual(argv[-2:], ["--resume", "saved"])
        self.assertEqual(argv[argv.index("--output-format") + 1], "json")
        self.assertNotIn("--allow-all", argv)
        for mode, flag in (("acceptEdits", "write"), ("auto", "--assisted-approval"),
                           ("plan", "--deny-tool"), ("bypassPermissions", "--allow-all")):
            self.assertIn(flag, build_argv({"permission_mode": mode}, None, "new"))
        with self.assertRaises(ValueError):
            build_argv({"command": "claude"}, None, None)

    def test_assistant_provider_isolation_and_reset(self):
        claude = assistant.agent_for("test", self.project)
        store.set_session(claude["id"], "claude-conversation", project_id=self.project["id"])
        providers.save({"assistant_provider": "github"})
        github = assistant.agent_for("test", self.project)
        self.assertNotEqual(claude["id"], github["id"])
        self.assertEqual(github["mode"], "github")
        argv = shlex.split(github["command"])
        self.assertIn("--additional-mcp-config", argv)
        self.assertIn("--available-tools", argv)
        self.assertIn("agents", argv)
        self.assertIn("shell", argv)
        self.assertIn("write", argv)
        store.set_session(github["id"], "github-conversation", "copilot_session", project_id=self.project["id"])
        self.assertIsInstance(assistant.runner("test", self.project["id"]), CopilotRunner)
        assistant.reset("test", self.project["id"])
        self.assertIsNone(store.session_state(self.project, github["id"]).get("copilot_session"))
        self.assertEqual(store.session_state(self.project, claude["id"])["claude_session"], "claude-conversation")
        providers.save({"assistant_provider": "claude"})
        self.assertEqual(assistant.agent_for("test", self.project)["claude_session"], "claude-conversation")
        providers.save({"assistant_provider": "github", "github_enabled": False})
        self.assertEqual(self.client.post(f"/api/projects/{self.project['id']}/assistant", json={"text": "Hi"}).status_code, 400)

    def test_project_conversations_survive_reload_rename_and_reregistration(self):
        node = self.node()
        store.set_session(node["id"], "claude-conversation")
        store.set_session(node["id"], "github-conversation", "copilot_session")
        root = Path(self.project["folder"]) / ".agentsproject"
        path = root / ".runtime" / "conversations" / f"{node['id']}.yaml"
        self.assertIn("copilot_session: github-conversation", path.read_text())
        self.assertEqual(store.poll(), [])
        store.update_node(node["id"], {"name": "Renamed"})
        history.record(node["id"], 100, "manual", 1, "finished")
        self.assertIn(".runtime/", (root / ".gitignore").read_text().splitlines())
        store.unregister_project(self.project["id"])
        store.create_project(self.project["folder"], {})
        store.init()
        loaded = store.get_agent(node["id"])
        self.assertEqual(loaded["claude_session"], "claude-conversation")
        self.assertEqual(loaded["copilot_session"], "github-conversation")
        store.set_session(node["id"], None, "copilot_session")
        store.init()
        self.assertIsNone(store.get_agent(node["id"])["copilot_session"])
        self.assertEqual(store.get_agent(node["id"])["claude_session"], "claude-conversation")
        store.delete_node(node["id"])
        self.assertFalse(path.exists())

    def test_database_conversations_are_ignored_and_new_state_is_project_local(self):
        node = self.node()
        with db.conn() as c:
            c.execute("CREATE TABLE node_state (node_id TEXT, key TEXT, value TEXT)")
            c.execute("INSERT INTO node_state VALUES (?, ?, ?)", (node["id"], "copilot_session", json.dumps("old-session")))
        store.init()
        self.assertIsNone(store.get_agent(node["id"])["copilot_session"])
        store.set_session(node["id"], "new-session", "copilot_session")
        with db.conn() as c:
            self.assertEqual(json.loads(c.execute("SELECT value FROM node_state").fetchone()[0]), "old-session")
        self.assertEqual(store.session_state(self.project, node["id"])["copilot_session"], "new-session")
        folder = self.root / "other-project"
        folder.mkdir()
        other = store.create_project(str(folder), {})
        self.assertEqual(store.session_state(other, node["id"]), {})

    async def test_assistant_runner_persists_conversations_in_project(self):
        for provider, key, events in (
            ("claude", "claude_session", [{"type": "result", "session_id": "claude-chat", "subtype": "success"}]),
            ("github", "copilot_session", [{"type": "result", "sessionId": "github-chat", "exitCode": 0}]),
        ):
            with self.subTest(provider=provider):
                agent = assistant.agent_for("test", self.project, provider)
                runner = assistant.runner("test", self.project["id"], provider)
                with patch.object(asyncio, "create_subprocess_exec", AsyncMock(side_effect=lambda *a, **k: self.process(events))) as spawn:
                    self.assertEqual(await runner.run(agent, "Hi", "you"), "sent")
                    store.init()
                    loaded = assistant.agent_for("test", self.project, provider)
                    self.assertEqual(loaded[key], f"{provider}-chat")
                    await runner.run(loaded, "Again", "you")
                    self.assertIn("--resume", spawn.call_args.args)
                self.assertIsNone(assistant.agent_for("other-user", self.project, provider)[key])

    async def test_claude_runner_keeps_existing_protocol_and_session(self):
        node = self.node(name="Claude", mode="headless", command="claude", system="Claude intro")
        runner = headless.headless.get(node["id"])
        self.assertIs(type(runner), headless.Runner)
        events = [
            {"type": "system", "subtype": "init", "session_id": "claude-session", "model": "sonnet"},
            {"type": "assistant", "message": {"content": [{"type": "text", "text": "Claude reply"}]}},
            {"type": "result", "session_id": "claude-session", "subtype": "success", "total_cost_usd": 0.01},
        ]
        proc = self.process(events)
        with patch.object(asyncio, "create_subprocess_exec", AsyncMock(return_value=proc)) as spawn:
            self.assertEqual(await runner.run(node, "Task", "typed"), "sent")
            self.assertIn("stream-json", spawn.call_args.args)
            self.assertIn("--append-system-prompt", spawn.call_args.args)
            proc.stdin.write.assert_called_once_with(b"Task")
        self.assertEqual(store.get_agent(node["id"])["claude_session"], "claude-session")
        self.assertIsNone(store.get_agent(node["id"])["copilot_session"])
        self.assertEqual(runner.entries[-1]["cost_usd"], 0.01)

    async def test_disabled_claude_does_not_send_login_reminders(self):
        providers.save({"claude_enabled": False})
        with patch.dict(notify.login, {"logged_in": False}), patch.object(notify, "send", AsyncMock()) as send:
            await notify._remind_login({"enabled": True, "login_check": True})
            send.assert_not_awaited()

    async def test_run_transcript_resume_and_fresh_conversation(self):
        node = self.node(system="Be concise")
        runner = headless.headless.get(node["id"])
        events = [
            {"type": "session.start", "data": {"sessionId": "saved", "selectedModel": "auto"}},
            {"type": "assistant.message", "data": {"content": "Working"}},
            {"type": "tool.execution_start", "data": {"toolName": "view", "toolCallId": "tool1", "arguments": {"path": "README.md"}}},
            {"type": "tool.execution_complete", "data": {"toolCallId": "tool1", "success": True, "result": {"content": "Contents"}}},
            {"type": "assistant.message", "data": {"content": "Done"}},
            {"type": "result", "sessionId": "saved", "exitCode": 0, "usage": {"sessionDurationMs": 1500}},
        ]
        with patch.object(asyncio, "create_subprocess_exec", AsyncMock(side_effect=lambda *a, **k: self.process(events))) as spawn:
            self.assertEqual(await runner.run(node, "Task", "typed"), "sent")
            args = spawn.call_args.args
            self.assertIn("Instructions:\nBe concise\n\nRequest:\nTask", args)
            self.assertIn("--session-id", args)
            self.assertEqual(store.get_agent(node["id"])["copilot_session"], "saved")
            self.assertIsNone(store.get_agent(node["id"])["claude_session"])
            result = runner.entries[-1]
            self.assertEqual(result["duration_ms"], 1500)
            self.assertTrue(result["ok"])
            self.assertEqual([e["kind"] for e in runner.entries], ["prompt", "info", "text", "tool", "tool_result", "text", "result"])
            self.assertEqual(history.read(node["id"])[0]["end"], "finished")
            await runner.run(store.get_agent(node["id"]), "Again", "typed")
            self.assertIn("--resume", spawn.call_args.args)
            self.assertTrue(next(e for e in reversed(runner.entries) if e["kind"] == "prompt")["resumed"])
            await main.new_conversation(node["id"], {})
            await runner.run(store.get_agent(node["id"]), "Fresh", "typed")
            self.assertNotIn("--resume", spawn.call_args.args)
            fresh = store.update_node(node["id"], {"keep_conversation": False})
            await runner.run(fresh, "No context", "typed")
            self.assertNotIn("--resume", spawn.call_args.args)
        reloaded = CopilotRunner(node["id"])
        self.assertEqual(reloaded.entries, runner.entries)

    async def test_failures_denials_and_cancellation(self):
        node = self.node()
        runner = headless.headless.get(node["id"])
        denied = [
            {"type": "tool.execution_start", "data": {"toolName": "shell", "toolCallId": "x"}},
            {"type": "tool.execution_complete", "data": {"toolCallId": "x", "success": False, "error": {"message": "Permission denied"}}},
            {"type": "result", "exitCode": 0},
        ]
        with patch.object(notify, "agent_needs_input", AsyncMock()) as needs_input:
            with patch.object(asyncio, "create_subprocess_exec", AsyncMock(return_value=self.process(denied))):
                await runner.run(node, "Task", "typed")
                self.assertEqual(runner.entries[-1]["denied"], ["shell"])
                await asyncio.sleep(0)
                needs_input.assert_awaited_once()
            events = [{"type": "session.error", "data": {"message": "Sign in with copilot login"}}, {"type": "result", "exitCode": 0}]
            with patch.object(asyncio, "create_subprocess_exec", AsyncMock(return_value=self.process(events))):
                self.assertIn("failed: Sign in", await runner.run(node, "Task", "typed"))
                self.assertFalse(runner.entries[-1]["ok"])
            with patch.object(asyncio, "create_subprocess_exec", AsyncMock(return_value=self.process([], 1, "copilot: command not found"))):
                self.assertIn("command not found", await runner.run(node, "Task", "typed"))
            proc = self.process([])
            proc.stdout = asyncio.StreamReader()
            proc.terminate.side_effect = proc.stdout.feed_eof
            with patch.object(asyncio, "create_subprocess_exec", AsyncMock(return_value=proc)):
                task = asyncio.create_task(runner.run(node, "Task", "typed"))
                for _ in range(10):
                    if runner.busy:
                        break
                    await asyncio.sleep(0)
                self.assertTrue(runner.busy)
                await runner.cancel()
                self.assertEqual(await task, "cancelled")
                proc.terminate.assert_called_once()

    async def test_disabled_nodes_skip_manual_scheduled_and_terminal_runs(self):
        for mode, provider in (("github", "github"), ("github_terminal", "github"), ("headless", "claude"), ("terminal", "claude")):
            node = self.node(name=mode, mode=mode, command="copilot" if provider == "github" else "claude")
            providers.save({f"{provider}_enabled": False})
            with patch.object(asyncio, "create_subprocess_exec", AsyncMock()) as spawn:
                for source in ("manual", "typed", "schedule", "trigger"):
                    result = await scheduler.run_prompt(node["id"], source=source)
                    self.assertIn("skipped:", result["result"])
                spawn.assert_not_called()
            if mode in ("terminal", "github_terminal"):
                with self.assertRaises(store.StoreError):
                    manager.start(node)
            else:
                self.assertIn("disabled", await headless.headless.get(node["id"]).run(node, "Task", "typed"))
            providers.save({f"{provider}_enabled": True})

    async def test_scheduler_dispatch_and_after_trigger(self):
        node = self.node()
        target = self.node(name="Follow up")
        store.create_node(self.project["id"], "trigger", {
            "name": "After GitHub", "when": "after", "source_id": node["id"], "target_ids": [target["id"]],
        })
        with patch.object(asyncio, "create_subprocess_exec", AsyncMock(return_value=self.process([{"type": "result", "exitCode": 0}]))), \
             patch.object(triggers, "fire") as fire:
            result = await scheduler.run_prompt(node["id"], source="schedule")
            self.assertEqual(result["result"], "sent")
            fire.assert_called_once()
            self.assertEqual(fire.call_args.args[0]["target_ids"], [target["id"]])

    def terminal_session(self, node):
        proc = Mock()
        proc.getwinsize.return_value = (32, 120)
        session = sessions.Session(node["id"], proc, hooks=True, provider="github", ready=True)
        manager.sessions[node["id"]] = session
        return session

    async def hook(self, node, event):
        request = Mock()
        request.json = AsyncMock(return_value={
            "agent_id": node["id"], "event": event, "session_id": "copilot-conversation",
        })
        with patch.object(main, "_internal_auth"):
            await main.hook_event(request)
        if main._background:
            await asyncio.gather(*main._background)

    def test_terminal_creation_persistence_and_controls(self):
        response = self.client.post("/api/agents", json={
            "name": "Interactive Copilot", "project_id": self.project["id"], "mode": "github_terminal",
            "system": "Ask for the email", "greet": True, "show_tab": True, "keep_conversation": False,
            "permission_mode": "auto", "allowed_tools": "shell(git diff)", "model": "auto",
        })
        self.assertEqual(response.status_code, 201, response.text)
        node = response.json()
        self.assertEqual(node["command"], "copilot")
        store.init()
        loaded = store.get_agent(node["id"])
        self.assertEqual(loaded["mode"], "github_terminal")
        self.assertTrue(loaded["greet"])
        self.assertTrue(loaded["show_tab"])
        self.assertFalse(loaded["keep_conversation"])
        self.assertEqual(loaded["permission_mode"], "auto")
        self.assertEqual(loaded["allowed_tools"], "shell(git diff)")
        self.assertEqual(loaded["system"].strip(), "Ask for the email")
        with patch.object(manager, "start") as start, patch.object(manager, "stop", AsyncMock()) as stop:
            self.assertEqual(self.client.post(f"/api/agents/{node['id']}/start").status_code, 200)
            self.assertEqual(self.client.post(f"/api/agents/{node['id']}/restart").status_code, 200)
            self.assertEqual(self.client.post(f"/api/agents/{node['id']}/stop").status_code, 200)
            self.assertEqual(start.call_count, 2)
            self.assertEqual(stop.await_count, 2)
        self.assertEqual(self.client.patch(f"/api/agents/{node['id']}", json={"mode": "terminal"}).status_code, 400)
        self.assertEqual(self.client.post("/api/agents", json={
            "name": "Bad command", "project_id": self.project["id"], "mode": "github_terminal", "command": "claude",
        }).status_code, 400)
        providers.save({"github_enabled": False})
        with patch.object(sessions.PtyProcess, "spawn") as spawn:
            self.assertEqual(self.client.post(f"/api/agents/{node['id']}/start").status_code, 400)
            spawn.assert_not_called()

    async def test_terminal_autostart_and_mode_switch_preserve_transcript(self):
        with patch.object(manager, "start") as start:
            node = await main.create_agent(main.AgentCreate(
                name="Autostart Copilot", project_id=self.project["id"], mode="github_terminal", autostart=True,
            ), {})
            start.assert_called_once()
        with patch.object(manager, "stop", AsyncMock()) as stop:
            node = await main.update_agent(node["id"], main.AgentUpdate(mode="github"), {})
            stop.assert_awaited_once_with(node["id"])
        runner = headless.headless.get(node["id"])
        runner.add("text", text="Previous reply")
        with patch.object(runner, "cancel", AsyncMock()) as cancel:
            node = await main.update_agent(node["id"], main.AgentUpdate(mode="github_terminal"), {})
            cancel.assert_awaited_once()
        self.assertEqual(node["runtime"]["status"], "stopped")
        self.assertNotIn(node["id"], headless.headless.runners)
        node = await main.update_agent(node["id"], main.AgentUpdate(mode="github"), {})
        self.assertEqual(headless.headless.get(node["id"]).entries[-1]["text"], "Previous reply")

    async def test_terminal_pty_command_intro_permissions_and_resume(self):
        node = self.node(mode="github_terminal", system="Ask for email", greet=True, model="auto")
        proc = Mock()
        proc.getwinsize.return_value = (32, 120)
        loop = asyncio.get_running_loop()
        with patch.object(sessions.PtyProcess, "spawn", return_value=proc) as spawn, \
             patch.object(loop, "add_reader"), patch.object(telemetry, "wrap_command") as claude_wrap:
            session = manager.start(node)
            argv = spawn.call_args.args[0]
            command = argv[-1].split("; ", 1)[0]
            copilot = shlex.split(command)
            self.assertEqual(copilot[:2], ["exec", "copilot"])
            self.assertNotIn("--prompt", copilot)
            self.assertNotIn("--output-format", copilot)
            self.assertNotIn("--no-ask-user", copilot)
            self.assertIn("--plugin-dir", copilot)
            self.assertIn("--interactive", copilot)
            self.assertIn("--model", copilot)
            self.assertEqual(spawn.call_args.kwargs["env"]["AGENTS_COPILOT_INTRO"], "Ask for email")
            self.assertEqual(spawn.call_args.kwargs["cwd"], node["home_dir"])
            self.assertEqual(session.provider, "github")
            self.assertTrue(session.hooks)
            self.assertIs(manager.start(node), session)
            claude_wrap.assert_not_called()
        self.assertIn("--resume", shlex.split(terminal_command(node | {"copilot_session": "saved"})))
        self.assertNotIn("--resume", shlex.split(terminal_command(node | {"copilot_session": "saved", "keep_conversation": False})))

    async def test_terminal_prompts_hooks_history_notifications_and_after_triggers(self):
        node = self.node(mode="github_terminal")
        target = self.node(name="Follow up")
        store.create_node(self.project["id"], "trigger", {
            "name": "After Copilot", "when": "after", "source_id": node["id"], "target_ids": [target["id"]],
        })
        session = self.terminal_session(node)

        async def submit(text):
            self.assertEqual(text, "Do the task")
            await self.hook(node, "UserPromptSubmit")

        with patch.object(session, "send_prompt", AsyncMock(side_effect=submit)) as send, \
             patch.object(headless.headless, "get") as headless_get, \
             patch.object(triggers, "fire") as fire:
            for source in ("manual", "schedule", "trigger Watcher"):
                result = await scheduler.run_prompt(node["id"], source=source)
                self.assertEqual(result["result"], "sent")
                self.assertEqual(session.status(), "busy")
                self.assertEqual(history.running(node["id"])["source"], source)
                await self.hook(node, "PermissionRequest")
                self.assertEqual(notify.pending[node["id"]]["kind"], "permission_prompt")
                await self.hook(node, "Stop")
                self.assertEqual(session.status(), "idle")
                self.assertEqual(history.read(node["id"])[0]["end"], "finished")
                self.assertEqual(history.read(node["id"])[0]["source"], source)
            self.assertEqual(send.await_count, 3)
            self.assertEqual(fire.call_count, 3)
            await self.hook(node, "Stop")
            self.assertEqual(fire.call_count, 3)
            headless_get.assert_not_called()
        self.assertEqual(store.get_agent(node["id"])["copilot_session"], "copilot-conversation")
        with patch.object(triggers, "fire"):
            await self.hook(node, "UserPromptSubmit")
            self.assertEqual(history.running(node["id"])["source"], "typed")
            await self.hook(node, "Stop")

    async def test_terminal_busy_turn_is_not_interrupted_during_quiet_output(self):
        node = self.node(mode="github_terminal")
        session = self.terminal_session(node)
        session.turn_active = True
        session.last_active_at = 0
        self.assertEqual(session.status(), "busy")
        with patch.object(session, "wait_idle", AsyncMock(return_value=False)) as idle, \
             patch.object(session, "wait_quiet", AsyncMock()) as quiet, \
             patch.object(session, "send_prompt", AsyncMock()) as send:
            result = await scheduler.run_prompt(node["id"], source="trigger Watcher")
            self.assertIn("skipped: agent stayed busy", result["result"])
            idle.assert_awaited_once()
            quiet.assert_not_awaited()
            send.assert_not_awaited()

    async def test_terminal_trust_blocks_prompts_without_waiting_for_a_turn(self):
        node = self.node(mode="github_terminal")
        session = self.terminal_session(node)
        session.ready = False
        with patch.object(session, "awaiting_trust", return_value=True), \
             patch.object(session, "wait_idle", AsyncMock()) as idle, \
             patch.object(session, "send_prompt", AsyncMock()) as send:
            result = await scheduler.run_prompt(node["id"], source="trigger Watcher")
            self.assertIn("skipped: Copilot is asking to trust this folder", result["result"])
            idle.assert_not_awaited()
            send.assert_not_awaited()

    async def test_terminal_start_waits_for_greeting_before_sending_trigger_prompt(self):
        node = self.node(mode="github_terminal", greet=True)
        session = self.terminal_session(node)
        session.turn_active = True
        manager.sessions.clear()
        calls = []

        async def idle(**kwargs):
            calls.append("greeting ended")
            session.turn_active = False
            return True

        async def send(text):
            calls.append("trigger submitted")
            await self.hook(node, "UserPromptSubmit")

        def start(node):
            manager.sessions[node["id"]] = session
            return session

        with patch.object(manager, "start", side_effect=start), \
             patch.object(scheduler.asyncio, "sleep", AsyncMock()), \
             patch.object(session, "wait_ready", AsyncMock(return_value=True)), \
             patch.object(session, "wait_idle", AsyncMock(side_effect=idle)), \
             patch.object(session, "send_prompt", AsyncMock(side_effect=send)):
            result = await scheduler.run_prompt(node["id"], source="trigger Watcher")
        self.assertEqual(result["result"], "sent")
        self.assertEqual(calls, ["greeting ended", "trigger submitted"])
        await self.hook(node, "Stop")

    def test_terminal_websocket_replays_and_accepts_input_and_resize(self):
        node = self.node(mode="github_terminal")
        session = self.terminal_session(node)
        session.buffer += b"Copilot terminal"
        with patch.object(main, "ws_user", AsyncMock(return_value=True)), \
             patch.object(session, "write", side_effect=session._broadcast) as write, \
             patch.object(session, "resize") as resize:
            with self.client.websocket_connect(f"/ws/agents/{node['id']}/terminal") as ws:
                self.assertEqual(ws.receive_bytes(), b"Copilot terminal")
                ws.send_json({"type": "resize", "cols": 100, "rows": 40})
                ws.send_json({"type": "input", "data": "hello\r"})
                self.assertEqual(ws.receive_bytes(), b"hello\r")
            write.assert_called_once_with(b"hello\r")
            resize.assert_called_once_with(100, 40)
            with self.client.websocket_connect(f"/ws/agents/{node['id']}/terminal") as ws:
                self.assertEqual(ws.receive_bytes(), b"Copilot terminal")
        self.assertIs(manager.get(node["id"]), session)
        self.assertTrue(session.alive)

    def test_copilot_prompt_hook_returns_intro_and_ignores_subagents(self):
        for payload, expected in (({"sessionId": "saved"}, True), ({"sessionId": "saved", "agentId": "child"}, False)):
            output = io.StringIO()
            with patch.object(event_hook.sys, "argv", ["event_hook.py", "UserPromptSubmit"]), \
                 patch.object(event_hook.sys, "stdin", io.StringIO(json.dumps(payload))), \
                 patch.dict(event_hook.os.environ, {
                     "AGENTS_EVENT_URL": "http://localhost/event", "AGENTS_TELEMETRY_TOKEN": "test",
                     "AGENT_ID": "node", "AGENTS_COPILOT_INTRO": "Ask for the email",
                 }), patch.object(event_hook.urllib.request, "urlopen") as post, redirect_stdout(output):
                event_hook.main()
                if expected:
                    self.assertEqual(json.loads(output.getvalue()), {"additionalContext": "Ask for the email"})
                    data = json.loads(post.call_args.args[0].data)
                    self.assertEqual(data["session_id"], "saved")
                    self.assertEqual(data["agent_id"], "node")
                    self.assertNotIn("prompt", data)
                else:
                    self.assertEqual(output.getvalue(), "")
                    post.assert_not_called()

    async def test_copilot_terminal_readiness_does_not_confuse_trust_with_composer(self):
        session = self.terminal_session(self.node(mode="github_terminal"))
        session.ready = False
        session.stream.feed("Confirm folder trust\r\nDo you trust the files in this folder?\r\n❯ 1. Yes\r\n".encode())
        self.assertTrue(session.awaiting_trust())
        self.assertFalse(session.input_ready())
        session.screen.reset()
        session.stream.feed("──────────────────────\r\n❯ \r\n──────────────────────".encode())
        self.assertTrue(session.input_ready())
        session.ready = True
        self.assertFalse(session.awaiting_trust())


if __name__ == "__main__":
    unittest.main()
