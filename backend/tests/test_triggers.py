import unittest
from unittest.mock import AsyncMock, patch

from app import triggers


class TriggerHistoryTests(unittest.IsolatedAsyncioTestCase):
    async def test_watcher_result_has_no_target_runtime(self):
        trigger = {
            "id": "watcher", "name": "Approved email", "project_id": "project",
            "when": "watch", "target_ids": ["worker"],
        }
        for result in ("sent", "failed: process exited"):
            with self.subTest(result=result), \
                 patch.object(triggers.store, "get_project", return_value={}), \
                 patch.object(triggers.store, "get_agent", return_value={"id": "worker"}), \
                 patch.object(triggers, "_send_one", AsyncMock(return_value=result)) as send, \
                 patch.object(triggers.time, "time", side_effect=[100.0, 100.0, 137.0]), \
                 patch.object(triggers, "last_fired", {}), \
                 patch.object(triggers.history, "record") as record:
                await triggers._fire(trigger, {"source": "watch"}, "inbox/approved/email.md", 0)

                send.assert_awaited_once()
                record.assert_called_once_with(
                    "watcher", 100.0, "watch: inbox/approved/email.md", None, result,
                )
                self.assertEqual(triggers.last_fired["watcher"]["result"], result)

    async def test_trigger_preserves_multiple_target_results_without_runtime(self):
        trigger = {
            "id": "schedule", "name": "Scheduled work", "project_id": "project",
            "when": "schedule", "target_ids": ["first", "second"],
        }
        with patch.object(triggers.store, "get_project", return_value={}), \
             patch.object(triggers.store, "get_agent", side_effect=[
                 {"id": "first", "name": "First"}, {"id": "second", "name": "Second"},
             ]), \
             patch.object(triggers, "_send_one", AsyncMock(side_effect=["sent", "skipped: busy"])), \
             patch.object(triggers.time, "time", return_value=100.0), \
             patch.object(triggers, "last_fired", {}), \
             patch.object(triggers.history, "record") as record:
            await triggers._fire(trigger, {"source": "schedule"}, None, 0)

            record.assert_called_once_with(
                "schedule", 100.0, "schedule", None, "First: sent; Second: skipped: busy",
            )
