import tempfile
import unittest
import logging
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from app import db, main, repositories, store
from app.auth import require_user


class RepositoryTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.temp = Path(temp.name).resolve()
        self.root = self.temp / "project"
        self.root.mkdir()
        for obj, name, value in (
            (db, "DB_PATH", self.temp / "test.db"),
            (store, "_projects", {}),
            (store, "_listeners", []),
            (logging.getLogger("asyncio"), "level", logging.ERROR),
        ):
            p = patch.object(obj, name, value)
            p.start()
            self.addCleanup(p.stop)
        db.init()
        self.project = store.create_project(str(self.root), {"name": "Test"})
        self.url = f"/api/projects/{self.project['id']}"
        self.client = TestClient(main.app)
        self.addCleanup(self.client.close)
        old = main.app.dependency_overrides.copy()
        self.addCleanup(lambda: setattr(main.app, "dependency_overrides", old))
        main.app.dependency_overrides[require_user] = lambda: {"id": "test", "role": "admin"}

    async def git(self, folder, *args, **kwargs):
        return await repositories.run_git(folder, *args, **kwargs)

    async def init(self, folder):
        folder.mkdir(parents=True, exist_ok=True)
        await self.git(folder, "init", "-q")
        await self.git(folder, "config", "user.name", "Test")
        await self.git(folder, "config", "user.email", "test@example.invalid")

    async def commit(self, folder, message="Fixture"):
        await self.git(folder, "add", "-A")
        await self.git(folder, "commit", "-q", "-m", message)

    def entries(self, path=""):
        response = self.client.get(self.url + "/files", params={"path": path})
        self.assertEqual(response.status_code, 200, response.text)
        return {e["name"]: e for e in response.json()["entries"]}

    async def test_new_projects_preserve_ignore_and_runtime_is_excluded(self):
        text = (self.root / ".gitignore").read_text()
        self.assertIn("/.agentsproject/.runtime/", text)
        (self.root / ".gitignore").write_text("# Existing\nkeep-local")
        store.unregister_project(self.project["id"])
        store.create_project(str(self.root), {})
        store.unregister_project(self.project["id"])
        store.create_project(str(self.root), {})
        text = (self.root / ".gitignore").read_text()
        self.assertTrue(text.startswith("# Existing\nkeep-local\n"))
        self.assertEqual(text.count("/.agentsproject/.runtime/"), 1)
        await self.init(self.root)
        for relative in (".agentsproject/.runtime/conversations/test.yaml", ".agentsproject/agent/runtime/history.log"):
            p = self.root / relative
            p.parent.mkdir(parents=True, exist_ok=True)
            p.touch()
            self.assertEqual((await self.git(self.root, "check-ignore", "-q", "--", relative))[0], 0)
        self.assertNotEqual((await self.git(self.root, "check-ignore", "-q", "--", ".agentsproject/project.yaml", check=False))[0], 0)

    async def test_discovery_validates_roots_and_supports_deep_and_multiple_repositories(self):
        await self.init(self.root)
        await self.init(self.root / "source")
        await self.init(self.root / "more" / "than" / "four" / "levels" / "software")
        (self.root / "plain").mkdir()
        (self.root / "fake" / ".git").mkdir(parents=True)
        result = self.client.get(self.url + "/git/repos")
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(set(result.json()["repos"]), {"", "source", "more/than/four/levels/software"})
        entries = self.entries()
        self.assertEqual(entries["source"]["repository"]["kind"], "repository")
        self.assertFalse(entries["source"]["repository"]["ignored"])
        self.assertIsNone(entries["plain"]["repository"])
        self.assertIsNone(entries["fake"]["repository"])

    async def test_worktree_git_file_is_detected(self):
        source = self.root / "source"
        await self.init(source)
        (source / "main.py").write_text("print('test')\n")
        await self.commit(source)
        worktree = self.root / "worktree"
        await self.git(source, "worktree", "add", "-q", "-b", "other", str(worktree))
        self.assertTrue((worktree / ".git").is_file())
        self.assertEqual(self.entries()["worktree"]["repository"]["kind"], "repository")
        self.assertIn("worktree", self.client.get(self.url + "/git/repos").json()["repos"])

    async def test_exclusion_is_literal_idempotent_and_dismissal_persists(self):
        await self.init(self.root)
        name = "source [one]*"
        await self.init(self.root / name)
        (self.root / "source oops").mkdir()
        response = self.client.post(self.url + "/git/dismiss", json={"repo": name})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(response.json()["dismissed"])
        store.init()
        self.assertTrue(self.entries()[name]["repository"]["dismissed"])
        before = (self.root / ".gitignore").read_text()
        self.assertNotIn(repositories.ignore_rule(name), before)
        for _ in range(2):
            response = self.client.post(self.url + "/git/exclude", json={"repo": name})
            self.assertEqual(response.status_code, 200, response.text)
            self.assertTrue(response.json()["ignored"])
        self.assertEqual((self.root / ".gitignore").read_text().count(repositories.ignore_rule(name)), 1)
        self.assertNotEqual((await self.git(self.root, "check-ignore", "-q", "--", "source oops/", check=False))[0], 0)
        self.assertTrue(self.entries()[name]["repository"]["ignored"])

    async def test_exclusion_before_git_initialization_and_explicit_init(self):
        await self.init(self.root / "source")
        response = self.client.post(self.url + "/git/exclude", json={"repo": "source"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(response.json()["ignored"])
        self.assertFalse((self.root / ".git").exists())
        response = self.client.post(self.url + "/git/init")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(set(response.json()["repos"]), {"", "source"})
        self.assertTrue(self.entries()["source"]["repository"]["ignored"])

    async def test_exclusion_overrides_later_negations_without_rewriting_existing_rules(self):
        await self.init(self.root)
        await self.init(self.root / "source")
        gi = self.root / ".gitignore"
        original = gi.read_text() + "/source/\n!/source/\n"
        gi.write_text(original)
        self.assertFalse(self.entries()["source"]["repository"]["ignored"])
        response = self.client.post(self.url + "/git/exclude", json={"repo": "source"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(response.json()["ignored"])
        self.assertTrue(gi.read_text().startswith(original))
        self.assertEqual(gi.read_text().count("/source/\n"), 3)
        before = gi.read_text()
        self.client.post(self.url + "/git/exclude", json={"repo": "source"})
        self.assertEqual(gi.read_text(), before)

    async def test_nested_repository_exclusion_targets_its_immediate_parent(self):
        await self.init(self.root)
        await self.init(self.root / "source")
        await self.init(self.root / "source" / "library")
        response = self.client.post(self.url + "/git/exclude", json={"repo": "source/library"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["parent"], "source")
        self.assertTrue(response.json()["ignored"])
        self.assertIn("/library/", (self.root / "source" / ".gitignore").read_text())
        self.assertNotIn("/library/", (self.root / ".gitignore").read_text())

    async def test_parent_commit_and_revert_block_independent_repositories(self):
        await self.init(self.root)
        await self.commit(self.root)
        source = self.root / "source"
        await self.init(source)
        (source / "main.py").write_text("original\n")
        await self.commit(source)
        (source / "main.py").write_text("changed\n")
        changes = self.client.get(self.url + "/git/status").json()["changes"]
        path = next(c["path"] for c in changes if c["path"].rstrip("/") == "source")
        self.assertTrue(next(c for c in changes if c["path"] == path)["blocked"])
        for operation in ("commit", "revert"):
            response = self.client.post(self.url + "/git/" + operation, json={"message": "Wrong repo", "paths": [path]})
            self.assertEqual(response.status_code, 409, response.text)
        self.assertEqual((source / "main.py").read_text(), "changed\n")
        response = self.client.post(self.url + "/git/commit", json={"repo": "source", "message": "Software change", "paths": ["main.py"]})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual((await self.git(source, "log", "-1", "--format=%s"))[1].strip(), "Software change")

    async def test_tracked_exclusion_requires_consent_and_removal_can_be_committed(self):
        await self.init(self.root)
        source = self.root / "source"
        source.mkdir()
        (source / "main.py").write_text("original\n")
        await self.commit(self.root)
        await self.init(source)
        await self.commit(source)
        (source / "main.py").write_text("software change\n")
        (self.root / "unrelated.txt").write_text("Leave staged\n")
        await self.git(self.root, "add", "--", "unrelated.txt")
        info = self.entries()["source"]["repository"]
        self.assertTrue(info["tracked"])
        response = self.client.post(self.url + "/git/exclude", json={"repo": "source"})
        self.assertEqual(response.status_code, 409, response.text)
        self.assertNotIn("/source/", (self.root / ".gitignore").read_text())
        response = self.client.post(self.url + "/git/exclude", json={"repo": "source", "untrack": True})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertFalse(response.json()["tracked"])
        self.assertTrue(response.json()["ignored"])
        changes = self.client.get(self.url + "/git/status").json()["changes"]
        removal = next(c for c in changes if c["path"] == "source/main.py")
        self.assertTrue(removal["index_removed"])
        self.assertTrue(removal["untracking"])
        self.assertNotIn("blocked", removal)
        response = self.client.post(self.url + "/git/revert", json={"paths": ["source/main.py"]})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual((source / "main.py").read_text(), "software change\n")
        self.assertTrue(self.entries()["source"]["repository"]["tracked"])
        response = self.client.post(self.url + "/git/exclude", json={"repo": "source", "untrack": True})
        self.assertEqual(response.status_code, 200, response.text)
        response = self.client.post(self.url + "/git/commit", json={
            "message": "Separate software", "paths": [".gitignore", "source/main.py"],
        })
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual((source / "main.py").read_text(), "software change\n")
        self.assertEqual((await self.git(self.root, "ls-tree", "-r", "--name-only", "HEAD", "--", "source"))[1], "")
        self.assertEqual((await self.git(self.root, "diff", "--cached", "--name-only"))[1].strip(), "unrelated.txt")
        self.assertEqual((await self.git(source, "log", "-1", "--format=%s"))[1].strip(), "Fixture")

    async def test_submodule_reference_stays_managed_by_parent(self):
        await self.init(self.root)
        await self.commit(self.root)
        source = self.temp / "software"
        await self.init(source)
        (source / "main.py").write_text("original\n")
        await self.commit(source)
        await self.git(self.root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", str(source), "module")
        await self.commit(self.root)
        self.assertEqual(self.entries()["module"]["repository"]["kind"], "submodule")
        response = self.client.post(self.url + "/git/exclude", json={"repo": "module", "untrack": True})
        self.assertEqual(response.status_code, 409, response.text)
        module = self.root / "module"
        await self.git(module, "config", "user.name", "Test")
        await self.git(module, "config", "user.email", "test@example.invalid")
        (module / "main.py").write_text("changed\n")
        await self.commit(module)
        change = next(c for c in self.client.get(self.url + "/git/status").json()["changes"] if c["path"] == "module")
        self.assertNotIn("blocked", change)
        response = self.client.post(self.url + "/git/commit", json={"message": "Update submodule", "paths": ["module"]})
        self.assertEqual(response.status_code, 200, response.text)

    async def test_repo_management_rejects_plain_folders_traversal_and_symlinks(self):
        await self.init(self.root)
        (self.root / "plain").mkdir()
        outside = self.temp / "outside"
        await self.init(outside)
        (self.root / "linked").symlink_to(outside, target_is_directory=True)
        for path in ("plain", "../outside", "linked"):
            response = self.client.post(self.url + "/git/exclude", json={"repo": path})
            self.assertEqual(response.status_code, 400, response.text)
        self.assertNotIn("linked", self.entries())

