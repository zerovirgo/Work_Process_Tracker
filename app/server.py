"""Stdlib-only ThreadingHTTPServer REST API + static asset server."""

from __future__ import annotations

import json
import mimetypes
import sys
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlparse

from app.database import TrackerDatabase


def get_static_dir() -> Path:
    """Resolve static directory for both normal Python execution and PyInstaller frozen exe."""
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        return Path(sys._MEIPASS) / "app" / "static"
    return Path(__file__).resolve().parent / "static"


class TrackerHTTPServer(ThreadingHTTPServer):
    """ThreadingHTTPServer holding database handle and lifecycle heartbeat state."""

    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, server_address: tuple[str, int], db: TrackerDatabase, static_dir: Path | None = None):
        super().__init__(server_address, TrackerRequestHandler)
        self.db = db
        self.static_dir = static_dir or get_static_dir()
        self.started_at = time.monotonic()
        self.ever_connected = False
        self.last_heartbeat = time.monotonic()
        self.pending_shutdown_at: float | None = None
        self.shutdown_event = threading.Event()
        self._state_lock = threading.Lock()

    def mark_client_alive(self) -> None:
        with self._state_lock:
            self.ever_connected = True
            self.last_heartbeat = time.monotonic()
            self.pending_shutdown_at = None

    def schedule_graceful_shutdown(self, delay_seconds: float = 2.5) -> None:
        with self._state_lock:
            self.pending_shutdown_at = time.monotonic() + delay_seconds

    def should_exit_from_lifecycle(self, idle_timeout_seconds: float = 20.0) -> bool:
        if self.shutdown_event.is_set():
            return True
        now = time.monotonic()
        with self._state_lock:
            if self.pending_shutdown_at is not None and now >= self.pending_shutdown_at:
                return True
            if self.ever_connected and (now - self.last_heartbeat) >= idle_timeout_seconds:
                return True
        return False


