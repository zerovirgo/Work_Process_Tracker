"""Hybrid relational + dynamic-field SQLite database for Work Process Tracker.

Architecture highlights:
- Fixed high-value workflow columns (title, stage, planned/actual start & end,
  accumulated seconds) live as typed relational columns for integrity & speed.
- Dynamic user-defined columns live in `tasks.custom_fields` (valid JSON) backed
  by `custom_field_definitions` metadata registry.
- Painless insert: users can add fields via `create_field()` OR directly pass
  brand-new keys inside `custom_fields` (or extra payload keys) on `create_task`
  / `update_task`, and the DB automatically stores and registers them with zero
  schema migration or table locks.
- Atomic Single-WIP Active Slot: moving a task into the `active` stage runs
  inside `BEGIN IMMEDIATE`, automatically closing any currently active task's
  open `time_sessions` record, accumulating its elapsed seconds, bumping it to
  the top of the `queue` stage (`排隊中`), and opening a fresh session for the
  incoming task.
"""

from __future__ import annotations

import csv
import io
import json
import os
import re
import sqlite3
import threading
import uuid
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from typing import Any, Iterator

VALID_STAGE_KINDS = ("backlog", "queue", "active", "waiting", "done", "custom")
VALID_PRIORITIES = ("low", "medium", "high", "urgent")
VALID_FIELD_TYPES = (
    "text",
    "number",
    "date",
    "datetime",
    "select",
    "multiselect",
    "checkbox",
    "url",
)

CORE_TASK_KEYS = frozenset(
    {
        "id",
        "title",
        "description",
        "stage_id",
        "parent_task_id",
        "priority",
        "position",
        "planned_start_at",
        "planned_end_at",
        "actual_start_at",
        "actual_end_at",
        "total_active_seconds",
        "custom_fields",
        "created_at",
        "updated_at",
        "archived",
        "auto_register_fields",
    }
)

DEFAULT_STAGES = [
    {
        "id": "in_progress",
        "name": "現在進行中",
        "kind": "active",
        "color": "#3b82f6",
        "icon": "⚡",
        "position": 0,
        "is_system": 1,
        "wip_limit": 1,
    },
    {
        "id": "queued",
        "name": "排隊中",
        "kind": "queue",
        "color": "#f59e0b",
        "icon": "📥",
        "position": 1,
        "is_system": 1,
        "wip_limit": None,
    },
    {
        "id": "todo",
        "name": "待辦",
        "kind": "backlog",
        "color": "#6366f1",
        "icon": "📋",
        "position": 2,
        "is_system": 1,
        "wip_limit": None,
    },
    {
        "id": "waiting",
        "name": "等待中",
        "kind": "waiting",
        "color": "#ec4899",
        "icon": "⏳",
        "position": 3,
        "is_system": 1,
        "wip_limit": None,
    },
    {
        "id": "done",
        "name": "已完成",
        "kind": "done",
        "color": "#10b981",
        "icon": "✅",
        "position": 4,
        "is_system": 1,
        "wip_limit": None,
    },
]

DEFAULT_CUSTOM_FIELDS = [
    {
        "id": "field_tags",
        "field_key": "tags",
        "label": "標籤",
        "field_type": "multiselect",
        "options": ["開發", "設計", "會議", "文件", "維運", "緊急"],
        "default_value": [],
        "show_on_card": 1,
        "required": 0,
        "position": 0,
    },
    {
        "id": "field_est_hours",
        "field_key": "estimated_hours",
        "label": "預估工時 (h)",
        "field_type": "number",
        "options": [],
        "default_value": None,
        "show_on_card": 1,
        "required": 0,
        "position": 1,
    },
    {
        "id": "field_owner",
        "field_key": "owner",
        "label": "窗口 / 相關人",
        "field_type": "text",
        "options": [],
        "default_value": "",
        "show_on_card": 0,
        "required": 0,
        "position": 2,
    },
]


def now_iso() -> str:
    """Return current local time as ISO-8601 string with explicit UTC offset."""
    return datetime.now().astimezone().isoformat(timespec="seconds")


def parse_iso(value: str) -> datetime:
    """Parse ISO-8601 string into an aware datetime."""
    dt = datetime.fromisoformat(value)
    if dt.tzinfo is None:
        dt = dt.astimezone()
    return dt


def compute_elapsed_seconds(started_at: str, ended_at: str) -> int:
    """Compute non-negative integer seconds between two ISO timestamps."""
    delta = parse_iso(ended_at) - parse_iso(started_at)
    return max(0, int(delta.total_seconds()))


def sanitize_field_key(raw: str) -> str:
    """Create a safe JSON field key while preserving readable identifiers."""
    cleaned = raw.strip()
    if not cleaned:
        raise ValueError("Field key cannot be empty")
    # Disallow double quotes and control characters that could complicate JSON paths
    cleaned = re.sub(r'["\\\x00-\x1f]', "_", cleaned)
    return cleaned


def json_path_for_key(field_key: str) -> str:
    """Build a safe SQLite JSON1 path for arbitrary keys (including Unicode/spaces)."""
    escaped = field_key.replace("\\", "\\\\").replace('"', '\\"')
    return f'$."{escaped}"'


def infer_field_type(value: Any) -> str:
    """Infer a custom field type from a Python value during auto-registration."""
    if isinstance(value, bool):
        return "checkbox"
    if isinstance(value, (int, float)):
        return "number"
    if isinstance(value, list):
        return "multiselect"
    if isinstance(value, str):
        v = value.strip()
        if re.match(r"^https?://", v, re.IGNORECASE):
            return "url"
        if re.match(r"^\d{4}-\d{2}-\d{2}$", v):
            return "date"
        if re.match(r"^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}", v):
            return "datetime"
    return "text"


def normalize_field_value(field_type: str, value: Any) -> Any:
    """Coerce incoming dynamic values gently according to field type."""
    if value is None:
        return [] if field_type == "multiselect" else None
    if field_type == "checkbox":
        if isinstance(value, bool):
            return value
        if isinstance(value, str):
            return value.strip().lower() in ("1", "true", "yes", "on")
        return bool(value)
    if field_type == "number":
        if value == "":
            return None
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return value
        try:
            num = float(value)
            return int(num) if num.is_integer() else num
        except (TypeError, ValueError):
            return value
    if field_type == "multiselect":
        if isinstance(value, list):
            return [str(item).strip() for item in value if str(item).strip()]
        if isinstance(value, str):
            return [s.strip() for s in value.split(",") if s.strip()]
        return [str(value)]
    return value


