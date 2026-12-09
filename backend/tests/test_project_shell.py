import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app import auth, db, history, main, store
from app.sessions import manager


class ProjectShellTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.temp = Path(temp.name).resolve()
        self.root = self.temp / "project"
        self.root.mkdir()
        self.user = {"id": "user-one", "role": "user"}
        self.lookup = AsyncMock(return_value=self.user)
        for obj, name, value in (
            (db, "DB_PATH", self.temp / "test.db"),
            (store, "_projects", {}),
            (store, "_listeners", []),
            (manager, "sessions", {}),
            (history, "_open", {}),
            (auth, "_lookup", self.lookup),
            (auth, "ALLOWED_ORIGINS", {"http://testserver"}),
        ):
            p = patch.object(obj, name, value)
            p.start()
            self.addCleanup(p.stop)
        env = patch.dict(os.environ, {"SHELL": "/bin/sh", "HOME": str(self.temp)})
        env.start()
        self.addCleanup(env.stop)
        db.init()
        self.project = store.create_project(str(self.root), {"name": "Shell test"})
        app = FastAPI()
        app.add_api_websocket_route("/ws/projects/{project_id}/shell", main.project_shell)
        app.add_api_route("/api/projects/{project_id}", main.delete_project, methods=["DELETE"], status_code=204)
        app.dependency_overrides[auth.require_user] = lambda: self.user
        self.client = self.enterContext(TestClient(app))
        self.addCleanup(self.client.portal.call, manager.stop_all)
        self.url = f"/ws/projects/{self.project['id']}/shell"
        self.headers = {"origin": "http://testserver"}

    def output_until(self, ws, expected: bytes):
        output = b""
        for _ in range(40):
            output += ws.receive_bytes()
            if expected in output:
                return output
        self.fail(f"Shell did not output {expected!r}: {output!r}")

    def test_shell_runs_in_root_and_reuses_process_across_connections(self):
        with self.client.websocket_connect(self.url, headers=self.headers) as ws:
            ws.send_json({"type": "resize", "cols": 84, "rows": 18})
            ws.send_json({"type": "input", "data": "printf '\\n__ROOT__%s\\n' \"$PWD\"\r"})
            self.output_until(ws, ("__ROOT__" + str(self.root)).encode())
            session = next(iter(manager.sessions.values()))
            self.assertEqual(session.proc.getwinsize(), (18, 84))
            pid = session.proc.pid
            ws.send_json({"type": "input", "data": "export PROJECT_TEST=remembered; printf '\\n__READY__%s\\n' \"$PROJECT_TEST\"\r"})
            self.output_until(ws, b"__READY__remembered")
        with self.client.websocket_connect(self.url, headers=self.headers) as ws:
            self.assertEqual(next(iter(manager.sessions.values())).proc.pid, pid)
            ws.send_json({"type": "input", "data": "printf '\\n__REUSED__%s\\n' \"$PROJECT_TEST\"\r"})
            self.output_until(ws, b"__REUSED__remembered")
        self.assertEqual(store.list_agents(), [])
        self.assertEqual(history._open, {})

    def test_shells_are_isolated_by_user_and_removed_with_project(self):
        with self.client.websocket_connect(self.url, headers=self.headers) as ws:
            ws.send_json({"type": "input", "data": "printf '\\n__FIRST__ready\\n'\r"})
            self.output_until(ws, b"\r\n__FIRST__ready\r\n")
        self.lookup.return_value = {"id": "user-two", "role": "user"}
        with self.client.websocket_connect(self.url, headers=self.headers) as ws:
            ws.send_json({"type": "input", "data": "printf '\\n__SECOND__ready\\n'\r"})
            self.output_until(ws, b"\r\n__SECOND__ready\r\n")
        self.assertEqual(len(manager.sessions), 2)
        self.assertEqual(len({s.proc.pid for s in manager.sessions.values()}), 2)
        response = self.client.delete(f"/api/projects/{self.project['id']}")
        self.assertEqual(response.status_code, 204, response.text)
        self.assertEqual(manager.sessions, {})
        self.assertTrue(self.root.is_dir())

    def test_authentication_origin_and_collaborator_checks_precede_spawn(self):
        for user, origin in (
            (None, "http://testserver"),
            (self.user, "https://untrusted.invalid"),
            ({"id": "collaborator", "role": "collaborator"}, "http://testserver"),
        ):
            with self.subTest(user=user, origin=origin):
                self.lookup.return_value = user
                with self.assertRaises(WebSocketDisconnect) as error:
                    with self.client.websocket_connect(self.url, headers={"origin": origin}):
                        self.fail("Unauthorized shell connected")
                self.assertEqual(error.exception.code, 4401)
        self.assertEqual(manager.sessions, {})

    def test_missing_project_and_folder_do_not_spawn_a_shell(self):
        for url in ("/ws/projects/missing/shell", self.url):
            if url == self.url:
                self.root.rename(self.temp / "moved-project")
            with self.assertRaises(WebSocketDisconnect) as error:
                with self.client.websocket_connect(url, headers=self.headers):
                    self.fail("Missing project shell connected")
            self.assertEqual(error.exception.code, 4404)
        self.assertEqual(manager.sessions, {})

    def test_exit_closes_socket_and_reconnect_starts_fresh_shell(self):
        with self.client.websocket_connect(self.url, headers=self.headers) as ws:
            pid = next(iter(manager.sessions.values())).proc.pid
            ws.send_json({"type": "input", "data": "exit\r"})
            for _ in range(40):
                event = ws.receive()
                if event.get("text"):
                    self.assertEqual(json.loads(event["text"])["type"], "exit")
                if event["type"] == "websocket.close":
                    break
            else:
                self.fail("Shell exit did not close the websocket")
        with self.client.websocket_connect(self.url, headers=self.headers) as ws:
            self.assertNotEqual(next(iter(manager.sessions.values())).proc.pid, pid)
            ws.send_json({"type": "input", "data": "printf '\\n__FRESH__ready\\n'\r"})
            self.output_until(ws, b"\r\n__FRESH__ready\r\n")