class TrackerRequestHandler(BaseHTTPRequestHandler):
    """HTTP handler serving REST JSON API and static frontend."""

    server: TrackerHTTPServer

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A003
        # Keep silent in windowed/frozen mode to avoid broken stdout pipes
        if not getattr(sys, "frozen", False):
            sys.stderr.write(f"[HTTP] {self.address_string()} - {format % args}\n")

    def _send_json(self, data: Any, status: int = HTTPStatus.OK) -> None:
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _send_bytes(
        self,
        content: bytes,
        content_type: str,
        status: int = HTTPStatus.OK,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(content)))
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(content)

    def _read_json_body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0") or "0")
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        if not raw.strip():
            return {}
        try:
            data = json.loads(raw.decode("utf-8"))
        except json.JSONDecodeError as exc:
            raise ValueError(f"Invalid JSON payload: {exc}") from exc
        if not isinstance(data, dict):
            raise ValueError("JSON body must be an object")
        return data

    def _dispatch(self, method: str) -> None:
        parsed = urlparse(self.path)
        path = unquote(parsed.path)
        query = parse_qs(parsed.query)

        try:
            if path.startswith("/api/"):
                self._handle_api(method, path, query)
            elif method == "GET":
                self._serve_static(path)
            else:
                self._send_json({"error": "Method not allowed"}, HTTPStatus.METHOD_NOT_ALLOWED)
        except ValueError as exc:
            self._send_json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)
        except KeyError as exc:
            self._send_json({"error": str(exc).strip("'")}, HTTPStatus.NOT_FOUND)
        except Exception as exc:  # pragma: no cover - safety net
            self._send_json({"error": f"Internal error: {exc}"}, HTTPStatus.INTERNAL_SERVER_ERROR)

    def do_GET(self) -> None:  # noqa: N802
        self._dispatch("GET")

    def do_POST(self) -> None:  # noqa: N802
        self._dispatch("POST")

    def do_PATCH(self) -> None:  # noqa: N802
        self._dispatch("PATCH")

    def do_PUT(self) -> None:  # noqa: N802
        self._dispatch("PUT")

    def do_DELETE(self) -> None:  # noqa: N802
        self._dispatch("DELETE")

    def _serve_static(self, path: str) -> None:
        rel = "index.html" if path in ("", "/") else path.lstrip("/")
        static_root = self.server.static_dir.resolve()
        target = (static_root / rel).resolve()
        if not str(target).startswith(str(static_root)) or not target.is_file():
            self._send_json({"error": "Not found"}, HTTPStatus.NOT_FOUND)
            return

        mime, _ = mimetypes.guess_type(str(target))
        if mime is None:
            mime = "application/octet-stream"
        if mime.startswith("text/") or mime in ("application/javascript", "application/json"):
            mime = f"{mime}; charset=utf-8"

        data = target.read_bytes()
        self._send_bytes(data, mime, extra_headers={"Cache-Control": "no-cache"})

    def _handle_api(self, method: str, path: str, query: dict[str, list[str]]) -> None:
        db = self.server.db
        parts = [p for p in path.strip("/").split("/") if p]
        # parts[0] == "api"

        # Lifecycle endpoints
        if path == "/api/heartbeat" and method == "POST":
            self.server.mark_client_alive()
            self._send_json({"ok": True})
            return

        if path == "/api/shutdown" and method == "POST":
            self.server.schedule_graceful_shutdown(delay_seconds=2.5)
            self._send_json({"ok": True, "scheduled": True})
            return

        # Any active API request cancels pending refresh-shutdown
        self.server.mark_client_alive()

        # Bootstrap (one call loads everything)
        if path == "/api/bootstrap" and method == "GET":
            self._send_json(
                {
                    "stages": db.list_stages(),
                    "fields": db.list_fields(),
                    "tasks": db.list_tasks(),
                    "summary": db.get_summary(),
                }
            )
            return

        if path == "/api/summary" and method == "GET":
            self._send_json(db.get_summary())
            return

        if path == "/api/settings" and method == "POST":
            body = self._read_json_body()
            key = str(body.get("key", "")).strip()
            if not key:
                raise ValueError("Setting key is required")
            self._send_json(db.set_setting(key, body.get("value")))
            return

        # Export endpoints
        if path == "/api/export/csv" and method == "GET":
            csv_text = db.export_csv()
            self._send_bytes(
                csv_text.encode("utf-8"),
                "text/csv; charset=utf-8",
                extra_headers={
                    "Content-Disposition": 'attachment; filename="work_process_tracker_export.csv"'
                },
            )
            return

        if path == "/api/export/json" and method == "GET":
            snapshot = json.dumps(db.export_json(), ensure_ascii=False, indent=2).encode("utf-8")
            self._send_bytes(
                snapshot,
                "application/json; charset=utf-8",
                extra_headers={
                    "Content-Disposition": 'attachment; filename="work_process_tracker_backup.json"'
                },
            )
            return

        # Stages endpoints
        if path == "/api/stages":
            if method == "GET":
                self._send_json({"stages": db.list_stages()})
                return
            if method == "POST":
                body = self._read_json_body()
                stage = db.create_stage(
                    name=body.get("name", ""),
                    color=body.get("color", "#8b5cf6"),
                    icon=body.get("icon", "📌"),
                    kind=body.get("kind", "custom"),
                    wip_limit=body.get("wip_limit"),
                    position=body.get("position"),
                )
                self._send_json({"stage": stage}, HTTPStatus.CREATED)
                return

        if path == "/api/stages/reorder" and method == "POST":
            body = self._read_json_body()
            stage_ids = body.get("stage_ids")
            if not isinstance(stage_ids, list):
                raise ValueError("stage_ids must be a list")
            self._send_json({"stages": db.reorder_stages(stage_ids)})
            return

        if len(parts) == 3 and parts[1] == "stages":
            stage_id = parts[2]
            if method in ("PATCH", "PUT"):
                body = self._read_json_body()
                self._send_json({"stage": db.update_stage(stage_id, body)})
                return
            if method == "DELETE":
                fallback = query.get("fallback_stage_id", [None])[0]
                self._send_json(db.delete_stage(stage_id, fallback_stage_id=fallback))
                return

        # Dynamic Custom Fields endpoints
        if path == "/api/fields":
            if method == "GET":
                self._send_json({"fields": db.list_fields()})
                return
            if method == "POST":
                body = self._read_json_body()
                field = db.create_field(
                    label=body.get("label", ""),
                    field_type=body.get("field_type", "text"),
                    field_key=body.get("field_key"),
                    options=body.get("options"),
                    default_value=body.get("default_value"),
                    show_on_card=bool(body.get("show_on_card", True)),
                    required=bool(body.get("required", False)),
                )
                self._send_json({"field": field}, HTTPStatus.CREATED)
                return

        if len(parts) == 3 and parts[1] == "fields":
            field_id = parts[2]
            if method in ("PATCH", "PUT"):
                body = self._read_json_body()
                self._send_json({"field": db.update_field(field_id, body)})
                return
            if method == "DELETE":
                purge = query.get("purge_data", ["false"])[0].lower() in ("1", "true", "yes")
                self._send_json(db.delete_field(field_id, purge_data=purge))
                return

        # Tasks endpoints
        if path == "/api/tasks":
            if method == "GET":
                custom_filters: dict[str, Any] = {}
                for qk, qv in query.items():
                    if qk.startswith("cf.") and qv:
                        custom_filters[qk[3:]] = qv[0]
                tasks = db.list_tasks(
                    include_archived=query.get("include_archived", ["false"])[0].lower() == "true",
                    stage_id=query.get("stage_id", [None])[0],
                    priority=query.get("priority", [None])[0],
                    search=query.get("search", [None])[0],
                    custom_filters=custom_filters or None,
                )
                self._send_json({"tasks": tasks})
                return
            if method == "POST":
                body = self._read_json_body()
                task = db.create_task(body)
                self._send_json({"task": task, "fields": db.list_fields()}, HTTPStatus.CREATED)
                return

        if len(parts) == 3 and parts[1] == "tasks":
            task_id = parts[2]
            if method == "GET":
                self._send_json({"task": db.get_task(task_id)})
                return
            if method in ("PATCH", "PUT"):
                body = self._read_json_body()
                task = db.update_task(task_id, body)
                self._send_json({"task": task, "fields": db.list_fields()})
                return
            if method == "DELETE":
                self._send_json(db.delete_task(task_id))
                return

        if len(parts) == 4 and parts[1] == "tasks" and parts[3] == "move" and method == "POST":
            task_id = parts[2]
            body = self._read_json_body()
            target_stage_id = body.get("stage_id")
            if not target_stage_id:
                raise ValueError("stage_id is required")
            res = db.move_task(
                task_id=task_id,
                target_stage_id=str(target_stage_id),
                position=body.get("position"),
                reason=str(body.get("reason", "manual_drag")),
            )
            self._send_json(res)
            return

        if len(parts) == 4 and parts[1] == "tasks" and parts[3] == "toggle-timer" and method == "POST":
            task_id = parts[2]
            self._send_json(db.toggle_active_timer(task_id))
            return

        if len(parts) == 4 and parts[1] == "tasks" and parts[3] == "sessions" and method == "POST":
            task_id = parts[2]
            body = self._read_json_body()
            res = db.create_time_session(
                task_id=task_id,
                started_at=str(body.get("started_at", "")),
                ended_at=str(body.get("ended_at", "")),
                note=str(body.get("note", "")),
                override_conflicts=bool(body.get("override_conflicts", True)),
            )
            self._send_json(res, HTTPStatus.CREATED)
            return

        if len(parts) == 3 and parts[1] == "sessions":
            session_id = parts[2]
            if method in ("PATCH", "PUT"):
                body = self._read_json_body()
                res = db.update_time_session(session_id, body)
                self._send_json(res)
                return
            if method == "DELETE":
                self._send_json(db.delete_time_session(session_id))
                return

        if path == "/api/timeline" and method == "GET":
            date_str = query.get("date", [None])[0]
            focus_task_id = query.get("task_id", [None])[0]
            self._send_json(db.get_timeline_comparison(date_str=date_str, focus_task_id=focus_task_id))
            return

        self._send_json({"error": f"Unknown endpoint: {method} {path}"}, HTTPStatus.NOT_FOUND)
