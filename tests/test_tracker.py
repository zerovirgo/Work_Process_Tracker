"""Automated unit and integration tests for Work Process Tracker."""

from __future__ import annotations

import json
import sqlite3
import tempfile
import threading
import time
import unittest
from pathlib import Path
from urllib import request

from app.database import TrackerDatabase
from app.server import TrackerHTTPServer


class TestTrackerDatabase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self._tmp.name) / "test.db"
        self.db = TrackerDatabase(self.db_path)

    def tearDown(self) -> None:
        self.db.close()
        self._tmp.cleanup()

    def test_default_stages_and_custom_stage_lifecycle(self) -> None:
        stages = self.db.list_stages()
        kinds = {s["kind"] for s in stages}
        self.assertTrue({"active", "queue", "backlog", "waiting", "done"}.issubset(kinds))

        # Add custom stage
        custom = self.db.create_stage("審核中", color="#14b8a6", icon="🔎")
        self.assertEqual(custom["name"], "審核中")
        self.assertEqual(custom["kind"], "custom")
        self.assertFalse(custom["is_system"])

        # Put a task in custom stage, then delete custom stage -> task safely migrates to backlog
        t = self.db.create_task({"title": "待審核任務", "stage_id": custom["id"]})
        self.assertEqual(t["stage_id"], custom["id"])

        del_res = self.db.delete_stage(custom["id"])
        self.assertEqual(del_res["moved_tasks"], 1)
        t_after = self.db.get_task(t["id"])
        self.assertEqual(t_after["stage_id"], "todo")

        # System stages cannot be deleted
        with self.assertRaises(ValueError):
            self.db.delete_stage("in_progress")

    def test_painless_dynamic_fields_and_sql_filtering(self) -> None:
        # 1. Pre-create a task BEFORE new custom fields exist
        t1 = self.db.create_task({"title": "舊任務"})

        # 2. Dynamically register a new field -> existing task automatically gets default
        f_client = self.db.create_field(
            label="客戶名稱",
            field_type="text",
            field_key="client_name",
            default_value="內部專案",
            show_on_card=True,
        )
        self.assertEqual(f_client["field_key"], "client_name")
        t1_refreshed = self.db.get_task(t1["id"])
        self.assertEqual(t1_refreshed["custom_fields"]["client_name"], "內部專案")

        # 3. Painless ad-hoc insert with brand-new fields (both in custom_fields AND top-level!)
        t2 = self.db.create_task(
            {
                "title": "新客戶需求",
                "custom_fields": {
                    "client_name": "台積電",
                    "預算金額": 500000,
                    "參考連結": "https://example.com/spec",
                },
                "是否急件": True,
            }
        )
        self.assertEqual(t2["custom_fields"]["client_name"], "台積電")
        self.assertEqual(t2["custom_fields"]["預算金額"], 500000)
        self.assertEqual(t2["custom_fields"]["是否急件"], True)

        # Verify auto-registration inferred field types accurately
        fields_by_key = {f["field_key"]: f for f in self.db.list_fields()}
        self.assertIn("預算金額", fields_by_key)
        self.assertEqual(fields_by_key["預算金額"]["field_type"], "number")
        self.assertEqual(fields_by_key["參考連結"]["field_type"], "url")
        self.assertEqual(fields_by_key["是否急件"]["field_type"], "checkbox")

        # 4. Query in SQL via JSON1 custom_filters
        matched = self.db.list_tasks(custom_filters={"client_name": "台積電"})
        self.assertEqual(len(matched), 1)
        self.assertEqual(matched[0]["id"], t2["id"])

        matched_num = self.db.list_tasks(custom_filters={"預算金額": 500000})
        self.assertEqual(len(matched_num), 1)
        self.assertEqual(matched_num[0]["id"], t2["id"])

        # 5. CSV export includes dynamic field columns
        csv_text = self.db.export_csv()
        self.assertTrue(csv_text.startswith("\ufeff"))
        self.assertIn("客戶名稱", csv_text)
        self.assertIn("預算金額", csv_text)
        self.assertIn("台積電", csv_text)

    def test_drag_to_active_auto_timer_and_auto_bump_to_queued(self) -> None:
        t_a = self.db.create_task({"title": "任務 A", "stage_id": "todo"})
        t_b = self.db.create_task({"title": "任務 B", "stage_id": "todo"})
        t_q = self.db.create_task({"title": "原本排隊的任務", "stage_id": "queued"})

        # Drag Task A into `in_progress`
        res_a = self.db.move_task(t_a["id"], "in_progress")
        self.assertIsNone(res_a["bumped_task"])
        self.assertIsNotNone(res_a["task"]["actual_start_at"])
        self.assertIsNotNone(res_a["task"]["active_session"])
        self.assertIsNone(res_a["task"]["active_session"]["ended_at"])

        # Let Task A run briefly so elapsed time >= 1s
        time.sleep(1.1)

        # Drag Task B into `in_progress` -> MUST bump Task A to top of `queued` and close its timer!
        res_b = self.db.move_task(t_b["id"], "in_progress")
        self.assertIsNotNone(res_b["bumped_task"])
        self.assertEqual(res_b["bumped_task"]["id"], t_a["id"])
        self.assertEqual(res_b["bumped_task"]["stage_id"], "queued")
        self.assertIsNone(res_b["bumped_task"]["active_session"])
        self.assertGreaterEqual(res_b["bumped_task"]["total_active_seconds"], 1)

        # Verify bumped session records exact end_reason and bumped_by_task_id
        a_detail = self.db.get_task(t_a["id"])
        self.assertEqual(len(a_detail["sessions"]), 1)
        self.assertEqual(a_detail["sessions"][0]["end_reason"], "bumped_by_new_task")
        self.assertEqual(a_detail["sessions"][0]["bumped_by_task_id"], t_b["id"])
        self.assertEqual(a_detail["sessions"][0]["bumped_by_title"], "任務 B")

        # Verify Task A is placed ahead of previously queued task
        queued_tasks = self.db.list_tasks(stage_id="queued")
        self.assertEqual(queued_tasks[0]["id"], t_a["id"])
        self.assertEqual(queued_tasks[1]["id"], t_q["id"])

        # Verify Task B is now active and running
        self.assertEqual(res_b["task"]["stage_id"], "in_progress")
        self.assertIsNotNone(res_b["task"]["active_session"])

        # Pause & resume Task B
        pause_res = self.db.toggle_active_timer(t_b["id"])
        self.assertEqual(pause_res["action"], "paused")
        self.assertIsNone(pause_res["task"]["active_session"])

        resume_res = self.db.toggle_active_timer(t_b["id"])
        self.assertEqual(resume_res["action"], "resumed")
        self.assertIsNotNone(resume_res["task"]["active_session"])

        # Move Task B to `done` -> closes timer and stamps actual_end_at
        done_res = self.db.move_task(t_b["id"], "done")
        self.assertEqual(done_res["task"]["stage_id"], "done")
        self.assertIsNotNone(done_res["task"]["actual_end_at"])
        self.assertIsNone(done_res["task"]["active_session"])

    def test_subtasks_independent_stages_promote_and_cascade_delete(self) -> None:
        parent = self.db.create_task({"title": "中大型專案任務", "stage_id": "in_progress"})
        sub1 = self.db.create_task({"title": "子項目 1：規格整理", "parent_task_id": parent["id"], "stage_id": "todo"})
        sub2 = self.db.create_task({"title": "子項目 2：API 實作", "parent_task_id": parent["id"], "stage_id": "waiting"})
        sub3 = self.db.create_task({"title": "子項目 3：測試驗證", "parent_task_id": parent["id"], "stage_id": "todo"})

        # Switching sub1 to `in_progress` MUST NOT bump its parent out of Active Focus Zone!
        m_sub1 = self.db.move_task(sub1["id"], "in_progress")
        self.assertIsNone(m_sub1["bumped_task"])
        self.assertEqual(m_sub1["task"]["stage_id"], "in_progress")
        self.assertIsNotNone(m_sub1["task"]["actual_start_at"])

        parent_refreshed = self.db.get_task(parent["id"])
        self.assertEqual(parent_refreshed["stage_id"], "in_progress")
        self.assertEqual(len(parent_refreshed["subtasks"]), 3)

        # Sub-tasks can freely jump to `done` or custom stages independently (non-Gantt)
        custom = self.db.create_stage("待審核", color="#14b8a6")
        self.db.move_task(sub3["id"], "done")
        self.db.move_task(sub2["id"], custom["id"])
        self.assertEqual(self.db.get_task(sub3["id"])["stage_id"], "done")
        self.assertIsNotNone(self.db.get_task(sub3["id"])["actual_end_at"])
        self.assertEqual(self.db.get_task(sub2["id"])["stage_id"], custom["id"])

        # CSV export includes parent/subtask metadata
        csv_text = self.db.export_csv()
        self.assertIn("母任務標題", csv_text)
        self.assertIn("子任務", csv_text)
        self.assertIn("中大型專案任務", csv_text)

        # Promote sub2 to independent top-level card
        promoted = self.db.update_task(sub2["id"], {"parent_task_id": None})
        self.assertIsNone(promoted["parent_task_id"])

        # Delete parent -> cascades to sub1 & sub3, but NOT promoted sub2!
        del_res = self.db.delete_task(parent["id"])
        self.assertEqual(del_res["deleted_subtasks"], 2)
        with self.assertRaises(KeyError):
            self.db.get_task(sub1["id"])
        with self.assertRaises(KeyError):
            self.db.get_task(sub3["id"])
        self.assertEqual(self.db.get_task(sub2["id"])["title"], "子項目 2：API 實作")

    def test_v1_legacy_database_auto_migration(self) -> None:
        """Simulate opening an existing v1.0 database (without parent_task_id) and verify zero-touch upgrade."""
        legacy_path = Path(self._tmp.name) / "legacy_v1.db"
        conn = sqlite3.connect(str(legacy_path))
        conn.executescript(
            """
            CREATE TABLE stages (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                kind TEXT NOT NULL,
                color TEXT NOT NULL DEFAULT '#6366f1',
                icon TEXT NOT NULL DEFAULT '',
                position INTEGER NOT NULL DEFAULT 0,
                is_system INTEGER NOT NULL DEFAULT 0,
                wip_limit INTEGER DEFAULT NULL,
                created_at TEXT NOT NULL
            );
            CREATE TABLE tasks (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                stage_id TEXT NOT NULL REFERENCES stages(id),
                priority TEXT NOT NULL DEFAULT 'medium',
                position REAL NOT NULL DEFAULT 0,
                planned_start_at TEXT DEFAULT NULL,
                planned_end_at TEXT DEFAULT NULL,
                actual_start_at TEXT DEFAULT NULL,
                actual_end_at TEXT DEFAULT NULL,
                total_active_seconds INTEGER NOT NULL DEFAULT 0,
                custom_fields TEXT NOT NULL DEFAULT '{}',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                archived INTEGER NOT NULL DEFAULT 0
            );
            INSERT INTO stages VALUES ('in_progress','現在進行中','active','#3b82f6','⚡',0,1,1,'2026-11-26T00:00:00+08:00');
            INSERT INTO stages VALUES ('queued','排隊中','queue','#f59e0b','📥',1,1,NULL,'2026-11-26T00:00:00+08:00');
            INSERT INTO stages VALUES ('todo','待辦','backlog','#6366f1','📋',2,1,NULL,'2026-11-26T00:00:00+08:00');
            INSERT INTO stages VALUES ('waiting','等待中','waiting','#ec4899','⏳',3,1,NULL,'2026-11-26T00:00:00+08:00');
            INSERT INTO stages VALUES ('done','已完成','done','#10b981','✅',4,1,NULL,'2026-11-26T00:00:00+08:00');
            INSERT INTO tasks VALUES (
                'task_legacy_001','舊版既有任務','舊資料描述','todo','high',100.0,
                NULL,NULL,NULL,NULL,1800,'{"owner":"Alice"}',
                '2026-11-26T00:00:00+08:00','2026-11-26T00:00:00+08:00',0
            );
            """
        )
        conn.commit()
        conn.close()

        # Open legacy v1.0 DB with new TrackerDatabase -> automatic migration!
        migrated_db = TrackerDatabase(legacy_path)
        try:
            old_task = migrated_db.get_task("task_legacy_001")
            self.assertEqual(old_task["title"], "舊版既有任務")
            self.assertEqual(old_task["total_active_seconds"], 1800)
            self.assertEqual(old_task["custom_fields"]["owner"], "Alice")
            self.assertIsNone(old_task["parent_task_id"])

            # Immediately attach a sub-task to the migrated v1.0 task!
            sub = migrated_db.create_task({"title": "升級後新增的子項目", "parent_task_id": "task_legacy_001"})
            self.assertEqual(sub["parent_task_id"], "task_legacy_001")
            refreshed = migrated_db.get_task("task_legacy_001")
            self.assertEqual(len(refreshed["subtasks"]), 1)
            self.assertEqual(migrated_db.get_summary()["schema_version"], 2)
        finally:
            migrated_db.close()

    def test_manual_time_sessions_all_conflict_override_cases_and_guards(self) -> None:
        t_active = self.db.create_task({"title": "正在進行的任務", "stage_id": "in_progress"})
        t_a = self.db.create_task({"title": "任務 A（排隊中）", "stage_id": "queued"})
        t_b = self.db.create_task({"title": "任務 B（待辦）", "stage_id": "todo"})
        t_done = self.db.create_task({"title": "已完成歷史任務", "stage_id": "done"})

        # Guard: cannot manually add time segment while task is sitting on `in_progress`
        with self.assertRaises(ValueError):
            self.db.create_time_session(
                t_active["id"],
                "2026-12-19T09:00:00+08:00",
                "2026-12-19T10:00:00+08:00",
            )

        # Seed multiple independent segments on Task A (queued) + one on Done task
        s_a1 = self.db.create_time_session(t_a["id"], "2026-12-19T10:00:00+08:00", "2026-12-19T11:00:00+08:00")["session"]
        s_a2 = self.db.create_time_session(t_a["id"], "2026-12-19T14:00:00+08:00", "2026-12-19T15:00:00+08:00")["session"]
        s_a3 = self.db.create_time_session(t_a["id"], "2026-12-19T16:30:00+08:00", "2026-12-19T17:30:00+08:00")["session"]
        self.db.create_time_session(t_done["id"], "2026-12-19T10:00:00+08:00", "2026-12-19T11:00:00+08:00", override_conflicts=False)
        self.assertEqual(self.db.get_task(t_a["id"])["total_active_seconds"], 10800)

        # Case 1 (Trim Right Tail): Task B adds 10:30-11:30 -> trims Task A's 10:00-11:00 to 10:00-10:30 (1800s),
        # while Completed task's 10:00-11:00 MUST NOT be overwritten!
        res1 = self.db.create_time_session(t_b["id"], "2026-12-19T10:30:00+08:00", "2026-12-19T11:30:00+08:00")
        self.assertEqual(len(res1["overridden_sessions"]), 1)
        self.assertEqual(res1["overridden_sessions"][0]["action"], "trimmed_end")
        self.assertEqual(self.db.get_task(t_done["id"])["total_active_seconds"], 3600)

        # Case 2 (Trim Left Head): Task B adds 09:30-10:15 -> trims Task A's 10:00-10:30 to 10:15-10:30 (900s)
        res2 = self.db.create_time_session(t_b["id"], "2026-12-19T09:30:00+08:00", "2026-12-19T10:15:00+08:00")
        self.assertEqual(res2["overridden_sessions"][0]["action"], "trimmed_start")

        # Case 3 (Middle Split): Task B adds 14:20-14:40 -> splits Task A's 14:00-15:00 into [14:00-14:20] + [14:40-15:00]
        res3 = self.db.create_time_session(t_b["id"], "2026-12-19T14:20:00+08:00", "2026-12-19T14:40:00+08:00")
        self.assertEqual(res3["overridden_sessions"][0]["action"], "split")

        # Case 4 (Complete Coverage / Delete): Task B adds 16:00-18:00 -> deletes Task A's 16:30-17:30
        res4 = self.db.create_time_session(t_b["id"], "2026-12-19T16:00:00+08:00", "2026-12-19T18:00:00+08:00")
        self.assertEqual(res4["overridden_sessions"][0]["action"], "deleted")

        # Verify Task A remaining segments: 15m (900s) + 20m (1200s) + 20m (1200s) = 3300s across 3 segments!
        a_after = self.db.get_task(t_a["id"])
        self.assertEqual(a_after["total_active_seconds"], 3300)
        self.assertEqual(len(a_after["sessions"]), 3)

        # Edit one of Task B's segments independently (expand 14:20-14:40 -> 14:10-14:50) -> trims both split pieces of A!
        b_mid_sess = res3["session"]["id"]
        upd = self.db.update_time_session(
            b_mid_sess,
            {"started_at": "2026-12-19T14:10:00+08:00", "ended_at": "2026-12-19T14:50:00+08:00"},
        )
        self.assertEqual(len(upd["overridden_sessions"]), 2)
        self.assertEqual(self.db.get_task(t_a["id"])["total_active_seconds"], 2100)  # 900 + 600 + 600

        # Delete a segment and verify duration recomputation
        b_before_del = self.db.get_task(t_b["id"])["total_active_seconds"]
        self.db.delete_time_session(b_mid_sess)
        self.assertEqual(self.db.get_task(t_b["id"])["total_active_seconds"], b_before_del - 2400)

        # Timeline comparison excludes `done` task unless focused
        tl = self.db.get_timeline_comparison(date_str="2026-12-19", focus_task_id=t_b["id"])
        tl_task_ids = {s["task_id"] for s in tl["sessions"]}
        self.assertIn(t_a["id"], tl_task_ids)
        self.assertIn(t_b["id"], tl_task_ids)
        self.assertNotIn(t_done["id"], tl_task_ids)