class TrackerDatabase:
    """Thread-safe SQLite database engine for Work Process Tracker."""

    def __init__(self, db_path: str | Path) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(
            str(self.db_path),
            check_same_thread=False,
            isolation_level=None,  # Explicit transaction control
        )
        self._conn.row_factory = sqlite3.Row
        self._init_db()

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    @contextmanager
    def _transaction(self, immediate: bool = True) -> Iterator[sqlite3.Cursor]:
        with self._lock:
            cur = self._conn.cursor()
            begin_sql = "BEGIN IMMEDIATE" if immediate else "BEGIN"
            cur.execute(begin_sql)
            try:
                yield cur
                if self._conn.in_transaction:
                    cur.execute("COMMIT")
            except Exception:
                if self._conn.in_transaction:
                    cur.execute("ROLLBACK")
                raise

    def _init_db(self) -> None:
        with self._lock:
            self._conn.execute("PRAGMA journal_mode = WAL;")
            self._conn.execute("PRAGMA foreign_keys = ON;")
            self._conn.execute("PRAGMA busy_timeout = 5000;")
            self._conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS stages (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    kind TEXT NOT NULL CHECK(kind IN ('backlog','queue','active','waiting','done','custom')),
                    color TEXT NOT NULL DEFAULT '#6366f1',
                    icon TEXT NOT NULL DEFAULT '',
                    position INTEGER NOT NULL DEFAULT 0,
                    is_system INTEGER NOT NULL DEFAULT 0,
                    wip_limit INTEGER DEFAULT NULL,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS tasks (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    description TEXT NOT NULL DEFAULT '',
                    stage_id TEXT NOT NULL REFERENCES stages(id),
                    parent_task_id TEXT DEFAULT NULL REFERENCES tasks(id) ON DELETE CASCADE,
                    priority TEXT NOT NULL DEFAULT 'medium' CHECK(priority IN ('low','medium','high','urgent')),
                    position REAL NOT NULL DEFAULT 0,
                    planned_start_at TEXT DEFAULT NULL,
                    planned_end_at TEXT DEFAULT NULL,
                    actual_start_at TEXT DEFAULT NULL,
                    actual_end_at TEXT DEFAULT NULL,
                    total_active_seconds INTEGER NOT NULL DEFAULT 0,
                    custom_fields TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(custom_fields)),
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    archived INTEGER NOT NULL DEFAULT 0
                );

                CREATE INDEX IF NOT EXISTS idx_tasks_stage_pos ON tasks(stage_id, position);
                CREATE INDEX IF NOT EXISTS idx_tasks_archived ON tasks(archived);

                CREATE TABLE IF NOT EXISTS custom_field_definitions (
                    id TEXT PRIMARY KEY,
                    field_key TEXT NOT NULL UNIQUE,
                    label TEXT NOT NULL,
                    field_type TEXT NOT NULL CHECK(field_type IN ('text','number','date','datetime','select','multiselect','checkbox','url')),
                    options_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(options_json)),
                    default_value_json TEXT NOT NULL DEFAULT 'null' CHECK(json_valid(default_value_json)),
                    show_on_card INTEGER NOT NULL DEFAULT 1,
                    required INTEGER NOT NULL DEFAULT 0,
                    position INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS time_sessions (
                    id TEXT PRIMARY KEY,
                    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
                    started_at TEXT NOT NULL,
                    ended_at TEXT DEFAULT NULL,
                    duration_seconds INTEGER DEFAULT NULL,
                    end_reason TEXT DEFAULT NULL,
                    bumped_by_task_id TEXT DEFAULT NULL,
                    note TEXT NOT NULL DEFAULT ''
                );

                CREATE INDEX IF NOT EXISTS idx_sessions_task ON time_sessions(task_id, started_at DESC);
                CREATE INDEX IF NOT EXISTS idx_sessions_open ON time_sessions(ended_at) WHERE ended_at IS NULL;

                CREATE TABLE IF NOT EXISTS stage_transitions (
                    id TEXT PRIMARY KEY,
                    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
                    from_stage_id TEXT DEFAULT NULL,
                    to_stage_id TEXT NOT NULL,
                    transitioned_at TEXT NOT NULL,
                    reason TEXT NOT NULL DEFAULT 'manual_drag',
                    meta_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(meta_json))
                );

                CREATE INDEX IF NOT EXISTS idx_transitions_task ON stage_transitions(task_id, transitioned_at DESC);

                CREATE TABLE IF NOT EXISTS app_settings (
                    key TEXT PRIMARY KEY,
                    value_json TEXT NOT NULL
                );
                """
            )

        # Automatic zero-touch schema migration for existing v1.0 databases
        with self._lock:
            cols = {
                r["name"]
                for r in self._conn.execute("PRAGMA table_info(tasks)").fetchall()
            }
            if "parent_task_id" not in cols:
                self._conn.execute(
                    "ALTER TABLE tasks ADD COLUMN parent_task_id TEXT DEFAULT NULL REFERENCES tasks(id) ON DELETE CASCADE"
                )
            self._conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id, position)"
            )

        with self._transaction() as cur:
            cur.execute(
                "INSERT INTO app_settings (key, value_json) VALUES ('schema_version', '2') "
                "ON CONFLICT(key) DO UPDATE SET value_json = '2'"
            )

            # Seed default stages if empty
            stage_count = cur.execute("SELECT COUNT(*) FROM stages").fetchone()[0]
            ts = now_iso()
            if stage_count == 0:
                for st in DEFAULT_STAGES:
                    cur.execute(
                        """
                        INSERT INTO stages (id, name, kind, color, icon, position, is_system, wip_limit, created_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            st["id"],
                            st["name"],
                            st["kind"],
                            st["color"],
                            st["icon"],
                            st["position"],
                            st["is_system"],
                            st["wip_limit"],
                            ts,
                        ),
                    )

            # Seed default custom fields only once on brand-new database
            seeded_flag = cur.execute(
                "SELECT value_json FROM app_settings WHERE key = 'seeded_defaults'"
            ).fetchone()
            if seeded_flag is None:
                for cf in DEFAULT_CUSTOM_FIELDS:
                    cur.execute(
                        """
                        INSERT OR IGNORE INTO custom_field_definitions
                            (id, field_key, label, field_type, options_json, default_value_json, show_on_card, required, position, created_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            cf["id"],
                            cf["field_key"],
                            cf["label"],
                            cf["field_type"],
                            json.dumps(cf["options"], ensure_ascii=False),
                            json.dumps(cf["default_value"], ensure_ascii=False),
                            cf["show_on_card"],
                            cf["required"],
                            cf["position"],
                            ts,
                        ),
                    )
                cur.execute(
                    "INSERT INTO app_settings (key, value_json) VALUES ('seeded_defaults', 'true')"
                )
                cur.execute(
                    "INSERT OR IGNORE INTO app_settings (key, value_json) VALUES ('theme', '\"dark\"')"
                )

    # ------------------------------------------------------------------
    # Internal row helpers
    # ------------------------------------------------------------------

    def _get_stage_by_kind(self, cur: sqlite3.Cursor, kind: str) -> sqlite3.Row:
        row = cur.execute(
            "SELECT * FROM stages WHERE kind = ? ORDER BY position ASC LIMIT 1",
            (kind,),
        ).fetchone()
        if row is None:
            raise RuntimeError(f"Required system stage with kind='{kind}' not found")
        return row

    def _get_field_defs_map(self, cur: sqlite3.Cursor) -> dict[str, dict[str, Any]]:
        rows = cur.execute(
            "SELECT * FROM custom_field_definitions ORDER BY position ASC, created_at ASC"
        ).fetchall()
        result: dict[str, dict[str, Any]] = {}
        for r in rows:
            d = self._row_to_field(r)
            result[d["field_key"]] = d
        return result

    @staticmethod
    def _row_to_stage(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "name": row["name"],
            "kind": row["kind"],
            "color": row["color"],
            "icon": row["icon"],
            "position": row["position"],
            "is_system": bool(row["is_system"]),
            "wip_limit": row["wip_limit"],
            "created_at": row["created_at"],
        }

    @staticmethod
    def _row_to_field(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "field_key": row["field_key"],
            "label": row["label"],
            "field_type": row["field_type"],
            "options": json.loads(row["options_json"]),
            "default_value": json.loads(row["default_value_json"]),
            "show_on_card": bool(row["show_on_card"]),
            "required": bool(row["required"]),
            "position": row["position"],
            "created_at": row["created_at"],
        }

    @staticmethod
    def _row_to_session(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "task_id": row["task_id"],
            "started_at": row["started_at"],
            "ended_at": row["ended_at"],
            "duration_seconds": row["duration_seconds"],
            "end_reason": row["end_reason"],
            "bumped_by_task_id": row["bumped_by_task_id"],
            "note": row["note"],
        }

    def _row_to_task(
        self,
        row: sqlite3.Row,
        field_defs: dict[str, dict[str, Any]],
        open_session: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        raw_cf = json.loads(row["custom_fields"] or "{}")
        # Merge default values for defined fields without mutating stored sparse JSON
        merged_cf: dict[str, Any] = {}
        for key, fdef in field_defs.items():
            if key in raw_cf:
                merged_cf[key] = raw_cf[key]
            else:
                merged_cf[key] = fdef["default_value"]
        # Also preserve any ad-hoc keys present in JSON even if field def was removed
        for key, val in raw_cf.items():
            if key not in merged_cf:
                merged_cf[key] = val

        current_elapsed = 0
        if open_session is not None:
            current_elapsed = compute_elapsed_seconds(open_session["started_at"], now_iso())

        return {
            "id": row["id"],
            "title": row["title"],
            "description": row["description"],
            "stage_id": row["stage_id"],
            "parent_task_id": row["parent_task_id"],
            "priority": row["priority"],
            "position": row["position"],
            "planned_start_at": row["planned_start_at"],
            "planned_end_at": row["planned_end_at"],
            "actual_start_at": row["actual_start_at"],
            "actual_end_at": row["actual_end_at"],
            "total_active_seconds": row["total_active_seconds"],
            "effective_active_seconds": row["total_active_seconds"] + current_elapsed,
            "active_session": open_session,
            "custom_fields": merged_cf,
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
            "archived": bool(row["archived"]),
        }

    def _auto_register_and_normalize_custom_fields(
        self,
        cur: sqlite3.Cursor,
        incoming_cf: dict[str, Any],
        auto_register: bool = True,
    ) -> dict[str, Any]:
        """Validate/normalize custom fields and auto-register brand new keys."""
        if not incoming_cf:
            return {}
        field_defs = self._get_field_defs_map(cur)
        max_pos_row = cur.execute(
            "SELECT COALESCE(MAX(position), -1) FROM custom_field_definitions"
        ).fetchone()
        next_pos = int(max_pos_row[0]) + 1
        normalized: dict[str, Any] = {}
        ts = now_iso()

        for raw_key, raw_val in incoming_cf.items():
            key = sanitize_field_key(str(raw_key))
            if key in field_defs:
                ftype = field_defs[key]["field_type"]
                normalized[key] = normalize_field_value(ftype, raw_val)
            else:
                inferred = infer_field_type(raw_val)
                val = normalize_field_value(inferred, raw_val)
                normalized[key] = val
                if auto_register:
                    fid = f"field_{uuid.uuid4().hex[:10]}"
                    options = val if inferred == "multiselect" and isinstance(val, list) else []
                    cur.execute(
                        """
                        INSERT OR IGNORE INTO custom_field_definitions
                            (id, field_key, label, field_type, options_json, default_value_json, show_on_card, required, position, created_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            fid,
                            key,
                            key,
                            inferred,
                            json.dumps(options, ensure_ascii=False),
                            "null",
                            1,
                            0,
                            next_pos,
                            ts,
                        ),
                    )
                    next_pos += 1
        return normalized

    # ------------------------------------------------------------------
    # Stages CRUD
    # ------------------------------------------------------------------

    def list_stages(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM stages ORDER BY position ASC, created_at ASC"
            ).fetchall()
            return [self._row_to_stage(r) for r in rows]

    def create_stage(
        self,
        name: str,
        color: str = "#8b5cf6",
        icon: str = "📌",
        kind: str = "custom",
        wip_limit: int | None = None,
        position: int | None = None,
    ) -> dict[str, Any]:
        name = name.strip()
        if not name:
            raise ValueError("Stage name cannot be empty")
        if kind not in VALID_STAGE_KINDS:
            raise ValueError(f"Invalid stage kind: {kind}")
        if kind == "active":
            raise ValueError("Only one system 'active' stage is allowed")

        with self._transaction() as cur:
            if position is None:
                # Place custom stages right before 'done' by default
                done_row = cur.execute(
                    "SELECT position FROM stages WHERE kind = 'done' ORDER BY position ASC LIMIT 1"
                ).fetchone()
                if done_row is not None:
                    position = int(done_row["position"])
                    cur.execute(
                        "UPDATE stages SET position = position + 1 WHERE position >= ?",
                        (position,),
                    )
                else:
                    max_pos = cur.execute("SELECT COALESCE(MAX(position), -1) FROM stages").fetchone()[0]
                    position = int(max_pos) + 1

            stage_id = f"stage_{uuid.uuid4().hex[:10]}"
            ts = now_iso()
            cur.execute(
                """
                INSERT INTO stages (id, name, kind, color, icon, position, is_system, wip_limit, created_at)
                VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
                """,
                (stage_id, name, kind, color, icon, position, wip_limit, ts),
            )
            row = cur.execute("SELECT * FROM stages WHERE id = ?", (stage_id,)).fetchone()
            return self._row_to_stage(row)

    def update_stage(self, stage_id: str, updates: dict[str, Any]) -> dict[str, Any]:
        with self._transaction() as cur:
            existing = cur.execute("SELECT * FROM stages WHERE id = ?", (stage_id,)).fetchone()
            if existing is None:
                raise KeyError(f"Stage not found: {stage_id}")

            name = str(updates.get("name", existing["name"])).strip()
            if not name:
                raise ValueError("Stage name cannot be empty")
            color = str(updates.get("color", existing["color"]))
            icon = str(updates.get("icon", existing["icon"]))
            wip_limit = updates["wip_limit"] if "wip_limit" in updates else existing["wip_limit"]
            if existing["kind"] == "active":
                wip_limit = 1

            cur.execute(
                "UPDATE stages SET name = ?, color = ?, icon = ?, wip_limit = ? WHERE id = ?",
                (name, color, icon, wip_limit, stage_id),
            )
            row = cur.execute("SELECT * FROM stages WHERE id = ?", (stage_id,)).fetchone()
            return self._row_to_stage(row)

    def reorder_stages(self, stage_ids: list[str]) -> list[dict[str, Any]]:
        with self._transaction() as cur:
            for idx, sid in enumerate(stage_ids):
                cur.execute("UPDATE stages SET position = ? WHERE id = ?", (idx, sid))
            rows = cur.execute("SELECT * FROM stages ORDER BY position ASC, created_at ASC").fetchall()
            return [self._row_to_stage(r) for r in rows]

    def delete_stage(self, stage_id: str, fallback_stage_id: str | None = None) -> dict[str, Any]:
        with self._transaction() as cur:
            existing = cur.execute("SELECT * FROM stages WHERE id = ?", (stage_id,)).fetchone()
            if existing is None:
                raise KeyError(f"Stage not found: {stage_id}")
            if existing["is_system"]:
                raise ValueError("System stages cannot be deleted (you can still rename or recolor them)")

            if fallback_stage_id is None or fallback_stage_id == stage_id:
                fb = self._get_stage_by_kind(cur, "backlog")
                fallback_stage_id = fb["id"]
            else:
                fb_check = cur.execute("SELECT id FROM stages WHERE id = ?", (fallback_stage_id,)).fetchone()
                if fb_check is None:
                    raise KeyError(f"Fallback stage not found: {fallback_stage_id}")

            moved_count = cur.execute(
                "SELECT COUNT(*) FROM tasks WHERE stage_id = ?", (stage_id,)
            ).fetchone()[0]
            ts = now_iso()
            cur.execute(
                "UPDATE tasks SET stage_id = ?, updated_at = ? WHERE stage_id = ?",
                (fallback_stage_id, ts, stage_id),
            )
            cur.execute("DELETE FROM stages WHERE id = ?", (stage_id,))
            return {"deleted_stage_id": stage_id, "moved_tasks": moved_count, "fallback_stage_id": fallback_stage_id}

    # ------------------------------------------------------------------
    # Dynamic Custom Field Definitions CRUD
    # ------------------------------------------------------------------

    def list_fields(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM custom_field_definitions ORDER BY position ASC, created_at ASC"
            ).fetchall()
            return [self._row_to_field(r) for r in rows]

    def create_field(
        self,
        label: str,
        field_type: str = "text",
        field_key: str | None = None,
        options: list[str] | None = None,
        default_value: Any = None,
        show_on_card: bool = True,
        required: bool = False,
    ) -> dict[str, Any]:
        label = label.strip()
        if not label:
            raise ValueError("Field label cannot be empty")
        if field_type not in VALID_FIELD_TYPES:
            raise ValueError(f"Invalid field type: {field_type}")

        if not field_key or not field_key.strip():
            # Generate clean key from label or fallback slug
            slug = re.sub(r"[^a-zA-Z0-9_\u4e00-\u9fff]+", "_", label).strip("_").lower()
            field_key = slug or f"field_{uuid.uuid4().hex[:6]}"
        field_key = sanitize_field_key(field_key)

        options_list = [str(o).strip() for o in (options or []) if str(o).strip()]
        norm_default = normalize_field_value(field_type, default_value)

        with self._transaction() as cur:
            # Ensure uniqueness if auto-generated key already exists
            exists = cur.execute(
                "SELECT id FROM custom_field_definitions WHERE field_key = ?", (field_key,)
            ).fetchone()
            if exists is not None:
                raise ValueError(f"Field key already exists: {field_key}")

            max_pos = cur.execute(
                "SELECT COALESCE(MAX(position), -1) FROM custom_field_definitions"
            ).fetchone()[0]
            fid = f"field_{uuid.uuid4().hex[:10]}"
            ts = now_iso()
            cur.execute(
                """
                INSERT INTO custom_field_definitions
                    (id, field_key, label, field_type, options_json, default_value_json, show_on_card, required, position, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    fid,
                    field_key,
                    label,
                    field_type,
                    json.dumps(options_list, ensure_ascii=False),
                    json.dumps(norm_default, ensure_ascii=False),
                    1 if show_on_card else 0,
                    1 if required else 0,
                    int(max_pos) + 1,
                    ts,
                ),
            )
            row = cur.execute(
                "SELECT * FROM custom_field_definitions WHERE id = ?", (fid,)
            ).fetchone()
            return self._row_to_field(row)

    def update_field(self, field_id: str, updates: dict[str, Any]) -> dict[str, Any]:
        with self._transaction() as cur:
            existing = cur.execute(
                "SELECT * FROM custom_field_definitions WHERE id = ?", (field_id,)
            ).fetchone()
            if existing is None:
                raise KeyError(f"Field definition not found: {field_id}")

            label = str(updates.get("label", existing["label"])).strip()
            if not label:
                raise ValueError("Field label cannot be empty")
            field_type = updates.get("field_type", existing["field_type"])
            if field_type not in VALID_FIELD_TYPES:
                raise ValueError(f"Invalid field type: {field_type}")

            options = (
                [str(o).strip() for o in updates["options"] if str(o).strip()]
                if "options" in updates and updates["options"] is not None
                else json.loads(existing["options_json"])
            )
            default_value = (
                normalize_field_value(field_type, updates["default_value"])
                if "default_value" in updates
                else json.loads(existing["default_value_json"])
            )
            show_on_card = (
                (1 if updates["show_on_card"] else 0)
                if "show_on_card" in updates
                else existing["show_on_card"]
            )
            required = (
                (1 if updates["required"] else 0)
                if "required" in updates
                else existing["required"]
            )

            cur.execute(
                """
                UPDATE custom_field_definitions
                SET label = ?, field_type = ?, options_json = ?, default_value_json = ?,
                    show_on_card = ?, required = ?
                WHERE id = ?
                """,
                (
                    label,
                    field_type,
                    json.dumps(options, ensure_ascii=False),
                    json.dumps(default_value, ensure_ascii=False),
                    show_on_card,
                    required,
                    field_id,
                ),
            )
            row = cur.execute(
                "SELECT * FROM custom_field_definitions WHERE id = ?", (field_id,)
            ).fetchone()
            return self._row_to_field(row)

    def delete_field(self, field_id: str, purge_data: bool = False) -> dict[str, Any]:
        with self._transaction() as cur:
            existing = cur.execute(
                "SELECT * FROM custom_field_definitions WHERE id = ?", (field_id,)
            ).fetchone()
            if existing is None:
                raise KeyError(f"Field definition not found: {field_id}")
            field_key = existing["field_key"]
            cur.execute("DELETE FROM custom_field_definitions WHERE id = ?", (field_id,))
            if purge_data:
                path = json_path_for_key(field_key)
                cur.execute(
                    "UPDATE tasks SET custom_fields = json_remove(custom_fields, ?)",
                    (path,),
                )
            return {"deleted_field_id": field_id, "field_key": field_key, "purged_data": purge_data}

    # ------------------------------------------------------------------
    # Tasks CRUD & Painless Dynamic-Field Insert
    # ------------------------------------------------------------------

    def _get_open_sessions_map(self, cur: sqlite3.Cursor) -> dict[str, dict[str, Any]]:
        rows = cur.execute("SELECT * FROM time_sessions WHERE ended_at IS NULL").fetchall()
        return {r["task_id"]: self._row_to_session(r) for r in rows}

    def list_tasks(
        self,
        include_archived: bool = False,
        stage_id: str | None = None,
        priority: str | None = None,
        search: str | None = None,
        custom_filters: dict[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        with self._lock:
            cur = self._conn.cursor()
            field_defs = self._get_field_defs_map(cur)
            open_sessions = self._get_open_sessions_map(cur)

            clauses = []
            params: list[Any] = []

            if not include_archived:
                clauses.append("archived = 0")
            if stage_id:
                clauses.append("stage_id = ?")
                params.append(stage_id)
            if priority:
                clauses.append("priority = ?")
                params.append(priority)
            if search and search.strip():
                like = f"%{search.strip()}%"
                clauses.append("(title LIKE ? OR description LIKE ? OR custom_fields LIKE ?)")
                params.extend([like, like, like])
            if custom_filters:
                for raw_key, expected in custom_filters.items():
                    if expected is None or expected == "":
                        continue
                    key = sanitize_field_key(str(raw_key))
                    path = json_path_for_key(key)
                    if isinstance(expected, bool):
                        clauses.append("json_extract(custom_fields, ?) = ?")
                        params.extend([path, 1 if expected else 0])
                    elif isinstance(expected, (int, float)):
                        clauses.append("json_extract(custom_fields, ?) = ?")
                        params.extend([path, expected])
                    else:
                        clauses.append("CAST(json_extract(custom_fields, ?) AS TEXT) LIKE ?")
                        params.extend([path, f"%{expected}%"])

            where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
            rows = cur.execute(
                f"SELECT * FROM tasks {where_sql} ORDER BY position ASC, created_at DESC",
                params,
            ).fetchall()
            return [
                self._row_to_task(r, field_defs, open_sessions.get(r["id"]))
                for r in rows
            ]

    def get_task(self, task_id: str) -> dict[str, Any]:
        with self._lock:
            cur = self._conn.cursor()
            row = cur.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
            if row is None:
                raise KeyError(f"Task not found: {task_id}")
            field_defs = self._get_field_defs_map(cur)
            open_sess_row = cur.execute(
                "SELECT * FROM time_sessions WHERE task_id = ? AND ended_at IS NULL LIMIT 1",
                (task_id,),
            ).fetchone()
            open_sess = self._row_to_session(open_sess_row) if open_sess_row else None
            task = self._row_to_task(row, field_defs, open_sess)

            # Attach full time sessions & transitions history
            sess_rows = cur.execute(
                """
                SELECT s.*, t.title AS bumped_by_title
                FROM time_sessions s
                LEFT JOIN tasks t ON t.id = s.bumped_by_task_id
                WHERE s.task_id = ?
                ORDER BY s.started_at DESC
                """,
                (task_id,),
            ).fetchall()
            sessions = []
            for sr in sess_rows:
                sd = self._row_to_session(sr)
                sd["bumped_by_title"] = sr["bumped_by_title"]
                sessions.append(sd)

            trans_rows = cur.execute(
                """
                SELECT st.*, fs.name AS from_stage_name, ts.name AS to_stage_name
                FROM stage_transitions st
                LEFT JOIN stages fs ON fs.id = st.from_stage_id
                LEFT JOIN stages ts ON ts.id = st.to_stage_id
                WHERE st.task_id = ?
                ORDER BY st.transitioned_at DESC
                """,
                (task_id,),
            ).fetchall()
            transitions = [
                {
                    "id": tr["id"],
                    "task_id": tr["task_id"],
                    "from_stage_id": tr["from_stage_id"],
                    "from_stage_name": tr["from_stage_name"],
                    "to_stage_id": tr["to_stage_id"],
                    "to_stage_name": tr["to_stage_name"],
                    "transitioned_at": tr["transitioned_at"],
                    "reason": tr["reason"],
                    "meta": json.loads(tr["meta_json"] or "{}"),
                }
                for tr in trans_rows
            ]

            task["sessions"] = sessions
            task["transitions"] = transitions

            # Attach sub-tasks (if parent) and parent info (if sub-task)
            sub_rows = cur.execute(
                "SELECT * FROM tasks WHERE parent_task_id = ? AND archived = 0 ORDER BY position ASC, created_at ASC",
                (task_id,),
            ).fetchall()
            open_sessions = self._get_open_sessions_map(cur)
            task["subtasks"] = [
                self._row_to_task(sr, field_defs, open_sessions.get(sr["id"]))
                for sr in sub_rows
            ]
            if row["parent_task_id"]:
                p_row = cur.execute(
                    "SELECT id, title, stage_id FROM tasks WHERE id = ?",
                    (row["parent_task_id"],),
                ).fetchone()
                task["parent_task"] = (
                    {"id": p_row["id"], "title": p_row["title"], "stage_id": p_row["stage_id"]}
                    if p_row
                    else None
                )
            else:
                task["parent_task"] = None

            return task

    def create_task(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Create a task with painless dynamic-field support.

        Any key inside `payload["custom_fields"]` OR any unknown top-level key in
        `payload` is seamlessly merged into `tasks.custom_fields` and optionally
        auto-registered in `custom_field_definitions`.
        """
        title = str(payload.get("title", "")).strip()
        if not title:
            raise ValueError("Task title cannot be empty")
        description = str(payload.get("description", ""))
        priority = str(payload.get("priority", "medium"))
        if priority not in VALID_PRIORITIES:
            raise ValueError(f"Invalid priority: {priority}")

        auto_register = bool(payload.get("auto_register_fields", True))

        # Collect custom fields from explicit dict AND any extra top-level keys!
        incoming_cf: dict[str, Any] = {}
        if isinstance(payload.get("custom_fields"), dict):
            incoming_cf.update(payload["custom_fields"])
        for k, v in payload.items():
            if k not in CORE_TASK_KEYS:
                incoming_cf[k] = v

        planned_start_at = payload.get("planned_start_at") or None
        planned_end_at = payload.get("planned_end_at") or None
        requested_stage_id = payload.get("stage_id")
        requested_parent_id = payload.get("parent_task_id") or None

        with self._transaction() as cur:
            resolved_parent_id: str | None = None
            if requested_parent_id:
                parent_row = cur.execute(
                    "SELECT id, parent_task_id FROM tasks WHERE id = ?",
                    (requested_parent_id,),
                ).fetchone()
                if parent_row is None:
                    raise KeyError(f"Parent task not found: {requested_parent_id}")
                # Keep clean 1-level hierarchy by attaching to root parent if nested
                resolved_parent_id = parent_row["parent_task_id"] or parent_row["id"]

            if requested_stage_id:
                stage_row = cur.execute(
                    "SELECT * FROM stages WHERE id = ?", (requested_stage_id,)
                ).fetchone()
                if stage_row is None:
                    raise KeyError(f"Stage not found: {requested_stage_id}")
            else:
                stage_row = self._get_stage_by_kind(cur, "backlog")

            target_stage_id = stage_row["id"]
            is_subtask = resolved_parent_id is not None
            is_active_target = stage_row["kind"] == "active"
            is_done_target = stage_row["kind"] == "done"

            norm_cf = self._auto_register_and_normalize_custom_fields(
                cur, incoming_cf, auto_register=auto_register
            )

            ts = now_iso()
            task_id = f"task_{uuid.uuid4().hex[:12]}"

            # Top-level tasks entering `active` bump any existing top-level active task
            bumped_task_id = None
            if is_active_target and not is_subtask:
                bumped_task_id = self._bump_existing_active_tasks(cur, task_id, ts)

            if is_subtask:
                max_pos = cur.execute(
                    "SELECT COALESCE(MAX(position), 0) FROM tasks WHERE parent_task_id = ? AND archived = 0",
                    (resolved_parent_id,),
                ).fetchone()[0]
            else:
                max_pos = cur.execute(
                    "SELECT COALESCE(MAX(position), 0) FROM tasks WHERE stage_id = ? AND parent_task_id IS NULL AND archived = 0",
                    (target_stage_id,),
                ).fetchone()[0]
            position = float(payload.get("position", float(max_pos) + 100.0))

            actual_start_at = ts if is_active_target else None
            actual_end_at = ts if is_done_target else None

            cur.execute(
                """
                INSERT INTO tasks (
                    id, title, description, stage_id, parent_task_id, priority, position,
                    planned_start_at, planned_end_at, actual_start_at, actual_end_at,
                    total_active_seconds, custom_fields, created_at, updated_at, archived
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0)
                """,
                (
                    task_id,
                    title,
                    description,
                    target_stage_id,
                    resolved_parent_id,
                    priority,
                    position,
                    planned_start_at,
                    planned_end_at,
                    actual_start_at,
                    actual_end_at,
                    json.dumps(norm_cf, ensure_ascii=False),
                    ts,
                    ts,
                ),
            )

            cur.execute(
                """
                INSERT INTO stage_transitions (id, task_id, from_stage_id, to_stage_id, transitioned_at, reason, meta_json)
                VALUES (?, ?, NULL, ?, ?, 'created', '{}')
                """,
                (f"tr_{uuid.uuid4().hex[:12]}", task_id, target_stage_id, ts),
            )

            if is_active_target and not is_subtask:
                cur.execute(
                    """
                    INSERT INTO time_sessions (id, task_id, started_at, ended_at, duration_seconds, end_reason, bumped_by_task_id, note)
                    VALUES (?, ?, ?, NULL, NULL, NULL, NULL, '')
                    """,
                    (f"sess_{uuid.uuid4().hex[:12]}", task_id, ts),
                )

        task = self.get_task(task_id)
        if bumped_task_id:
            task["bumped_task_id"] = bumped_task_id
        return task

    def update_task(self, task_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        """Update task fields including merging arbitrary dynamic custom fields."""
        auto_register = bool(payload.get("auto_register_fields", True))
        stage_change_target = payload.get("stage_id")

        with self._transaction() as cur:
            row = cur.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
            if row is None:
                raise KeyError(f"Task not found: {task_id}")

            title = str(payload.get("title", row["title"])).strip()
            if not title:
                raise ValueError("Task title cannot be empty")
            description = str(payload.get("description", row["description"]))
            priority = str(payload.get("priority", row["priority"]))
            if priority not in VALID_PRIORITIES:
                raise ValueError(f"Invalid priority: {priority}")

            planned_start_at = (
                payload["planned_start_at"] or None
                if "planned_start_at" in payload
                else row["planned_start_at"]
            )
            planned_end_at = (
                payload["planned_end_at"] or None
                if "planned_end_at" in payload
                else row["planned_end_at"]
            )
            archived = (
                (1 if payload["archived"] else 0)
                if "archived" in payload
                else row["archived"]
            )
            parent_task_id = row["parent_task_id"]
            if "parent_task_id" in payload:
                req_parent = payload["parent_task_id"] or None
                if req_parent == task_id:
                    raise ValueError("Task cannot be its own parent")
                if req_parent is not None:
                    p_row = cur.execute(
                        "SELECT id, parent_task_id FROM tasks WHERE id = ?",
                        (req_parent,),
                    ).fetchone()
                    if p_row is None:
                        raise KeyError(f"Parent task not found: {req_parent}")
                    parent_task_id = p_row["parent_task_id"] or p_row["id"]
                else:
                    parent_task_id = None

            # Merge dynamic custom fields (both nested `custom_fields` and extra top-level keys)
            existing_cf = json.loads(row["custom_fields"] or "{}")
            incoming_cf: dict[str, Any] = {}
            if isinstance(payload.get("custom_fields"), dict):
                incoming_cf.update(payload["custom_fields"])
            for k, v in payload.items():
                if k not in CORE_TASK_KEYS:
                    incoming_cf[k] = v

            if incoming_cf:
                norm_cf = self._auto_register_and_normalize_custom_fields(
                    cur, incoming_cf, auto_register=auto_register
                )
                existing_cf.update(norm_cf)

            ts = now_iso()
            cur.execute(
                """
                UPDATE tasks
                SET title = ?, description = ?, priority = ?, parent_task_id = ?,
                    planned_start_at = ?, planned_end_at = ?,
                    custom_fields = ?, archived = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    title,
                    description,
                    priority,
                    parent_task_id,
                    planned_start_at,
                    planned_end_at,
                    json.dumps(existing_cf, ensure_ascii=False),
                    archived,
                    ts,
                    task_id,
                ),
            )

        # If stage_id changed via edit form, run the full move_task timing/bump engine
        if stage_change_target and stage_change_target != row["stage_id"]:
            move_result = self.move_task(task_id, stage_change_target, reason="inspector_change")
            task = self.get_task(task_id)
            task["move_result"] = move_result
            return task

        return self.get_task(task_id)

    def delete_task(self, task_id: str) -> dict[str, Any]:
        with self._transaction() as cur:
            row = cur.execute("SELECT id, title FROM tasks WHERE id = ?", (task_id,)).fetchone()
            if row is None:
                raise KeyError(f"Task not found: {task_id}")
            child_count = cur.execute(
                "SELECT COUNT(*) FROM tasks WHERE parent_task_id = ?", (task_id,)
            ).fetchone()[0]
            cur.execute("DELETE FROM tasks WHERE parent_task_id = ?", (task_id,))
            cur.execute("DELETE FROM tasks WHERE id = ?", (task_id,))
            return {"deleted_task_id": task_id, "title": row["title"], "deleted_subtasks": child_count}

    # ------------------------------------------------------------------
    # Atomic Drag-to-Active Timer & Auto-Bump Engine
    # ------------------------------------------------------------------

    def _close_open_sessions_for_task(
        self,
        cur: sqlite3.Cursor,
        task_id: str,
        end_ts: str,
        end_reason: str,
        bumped_by_task_id: str | None = None,
    ) -> int:
        """Close all open sessions for `task_id` and add elapsed seconds to task."""
        open_rows = cur.execute(
            "SELECT * FROM time_sessions WHERE task_id = ? AND ended_at IS NULL",
            (task_id,),
        ).fetchall()
        added_seconds = 0
        for sr in open_rows:
            dur = compute_elapsed_seconds(sr["started_at"], end_ts)
            added_seconds += dur
            cur.execute(
                """
                UPDATE time_sessions
                SET ended_at = ?, duration_seconds = ?, end_reason = ?, bumped_by_task_id = ?
                WHERE id = ?
                """,
                (end_ts, dur, end_reason, bumped_by_task_id, sr["id"]),
            )
        if added_seconds > 0:
            cur.execute(
                "UPDATE tasks SET total_active_seconds = total_active_seconds + ?, updated_at = ? WHERE id = ?",
                (added_seconds, end_ts, task_id),
            )
        return added_seconds

    def _bump_existing_active_tasks(
        self,
        cur: sqlite3.Cursor,
        incoming_task_id: str,
        ts: str,
    ) -> str | None:
        """Stop any currently active task(s) and bump them to top of the `queue` stage."""
        active_stage = self._get_stage_by_kind(cur, "active")
        queue_stage = self._get_stage_by_kind(cur, "queue")

        active_tasks = cur.execute(
            "SELECT * FROM tasks WHERE stage_id = ? AND parent_task_id IS NULL AND id != ? AND archived = 0",
            (active_stage["id"], incoming_task_id),
        ).fetchall()

        first_bumped_id: str | None = None
        if not active_tasks:
            return None

        min_q_pos = cur.execute(
            "SELECT COALESCE(MIN(position), 100.0) FROM tasks WHERE stage_id = ? AND parent_task_id IS NULL AND archived = 0",
            (queue_stage["id"],),
        ).fetchone()[0]
        next_pos = float(min_q_pos) - 10.0

        for at in active_tasks:
            if first_bumped_id is None:
                first_bumped_id = at["id"]
            self._close_open_sessions_for_task(
                cur,
                at["id"],
                ts,
                end_reason="bumped_by_new_task",
                bumped_by_task_id=incoming_task_id,
            )
            cur.execute(
                "UPDATE tasks SET stage_id = ?, position = ?, updated_at = ? WHERE id = ?",
                (queue_stage["id"], next_pos, ts, at["id"]),
            )
            next_pos -= 10.0
            cur.execute(
                """
                INSERT INTO stage_transitions (id, task_id, from_stage_id, to_stage_id, transitioned_at, reason, meta_json)
                VALUES (?, ?, ?, ?, ?, 'auto_bump', ?)
                """,
                (
                    f"tr_{uuid.uuid4().hex[:12]}",
                    at["id"],
                    active_stage["id"],
                    queue_stage["id"],
                    ts,
                    json.dumps({"bumped_by_task_id": incoming_task_id}, ensure_ascii=False),
                ),
            )
        return first_bumped_id

    def move_task(
        self,
        task_id: str,
        target_stage_id: str,
        position: float | None = None,
        reason: str = "manual_drag",
    ) -> dict[str, Any]:
        """Atomically move a task between stages with auto-timing and auto-bump.

        - Dragging into `active` (`現在進行中`):
          1. Closes previous active task's timer, adds elapsed seconds, bumps it
             to top of `queue` (`排隊中`).
          2. Sets `actual_start_at` if first time active.
          3. Opens a new `time_sessions` timer row.
        - Dragging out of `active`:
          1. Closes open `time_sessions` row, adds elapsed seconds.
          2. If moving to `done`, sets `actual_end_at`.
        """
        with self._transaction() as cur:
            task_row = cur.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
            if task_row is None:
                raise KeyError(f"Task not found: {task_id}")

            target_stage = cur.execute(
                "SELECT * FROM stages WHERE id = ?", (target_stage_id,)
            ).fetchone()
            if target_stage is None:
                raise KeyError(f"Stage not found: {target_stage_id}")

            from_stage = cur.execute(
                "SELECT * FROM stages WHERE id = ?", (task_row["stage_id"],)
            ).fetchone()

            ts = now_iso()
            bumped_task_id: str | None = None
            same_stage = task_row["stage_id"] == target_stage_id
            is_subtask = task_row["parent_task_id"] is not None

            if same_stage:
                # Reorder within the same stage
                if position is not None:
                    cur.execute(
                        "UPDATE tasks SET position = ?, updated_at = ? WHERE id = ?",
                        (float(position), ts, task_id),
                    )
                # Ensure active top-level task has a running session if user dragged it onto active slot
                if target_stage["kind"] == "active" and not is_subtask:
                    has_open = cur.execute(
                        "SELECT id FROM time_sessions WHERE task_id = ? AND ended_at IS NULL",
                        (task_id,),
                    ).fetchone()
                    if has_open is None:
                        cur.execute(
                            """
                            INSERT INTO time_sessions (id, task_id, started_at, ended_at, duration_seconds, end_reason, bumped_by_task_id, note)
                            VALUES (?, ?, ?, NULL, NULL, NULL, NULL, '')
                            """,
                            (f"sess_{uuid.uuid4().hex[:12]}", task_id, ts),
                        )
            elif is_subtask:
                # Sub-tasks can freely change to ANY stage independently without bumping the parent's active focus slot
                actual_start_at = task_row["actual_start_at"]
                actual_end_at = task_row["actual_end_at"]
                if target_stage["kind"] == "active":
                    actual_start_at = actual_start_at or ts
                    actual_end_at = None
                elif target_stage["kind"] == "done":
                    actual_end_at = ts
                elif from_stage and from_stage["kind"] == "done":
                    actual_end_at = None

                next_pos = float(position) if position is not None else float(task_row["position"])
                cur.execute(
                    """
                    UPDATE tasks
                    SET stage_id = ?, position = ?, actual_start_at = ?, actual_end_at = ?, updated_at = ?
                    WHERE id = ?
                    """,
                    (target_stage_id, next_pos, actual_start_at, actual_end_at, ts, task_id),
                )
                cur.execute(
                    """
                    INSERT INTO stage_transitions (id, task_id, from_stage_id, to_stage_id, transitioned_at, reason, meta_json)
                    VALUES (?, ?, ?, ?, ?, ?, '{}')
                    """,
                    (
                        f"tr_{uuid.uuid4().hex[:12]}",
                        task_id,
                        task_row["stage_id"],
                        target_stage_id,
                        ts,
                        reason,
                    ),
                )
            else:
                # Leaving active stage -> close timer
                if from_stage and from_stage["kind"] == "active":
                    end_reason = "completed" if target_stage["kind"] == "done" else "moved_stage"
                    self._close_open_sessions_for_task(cur, task_id, ts, end_reason=end_reason)

                # Entering active stage -> bump existing active task(s) & start timer
                if target_stage["kind"] == "active":
                    bumped_task_id = self._bump_existing_active_tasks(cur, task_id, ts)
                    actual_start_at = task_row["actual_start_at"] or ts
                    actual_end_at = None  # Reopened if previously completed
                    cur.execute(
                        """
                        UPDATE tasks
                        SET stage_id = ?, position = 0, actual_start_at = ?, actual_end_at = ?, updated_at = ?
                        WHERE id = ?
                        """,
                        (target_stage_id, actual_start_at, actual_end_at, ts, task_id),
                    )
                    cur.execute(
                        """
                        INSERT INTO time_sessions (id, task_id, started_at, ended_at, duration_seconds, end_reason, bumped_by_task_id, note)
                        VALUES (?, ?, ?, NULL, NULL, NULL, NULL, '')
                        """,
                        (f"sess_{uuid.uuid4().hex[:12]}", task_id, ts),
                    )
                else:
                    if position is None:
                        max_pos = cur.execute(
                            "SELECT COALESCE(MAX(position), 0) FROM tasks WHERE stage_id = ? AND parent_task_id IS NULL AND archived = 0",
                            (target_stage_id,),
                        ).fetchone()[0]
                        position = float(max_pos) + 100.0

                    actual_end_at = task_row["actual_end_at"]
                    if target_stage["kind"] == "done":
                        actual_end_at = ts
                    elif from_stage and from_stage["kind"] == "done":
                        actual_end_at = None

                    cur.execute(
                        """
                        UPDATE tasks
                        SET stage_id = ?, position = ?, actual_end_at = ?, updated_at = ?
                        WHERE id = ?
                        """,
                        (target_stage_id, float(position), actual_end_at, ts, task_id),
                    )

                cur.execute(
                    """
                    INSERT INTO stage_transitions (id, task_id, from_stage_id, to_stage_id, transitioned_at, reason, meta_json)
                    VALUES (?, ?, ?, ?, ?, ?, '{}')
                    """,
                    (
                        f"tr_{uuid.uuid4().hex[:12]}",
                        task_id,
                        task_row["stage_id"],
                        target_stage_id,
                        ts,
                        reason,
                    ),
                )

        result: dict[str, Any] = {
            "task": self.get_task(task_id),
            "bumped_task": self.get_task(bumped_task_id) if bumped_task_id else None,
        }
        return result

    def toggle_active_timer(self, task_id: str) -> dict[str, Any]:
        """Pause or resume the timer for a task currently in the active stage."""
        with self._transaction() as cur:
            task_row = cur.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
            if task_row is None:
                raise KeyError(f"Task not found: {task_id}")
            stage_row = cur.execute("SELECT * FROM stages WHERE id = ?", (task_row["stage_id"],)).fetchone()
            if stage_row["kind"] != "active":
                raise ValueError("Only the task in the active stage can pause/resume directly")

            ts = now_iso()
            open_row = cur.execute(
                "SELECT id FROM time_sessions WHERE task_id = ? AND ended_at IS NULL",
                (task_id,),
            ).fetchone()
            if open_row is not None:
                self._close_open_sessions_for_task(cur, task_id, ts, end_reason="paused")
                action = "paused"
            else:
                cur.execute(
                    """
                    INSERT INTO time_sessions (id, task_id, started_at, ended_at, duration_seconds, end_reason, bumped_by_task_id, note)
                    VALUES (?, ?, ?, NULL, NULL, NULL, NULL, '')
                    """,
                    (f"sess_{uuid.uuid4().hex[:12]}", task_id, ts),
                )
                if not task_row["actual_start_at"]:
                    cur.execute(
                        "UPDATE tasks SET actual_start_at = ?, updated_at = ? WHERE id = ?",
                        (ts, ts, task_id),
                    )
                action = "resumed"

        return {"action": action, "task": self.get_task(task_id)}

    def _recompute_task_time_stats(self, cur: sqlite3.Cursor, task_id: str, ts: str) -> None:
        """Recompute total_active_seconds and actual_start_at from time_sessions."""
        agg = cur.execute(
            """
            SELECT
                COALESCE(SUM(CASE WHEN ended_at IS NOT NULL THEN duration_seconds ELSE 0 END), 0) AS total_secs,
                MIN(started_at) AS first_start
            FROM time_sessions
            WHERE task_id = ?
            """,
            (task_id,),
        ).fetchone()
        total_secs = int(agg["total_secs"] or 0)
        first_start = agg["first_start"]
        cur.execute(
            """
            UPDATE tasks
            SET total_active_seconds = ?,
                actual_start_at = COALESCE(?, actual_start_at),
                updated_at = ?
            WHERE id = ?
            """,
            (total_secs, first_start, ts, task_id),
        )

    def _ensure_task_editable_timeline(self, cur: sqlite3.Cursor, task_id: str) -> sqlite3.Row:
        """Ensure a task exists and is NOT currently active on the Active Focus Slot."""
        row = cur.execute(
            """
            SELECT t.*, st.kind AS stage_kind
            FROM tasks t
            JOIN stages st ON st.id = t.stage_id
            WHERE t.id = ?
            """,
            (task_id,),
        ).fetchone()
        if row is None:
            raise KeyError(f"Task not found: {task_id}")
        if row["stage_kind"] == "active" and row["parent_task_id"] is None:
            raise ValueError(
                "此任務目前正在「現在進行中」工作，請先將卡片拿下（移至其他階段）後再編輯或新增時間段"
            )
        return row

    def _apply_conflict_overrides(
        self,
        cur: sqlite3.Cursor,
        new_start_iso: str,
        new_end_iso: str,
        exclude_session_id: str,
        editing_task_id: str,
        ts: str,
    ) -> list[dict[str, Any]]:
        """Trim, split, or remove conflicting closed sessions on non-completed tasks."""
        new_start_dt = parse_iso(new_start_iso)
        new_end_dt = parse_iso(new_end_iso)

        candidates = cur.execute(
            """
            SELECT s.*, t.title AS task_title, st.kind AS stage_kind
            FROM time_sessions s
            JOIN tasks t ON t.id = s.task_id
            JOIN stages st ON st.id = t.stage_id
            WHERE s.ended_at IS NOT NULL
              AND s.id != ?
              AND t.archived = 0
              AND (st.kind != 'done' OR s.task_id = ?)
            """,
            (exclude_session_id, editing_task_id),
        ).fetchall()

        overridden: list[dict[str, Any]] = []
        affected_task_ids: set[str] = set()

        for old in candidates:
            old_start_iso = old["started_at"]
            old_end_iso = old["ended_at"]
            old_start_dt = parse_iso(old_start_iso)
            old_end_dt = parse_iso(old_end_iso)

            # Strict overlap check
            if not (old_start_dt < new_end_dt and old_end_dt > new_start_dt):
                continue

            affected_task_ids.add(old["task_id"])

            if new_start_dt <= old_start_dt and new_end_dt >= old_end_dt:
                # Case 1: Completely covered -> remove old segment
                cur.execute("DELETE FROM time_sessions WHERE id = ?", (old["id"],))
                action = "deleted"
            elif old_start_dt < new_start_dt and old_end_dt > new_end_dt:
                # Case 2: Middle split -> keep left [old_start, new_start] & right [new_end, old_end]
                left_dur = compute_elapsed_seconds(old_start_iso, new_start_iso)
                right_dur = compute_elapsed_seconds(new_end_iso, old_end_iso)
                cur.execute(
                    "UPDATE time_sessions SET ended_at = ?, duration_seconds = ? WHERE id = ?",
                    (new_start_iso, left_dur, old["id"]),
                )
                cur.execute(
                    """
                    INSERT INTO time_sessions (id, task_id, started_at, ended_at, duration_seconds, end_reason, bumped_by_task_id, note)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        f"sess_{uuid.uuid4().hex[:12]}",
                        old["task_id"],
                        new_end_iso,
                        old_end_iso,
                        right_dur,
                        old["end_reason"] or "conflict_split",
                        old["bumped_by_task_id"],
                        old["note"],
                    ),
                )
                action = "split"
            elif old_start_dt < new_start_dt:
                # Case 3: Right tail trimmed -> [old_start, new_start]
                left_dur = compute_elapsed_seconds(old_start_iso, new_start_iso)
                cur.execute(
                    "UPDATE time_sessions SET ended_at = ?, duration_seconds = ? WHERE id = ?",
                    (new_start_iso, left_dur, old["id"]),
                )
                action = "trimmed_end"
            else:
                # Case 4: Left head trimmed -> [new_end, old_end]
                right_dur = compute_elapsed_seconds(new_end_iso, old_end_iso)
                cur.execute(
                    "UPDATE time_sessions SET started_at = ?, duration_seconds = ? WHERE id = ?",
                    (new_end_iso, right_dur, old["id"]),
                )
                action = "trimmed_start"

            overridden.append(
                {
                    "session_id": old["id"],
                    "task_id": old["task_id"],
                    "task_title": old["task_title"],
                    "old_started_at": old_start_iso,
                    "old_ended_at": old_end_iso,
                    "action": action,
                }
            )

        for tid in affected_task_ids:
            self._recompute_task_time_stats(cur, tid, ts)

        return overridden

    def create_time_session(
        self,
        task_id: str,
        started_at: str,
        ended_at: str,
        note: str = "",
        override_conflicts: bool = True,
    ) -> dict[str, Any]:
        """Add a manual time segment to a non-active task, optionally overriding conflicts."""
        if not started_at or not ended_at:
            raise ValueError("started_at 與 ended_at 皆為必填")
        start_dt = parse_iso(started_at)
        end_dt = parse_iso(ended_at)
        if end_dt <= start_dt:
            raise ValueError("結束時間必須晚於開始時間")

        start_iso = start_dt.isoformat(timespec="seconds")
        end_iso = end_dt.isoformat(timespec="seconds")
        dur = compute_elapsed_seconds(start_iso, end_iso)

        with self._transaction() as cur:
            self._ensure_task_editable_timeline(cur, task_id)
            ts = now_iso()
            sess_id = f"sess_{uuid.uuid4().hex[:12]}"
            cur.execute(
                """
                INSERT INTO time_sessions (id, task_id, started_at, ended_at, duration_seconds, end_reason, bumped_by_task_id, note)
                VALUES (?, ?, ?, ?, ?, 'manual_entry', NULL, ?)
                """,
                (sess_id, task_id, start_iso, end_iso, dur, note),
            )
            overridden = (
                self._apply_conflict_overrides(cur, start_iso, end_iso, sess_id, task_id, ts)
                if override_conflicts
                else []
            )
            self._recompute_task_time_stats(cur, task_id, ts)
            sess_row = cur.execute("SELECT * FROM time_sessions WHERE id = ?", (sess_id,)).fetchone()
            sess = self._row_to_session(sess_row)

        return {
            "session": sess,
            "task": self.get_task(task_id),
            "overridden_sessions": overridden,
        }

    def update_time_session(self, session_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        """Update a time session's note and/or start/end times (with conflict override)."""
        has_time_change = "started_at" in payload or "ended_at" in payload
        if not has_time_change:
            sess = self.update_session_note(session_id, str(payload.get("note", "")))
            return {"session": sess, "overridden_sessions": []}

        override_conflicts = bool(payload.get("override_conflicts", True))
        with self._transaction() as cur:
            row = cur.execute("SELECT * FROM time_sessions WHERE id = ?", (session_id,)).fetchone()
            if row is None:
                raise KeyError(f"Session not found: {session_id}")
            if row["ended_at"] is None:
                raise ValueError("進行中的即時時段無法直接改寫時間，請先暫停或移出進行中")
            self._ensure_task_editable_timeline(cur, row["task_id"])

            raw_start = payload.get("started_at") or row["started_at"]
            raw_end = payload.get("ended_at") or row["ended_at"]
            start_dt = parse_iso(str(raw_start))
            end_dt = parse_iso(str(raw_end))
            if end_dt <= start_dt:
                raise ValueError("結束時間必須晚於開始時間")

            start_iso = start_dt.isoformat(timespec="seconds")
            end_iso = end_dt.isoformat(timespec="seconds")
            dur = compute_elapsed_seconds(start_iso, end_iso)
            note = str(payload["note"]) if "note" in payload else row["note"]
            ts = now_iso()

            cur.execute(
                """
                UPDATE time_sessions
                SET started_at = ?, ended_at = ?, duration_seconds = ?, note = ?
                WHERE id = ?
                """,
                (start_iso, end_iso, dur, note, session_id),
            )
            overridden = (
                self._apply_conflict_overrides(cur, start_iso, end_iso, session_id, row["task_id"], ts)
                if override_conflicts
                else []
            )
            self._recompute_task_time_stats(cur, row["task_id"], ts)
            updated = cur.execute("SELECT * FROM time_sessions WHERE id = ?", (session_id,)).fetchone()
            sess = self._row_to_session(updated)
            task_id = row["task_id"]

        return {
            "session": sess,
            "task": self.get_task(task_id),
            "overridden_sessions": overridden,
        }

    def delete_time_session(self, session_id: str) -> dict[str, Any]:
        """Delete a closed time segment from a non-active task and recompute total duration."""
        with self._transaction() as cur:
            row = cur.execute("SELECT * FROM time_sessions WHERE id = ?", (session_id,)).fetchone()
            if row is None:
                raise KeyError(f"Session not found: {session_id}")
            if row["ended_at"] is None:
                raise ValueError("進行中的即時時段無法刪除，請先暫停或移出進行中")
            self._ensure_task_editable_timeline(cur, row["task_id"])
            task_id = row["task_id"]
            cur.execute("DELETE FROM time_sessions WHERE id = ?", (session_id,))
            self._recompute_task_time_stats(cur, task_id, now_iso())

        return {"deleted_session_id": session_id, "task": self.get_task(task_id)}

    def get_timeline_comparison(
        self,
        date_str: str | None = None,
        focus_task_id: str | None = None,
    ) -> dict[str, Any]:
        """Return sessions for focus_task and all non-completed tasks to compare on a timeline."""
        if not date_str:
            date_str = datetime.now().astimezone().strftime("%Y-%m-%d")

        # Day boundaries in local timezone
        local_tz = datetime.now().astimezone().tzinfo
        day_start = datetime.fromisoformat(f"{date_str}T00:00:00").replace(tzinfo=local_tz)
        day_end = datetime.fromisoformat(f"{date_str}T23:59:59").replace(tzinfo=local_tz)
        ts_now = now_iso()
        now_dt = parse_iso(ts_now)

        with self._lock:
            cur = self._conn.cursor()
            rows = cur.execute(
                """
                SELECT s.*, t.title AS task_title, t.stage_id AS task_stage_id,
                       t.parent_task_id AS task_parent_id,
                       st.name AS stage_name, st.color AS stage_color, st.kind AS stage_kind
                FROM time_sessions s
                JOIN tasks t ON t.id = s.task_id
                JOIN stages st ON st.id = t.stage_id
                WHERE t.archived = 0
                  AND (st.kind != 'done' OR s.task_id = ?)
                ORDER BY s.started_at ASC
                """,
                (focus_task_id or "",),
            ).fetchall()

            sessions: list[dict[str, Any]] = []
            for r in rows:
                s_dt = parse_iso(r["started_at"])
                e_dt = parse_iso(r["ended_at"]) if r["ended_at"] else now_dt
                # Include if intersects the requested calendar day
                if s_dt <= day_end and e_dt >= day_start:
                    sd = self._row_to_session(r)
                    sd["task_title"] = r["task_title"]
                    sd["task_stage_id"] = r["task_stage_id"]
                    sd["task_parent_id"] = r["task_parent_id"]
                    sd["stage_name"] = r["stage_name"]
                    sd["stage_color"] = r["stage_color"]
                    sd["stage_kind"] = r["stage_kind"]
                    sd["effective_ended_at"] = r["ended_at"] or ts_now
                    sd["is_running"] = r["ended_at"] is None
                    sessions.append(sd)

            return {
                "date": date_str,
                "day_start": day_start.isoformat(timespec="seconds"),
                "day_end": day_end.isoformat(timespec="seconds"),
                "sessions": sessions,
            }

    def update_session_note(self, session_id: str, note: str) -> dict[str, Any]:
        with self._transaction() as cur:
            row = cur.execute("SELECT * FROM time_sessions WHERE id = ?", (session_id,)).fetchone()
            if row is None:
                raise KeyError(f"Session not found: {session_id}")
            cur.execute("UPDATE time_sessions SET note = ? WHERE id = ?", (note, session_id))
            updated = cur.execute("SELECT * FROM time_sessions WHERE id = ?", (session_id,)).fetchone()
            return self._row_to_session(updated)

    # ------------------------------------------------------------------
    # Analytics, Settings & Export
    # ------------------------------------------------------------------

    def get_summary(self) -> dict[str, Any]:
        with self._lock:
            cur = self._conn.cursor()
            today_prefix = datetime.now().astimezone().strftime("%Y-%m-%d")
            stages = self.list_stages()
            counts_rows = cur.execute(
                "SELECT stage_id, COUNT(*) AS cnt FROM tasks WHERE archived = 0 AND parent_task_id IS NULL GROUP BY stage_id"
            ).fetchall()
            stage_counts = {r["stage_id"]: int(r["cnt"]) for r in counts_rows}
            subtask_count = cur.execute(
                "SELECT COUNT(*) FROM tasks WHERE archived = 0 AND parent_task_id IS NOT NULL"
            ).fetchone()[0]

            # Today's sessions
            sess_rows = cur.execute(
                """
                SELECT s.*, t.title AS task_title, t.stage_id AS task_stage_id
                FROM time_sessions s
                JOIN tasks t ON t.id = s.task_id
                WHERE s.started_at LIKE ? OR s.ended_at IS NULL
                ORDER BY s.started_at DESC
                """,
                (f"{today_prefix}%",),
            ).fetchall()

            ts_now = now_iso()
            today_seconds = 0
            today_sessions = []
            for sr in sess_rows:
                dur = (
                    sr["duration_seconds"]
                    if sr["ended_at"] is not None
                    else compute_elapsed_seconds(sr["started_at"], ts_now)
                )
                dur = dur or 0
                if sr["started_at"].startswith(today_prefix) or sr["ended_at"] is None:
                    today_seconds += dur
                today_sessions.append(
                    {
                        "id": sr["id"],
                        "task_id": sr["task_id"],
                        "task_title": sr["task_title"],
                        "started_at": sr["started_at"],
                        "ended_at": sr["ended_at"],
                        "duration_seconds": dur,
                        "end_reason": sr["end_reason"],
                        "note": sr["note"],
                    }
                )

            theme_row = cur.execute(
                "SELECT value_json FROM app_settings WHERE key = 'theme'"
            ).fetchone()
            theme = json.loads(theme_row["value_json"]) if theme_row else "dark"

            return {
                "date": today_prefix,
                "today_active_seconds": today_seconds,
                "stage_counts": stage_counts,
                "total_tasks": sum(stage_counts.values()),
                "total_subtasks": int(subtask_count),
                "today_sessions": today_sessions,
                "theme": theme,
                "db_path": str(self.db_path),
                "stages_count": len(stages),
                "schema_version": 2,
            }

    def set_setting(self, key: str, value: Any) -> dict[str, Any]:
        with self._transaction() as cur:
            cur.execute(
                "INSERT INTO app_settings (key, value_json) VALUES (?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
                (key, json.dumps(value, ensure_ascii=False)),
            )
        return {"key": key, "value": value}

    def export_csv(self) -> str:
        """Export all tasks with all dynamic custom fields dynamically pivoted to columns.

        Prefixed with UTF-8 BOM so Microsoft Excel on Windows displays Chinese cleanly.
        """
        stages = {s["id"]: s["name"] for s in self.list_stages()}
        fields = self.list_fields()
        tasks = self.list_tasks(include_archived=True)
        task_title_by_id = {t["id"]: t["title"] for t in tasks}

        # Gather any ad-hoc keys not in definitions
        known_keys = [f["field_key"] for f in fields]
        extra_keys: list[str] = []
        for t in tasks:
            for k in t["custom_fields"].keys():
                if k not in known_keys and k not in extra_keys:
                    extra_keys.append(k)

        field_labels = {f["field_key"]: f["label"] for f in fields}
        all_cf_keys = known_keys + extra_keys

        output = io.StringIO()
        output.write("\ufeff")  # UTF-8 BOM for Windows Excel
        writer = csv.writer(output)

        headers = [
            "任務ID",
            "類型",
            "母任務ID",
            "母任務標題",
            "標題",
            "階段",
            "優先級",
            "描述",
            "預定開始",
            "預定結束",
            "實際開始",
            "實際完成",
            "累計耗時(秒)",
            "累計耗時(格式化)",
            "建立時間",
            "更新時間",
        ] + [field_labels.get(k, k) for k in all_cf_keys]
        writer.writerow(headers)

        for t in tasks:
            secs = t["effective_active_seconds"]
            h, rem = divmod(secs, 3600)
            m, s = divmod(rem, 60)
            formatted_dur = f"{h:02d}:{m:02d}:{s:02d}"
            pid = t.get("parent_task_id") or ""

            row = [
                t["id"],
                "子任務" if pid else "母任務",
                pid,
                task_title_by_id.get(pid, "") if pid else "",
                t["title"],
                stages.get(t["stage_id"], t["stage_id"]),
                t["priority"],
                t["description"],
                t["planned_start_at"] or "",
                t["planned_end_at"] or "",
                t["actual_start_at"] or "",
                t["actual_end_at"] or "",
                secs,
                formatted_dur,
                t["created_at"],
                t["updated_at"],
            ]
            for k in all_cf_keys:
                val = t["custom_fields"].get(k)
                if isinstance(val, list):
                    row.append(", ".join(str(x) for x in val))
                elif isinstance(val, bool):
                    row.append("是" if val else "否")
                elif val is None:
                    row.append("")
                else:
                    row.append(str(val))
            writer.writerow(row)

        return output.getvalue()

    def export_json(self) -> dict[str, Any]:
        with self._lock:
            cur = self._conn.cursor()
            sessions = [
                self._row_to_session(r)
                for r in cur.execute("SELECT * FROM time_sessions ORDER BY started_at DESC").fetchall()
            ]
            transitions = [
                dict(r)
                for r in cur.execute("SELECT * FROM stage_transitions ORDER BY transitioned_at DESC").fetchall()
            ]
        return {
            "exported_at": now_iso(),
            "stages": self.list_stages(),
            "custom_fields": self.list_fields(),
            "tasks": self.list_tasks(include_archived=True),
            "time_sessions": sessions,
            "stage_transitions": transitions,
        }
