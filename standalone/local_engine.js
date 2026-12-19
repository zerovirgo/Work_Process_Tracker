/* Standalone Offline Local Database Engine for Work Process Tracker
 *
 * Implements the full hybrid relational + dynamic custom-field database in pure
 * browser JavaScript with zero server or installation required:
 * - Automatic persistence via IndexedDB (with localStorage fallback)
 * - Optional direct local JSON file sync via File System Access API (when supported)
 * - Full JSON backup export / import (compatible with the Python SQLite edition)
 * - Excel-friendly UTF-8 BOM CSV export with all dynamic fields pivoted as columns
 * - Atomic Single-WIP Active Slot auto-timing & auto-bump to `排隊中`
 */

(function () {
  "use strict";

  const IDB_NAME = "WorkProcessTrackerStandaloneDB";
  const IDB_STORE = "state";
  const IDB_KEY = "snapshot_v1";
  const LS_KEY = "wpt_standalone_snapshot_v1";

  const VALID_PRIORITIES = new Set(["low", "medium", "high", "urgent"]);
  const VALID_FIELD_TYPES = new Set([
    "text", "number", "date", "datetime", "select", "multiselect", "checkbox", "url",
  ]);
  const CORE_TASK_KEYS = new Set([
    "id", "title", "description", "stage_id", "parent_task_id", "priority", "position",
    "planned_start_at", "planned_end_at", "actual_start_at", "actual_end_at",
    "total_active_seconds", "custom_fields", "created_at", "updated_at",
    "archived", "auto_register_fields",
  ]);

  function nowIso() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const offMin = -d.getTimezoneOffset();
    const sign = offMin >= 0 ? "+" : "-";
    const abs = Math.abs(offMin);
    return (
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
      `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
      `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
    );
  }

  function todayPrefix() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function uid(prefix) {
    const rand = Math.random().toString(16).slice(2, 10) + Date.now().toString(16).slice(-4);
    return `${prefix}_${rand.slice(0, 12)}`;
  }

  function elapsedSeconds(startedAt, endedAt) {
    const a = new Date(startedAt).getTime();
    const b = new Date(endedAt).getTime();
    if (Number.isNaN(a) || Number.isNaN(b)) return 0;
    return Math.max(0, Math.floor((b - a) / 1000));
  }

  function sanitizeKey(raw) {
    const s = String(raw || "").trim();
    if (!s) throw new Error("欄位鍵名不可為空");
    return s.replace(/["\\\x00-\x1f]/g, "_");
  }

  function inferFieldType(val) {
    if (typeof val === "boolean") return "checkbox";
    if (typeof val === "number" && !Number.isNaN(val)) return "number";
    if (Array.isArray(val)) return "multiselect";
    if (typeof val === "string") {
      const v = val.trim();
      if (/^https?:\/\//i.test(v)) return "url";
      if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return "date";
      if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(v)) return "datetime";
    }
    return "text";
  }

  function normalizeFieldValue(type, val) {
    if (val === null || val === undefined) {
      return type === "multiselect" ? [] : null;
    }
    if (type === "checkbox") {
      if (typeof val === "boolean") return val;
      if (typeof val === "string") return ["1", "true", "yes", "on"].includes(val.trim().toLowerCase());
      return Boolean(val);
    }
    if (type === "number") {
      if (val === "") return null;
      if (typeof val === "number") return val;
      const n = Number(val);
      return Number.isNaN(n) ? val : n;
    }
    if (type === "multiselect") {
      if (Array.isArray(val)) return val.map((x) => String(x).trim()).filter(Boolean);
      if (typeof val === "string") return val.split(",").map((x) => x.trim()).filter(Boolean);
      return [String(val)];
    }
    return val;
  }

  function createDefaultStore() {
    const ts = nowIso();
    return {
      version: 2,
      stages: [
        { id: "in_progress", name: "現在進行中", kind: "active", color: "#3b82f6", icon: "⚡", position: 0, is_system: true, wip_limit: 1, created_at: ts },
        { id: "queued", name: "排隊中", kind: "queue", color: "#f59e0b", icon: "📥", position: 1, is_system: true, wip_limit: null, created_at: ts },
        { id: "todo", name: "待辦", kind: "backlog", color: "#6366f1", icon: "📋", position: 2, is_system: true, wip_limit: null, created_at: ts },
        { id: "waiting", name: "等待中", kind: "waiting", color: "#ec4899", icon: "⏳", position: 3, is_system: true, wip_limit: null, created_at: ts },
        { id: "done", name: "已完成", kind: "done", color: "#10b981", icon: "✅", position: 4, is_system: true, wip_limit: null, created_at: ts },
      ],
      fields: [
        { id: "field_tags", field_key: "tags", label: "標籤", field_type: "multiselect", options: ["開發", "設計", "會議", "文件", "維運", "緊急"], default_value: [], show_on_card: true, required: false, position: 0, created_at: ts },
        { id: "field_est_hours", field_key: "estimated_hours", label: "預估工時 (h)", field_type: "number", options: [], default_value: null, show_on_card: true, required: false, position: 1, created_at: ts },
        { id: "field_owner", field_key: "owner", label: "窗口 / 相關人", field_type: "text", options: [], default_value: "", show_on_card: false, required: false, position: 2, created_at: ts },
      ],
      tasks: [],
      time_sessions: [],
      stage_transitions: [],
      settings: { theme: "dark" },
    };
  }

  // IndexedDB helpers with instant file:// safeguard and localStorage fallback
  function openIdb(timeoutMs = 500) {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB || window.location.protocol === "file:") {
        return reject(new Error("Use localStorage on file://"));
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error("IndexedDB open timeout"));
        }
      }, timeoutMs);
      try {
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE);
          }
        };
        req.onsuccess = () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(req.result);
          }
        };
        req.onerror = () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(req.error || new Error("IndexedDB open error"));
          }
        };
      } catch (err) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      }
    });
  }

  async function loadSnapshot() {
    try {
      const db = await openIdb();
      const val = await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, "readonly");
        const getReq = tx.objectStore(IDB_STORE).get(IDB_KEY);
        getReq.onsuccess = () => resolve(getReq.result);
        getReq.onerror = () => reject(getReq.error);
      });
      db.close();
      if (val && typeof val === "object" && Array.isArray(val.stages)) {
        return val;
      }
    } catch (_) {
      // Fallback to localStorage
    }
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.stages)) return parsed;
      }
    } catch (_) {
      // ignore
    }
    return createDefaultStore();
  }

  async function saveSnapshot(store) {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(store));
    } catch (_) {
      // ignore quota/private mode errors
    }
    try {
      const db = await openIdb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, "readwrite");
        tx.objectStore(IDB_STORE).put(store, IDB_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    } catch (_) {
      // ignore if IDB unavailable
    }
  }

  class LocalTrackerEngine {
    constructor() {
      this.store = null;
      this.readyPromise = this._init();
      this.fileHandle = null;
      this.linkedFileName = null;
    }

    async _init() {
      this.store = await loadSnapshot();
      // Automatic zero-touch migration from v1 snapshots -> v2 (parent_task_id)
      this.store.version = 2;
      this.store.stages = this.store.stages || [];
      this.store.fields = this.store.fields || [];
      this.store.tasks = (this.store.tasks || []).map((t) => ({
        ...t,
        parent_task_id: t.parent_task_id ?? null,
      }));
      this.store.time_sessions = this.store.time_sessions || [];
      this.store.stage_transitions = this.store.stage_transitions || [];
      this.store.settings = this.store.settings || { theme: "dark" };
      if (this.store.stages.length === 0) {
        this.store = createDefaultStore();
        await saveSnapshot(this.store);
      }
    }

    async persist() {
      await saveSnapshot(this.store);
      if (this.fileHandle) {
        try {
          const writable = await this.fileHandle.createWritable();
          await writable.write(JSON.stringify(this.exportJsonObject(), null, 2));
          await writable.close();
        } catch (err) {
          console.warn("Local file auto-sync failed:", err);
        }
      }
    }

    async linkLocalFile() {
      if (!window.showSaveFilePicker) {
        throw new Error("目前瀏覽器或 file:// 安全限制不支援直接綁定磁碟檔，請改用「匯出 JSON 備份 / 匯入 JSON 還原」，資料仍會自動保存在瀏覽器內建 IndexedDB。");
      }
      const handle = await window.showSaveFilePicker({
        suggestedName: "work_process_tracker_data.json",
        types: [{ description: "JSON Data File", accept: { "application/json": [".json"] } }],
      });
      this.fileHandle = handle;
      this.linkedFileName = handle.name;
      await this.persist();
      return handle.name;
    }

    async importJsonText(jsonText) {
      await this.readyPromise;
      const data = JSON.parse(jsonText);
      if (!data || !Array.isArray(data.stages) || !Array.isArray(data.tasks)) {
        throw new Error("無效的備份 JSON 格式（缺少 stages 或 tasks）");
      }
      const importedFields = Array.isArray(data.custom_fields)
        ? data.custom_fields
        : Array.isArray(data.fields)
          ? data.fields
          : [];
      this.store = {
        version: 2,
        stages: data.stages,
        fields: importedFields,
        tasks: data.tasks.map((t) => ({
          id: t.id,
          title: t.title,
          description: t.description || "",
          stage_id: t.stage_id,
          parent_task_id: t.parent_task_id || null,
          priority: t.priority || "medium",
          position: Number(t.position || 0),
          planned_start_at: t.planned_start_at || null,
          planned_end_at: t.planned_end_at || null,
          actual_start_at: t.actual_start_at || null,
          actual_end_at: t.actual_end_at || null,
          total_active_seconds: Number(t.total_active_seconds || 0),
          custom_fields: t.custom_fields || {},
          created_at: t.created_at || nowIso(),
          updated_at: t.updated_at || nowIso(),
          archived: Boolean(t.archived),
        })),
        time_sessions: Array.isArray(data.time_sessions) ? data.time_sessions : [],
        stage_transitions: Array.isArray(data.stage_transitions) ? data.stage_transitions : [],
        settings: data.settings || this.store.settings || { theme: "dark" },
      };
      await this.persist();
      return { tasks: this.store.tasks.length, stages: this.store.stages.length, fields: this.store.fields.length };
    }

    _stageByKind(kind) {
      const s = this.store.stages.slice().sort((a, b) => a.position - b.position).find((x) => x.kind === kind);
      if (!s) throw new Error(`找不到系統階段: ${kind}`);
      return s;
    }

    _stageById(id) {
      const s = this.store.stages.find((x) => x.id === id);
      if (!s) throw new Error(`找不到階段: ${id}`);
      return s;
    }

    _openSessionFor(taskId) {
      return this.store.time_sessions.find((s) => s.task_id === taskId && !s.ended_at) || null;
    }

    _hydrateTask(raw, includeHistory = false) {
      const mergedCf = {};
      for (const f of this.store.fields) {
        if (raw.custom_fields && Object.prototype.hasOwnProperty.call(raw.custom_fields, f.field_key)) {
          mergedCf[f.field_key] = raw.custom_fields[f.field_key];
        } else {
          mergedCf[f.field_key] = f.default_value;
        }
      }
      if (raw.custom_fields) {
        for (const [k, v] of Object.entries(raw.custom_fields)) {
          if (!Object.prototype.hasOwnProperty.call(mergedCf, k)) mergedCf[k] = v;
        }
      }
      const openSess = this._openSessionFor(raw.id);
      const curElapsed = openSess ? elapsedSeconds(openSess.started_at, nowIso()) : 0;
      const out = {
        ...raw,
        parent_task_id: raw.parent_task_id ?? null,
        custom_fields: mergedCf,
        active_session: openSess ? { ...openSess } : null,
        effective_active_seconds: (raw.total_active_seconds || 0) + curElapsed,
      };
      if (includeHistory) {
        const taskTitleMap = Object.fromEntries(this.store.tasks.map((t) => [t.id, t.title]));
        const stageNameMap = Object.fromEntries(this.store.stages.map((s) => [s.id, s.name]));
        out.sessions = this.store.time_sessions
          .filter((s) => s.task_id === raw.id)
          .sort((a, b) => (b.started_at || "").localeCompare(a.started_at || ""))
          .map((s) => ({
            ...s,
            bumped_by_title: s.bumped_by_task_id ? taskTitleMap[s.bumped_by_task_id] || null : null,
          }));
        out.transitions = this.store.stage_transitions
          .filter((tr) => tr.task_id === raw.id)
          .sort((a, b) => (b.transitioned_at || "").localeCompare(a.transitioned_at || ""))
          .map((tr) => ({
            ...tr,
            from_stage_name: tr.from_stage_id ? stageNameMap[tr.from_stage_id] || null : null,
            to_stage_name: stageNameMap[tr.to_stage_id] || tr.to_stage_id,
          }));
        out.subtasks = this.store.tasks
          .filter((t) => t.parent_task_id === raw.id && !t.archived)
          .sort((a, b) => a.position - b.position)
          .map((st) => this._hydrateTask(st, false));
        const pTask = raw.parent_task_id ? this.store.tasks.find((t) => t.id === raw.parent_task_id) : null;
        out.parent_task = pTask ? { id: pTask.id, title: pTask.title, stage_id: pTask.stage_id } : null;
      }
      return out;
    }

    _autoRegisterCustomFields(incoming, autoRegister = true) {
      if (!incoming) return {};
      const byKey = Object.fromEntries(this.store.fields.map((f) => [f.field_key, f]));
      let nextPos = this.store.fields.reduce((m, f) => Math.max(m, f.position || 0), -1) + 1;
      const result = {};
      const ts = nowIso();

      for (const [rawKey, rawVal] of Object.entries(incoming)) {
        const key = sanitizeKey(rawKey);
        if (byKey[key]) {
          result[key] = normalizeFieldValue(byKey[key].field_type, rawVal);
        } else {
          const inferred = inferFieldType(rawVal);
          const val = normalizeFieldValue(inferred, rawVal);
          result[key] = val;
          if (autoRegister) {
            const newField = {
              id: uid("field"),
              field_key: key,
              label: key,
              field_type: inferred,
              options: inferred === "multiselect" && Array.isArray(val) ? [...val] : [],
              default_value: null,
              show_on_card: true,
              required: false,
              position: nextPos++,
              created_at: ts,
            };
            this.store.fields.push(newField);
            byKey[key] = newField;
          }
        }
      }
      return result;
    }

    _closeOpenSessions(task, endTs, endReason, bumpedByTaskId = null) {
      let added = 0;
      for (const s of this.store.time_sessions) {
        if (s.task_id === task.id && !s.ended_at) {
          const dur = elapsedSeconds(s.started_at, endTs);
          s.ended_at = endTs;
          s.duration_seconds = dur;
          s.end_reason = endReason;
          s.bumped_by_task_id = bumpedByTaskId;
          added += dur;
        }
      }
      if (added > 0) {
        task.total_active_seconds = (task.total_active_seconds || 0) + added;
        task.updated_at = endTs;
      }
      return added;
    }

    _bumpExistingActiveTasks(incomingTaskId, ts) {
      const activeStage = this._stageByKind("active");
      const queueStage = this._stageByKind("queue");
      const activeTasks = this.store.tasks.filter(
        (t) => t.stage_id === activeStage.id && !t.parent_task_id && t.id !== incomingTaskId && !t.archived
      );
      if (activeTasks.length === 0) return null;

      const qTasks = this.store.tasks.filter((t) => t.stage_id === queueStage.id && !t.parent_task_id && !t.archived);
      let nextPos = qTasks.reduce((m, t) => Math.min(m, t.position), 100) - 10;
      let firstBumped = null;

      for (const at of activeTasks) {
        if (!firstBumped) firstBumped = at;
        this._closeOpenSessions(at, ts, "bumped_by_new_task", incomingTaskId);
        at.stage_id = queueStage.id;
        at.position = nextPos;
        at.updated_at = ts;
        nextPos -= 10;
        this.store.stage_transitions.push({
          id: uid("tr"),
          task_id: at.id,
          from_stage_id: activeStage.id,
          to_stage_id: queueStage.id,
          transitioned_at: ts,
          reason: "auto_bump",
          meta: { bumped_by_task_id: incomingTaskId },
        });
      }
      return firstBumped;
    }

    listStages() {
      return this.store.stages.slice().sort((a, b) => a.position - b.position);
    }

    listFields() {
      return this.store.fields.slice().sort((a, b) => a.position - b.position);
    }

    listTasks() {
      return this.store.tasks
        .filter((t) => !t.archived)
        .sort((a, b) => a.position - b.position)
        .map((t) => this._hydrateTask(t, false));
    }

    getSummary() {
      const prefix = todayPrefix();
      const tsNow = nowIso();
      const stageCounts = {};
      let totalSubtasks = 0;
      for (const t of this.store.tasks) {
        if (!t.archived) {
          if (t.parent_task_id) {
            totalSubtasks += 1;
          } else {
            stageCounts[t.stage_id] = (stageCounts[t.stage_id] || 0) + 1;
          }
        }
      }
      const taskMap = Object.fromEntries(this.store.tasks.map((t) => [t.id, t]));
      let todaySecs = 0;
      const todaySessions = this.store.time_sessions
        .filter((s) => (s.started_at || "").startsWith(prefix) || !s.ended_at)
        .sort((a, b) => (b.started_at || "").localeCompare(a.started_at || ""))
        .map((s) => {
          const dur = s.ended_at ? (s.duration_seconds || 0) : elapsedSeconds(s.started_at, tsNow);
          todaySecs += dur;
          const tk = taskMap[s.task_id];
          return {
            ...s,
            task_title: tk ? tk.title : "(已刪除任務)",
            duration_seconds: dur,
          };
        });

      const storageEngine = window.location.protocol === "file:" ? "瀏覽器本機儲存 (localStorage)" : "瀏覽器內建 IndexedDB";
      const dbLabel = this.linkedFileName
        ? `${storageEngine} + 本機檔自動同步 (${this.linkedFileName})`
        : `${storageEngine}（單檔純離線免安裝版）`;

      return {
        date: prefix,
        today_active_seconds: todaySecs,
        stage_counts: stageCounts,
        total_tasks: Object.values(stageCounts).reduce((a, b) => a + b, 0),
        total_subtasks: totalSubtasks,
        today_sessions: todaySessions,
        theme: this.store.settings?.theme || "dark",
        db_path: dbLabel,
        stages_count: this.store.stages.length,
        schema_version: 2,
      };
    }

    exportCsvText() {
      const stageMap = Object.fromEntries(this.store.stages.map((s) => [s.id, s.name]));
      const fields = this.listFields();
      const tasks = this.store.tasks.map((t) => this._hydrateTask(t, false));
      const taskTitleMap = Object.fromEntries(tasks.map((t) => [t.id, t.title]));
      const knownKeys = fields.map((f) => f.field_key);
      const extraKeys = [];
      for (const t of tasks) {
        for (const k of Object.keys(t.custom_fields || {})) {
          if (!knownKeys.includes(k) && !extraKeys.includes(k)) extraKeys.push(k);
        }
      }
      const labelMap = Object.fromEntries(fields.map((f) => [f.field_key, f.label]));
      const allCfKeys = [...knownKeys, ...extraKeys];

      const esc = (v) => {
        const s = String(v ?? "");
        if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
        return s;
      };

      const headers = [
        "任務ID", "類型", "母任務ID", "母任務標題", "標題", "階段", "優先級", "描述",
        "預定開始", "預定結束", "實際開始", "實際完成",
        "累計耗時(秒)", "累計耗時(格式化)", "建立時間", "更新時間",
        ...allCfKeys.map((k) => labelMap[k] || k),
      ];
      const rows = [headers.map(esc).join(",")];

      for (const t of tasks) {
        const secs = t.effective_active_seconds || 0;
        const h = Math.floor(secs / 3600);
        const m = Math.floor((secs % 3600) / 60);
        const s = secs % 60;
        const fmt = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
        const pid = t.parent_task_id || "";
        const cols = [
          t.id, pid ? "子任務" : "母任務", pid, pid ? (taskTitleMap[pid] || "") : "",
          t.title, stageMap[t.stage_id] || t.stage_id, t.priority, t.description,
          t.planned_start_at || "", t.planned_end_at || "", t.actual_start_at || "", t.actual_end_at || "",
          secs, fmt, t.created_at, t.updated_at,
        ];
        for (const k of allCfKeys) {
          const val = t.custom_fields?.[k];
          if (Array.isArray(val)) cols.push(val.join(", "));
          else if (typeof val === "boolean") cols.push(val ? "是" : "否");
          else if (val === null || val === undefined) cols.push("");
          else cols.push(String(val));
        }
        rows.push(cols.map(esc).join(","));
      }
      return "\ufeff" + rows.join("\r\n");
    }

    exportJsonObject() {
      return {
        exported_at: nowIso(),
        stages: this.listStages(),
        custom_fields: this.listFields(),
        tasks: this.store.tasks.map((t) => this._hydrateTask(t, false)),
        time_sessions: this.store.time_sessions,
        stage_transitions: this.store.stage_transitions,
        settings: this.store.settings,
      };
    }

    _recomputeTaskTimeStats(task, ts) {
      let total = 0;
      let firstStart = null;
      for (const s of this.store.time_sessions) {
        if (s.task_id !== task.id) continue;
        if (s.ended_at) total += Number(s.duration_seconds || 0);
        if (!firstStart || (s.started_at && s.started_at < firstStart)) {
          firstStart = s.started_at;
        }
      }
      task.total_active_seconds = total;
      if (firstStart) task.actual_start_at = firstStart;
      task.updated_at = ts;
    }

    _ensureTaskEditableTimeline(taskId) {
      const task = this.store.tasks.find((t) => t.id === taskId);
      if (!task) throw new Error(`找不到任務: ${taskId}`);
      const st = this._stageById(task.stage_id);
      if (st.kind === "active" && !task.parent_task_id) {
        throw new Error("此任務目前正在「現在進行中」工作，請先將卡片拿下（移至其他階段）後再編輯或新增時間段");
      }
      return task;
    }

    _applyConflictOverrides(newStartIso, newEndIso, excludeSessionId, editingTaskId, ts) {
      const newStartMs = new Date(newStartIso).getTime();
      const newEndMs = new Date(newEndIso).getTime();
      const taskMap = Object.fromEntries(this.store.tasks.map((t) => [t.id, t]));
      const stageMap = Object.fromEntries(this.store.stages.map((s) => [s.id, s]));

      const overridden = [];
      const affectedTaskIds = new Set();
      const toRemove = new Set();
      const toAdd = [];

      for (const old of this.store.time_sessions) {
        if (!old.ended_at || old.id === excludeSessionId) continue;
        const t = taskMap[old.task_id];
        if (!t || t.archived) continue;
        const st = stageMap[t.stage_id];
        if (st && st.kind === "done" && old.task_id !== editingTaskId) continue;

        const oldStartMs = new Date(old.started_at).getTime();
        const oldEndMs = new Date(old.ended_at).getTime();
        if (!(oldStartMs < newEndMs && oldEndMs > newStartMs)) continue;

        affectedTaskIds.add(old.task_id);
        const origStart = old.started_at;
        const origEnd = old.ended_at;
        let action;

        if (newStartMs <= oldStartMs && newEndMs >= oldEndMs) {
          toRemove.add(old.id);
          action = "deleted";
        } else if (oldStartMs < newStartMs && oldEndMs > newEndMs) {
          old.ended_at = newStartIso;
          old.duration_seconds = elapsedSeconds(old.started_at, newStartIso);
          toAdd.push({
            id: uid("sess"),
            task_id: old.task_id,
            started_at: newEndIso,
            ended_at: origEnd,
            duration_seconds: elapsedSeconds(newEndIso, origEnd),
            end_reason: old.end_reason || "conflict_split",
            bumped_by_task_id: old.bumped_by_task_id || null,
            note: old.note || "",
          });
          action = "split";
        } else if (oldStartMs < newStartMs) {
          old.ended_at = newStartIso;
          old.duration_seconds = elapsedSeconds(old.started_at, newStartIso);
          action = "trimmed_end";
        } else {
          old.started_at = newEndIso;
          old.duration_seconds = elapsedSeconds(newEndIso, old.ended_at);
          action = "trimmed_start";
        }

        overridden.push({
          session_id: old.id,
          task_id: old.task_id,
          task_title: t.title,
          old_started_at: origStart,
          old_ended_at: origEnd,
          action,
        });
      }

      if (toRemove.size > 0) {
        this.store.time_sessions = this.store.time_sessions.filter((s) => !toRemove.has(s.id));
      }
      if (toAdd.length > 0) {
        this.store.time_sessions.push(...toAdd);
      }
      for (const tid of affectedTaskIds) {
        const tk = taskMap[tid];
        if (tk) this._recomputeTaskTimeStats(tk, ts);
      }
      return overridden;
    }

    async handleRequest(path, options = {}) {
      await this.readyPromise;
      const method = (options.method || "GET").toUpperCase();
      const body = typeof options.body === "string"
        ? (options.body ? JSON.parse(options.body) : {})
        : (options.body || {});
      const [cleanPath, queryStr = ""] = path.split("?");
      const queryParams = new URLSearchParams(queryStr);
      const parts = cleanPath.replace(/^\/+|\/+$/g, "").split("/");

      if (cleanPath === "/api/heartbeat" || cleanPath === "/api/shutdown") {
        return { ok: true };
      }

      if (cleanPath === "/api/bootstrap" && method === "GET") {
        return {
          stages: this.listStages(),
          fields: this.listFields(),
          tasks: this.listTasks(),
          summary: this.getSummary(),
        };
      }

      if (cleanPath === "/api/summary" && method === "GET") {
        return this.getSummary();
      }

      if (cleanPath === "/api/settings" && method === "POST") {
        this.store.settings = this.store.settings || {};
        this.store.settings[body.key] = body.value;
        await this.persist();
        return { key: body.key, value: body.value };
      }

      // Stages
      if (cleanPath === "/api/stages" && method === "POST") {
        const name = String(body.name || "").trim();
        if (!name) throw new Error("階段名稱不可為空");
        const doneStage = this.store.stages.find((s) => s.kind === "done");
        let pos;
        if (doneStage) {
          pos = doneStage.position;
          for (const st of this.store.stages) {
            if (st.position >= pos) st.position += 1;
          }
        } else {
          pos = this.store.stages.reduce((m, s) => Math.max(m, s.position), -1) + 1;
        }
        const stage = {
          id: uid("stage"),
          name,
          kind: body.kind || "custom",
          color: body.color || "#8b5cf6",
          icon: body.icon || "📌",
          position: pos,
          is_system: false,
          wip_limit: body.wip_limit ?? null,
          created_at: nowIso(),
        };
        this.store.stages.push(stage);
        await this.persist();
        return { stage };
      }

      if (parts.length === 3 && parts[1] === "stages") {
        const sid = decodeURIComponent(parts[2]);
        const st = this._stageById(sid);
        if (method === "PATCH" || method === "PUT") {
          const name = String(body.name ?? st.name).trim();
          if (!name) throw new Error("階段名稱不可為空");
          st.name = name;
          st.color = body.color ?? st.color;
          st.icon = body.icon ?? st.icon;
          await this.persist();
          return { stage: st };
        }
        if (method === "DELETE") {
          if (st.is_system) throw new Error("系統核心階段無法刪除（仍可修改名稱與色標）");
          const fallback = this._stageByKind("backlog");
          let moved = 0;
          const ts = nowIso();
          for (const t of this.store.tasks) {
            if (t.stage_id === sid) {
              t.stage_id = fallback.id;
              t.updated_at = ts;
              moved += 1;
            }
          }
          this.store.stages = this.store.stages.filter((s) => s.id !== sid);
          await this.persist();
          return { deleted_stage_id: sid, moved_tasks: moved, fallback_stage_id: fallback.id };
        }
      }

      // Dynamic Custom Fields
      if (cleanPath === "/api/fields" && method === "POST") {
        const label = String(body.label || "").trim();
        if (!label) throw new Error("欄位名稱不可為空");
        const ftype = body.field_type || "text";
        if (!VALID_FIELD_TYPES.has(ftype)) throw new Error(`不支援的欄位型別: ${ftype}`);
        let key = body.field_key ? sanitizeKey(body.field_key) : sanitizeKey(label.toLowerCase().replace(/[^a-zA-Z0-9_\u4e00-\u9fff]+/g, "_").replace(/^_+|_+$/g, "") || uid("f"));
        if (this.store.fields.some((f) => f.field_key === key)) {
          throw new Error(`欄位鍵名已存在: ${key}`);
        }
        const maxPos = this.store.fields.reduce((m, f) => Math.max(m, f.position || 0), -1);
        const field = {
          id: uid("field"),
          field_key: key,
          label,
          field_type: ftype,
          options: Array.isArray(body.options) ? body.options.map((x) => String(x).trim()).filter(Boolean) : [],
          default_value: normalizeFieldValue(ftype, body.default_value ?? null),
          show_on_card: body.show_on_card !== false,
          required: Boolean(body.required),
          position: maxPos + 1,
          created_at: nowIso(),
        };
        this.store.fields.push(field);
        await this.persist();
        return { field };
      }

      if (parts.length === 3 && parts[1] === "fields") {
        const fid = decodeURIComponent(parts[2]);
        const f = this.store.fields.find((x) => x.id === fid);
        if (!f) throw new Error(`找不到欄位: ${fid}`);
        if (method === "PATCH" || method === "PUT") {
          if (body.label !== undefined) {
            const lbl = String(body.label).trim();
            if (!lbl) throw new Error("欄位名稱不可為空");
            f.label = lbl;
          }
          if (body.field_type !== undefined) f.field_type = body.field_type;
          if (Array.isArray(body.options)) f.options = body.options.map((x) => String(x).trim()).filter(Boolean);
          if (body.show_on_card !== undefined) f.show_on_card = Boolean(body.show_on_card);
          if (body.required !== undefined) f.required = Boolean(body.required);
          await this.persist();
          return { field: f };
        }
        if (method === "DELETE") {
          this.store.fields = this.store.fields.filter((x) => x.id !== fid);
          await this.persist();
          return { deleted_field_id: fid, field_key: f.field_key };
        }
      }

      // Tasks
      if (cleanPath === "/api/tasks" && method === "POST") {
        const title = String(body.title || "").trim();
        if (!title) throw new Error("任務標題不可為空");
        const priority = body.priority || "medium";
        if (!VALID_PRIORITIES.has(priority)) throw new Error(`無效優先級: ${priority}`);
        const targetStage = body.stage_id ? this._stageById(body.stage_id) : this._stageByKind("backlog");

        let resolvedParentId = null;
        if (body.parent_task_id) {
          const p = this.store.tasks.find((t) => t.id === body.parent_task_id);
          if (!p) throw new Error(`找不到母任務: ${body.parent_task_id}`);
          resolvedParentId = p.parent_task_id || p.id;
        }
        const isSubtask = Boolean(resolvedParentId);

        const incomingCf = { ...(body.custom_fields || {}) };
        for (const [k, v] of Object.entries(body)) {
          if (!CORE_TASK_KEYS.has(k)) incomingCf[k] = v;
        }
        const normCf = this._autoRegisterCustomFields(incomingCf, body.auto_register_fields !== false);

        const ts = nowIso();
        const taskId = uid("task");
        let bumped = null;
        if (targetStage.kind === "active" && !isSubtask) {
          bumped = this._bumpExistingActiveTasks(taskId, ts);
        }
        const peerTasks = isSubtask
          ? this.store.tasks.filter((t) => t.parent_task_id === resolvedParentId && !t.archived)
          : this.store.tasks.filter((t) => t.stage_id === targetStage.id && !t.parent_task_id && !t.archived);
        const maxPos = peerTasks.reduce((m, t) => Math.max(m, t.position || 0), 0);

        const task = {
          id: taskId,
          title,
          description: String(body.description || ""),
          stage_id: targetStage.id,
          parent_task_id: resolvedParentId,
          priority,
          position: body.position !== undefined ? Number(body.position) : maxPos + 100,
          planned_start_at: body.planned_start_at || null,
          planned_end_at: body.planned_end_at || null,
          actual_start_at: targetStage.kind === "active" ? ts : null,
          actual_end_at: targetStage.kind === "done" ? ts : null,
          total_active_seconds: 0,
          custom_fields: normCf,
          created_at: ts,
          updated_at: ts,
          archived: false,
        };
        this.store.tasks.push(task);
        this.store.stage_transitions.push({
          id: uid("tr"),
          task_id: taskId,
          from_stage_id: null,
          to_stage_id: targetStage.id,
          transitioned_at: ts,
          reason: "created",
          meta: {},
        });
        if (targetStage.kind === "active" && !isSubtask) {
          this.store.time_sessions.push({
            id: uid("sess"),
            task_id: taskId,
            started_at: ts,
            ended_at: null,
            duration_seconds: null,
            end_reason: null,
            bumped_by_task_id: null,
            note: "",
          });
        }
        await this.persist();
        const hydrated = this._hydrateTask(task, true);
        if (bumped) hydrated.bumped_task_id = bumped.id;
        return { task: hydrated, fields: this.listFields() };
      }

      if (parts.length === 3 && parts[1] === "tasks") {
        const tid = decodeURIComponent(parts[2]);
        const task = this.store.tasks.find((t) => t.id === tid);
        if (!task) throw new Error(`找不到任務: ${tid}`);

        if (method === "GET") {
          return { task: this._hydrateTask(task, true) };
        }
        if (method === "PATCH" || method === "PUT") {
          if (body.title !== undefined) {
            const nt = String(body.title).trim();
            if (!nt) throw new Error("任務標題不可為空");
            task.title = nt;
          }
          if (body.description !== undefined) task.description = String(body.description);
          if (body.priority !== undefined) task.priority = body.priority;
          if (Object.prototype.hasOwnProperty.call(body, "parent_task_id")) {
            const reqP = body.parent_task_id || null;
            if (reqP === tid) throw new Error("任務不可設為自己的母任務");
            if (reqP) {
              const p = this.store.tasks.find((t) => t.id === reqP);
              if (!p) throw new Error(`找不到母任務: ${reqP}`);
              task.parent_task_id = p.parent_task_id || p.id;
            } else {
              task.parent_task_id = null;
            }
          }
          if (Object.prototype.hasOwnProperty.call(body, "planned_start_at")) task.planned_start_at = body.planned_start_at || null;
          if (Object.prototype.hasOwnProperty.call(body, "planned_end_at")) task.planned_end_at = body.planned_end_at || null;

          const incomingCf = { ...(body.custom_fields || {}) };
          for (const [k, v] of Object.entries(body)) {
            if (!CORE_TASK_KEYS.has(k)) incomingCf[k] = v;
          }
          if (Object.keys(incomingCf).length > 0) {
            const norm = this._autoRegisterCustomFields(incomingCf, body.auto_register_fields !== false);
            task.custom_fields = { ...(task.custom_fields || {}), ...norm };
          }
          task.updated_at = nowIso();
          await this.persist();
          return { task: this._hydrateTask(task, true), fields: this.listFields() };
        }
        if (method === "DELETE") {
          const toDelete = new Set([tid]);
          for (const t of this.store.tasks) {
            if (t.parent_task_id === tid) toDelete.add(t.id);
          }
          this.store.tasks = this.store.tasks.filter((t) => !toDelete.has(t.id));
          this.store.time_sessions = this.store.time_sessions.filter((s) => !toDelete.has(s.task_id));
          this.store.stage_transitions = this.store.stage_transitions.filter((tr) => !toDelete.has(tr.task_id));
          await this.persist();
          return { deleted_task_id: tid, title: task.title, deleted_subtasks: toDelete.size - 1 };
        }
      }

      // Move task (Atomic Auto-Timer + Auto-Bump for top-level; independent flexible status for sub-tasks!)
      if (parts.length === 4 && parts[1] === "tasks" && parts[3] === "move" && method === "POST") {
        const tid = decodeURIComponent(parts[2]);
        const task = this.store.tasks.find((t) => t.id === tid);
        if (!task) throw new Error(`找不到任務: ${tid}`);
        const targetStage = this._stageById(body.stage_id);
        const fromStage = this.store.stages.find((s) => s.id === task.stage_id);
        const ts = nowIso();
        let bumped = null;
        const isSubtask = Boolean(task.parent_task_id);

        if (task.stage_id === targetStage.id) {
          if (body.position !== null && body.position !== undefined) {
            task.position = Number(body.position);
            task.updated_at = ts;
          }
          if (targetStage.kind === "active" && !isSubtask && !this._openSessionFor(task.id)) {
            this.store.time_sessions.push({
              id: uid("sess"),
              task_id: task.id,
              started_at: ts,
              ended_at: null,
              duration_seconds: null,
              end_reason: null,
              bumped_by_task_id: null,
              note: "",
            });
          }
        } else if (isSubtask) {
          if (targetStage.kind === "active") {
            if (!task.actual_start_at) task.actual_start_at = ts;
            task.actual_end_at = null;
          } else if (targetStage.kind === "done") {
            task.actual_end_at = ts;
          } else if (fromStage && fromStage.kind === "done") {
            task.actual_end_at = null;
          }
          task.stage_id = targetStage.id;
          if (body.position !== null && body.position !== undefined) {
            task.position = Number(body.position);
          }
          task.updated_at = ts;
          this.store.stage_transitions.push({
            id: uid("tr"),
            task_id: task.id,
            from_stage_id: fromStage ? fromStage.id : null,
            to_stage_id: targetStage.id,
            transitioned_at: ts,
            reason: body.reason || "manual_drag",
            meta: {},
          });
        } else {
          if (fromStage && fromStage.kind === "active") {
            const reason = targetStage.kind === "done" ? "completed" : "moved_stage";
            this._closeOpenSessions(task, ts, reason);
          }

          if (targetStage.kind === "active") {
            bumped = this._bumpExistingActiveTasks(task.id, ts);
            task.stage_id = targetStage.id;
            task.position = 0;
            if (!task.actual_start_at) task.actual_start_at = ts;
            task.actual_end_at = null;
            task.updated_at = ts;
            this.store.time_sessions.push({
              id: uid("sess"),
              task_id: task.id,
              started_at: ts,
              ended_at: null,
              duration_seconds: null,
              end_reason: null,
              bumped_by_task_id: null,
              note: "",
            });
          } else {
            let pos = body.position;
            if (pos === null || pos === undefined) {
              const stageTasks = this.store.tasks.filter((t) => t.stage_id === targetStage.id && !t.parent_task_id && !t.archived);
              pos = stageTasks.reduce((m, t) => Math.max(m, t.position || 0), 0) + 100;
            }
            if (targetStage.kind === "done") task.actual_end_at = ts;
            else if (fromStage && fromStage.kind === "done") task.actual_end_at = null;
            task.stage_id = targetStage.id;
            task.position = Number(pos);
            task.updated_at = ts;
          }

          this.store.stage_transitions.push({
            id: uid("tr"),
            task_id: task.id,
            from_stage_id: fromStage ? fromStage.id : null,
            to_stage_id: targetStage.id,
            transitioned_at: ts,
            reason: body.reason || "manual_drag",
            meta: {},
          });
        }

        await this.persist();
        return {
          task: this._hydrateTask(task, true),
          bumped_task: bumped ? this._hydrateTask(bumped, true) : null,
        };
      }

      // Toggle active timer
      if (parts.length === 4 && parts[1] === "tasks" && parts[3] === "toggle-timer" && method === "POST") {
        const tid = decodeURIComponent(parts[2]);
        const task = this.store.tasks.find((t) => t.id === tid);
        if (!task) throw new Error(`找不到任務: ${tid}`);
        const ts = nowIso();
        let action;
        if (this._openSessionFor(task.id)) {
          this._closeOpenSessions(task, ts, "paused");
          action = "paused";
        } else {
          this.store.time_sessions.push({
            id: uid("sess"),
            task_id: task.id,
            started_at: ts,
            ended_at: null,
            duration_seconds: null,
            end_reason: null,
            bumped_by_task_id: null,
            note: "",
          });
          if (!task.actual_start_at) task.actual_start_at = ts;
          task.updated_at = ts;
          action = "resumed";
        }
        await this.persist();
        return { action, task: this._hydrateTask(task, true) };
      }

      // Create manual time session on non-active task (with conflict override)
      if (parts.length === 4 && parts[1] === "tasks" && parts[3] === "sessions" && method === "POST") {
        const tid = decodeURIComponent(parts[2]);
        const task = this._ensureTaskEditableTimeline(tid);
        if (!body.started_at || !body.ended_at) throw new Error("started_at 與 ended_at 皆為必填");
        const sMs = new Date(body.started_at).getTime();
        const eMs = new Date(body.ended_at).getTime();
        if (Number.isNaN(sMs) || Number.isNaN(eMs) || eMs <= sMs) throw new Error("結束時間必須晚於開始時間");
        const ts = nowIso();
        const sess = {
          id: uid("sess"),
          task_id: tid,
          started_at: body.started_at,
          ended_at: body.ended_at,
          duration_seconds: elapsedSeconds(body.started_at, body.ended_at),
          end_reason: "manual_entry",
          bumped_by_task_id: null,
          note: String(body.note || ""),
        };
        this.store.time_sessions.push(sess);
        const overridden = body.override_conflicts !== false
          ? this._applyConflictOverrides(sess.started_at, sess.ended_at, sess.id, tid, ts)
          : [];
        this._recomputeTaskTimeStats(task, ts);
        await this.persist();
        return { session: sess, task: this._hydrateTask(task, true), overridden_sessions: overridden };
      }

      // Session update (note AND/OR start/end with conflict override) & delete
      if (parts.length === 3 && parts[1] === "sessions") {
        const sid = decodeURIComponent(parts[2]);
        const sess = this.store.time_sessions.find((s) => s.id === sid);
        if (!sess) throw new Error(`找不到時段紀錄: ${sid}`);

        if (method === "PATCH" || method === "PUT") {
          const hasTime = Object.prototype.hasOwnProperty.call(body, "started_at") || Object.prototype.hasOwnProperty.call(body, "ended_at");
          if (!hasTime) {
            sess.note = String(body.note || "");
            await this.persist();
            return { session: sess, overridden_sessions: [] };
          }
          if (!sess.ended_at) throw new Error("進行中的即時時段無法直接改寫時間，請先暫停或移出進行中");
          const task = this._ensureTaskEditableTimeline(sess.task_id);
          const nextStart = body.started_at || sess.started_at;
          const nextEnd = body.ended_at || sess.ended_at;
          if (new Date(nextEnd).getTime() <= new Date(nextStart).getTime()) {
            throw new Error("結束時間必須晚於開始時間");
          }
          sess.started_at = nextStart;
          sess.ended_at = nextEnd;
          sess.duration_seconds = elapsedSeconds(nextStart, nextEnd);
          if (Object.prototype.hasOwnProperty.call(body, "note")) sess.note = String(body.note || "");
          const ts = nowIso();
          const overridden = body.override_conflicts !== false
            ? this._applyConflictOverrides(nextStart, nextEnd, sid, sess.task_id, ts)
            : [];
          this._recomputeTaskTimeStats(task, ts);
          await this.persist();
          return { session: sess, task: this._hydrateTask(task, true), overridden_sessions: overridden };
        }

        if (method === "DELETE") {
          if (!sess.ended_at) throw new Error("進行中的即時時段無法刪除");
          const task = this._ensureTaskEditableTimeline(sess.task_id);
          this.store.time_sessions = this.store.time_sessions.filter((s) => s.id !== sid);
          this._recomputeTaskTimeStats(task, nowIso());
          await this.persist();
          return { deleted_session_id: sid, task: this._hydrateTask(task, true) };
        }
      }

      // Timeline comparison query
      if (cleanPath === "/api/timeline" && method === "GET") {
        const dateStr = queryParams.get("date") || todayPrefix();
        const focusTaskId = queryParams.get("task_id") || "";
        const dayStartMs = new Date(`${dateStr}T00:00:00`).getTime();
        const dayEndMs = new Date(`${dateStr}T23:59:59`).getTime();
        const tsNow = nowIso();
        const nowMs = Date.now();
        const taskMap = Object.fromEntries(this.store.tasks.map((t) => [t.id, t]));
        const stageMap = Object.fromEntries(this.store.stages.map((s) => [s.id, s]));

        const sessions = [];
        for (const s of this.store.time_sessions) {
          const t = taskMap[s.task_id];
          if (!t || t.archived) continue;
          const st = stageMap[t.stage_id] || { name: "", color: "#6366f1", kind: "custom" };
          if (st.kind === "done" && s.task_id !== focusTaskId) continue;
          const sMs = new Date(s.started_at).getTime();
          const eMs = s.ended_at ? new Date(s.ended_at).getTime() : nowMs;
          if (sMs <= dayEndMs && eMs >= dayStartMs) {
            sessions.push({
              ...s,
              task_title: t.title,
              task_stage_id: t.stage_id,
              task_parent_id: t.parent_task_id || null,
              stage_name: st.name,
              stage_color: st.color,
              stage_kind: st.kind,
              effective_ended_at: s.ended_at || tsNow,
              is_running: !s.ended_at,
            });
          }
        }
        sessions.sort((a, b) => (a.started_at || "").localeCompare(b.started_at || ""));
        return { date: dateStr, sessions };
      }

      throw new Error(`未知操作: ${method} ${path}`);
    }
  }

  function downloadBlob(content, filename, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const engine = new LocalTrackerEngine();
  window.__WPT_STANDALONE__ = {
    engine,
    api: (path, options) => engine.handleRequest(path, options),
    downloadCsv: async () => {
      await engine.readyPromise;
      downloadBlob(engine.exportCsvText(), "work_process_tracker_export.csv", "text/csv;charset=utf-8");
    },
    downloadJson: async () => {
      await engine.readyPromise;
      downloadBlob(
        JSON.stringify(engine.exportJsonObject(), null, 2),
        "work_process_tracker_backup.json",
        "application/json;charset=utf-8"
      );
    },
    linkLocalFile: () => engine.linkLocalFile(),
    importJsonText: (txt) => engine.importJsonText(txt),
  };
})();
