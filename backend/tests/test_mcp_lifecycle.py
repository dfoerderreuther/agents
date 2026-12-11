import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

import httpx

from app import db, history, main, mcp_server, store
from app.auth import require_user
from app.sessions import manager


class McpLifecycleTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        for obj, name, value in (
            (db, "DB_PATH", self.root / "test.db"),
            (store, "_projects", {}),
            (store, "_listeners", []),
            (manager, "sessions", {}),
            (manager, "start", Mock()),
            (history, "_open", {}),
            (history, "_expect", {}),
            (main, "_project_locks", {}),
            (main, "FS_ROOT", self.root),
            (mcp_server, "_token", Mock(return_value="test-token")),
        ):
            p = patch.object(obj, name, value)
            p.start()
            self.addCleanup(p.stop)
        old = main.app.dependency_overrides.copy()
        self.addCleanup(lambda: setattr(main.app, "dependency_overrides", old))
        main.app.dependency_overrides[require_user] = lambda: {"id": "test", "role": "user"}
        transport = httpx.ASGITransport(app=main.app)
        client_type = httpx.AsyncClient
        self.http_clients = Mock(side_effect=lambda **kwargs: client_type(transport=transport, **kwargs))
        p = patch.object(mcp_server.httpx, "AsyncClient", self.http_clients)
        p.start()
        self.addCleanup(p.stop)
        db.init()
        folder = self.root / "project"
        folder.mkdir()
        self.project = store.create_project(str(folder), {"name": "Test"})

    async def tool(self, tool_name, **arguments):
        result = await mcp_server.server.call_tool(tool_name, arguments)
        self.assertFalse(result.is_error, result)
        if result.structured_content is not None:
            return result.structured_content
        text = result.content[0].text
        try:
            return json.loads(text)
        except ValueError:
            return text

    async def test_registered_tools_create_read_and_update_shell_lifecycle_settings(self):
        for node_type in ("shell_service", "shell_job"):
            with self.subTest(type=node_type):
                node = await self.tool("create_node", project="Test", name=node_type, type=node_type,
                                       command="echo start", shutdown_command="./stop.sh", autostart=True,
                                       open_url="http://localhost:3000/app")
                self.assertEqual(node["open_url"], "http://localhost:3000/app")
                self.assertEqual(node["shutdown_command"], "./stop.sh")
                self.assertTrue(node["autostart"])
                project = await self.tool("get_project", project="Test")
                saved = next(n for n in project["nodes"] if n["id"] == node["id"])
                self.assertEqual(saved["shutdown_command"], "./stop.sh")
                self.assertTrue(saved["autostart"])
                self.assertEqual(saved["open_url"], "http://localhost:3000/app")
                updated = await self.tool("update_node", node=node["id"], name="Updated " + node_type)
                self.assertEqual(updated["shutdown_command"], "./stop.sh")
                self.assertTrue(updated["autostart"])
                self.assertEqual(updated["open_url"], "http://localhost:3000/app")
                updated = await self.tool("update_node", node=node["id"], shutdown_command="", autostart=False,
                                          open_url="https://example.test/app")
                self.assertEqual(updated["open_url"], "https://example.test/app")
                updated = await self.tool("update_node", node=node["id"], open_url="")
                self.assertEqual(updated["open_url"], "")
                self.assertEqual(updated["shutdown_command"], "")
                self.assertFalse(updated["autostart"])
                self.assertEqual(store.get_agent(node["id"])["command"], "echo start")

    async def test_project_shutdown_timeout_is_visible_configurable_and_validated(self):
        project = await self.tool("get_project", project="Test")
        self.assertEqual(project["project"]["shutdown_timeout"], 10)
        await self.tool("update_project", project="Test", shutdown_timeout=75)
        project = await self.tool("get_project", project="Test")
        self.assertEqual(project["project"]["shutdown_timeout"], 75)
        for value in (0, 1441):
            with self.assertRaisesRegex(mcp_server.ToolError, "422"):
                await mcp_server.server.call_tool("update_project", {"project": "Test", "shutdown_timeout": value})
        self.assertEqual(store.get_project(self.project["id"])["shutdown_timeout"], 75)

    async def test_stop_node_uses_shutdown_aware_endpoint_and_allows_project_timeout(self):
        node = await self.tool("create_node", project="Test", name="Service", type="shell_service",
                               shutdown_command="./stop.sh")
        await self.tool("update_project", project="Test", shutdown_timeout=75)
        with patch.object(manager, "stop", AsyncMock()) as stop:
            await self.tool("stop_node", node="Service", project="Test")
            stop.assert_awaited_once_with(node["id"])
        self.assertEqual(self.http_clients.call_args.kwargs["timeout"], 85)