class TestTrackerHTTPServer(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.db = TrackerDatabase(Path(self._tmp.name) / "api.db")
        self.server = TrackerHTTPServer(("127.0.0.1", 0), self.db)
        self.port = self.server.server_address[1]
        self.base_url = f"http://127.0.0.1:{self.port}"
        self._opener = request.build_opener(request.ProxyHandler({}))
        self._thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self._thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.db.close()
        self._tmp.cleanup()

    def _req(self, path: str, method: str = "GET", body: dict | None = None) -> tuple[int, dict]:
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = request.Request(
            f"{self.base_url}{path}",
            data=data,
            method=method,
            headers={"Content-Type": "application/json"},
        )
        with self._opener.open(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))

    def test_full_api_flow_and_static_ui(self) -> None:
        # Static index.html serves cleanly
        with self._opener.open(f"{self.base_url}/", timeout=5) as resp:
            html = resp.read().decode("utf-8")
            self.assertEqual(resp.status, 200)
            self.assertIn("Work Process Tracker", html)

        # Bootstrap
        status, boot = self._req("/api/bootstrap")
        self.assertEqual(status, 200)
        self.assertGreaterEqual(len(boot["stages"]), 5)

        # Create tasks with dynamic fields
        st1, c1 = self._req(
            "/api/tasks",
            "POST",
            {"title": "API 任務 1", "custom_fields": {"專案代號": "PRJ-001"}},
        )
        self.assertEqual(st1, 201)
        st2, c2 = self._req("/api/tasks", "POST", {"title": "API 任務 2"})
        self.assertEqual(st2, 201)

        # Move Task 1 -> Active, then Task 2 -> Active (bumps Task 1 to Queued)
        _, m1 = self._req(f"/api/tasks/{c1['task']['id']}/move", "POST", {"stage_id": "in_progress"})
        self.assertIsNone(m1["bumped_task"])

        _, m2 = self._req(f"/api/tasks/{c2['task']['id']}/move", "POST", {"stage_id": "in_progress"})
        self.assertEqual(m2["bumped_task"]["id"], c1["task"]["id"])
        self.assertEqual(m2["bumped_task"]["stage_id"], "queued")

        # CSV export endpoint
        with self._opener.open(f"{self.base_url}/api/export/csv", timeout=5) as resp:
            csv_body = resp.read().decode("utf-8")
            self.assertIn("PRJ-001", csv_body)


if __name__ == "__main__":
    unittest.main()
