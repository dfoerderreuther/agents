import asyncio
import json
import shlex
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

from fastapi.testclient import TestClient

from app import assistant, db, headless, history, main, notify, providers, scheduler, store, triggers
from app.auth import require_user
from app.copilot import CopilotRunner, build_argv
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
        db.set_state(claude["id"], "claude_session", "claude-conversation")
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
        db.set_state(github["id"], "copilot_session", "github-conversation")
        self.assertIsInstance(assistant.runner("test", self.project["id"]), CopilotRunner)
        assistant.reset("test", self.project["id"])
        self.assertIsNone(db.get_state(github["id"], "copilot_session"))
        self.assertEqual(db.get_state(claude["id"], "claude_session"), "claude-conversation")
        providers.save({"assistant_provider": "claude"})
        self.assertEqual(assistant.agent_for("test", self.project)["claude_session"], "claude-conversation")
        providers.save({"assistant_provider": "github", "github_enabled": False})
        self.assertEqual(self.client.post(f"/api/projects/{self.project['id']}/assistant", json={"text": "Hi"}).status_code, 400)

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
                await asyncio.sleep(0)
                self.assertTrue(runner.busy)
                await runner.cancel()
                self.assertEqual(await task, "cancelled")
                proc.terminate.assert_called_once()

    async def test_disabled_nodes_skip_manual_scheduled_and_terminal_runs(self):
        for mode, provider in (("github", "github"), ("headless", "claude"), ("terminal", "claude")):
            node = self.node(name=mode, mode=mode, command="copilot" if mode == "github" else "claude")
            providers.save({f"{provider}_enabled": False})
            with patch.object(asyncio, "create_subprocess_exec", AsyncMock()) as spawn:
                for source in ("manual", "typed", "schedule", "trigger"):
                    result = await scheduler.run_prompt(node["id"], source=source)
                    self.assertIn("skipped:", result["result"])
                spawn.assert_not_called()
            if mode == "terminal":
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


if __name__ == "__main__":
    unittest.main()
