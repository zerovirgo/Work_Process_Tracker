/* Work Process Tracker — 3-Pane Interactive Frontend */

const STATE = {
  stages: [],
  fields: [],
  tasks: [],
  summary: null,
  selectedTaskId: null,
  selectedTaskDetail: null,
  inspectorTab: "sessions",
  filters: {
    search: "",
    priority: null,
    stageFocus: null,
  },
  draggingTaskId: null,
  theme: "dark",
  collapsedSubtasks: new Set(),
};

const PRIORITY_META = {
  urgent: { label: "緊急", icon: "🔴" },
  high: { label: "高", icon: "🟠" },
  medium: { label: "中", icon: "🔵" },
  low: { label: "低", icon: "⚪" },
};

const FIELD_TYPE_LABELS = {
  text: "文字",
  number: "數字",
  date: "日期",
  datetime: "日期時間",
  select: "單選",
  multiselect: "多選",
  checkbox: "勾選",
  url: "網址",
};

const END_REASON_LABELS = {
  bumped_by_new_task: "被新任務移至排隊",
  moved_stage: "移動階段",
  completed: "任務完成",
  paused: "手動暫停",
  manual_stop: "手動停止",
  manual_entry: "手動新增時段",
  conflict_split: "衝突自動分割",
};

const COLOR_PRESETS = [
  "#3b82f6", "#6366f1", "#8b5cf6", "#ec4899",
  "#ef4444", "#f97316", "#f59e0b", "#10b981",
  "#14b8a6", "#06b6d4", "#64748b",
];

// ---------------------------------------------------------------------------
// API Helpers
// ---------------------------------------------------------------------------

async function api(path, options = {}) {
  const opts = {
    headers: { "Content-Type": "application/json" },
    ...options,
  };
  if (opts.body && typeof opts.body !== "string") {
    opts.body = JSON.stringify(opts.body);
  }
  const resp = await fetch(path, opts);
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.error || `HTTP ${resp.status}`);
  }
  return data;
}

// ---------------------------------------------------------------------------
// Formatting Utilities
// ---------------------------------------------------------------------------

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatDuration(totalSeconds) {
  const secs = Math.max(0, Math.floor(totalSeconds || 0));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function formatDurationCompact(totalSeconds) {
  const secs = Math.max(0, Math.floor(totalSeconds || 0));
  if (secs < 60) return `${secs}s`;
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${secs % 60}s`;
}

function formatDateTime(isoStr) {
  if (!isoStr) return "—";
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return isoStr;
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatShortDateTime(isoStr) {
  if (!isoStr) return "";
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return isoStr;
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function toDatetimeLocalValue(isoStr) {
  if (!isoStr) return "";
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fromDatetimeLocalValue(val) {
  if (!val) return null;
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return val;
  const pad = (n) => String(n).padStart(2, "0");
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const absMin = Math.abs(offsetMin);
  const offH = pad(Math.floor(absMin / 60));
  const offM = pad(absMin % 60);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:00${sign}${offH}:${offM}`;
}

function getLiveSessionSeconds(session) {
  if (!session || !session.started_at) return 0;
  if (session.ended_at) return session.duration_seconds || 0;
  const startMs = new Date(session.started_at).getTime();
  return Math.max(0, Math.floor((Date.now() - startMs) / 1000));
}

function getLiveTaskTotalSeconds(task) {
  const base = task.total_active_seconds || 0;
  if (task.active_session && !task.active_session.ended_at) {
    return base + getLiveSessionSeconds(task.active_session);
  }
  return base;
}

function getStageById(id) {
  return STATE.stages.find((s) => s.id === id);
}

function getActiveStage() {
  return STATE.stages.find((s) => s.kind === "active");
}

function getStageByKind(kind) {
  return STATE.stages.find((s) => s.kind === kind);
}

function getTopLevelTasks() {
  return STATE.tasks.filter((t) => !t.parent_task_id);
}

function getSubtasksFor(parentId) {
  return STATE.tasks
    .filter((t) => t.parent_task_id === parentId)
    .sort((a, b) => a.position - b.position);
}

function getActiveTask() {
  const activeStage = getActiveStage();
  if (!activeStage) return null;
  return STATE.tasks.find((t) => !t.parent_task_id && t.stage_id === activeStage.id) || null;
}

// ---------------------------------------------------------------------------
// Toast Notifications
// ---------------------------------------------------------------------------

function showToast(message, type = "info", durationMs = 3600) {
  const container = document.getElementById("toast-container");
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transform = "translateY(8px)";
    el.style.transition = "opacity 0.2s, transform 0.2s";
    setTimeout(() => el.remove(), 220);
  }, durationMs);
}

// ---------------------------------------------------------------------------
// Data Loading & Sync
// ---------------------------------------------------------------------------

async function loadBootstrap(preserveSelection = true) {
  const data = await api("/api/bootstrap");
  STATE.stages = data.stages;
  STATE.fields = data.fields;
  STATE.tasks = data.tasks;
  STATE.summary = data.summary;

  if (data.summary && data.summary.theme) {
    applyTheme(data.summary.theme, false);
  }

  if (preserveSelection && STATE.selectedTaskId) {
    const stillExists = STATE.tasks.some((t) => t.id === STATE.selectedTaskId);
    if (stillExists) {
      await loadTaskDetail(STATE.selectedTaskId, false);
    } else {
      STATE.selectedTaskId = null;
      STATE.selectedTaskDetail = null;
    }
  }

  renderAll();
}

async function loadTaskDetail(taskId, shouldRender = true) {
  STATE.selectedTaskId = taskId;
  const res = await api(`/api/tasks/${encodeURIComponent(taskId)}`);
  STATE.selectedTaskDetail = res.task;
  // Sync summary version in STATE.tasks
  const idx = STATE.tasks.findIndex((t) => t.id === taskId);
  if (idx >= 0) STATE.tasks[idx] = { ...STATE.tasks[idx], ...res.task };
  if (shouldRender) {
    renderBoardSelection();
    renderRightPane();
  }
}

function getFilteredTasks() {
  const q = STATE.filters.search.trim().toLowerCase();
  const prio = STATE.filters.priority;
  return getTopLevelTasks().filter((t) => {
    const subs = getSubtasksFor(t.id);
    if (prio) {
      const matchPrio = t.priority === prio || subs.some((s) => s.priority === prio);
      if (!matchPrio) return false;
    }
    if (q) {
      const selfHay = `${t.title} ${t.description} ${JSON.stringify(t.custom_fields || {})}`.toLowerCase();
      const subHay = subs.map((s) => `${s.title} ${s.description} ${JSON.stringify(s.custom_fields || {})}`).join(" ").toLowerCase();
      if (!selfHay.includes(q) && !subHay.includes(q)) return false;
    }
    return true;
  });
}

// ---------------------------------------------------------------------------
// Core Drag & Drop + Move Engine
// ---------------------------------------------------------------------------

async function moveTaskToStage(taskId, targetStageId, position = null) {
  const prevActive = getActiveTask();
  const targetStage = getStageById(targetStageId);
  const task = STATE.tasks.find((t) => t.id === taskId);
  if (!task || !targetStage) return;

  try {
    const res = await api(`/api/tasks/${encodeURIComponent(taskId)}/move`, {
      method: "POST",
      body: { stage_id: targetStageId, position, reason: "manual_drag" },
    });

    if (task.parent_task_id) {
      showToast(`已更新子任務「${res.task.title}」狀態為「${targetStage.name}」`, "success", 2200);
    } else if (res.bumped_task) {
      const queueStage = getStageByKind("queue");
      showToast(
        `⚡ 已開始「${res.task.title}」計時！原進行中的「${res.bumped_task.title}」已結算耗時並移至「${queueStage ? queueStage.name : "排隊中"}」。`,
        "warning",
        4800
      );
    } else if (targetStage.kind === "active" && (!prevActive || prevActive.id !== taskId)) {
      showToast(`⚡ 已開始「${res.task.title}」並自動啟動計時`, "success");
    } else if (targetStage.kind === "done") {
      showToast(`✅ 「${res.task.title}」已完成，累計花費 ${formatDuration(res.task.total_active_seconds)}`, "success");
    }

    await loadBootstrap(true);
  } catch (err) {
    showToast(`移動任務失敗：${err.message}`, "error");
  }
}

function attachCardDragEvents(el, taskId) {
  el.setAttribute("draggable", "true");
  el.dataset.taskId = taskId;

  el.addEventListener("dragstart", (e) => {
    STATE.draggingTaskId = taskId;
    el.classList.add("dragging");
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", taskId);
  });

  el.addEventListener("dragend", () => {
    STATE.draggingTaskId = null;
    el.classList.remove("dragging");
    clearAllDragHighlights();
  });
}

function clearAllDragHighlights() {
  document.querySelectorAll(".drag-over").forEach((el) => el.classList.remove("drag-over"));
  const overlay = document.getElementById("active-drop-overlay");
  if (overlay) overlay.classList.add("hidden");
}

function setupActiveZoneDrop() {
  const zone = document.getElementById("active-focus-zone");
  const overlay = document.getElementById("active-drop-overlay");
  const msgEl = document.getElementById("active-drop-message");

  zone.addEventListener("dragover", (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    zone.classList.add("drag-over");

    const activeTask = getActiveTask();
    const draggingId = STATE.draggingTaskId;
    const queueStage = getStageByKind("queue");
    if (activeTask && draggingId && activeTask.id !== draggingId) {
      msgEl.textContent = `⚡ 放開切換進行中任務 — 原任務「${activeTask.title}」將自動結算時間並移至「${queueStage ? queueStage.name : "排隊中"}」`;
    } else {
      msgEl.textContent = "⚡ 放開將此任務設為「現在進行中」並自動開始計時";
    }
    overlay.classList.remove("hidden");
  });

  zone.addEventListener("dragleave", (e) => {
    if (!zone.contains(e.relatedTarget)) {
      zone.classList.remove("drag-over");
      overlay.classList.add("hidden");
    }
  });

  zone.addEventListener("drop", async (e) => {
    e.preventDefault();
    clearAllDragHighlights();
    const taskId = e.dataTransfer.getData("text/plain") || STATE.draggingTaskId;
    const activeStage = getActiveStage();
    if (taskId && activeStage) {
      await moveTaskToStage(taskId, activeStage.id, 0);
    }
  });
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderAll() {
  renderTopbarActivePill();
  renderLeftPane();
  renderActiveFocusZone();
  renderBoardLanes();
  renderRightPane();
}

function renderBoardSelection() {
  document.querySelectorAll("[data-task-id]").forEach((el) => {
    el.classList.toggle("selected", el.dataset.taskId === STATE.selectedTaskId);
  });
}

function buildMarqueeMarkup(text) {
  const safe = escapeHtml(text);
  return `<span class="marquee-track"><span class="marquee-item">${safe}</span><span class="marquee-dup" aria-hidden="true">${safe}</span></span>`;
}

function updateMarqueeElement(hostEl) {
  if (!hostEl) return;
  const itemEl = hostEl.querySelector(".marquee-item");
  if (!itemEl) return;

  // Temporarily turn off marquee to measure true single-copy width cleanly
  hostEl.classList.remove("is-marquee");
  const hostWidth = hostEl.clientWidth;
  const textWidth = itemEl.scrollWidth;

  if (hostWidth > 0 && textWidth > hostWidth + 2) {
    const gapPx = 44;
    const shiftPx = textWidth + gapPx;
    const durationSec = Math.max(6, shiftPx / 45);
    hostEl.style.setProperty("--marquee-shift", `${shiftPx}px`);
    hostEl.style.setProperty("--marquee-duration", `${durationSec.toFixed(2)}s`);
    hostEl.classList.add("is-marquee");
  } else {
    hostEl.style.removeProperty("--marquee-shift");
    hostEl.style.removeProperty("--marquee-duration");
  }
}

function refreshActiveTitleMarquees() {
  updateMarqueeElement(document.getElementById("active-card-title-host"));
  updateMarqueeElement(document.getElementById("mini-active-title"));
}

function renderTopbarActivePill() {
  const pill = document.getElementById("mini-active-pill");
  const titleEl = document.getElementById("mini-active-title");
  const timerEl = document.getElementById("mini-active-timer");
  const activeTask = getActiveTask();

  if (!activeTask) {
    pill.classList.add("hidden");
    return;
  }
  pill.classList.remove("hidden");
  titleEl.classList.add("marquee-host");
  titleEl.innerHTML = buildMarqueeMarkup(activeTask.title);
  titleEl.title = activeTask.title;
  const secs = activeTask.active_session
    ? getLiveSessionSeconds(activeTask.active_session)
    : activeTask.total_active_seconds;
  timerEl.textContent = formatDuration(secs);
  pill.onclick = () => loadTaskDetail(activeTask.id);
  requestAnimationFrame(() => updateMarqueeElement(titleEl));
}

function renderLeftPane() {
  // Stats
  const activeTask = getActiveTask();
  let todaySecs = STATE.summary ? STATE.summary.today_active_seconds : 0;
  if (STATE.summary && STATE.summary.today_sessions) {
    // Recompute live delta for any running session
    todaySecs = STATE.summary.today_sessions.reduce((acc, s) => {
      if (!s.ended_at) return acc + getLiveSessionSeconds(s);
      return acc + (s.duration_seconds || 0);
    }, 0);
  }
  document.getElementById("stat-today-time").textContent = formatDuration(todaySecs);
  const topTasks = getTopLevelTasks();
  const subCount = STATE.tasks.length - topTasks.length;
  document.getElementById("stat-total-tasks").textContent = subCount > 0 ? `${topTasks.length} (+${subCount})` : String(topTasks.length);

  // Stage Nav List (supports drop!)
  const stageList = document.getElementById("stage-nav-list");
  stageList.innerHTML = "";

  const counts = {};
  for (const t of topTasks) {
    counts[t.stage_id] = (counts[t.stage_id] || 0) + 1;
  }

  for (const st of STATE.stages) {
    const li = document.createElement("li");
    li.className = `nav-item ${STATE.filters.stageFocus === st.id ? "active" : ""}`;
    li.dataset.stageId = st.id;
    li.innerHTML = `
      <span class="stage-dot" style="background:${escapeHtml(st.color)}"></span>
      <span>${escapeHtml(st.icon || "")}</span>
      <span class="nav-item-name">${escapeHtml(st.name)}</span>
      <span class="nav-item-actions">
        <button class="btn-icon stage-edit-btn" title="編輯階段">✎</button>
      </span>
      <span class="nav-item-count mono">${counts[st.id] || 0}</span>
    `;

    li.addEventListener("click", (e) => {
      if (e.target.closest(".stage-edit-btn")) return;
      if (st.kind === "active") {
        if (activeTask) loadTaskDetail(activeTask.id);
        return;
      }
      STATE.filters.stageFocus = STATE.filters.stageFocus === st.id ? null : st.id;
      renderLeftPane();
      renderBoardLanes();
    });

    li.querySelector(".stage-edit-btn").addEventListener("click", (e) => {
      e.stopPropagation();
      openStageModal(st);
    });

    // Drop target on sidebar stage item!
    li.addEventListener("dragover", (e) => {
      e.preventDefault();
      li.classList.add("drag-over");
    });
    li.addEventListener("dragleave", () => li.classList.remove("drag-over"));
    li.addEventListener("drop", async (e) => {
      e.preventDefault();
      li.classList.remove("drag-over");
      const taskId = e.dataTransfer.getData("text/plain") || STATE.draggingTaskId;
      if (taskId) await moveTaskToStage(taskId, st.id);
    });

    stageList.appendChild(li);
  }

  // Dynamic Fields Registry List
  const fieldList = document.getElementById("field-nav-list");
  fieldList.innerHTML = "";
  for (const f of STATE.fields) {
    const li = document.createElement("li");
    li.className = "field-item";
    li.innerHTML = `
      <span class="field-item-name" title="鍵值: ${escapeHtml(f.field_key)}">${escapeHtml(f.label)}</span>
      <span class="field-type-badge">${FIELD_TYPE_LABELS[f.field_type] || f.field_type}</span>
      <button class="btn-icon field-eye-btn" title="${f.show_on_card ? "目前顯示於卡片（點擊隱藏）" : "目前未顯示於卡片（點擊顯示）"}">${f.show_on_card ? "👁" : "︶"}</button>
      <button class="btn-icon field-edit-btn" title="編輯欄位">✎</button>
    `;

    li.querySelector(".field-eye-btn").addEventListener("click", async () => {
      await api(`/api/fields/${encodeURIComponent(f.id)}`, {
        method: "PATCH",
        body: { show_on_card: !f.show_on_card },
      });
      await loadBootstrap(true);
    });

    li.querySelector(".field-edit-btn").addEventListener("click", () => openFieldModal(f));
    fieldList.appendChild(li);
  }

  // Priority filter UI sync
  document.querySelectorAll("#priority-filter-bar .filter-chip").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.priority === STATE.filters.priority);
  });
  const hasFilter = Boolean(STATE.filters.priority || STATE.filters.stageFocus || STATE.filters.search.trim());
  document.getElementById("btn-clear-filters").classList.toggle("hidden", !hasFilter);
}

function renderCustomFieldPills(task) {
  const cf = task.custom_fields || {};
  const visibleFields = STATE.fields.filter((f) => f.show_on_card);
  const pills = [];

  for (const f of visibleFields) {
    const val = cf[f.field_key];
    if (val === null || val === undefined || val === "" || (Array.isArray(val) && val.length === 0)) {
      continue;
    }
    if (f.field_type === "checkbox") {
      if (!val) continue;
      pills.push(`<span class="pill pill-cf">☑ ${escapeHtml(f.label)}</span>`);
    } else if (Array.isArray(val)) {
      for (const item of val.slice(0, 3)) {
        pills.push(`<span class="pill pill-cf">#${escapeHtml(item)}</span>`);
      }
    } else {
      pills.push(`<span class="pill pill-cf">${escapeHtml(f.label)}: ${escapeHtml(val)}</span>`);
    }
  }
  return pills.join("");
}

function renderCardSubtasksSection(parentTask) {
  const subs = getSubtasksFor(parentTask.id);
  if (subs.length === 0) return { pillHtml: "", listHtml: "" };
  const doneStage = getStageByKind("done");
  const doneCount = doneStage ? subs.filter((s) => s.stage_id === doneStage.id).length : 0;
  const isCollapsed = STATE.collapsedSubtasks.has(parentTask.id);

  const pillHtml = `<button type="button" class="pill pill-subtask-toggle" data-toggle-subs="${escapeHtml(parentTask.id)}" title="點擊展開/收合子任務（點卡片兩下可新增）">${isCollapsed ? "▸" : "▾"} 📑 ${doneCount}/${subs.length}</button>`;

  if (isCollapsed) return { pillHtml, listHtml: "" };

  const rows = subs.map((sub) => {
    const st = getStageById(sub.stage_id) || { color: "#64748b", kind: "custom", name: "" };
    const isDone = st.kind === "done";
    const opts = STATE.stages.map(
      (s) => `<option value="${escapeHtml(s.id)}" ${s.id === sub.stage_id ? "selected" : ""}>${escapeHtml(s.icon || "")} ${escapeHtml(s.name)}</option>`
    ).join("");
    return `
      <div class="subtask-row ${isDone ? "is-done" : ""} ${STATE.selectedTaskId === sub.id ? "selected" : ""}" data-subtask-id="${escapeHtml(sub.id)}">
        <span class="subtask-dot" style="background:${escapeHtml(st.color)}"></span>
        <span class="subtask-title" data-open-subtask="${escapeHtml(sub.id)}" title="${escapeHtml(sub.title)}（點選編輯詳情）">${escapeHtml(sub.title)}</span>
        <select class="subtask-stage-select" data-subtask-stage="${escapeHtml(sub.id)}" style="border-color:${escapeHtml(st.color)}" title="隨時調整此子任務狀態">${opts}</select>
      </div>
    `;
  }).join("");

  return { pillHtml, listHtml: `<div class="card-subtasks">${rows}</div>` };
}

function bindCardSubtaskInteractions(cardEl, parentTask) {
  const toggleBtn = cardEl.querySelector(`[data-toggle-subs="${parentTask.id}"]`);
  if (toggleBtn) {
    toggleBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (STATE.collapsedSubtasks.has(parentTask.id)) {
        STATE.collapsedSubtasks.delete(parentTask.id);
      } else {
        STATE.collapsedSubtasks.add(parentTask.id);
      }
      renderActiveFocusZone();
      renderBoardLanes();
    });
  }

  const addSubBtn = cardEl.querySelector(".card-add-sub-btn");
  if (addSubBtn) {
    addSubBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openCreateSubtaskModal(parentTask);
    });
  }

  cardEl.querySelectorAll("[data-open-subtask]").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      loadTaskDetail(el.dataset.openSubtask);
    });
  });

  cardEl.querySelectorAll("[data-subtask-stage]").forEach((sel) => {
    sel.addEventListener("click", (e) => e.stopPropagation());
    sel.addEventListener("mousedown", (e) => e.stopPropagation());
    sel.addEventListener("change", (e) => {
      e.stopPropagation();
      moveTaskToStage(sel.dataset.subtaskStage, sel.value);
    });
  });

  // Double-click anywhere on the movable task card to quickly add a sub-task!
  cardEl.addEventListener("dblclick", (e) => {
    if (e.target.closest("button, select, input, a, .subtask-row")) return;
    e.stopPropagation();
    openCreateSubtaskModal(parentTask);
  });
}

function renderActiveFocusZone() {
  const activeStage = getActiveStage();
  const labelEl = document.getElementById("active-stage-label");
  const metaEl = document.getElementById("active-zone-meta");
  const slotBody = document.getElementById("active-slot-body");

  if (activeStage) {
    labelEl.textContent = `${activeStage.icon || "⚡"} ${activeStage.name}`;
  }

  const activeTask = getActiveTask();
  if (!activeTask) {
    metaEl.innerHTML = `<span class="hint-text">目前閒置中</span>`;
    slotBody.innerHTML = `
      <div class="active-empty-slot">
        <strong>將下方任一任務卡片拖曳至此</strong>，即可自動標記開始時間並啟動即時碼表<br />
        <span style="font-size:11.5px;color:var(--text-muted)">也可點擊卡片右上角「▶」快速開始</span>
      </div>
    `;
    return;
  }

  const isRunning = Boolean(activeTask.active_session && !activeTask.active_session.ended_at);
  const sessionSecs = isRunning ? getLiveSessionSeconds(activeTask.active_session) : 0;
  const totalSecs = getLiveTaskTotalSeconds(activeTask);
  const prio = PRIORITY_META[activeTask.priority] || PRIORITY_META.medium;
  const queueStage = getStageByKind("queue");
  const waitingStage = getStageByKind("waiting");
  const doneStage = getStageByKind("done");

  metaEl.innerHTML = isRunning
    ? `<span style="color:var(--success);font-weight:700;font-size:12px;">● 計時中（開始於 ${formatShortDateTime(activeTask.active_session.started_at)}）</span>`
    : `<span style="color:var(--warning);font-weight:700;font-size:12px;">⏸ 已暫停計時</span>`;

  const activeSubs = renderCardSubtasksSection(activeTask);
  slotBody.innerHTML = `
    <div id="active-spotlight-card" class="active-card ${STATE.selectedTaskId === activeTask.id ? "selected" : ""}" title="點選檢視詳情 · 點兩下快速新增子任務">
      <div class="active-card-main">
        <div class="active-card-top">
          <span class="pill pill-priority-${activeTask.priority}">${prio.icon} ${prio.label}</span>
          <div id="active-card-title-host" class="active-card-title marquee-host" title="${escapeHtml(activeTask.title)}">${buildMarqueeMarkup(activeTask.title)}</div>
          <button class="card-add-sub-btn" title="新增子任務（或直接點卡片兩下）">＋子</button>
        </div>
        <div class="active-card-meta">
          <span>🚀 首次開始：${formatShortDateTime(activeTask.actual_start_at) || "剛剛"}</span>
          ${activeTask.planned_end_at ? `<span>📅 預定結束：${formatShortDateTime(activeTask.planned_end_at)}</span>` : ""}
        </div>
        <div class="card-badges">
          ${activeSubs.pillHtml}
          ${renderCustomFieldPills(activeTask)}
        </div>
        ${activeSubs.listHtml}
      </div>

      <div class="active-card-timer-box">
        <div class="timer-readout">
          <div id="active-session-clock" class="timer-session-val mono ${isRunning ? "" : "paused"}">${formatDuration(sessionSecs)}</div>
          <div class="timer-total-sub mono">累計總耗時：<strong id="active-total-clock">${formatDuration(totalSecs)}</strong></div>
        </div>
        <div class="active-card-actions">
          <div class="active-card-actions-row">
            <button id="btn-active-toggle" class="btn btn-sm ${isRunning ? "btn-warning" : "btn-primary"}">${isRunning ? "⏸ 暫停" : "▶ 繼續"}</button>
            ${doneStage ? `<button id="btn-active-done" class="btn btn-sm btn-success">✓ 完成</button>` : ""}
          </div>
          <div class="active-card-actions-row">
            ${queueStage ? `<button id="btn-active-queue" class="btn btn-sm btn-ghost">📥 排隊</button>` : ""}
            ${waitingStage ? `<button id="btn-active-waiting" class="btn btn-sm btn-ghost">⏳ 等待</button>` : ""}
          </div>
        </div>
      </div>
    </div>
  `;

  const cardEl = document.getElementById("active-spotlight-card");
  attachCardDragEvents(cardEl, activeTask.id);
  bindCardSubtaskInteractions(cardEl, activeTask);
  requestAnimationFrame(() => refreshActiveTitleMarquees());
  cardEl.addEventListener("click", (e) => {
    if (e.target.closest("button, select, input, .subtask-row")) return;
    loadTaskDetail(activeTask.id);
  });

  document.getElementById("btn-active-toggle").addEventListener("click", async () => {
    const res = await api(`/api/tasks/${encodeURIComponent(activeTask.id)}/toggle-timer`, { method: "POST" });
    showToast(res.action === "paused" ? "⏸ 已暫停計時並紀錄時段" : "▶ 已恢復計時", "info");
    await loadBootstrap(true);
  });

  const doneBtn = document.getElementById("btn-active-done");
  if (doneBtn && doneStage) {
    doneBtn.addEventListener("click", () => moveTaskToStage(activeTask.id, doneStage.id));
  }
  const qBtn = document.getElementById("btn-active-queue");
  if (qBtn && queueStage) {
    qBtn.addEventListener("click", () => moveTaskToStage(activeTask.id, queueStage.id));
  }
  const wBtn = document.getElementById("btn-active-waiting");
  if (wBtn && waitingStage) {
    wBtn.addEventListener("click", () => moveTaskToStage(activeTask.id, waitingStage.id));
  }
}

function renderBoardLanes() {
  const container = document.getElementById("board-lanes");
  container.innerHTML = "";

  const filteredTasks = getFilteredTasks();
  const filterIndicator = document.getElementById("active-filter-indicator");
  const filterParts = [];
  if (STATE.filters.search.trim()) filterParts.push(`搜尋「${STATE.filters.search.trim()}」`);
  if (STATE.filters.priority) filterParts.push(`優先級：${PRIORITY_META[STATE.filters.priority].label}`);
  if (STATE.filters.stageFocus) {
    const fs = getStageById(STATE.filters.stageFocus);
    if (fs) filterParts.push(`僅顯示階段：${fs.name}`);
  }
  if (filterParts.length > 0) {
    filterIndicator.textContent = filterParts.join(" · ");
    filterIndicator.classList.remove("hidden");
  } else {
    filterIndicator.classList.add("hidden");
  }

  const nonActiveStages = STATE.stages.filter((s) => s.kind !== "active");
  const stagesToRender = STATE.filters.stageFocus
    ? nonActiveStages.filter((s) => s.id === STATE.filters.stageFocus)
    : nonActiveStages;

  const activeStage = getActiveStage();

  for (const st of stagesToRender) {
    const laneTasks = filteredTasks
      .filter((t) => t.stage_id === st.id)
      .sort((a, b) => a.position - b.position);

    const lane = document.createElement("div");
    lane.className = "lane";
    lane.dataset.stageId = st.id;

    lane.innerHTML = `
      <div class="lane-header" style="border-top: 3px solid ${escapeHtml(st.color)}; border-radius: 13px 13px 0 0;">
        <div class="lane-title-wrap">
          <span>${escapeHtml(st.icon || "")}</span>
          <span class="lane-title">${escapeHtml(st.name)}</span>
          <span class="lane-count mono">${laneTasks.length}</span>
        </div>
        <div style="display:flex;gap:2px;">
          <button class="btn-icon lane-add-btn" title="在此階段新增任務">＋</button>
          <button class="btn-icon lane-edit-btn" title="編輯階段">⋯</button>
        </div>
      </div>
      <div class="lane-body"></div>
    `;

    lane.querySelector(".lane-add-btn").addEventListener("click", () => openCreateTaskModal(st.id));
    lane.querySelector(".lane-edit-btn").addEventListener("click", () => openStageModal(st));

    const body = lane.querySelector(".lane-body");

    if (laneTasks.length === 0) {
      body.innerHTML = `<div class="lane-empty">拖曳卡片至此或點擊「＋」新增</div>`;
    } else {
      for (const task of laneTasks) {
        const card = document.createElement("div");
        card.className = `task-card priority-${task.priority} ${STATE.selectedTaskId === task.id ? "selected" : ""}`;
        card.title = "點選檢視詳情 · 點兩下快速新增子任務";

        const prio = PRIORITY_META[task.priority] || PRIORITY_META.medium;
        const totalSecs = getLiveTaskTotalSeconds(task);
        const scheduleStr = task.planned_start_at || task.planned_end_at
          ? `${formatShortDateTime(task.planned_start_at) || "?"} ~ ${formatShortDateTime(task.planned_end_at) || "?"}`
          : "";
        const subUi = renderCardSubtasksSection(task);

        card.innerHTML = `
          <div class="card-top-row">
            <div class="card-title">${escapeHtml(task.title)}</div>
            <div style="display:flex;gap:3px;flex-shrink:0;">
              <button class="card-timeline-btn" title="編輯／新增工作時間段與對照時間軸">🕒</button>
              <button class="card-add-sub-btn" title="新增子任務（或點卡片兩下）">＋子</button>
              ${activeStage ? `<button class="card-quick-start" title="立刻開始進行（自動計時）">▶</button>` : ""}
            </div>
          </div>
          <div class="card-badges">
            <span class="pill pill-priority-${task.priority}">${prio.icon} ${prio.label}</span>
            ${subUi.pillHtml}
            ${totalSecs > 0 ? `<span class="pill pill-time mono">⏱ ${formatDurationCompact(totalSecs)}</span>` : ""}
            ${scheduleStr ? `<span class="pill pill-schedule">📅 ${escapeHtml(scheduleStr)}</span>` : ""}
            ${renderCustomFieldPills(task)}
          </div>
          ${subUi.listHtml}
        `;

        attachCardDragEvents(card, task.id);
        bindCardSubtaskInteractions(card, task);

        card.addEventListener("click", (e) => {
          if (e.target.closest(".card-quick-start, .card-add-sub-btn, .card-timeline-btn, button, select, input, .subtask-row")) return;
          loadTaskDetail(task.id);
        });

        const tlBtn = card.querySelector(".card-timeline-btn");
        if (tlBtn) {
          tlBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            openTimelineEditorModal(task.id);
          });
        }

        const quickBtn = card.querySelector(".card-quick-start");
        if (quickBtn && activeStage) {
          quickBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            moveTaskToStage(task.id, activeStage.id, 0);
          });
        }

        // Allow dropping onto another card to insert before it
        card.addEventListener("dragover", (e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
        });
        card.addEventListener("drop", async (e) => {
          e.preventDefault();
          e.stopPropagation();
          lane.classList.remove("drag-over");
          const draggedId = e.dataTransfer.getData("text/plain") || STATE.draggingTaskId;
          if (!draggedId || draggedId === task.id) return;
          const idx = laneTasks.findIndex((x) => x.id === task.id);
          const prevPos = idx > 0 ? laneTasks[idx - 1].position : task.position - 100;
          const newPos = (prevPos + task.position) / 2;
          await moveTaskToStage(draggedId, st.id, newPos);
        });

        body.appendChild(card);
      }
    }

    // Lane drop handling
    lane.addEventListener("dragover", (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      lane.classList.add("drag-over");
    });
    lane.addEventListener("dragleave", (e) => {
      if (!lane.contains(e.relatedTarget)) {
        lane.classList.remove("drag-over");
      }
    });
    lane.addEventListener("drop", async (e) => {
      e.preventDefault();
      lane.classList.remove("drag-over");
      const draggedId = e.dataTransfer.getData("text/plain") || STATE.draggingTaskId;
      if (draggedId) {
        await moveTaskToStage(draggedId, st.id, null);
      }
    });

    container.appendChild(lane);
  }
}

// ---------------------------------------------------------------------------
// RIGHT PANE: Today Overview & Task Inspector
// ---------------------------------------------------------------------------

function renderRightPane() {
  const emptyEl = document.getElementById("inspector-empty");
  const contentEl = document.getElementById("inspector-content");

  if (!STATE.selectedTaskId || !STATE.selectedTaskDetail) {
    contentEl.classList.add("hidden");
    emptyEl.classList.remove("hidden");
    renderTodayOverview(emptyEl);
    return;
  }

  emptyEl.classList.add("hidden");
  contentEl.classList.remove("hidden");
  renderTaskInspector(contentEl, STATE.selectedTaskDetail);
}

function renderTodayOverview(container) {
  const summary = STATE.summary || { today_sessions: [], stage_counts: {}, total_tasks: 0, date: "" };
  const topTasks = getTopLevelTasks();
  const totalTasks = Math.max(1, topTasks.length);

  let todaySecs = 0;
  for (const s of summary.today_sessions || []) {
    todaySecs += s.ended_at ? (s.duration_seconds || 0) : getLiveSessionSeconds(s);
  }

  const stageBarsHtml = STATE.stages.map((st) => {
    const cnt = topTasks.filter((t) => t.stage_id === st.id).length;
    const pct = Math.round((cnt / totalTasks) * 100);
    return `
      <div class="stage-bar-row">
        <span style="width:94px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(st.icon || "")} ${escapeHtml(st.name)}</span>
        <div class="stage-bar-track">
          <div class="stage-bar-fill" style="width:${pct}%;background:${escapeHtml(st.color)}"></div>
        </div>
        <span class="mono" style="width:24px;text-align:right;color:var(--text-secondary)">${cnt}</span>
      </div>
    `;
  }).join("");

  const sessionsHtml = (summary.today_sessions || []).length === 0
    ? `<div class="hint-text" style="text-align:center;padding:18px 0;">今日尚無計時紀錄，拖曳卡片到「現在進行中」開始吧！</div>`
    : (summary.today_sessions || []).map((s) => {
        const isRunning = !s.ended_at;
        const dur = isRunning ? getLiveSessionSeconds(s) : (s.duration_seconds || 0);
        return `
          <div class="session-item ${isRunning ? "running" : ""}" style="cursor:pointer;" data-open-task="${escapeHtml(s.task_id)}">
            <div class="session-top">
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(s.task_title)}</span>
              <span class="mono" style="color:${isRunning ? "var(--success)" : "var(--accent)"}">${isRunning ? "● " : ""}${formatDuration(dur)}</span>
            </div>
            <div class="session-meta">
              ${formatShortDateTime(s.started_at)} → ${isRunning ? "進行中" : formatShortDateTime(s.ended_at)}
              ${s.end_reason ? ` · ${END_REASON_LABELS[s.end_reason] || s.end_reason}` : ""}
            </div>
          </div>
        `;
      }).join("");

  container.innerHTML = `
    <div class="inspector-header">
      <div>
        <div style="font-size:15.5px;font-weight:700;">📊 今日工作總覽</div>
        <div class="hint-text">${escapeHtml(summary.date || "")} · 點選任一卡片可檢視與編輯詳情</div>
      </div>
    </div>

    <div class="inspector-block">
      <div class="block-title">今日累積專注時間</div>
      <div id="overview-today-clock" class="mono" style="font-size:28px;font-weight:800;color:var(--accent);">${formatDuration(todaySecs)}</div>
      <div class="hint-text">共 ${(summary.today_sessions || []).length} 段專注計時紀錄</div>
    </div>

    <div class="inspector-block">
      <div class="block-title">各階段任務分佈</div>
      <div style="display:flex;flex-direction:column;gap:7px;">${stageBarsHtml}</div>
    </div>

    <div class="inspector-block">
      <div class="block-title">今日計時時間軸</div>
      <div class="timeline-list">${sessionsHtml}</div>
    </div>
  `;

  container.querySelectorAll("[data-open-task]").forEach((el) => {
    el.addEventListener("click", () => loadTaskDetail(el.dataset.openTask));
  });
}

function renderTaskInspector(container, task) {
  const activeStage = getActiveStage();
  const doneStage = getStageByKind("done");
  const isActive = activeStage && task.stage_id === activeStage.id;
  const totalSecs = getLiveTaskTotalSeconds(task);

  const stageOptions = STATE.stages.map(
    (s) => `<option value="${escapeHtml(s.id)}" ${s.id === task.stage_id ? "selected" : ""}>${escapeHtml(s.icon || "")} ${escapeHtml(s.name)}</option>`
  ).join("");

  const prioOptions = Object.entries(PRIORITY_META).map(
    ([k, v]) => `<option value="${k}" ${k === task.priority ? "selected" : ""}>${v.icon} ${v.label}</option>`
  ).join("");

  // Dynamic Custom Fields HTML
  const cfHtml = renderInspectorCustomFieldsHtml(task);

  const canEditTimeline = !(isActive && !isSubtask);
  // Sessions or Transitions HTML
  let historyHtml = "";
  if (STATE.inspectorTab === "sessions") {
    const sessions = task.sessions || [];
    if (sessions.length === 0) {
      historyHtml = `<div class="hint-text" style="text-align:center;padding:12px;">尚無工作時段紀錄，可拖入「現在進行中」自動計時${canEditTimeline ? "，或點擊上方「🕒 時間軸編輯 / ＋新增時段」手動補登" : ""}。</div>`;
    } else {
      historyHtml = sessions.map((s) => {
        const running = !s.ended_at;
        const dur = running ? getLiveSessionSeconds(s) : (s.duration_seconds || 0);
        const reasonText = s.end_reason
          ? (s.end_reason === "bumped_by_new_task" && s.bumped_by_title
            ? `被「${s.bumped_by_title}」移至排隊`
            : (END_REASON_LABELS[s.end_reason] || s.end_reason))
          : "計時中";
        return `
          <div class="session-item ${running ? "running" : ""}">
            <div class="session-top">
              <span class="mono">${formatShortDateTime(s.started_at)} → ${running ? "進行中" : formatShortDateTime(s.ended_at)}</span>
              <div style="display:flex;align-items:center;gap:4px;">
                <span class="mono" style="color:${running ? "var(--success)" : "var(--accent)"}">${formatDuration(dur)}</span>
                ${!running && canEditTimeline ? `<button type="button" class="btn-icon" data-edit-session="${escapeHtml(s.id)}" title="在時間軸中獨立編輯此時段">✎</button><button type="button" class="btn-icon" data-del-session="${escapeHtml(s.id)}" title="刪除此時段">🗑</button>` : ""}
              </div>
            </div>
            <div class="session-meta">狀態：${escapeHtml(reasonText)}</div>
            <input class="session-note-input" data-session-note="${escapeHtml(s.id)}" type="text" placeholder="添加此時段備註（按 Enter 儲存）..." value="${escapeHtml(s.note || "")}" />
          </div>
        `;
      }).join("");
    }
  } else {
    const transitions = task.transitions || [];
    if (transitions.length === 0) {
      historyHtml = `<div class="hint-text" style="text-align:center;padding:12px;">尚無狀態流轉紀錄</div>`;
    } else {
      historyHtml = transitions.map((tr) => `
        <div class="session-item">
          <div class="session-top">
            <span>${escapeHtml(tr.from_stage_name || "建立")} → <strong>${escapeHtml(tr.to_stage_name || tr.to_stage_id)}</strong></span>
          </div>
          <div class="session-meta mono">${formatDateTime(tr.transitioned_at)} · ${escapeHtml(tr.reason)}</div>
        </div>
      `).join("");
    }
  }

  const isSubtask = Boolean(task.parent_task_id);
  const parentInfo = task.parent_task || (isSubtask ? STATE.tasks.find((t) => t.id === task.parent_task_id) : null);
  const subtasks = isSubtask ? [] : getSubtasksFor(task.id);
  const doneSubCount = doneStage ? subtasks.filter((s) => s.stage_id === doneStage.id).length : 0;
  const subPct = subtasks.length > 0 ? Math.round((doneSubCount / subtasks.length) * 100) : 0;

  const backlogStage = getStageByKind("backlog") || STATE.stages[0];
  const defaultNewSubStageId = backlogStage ? backlogStage.id : (STATE.stages[0]?.id || "");
  const newSubStageOpts = STATE.stages.map(
    (s) => `<option value="${escapeHtml(s.id)}" ${s.id === defaultNewSubStageId ? "selected" : ""}>${escapeHtml(s.icon || "")} ${escapeHtml(s.name)}</option>`
  ).join("");

  const subtasksBlockHtml = isSubtask ? "" : `
    <div class="inspector-block">
      <div class="block-title-row">
        <span class="block-title">📑 子任務拆分 (${doneSubCount}/${subtasks.length})</span>
        <span class="hint-text">各子項可隨時獨立切換狀態</span>
      </div>
      ${subtasks.length > 0 ? `
        <div class="subtask-progress-track">
          <div class="subtask-progress-fill" style="width:${subPct}%"></div>
        </div>
      ` : ""}
      <div id="insp-subtasks-list" style="display:flex;flex-direction:column;gap:6px;">
        ${subtasks.length === 0
          ? `<div class="hint-text" style="text-align:center;padding:8px 0;">尚無子任務，可在下方輸入新增，或直接點兩下任務卡片快速新增！</div>`
          : subtasks.map((sub) => {
              const sst = getStageById(sub.stage_id) || { color: "#64748b", kind: "custom" };
              const subOpts = STATE.stages.map(
                (s) => `<option value="${escapeHtml(s.id)}" ${s.id === sub.stage_id ? "selected" : ""}>${escapeHtml(s.icon || "")} ${escapeHtml(s.name)}</option>`
              ).join("");
              return `
                <div class="subtask-row ${sst.kind === "done" ? "is-done" : ""}">
                  <span class="subtask-dot" style="background:${escapeHtml(sst.color)}"></span>
                  <span class="subtask-title" data-insp-open-sub="${escapeHtml(sub.id)}" title="點擊檢視/編輯此子任務詳情">${escapeHtml(sub.title)}</span>
                  <select class="subtask-stage-select" data-insp-sub-stage="${escapeHtml(sub.id)}" style="border-color:${escapeHtml(sst.color)}">${subOpts}</select>
                  <button type="button" class="btn-icon" data-insp-promote-sub="${escapeHtml(sub.id)}" title="拆出成為獨立母任務卡片">↑</button>
                  <button type="button" class="btn-icon" data-insp-del-sub="${escapeHtml(sub.id)}" title="刪除此子任務">✕</button>
                </div>
              `;
            }).join("")}
      </div>
      <div class="subtask-add-inline">
        <input id="insp-new-sub-title" type="text" placeholder="輸入子任務名稱（按 Enter 新增）..." />
        <select id="insp-new-sub-stage" style="max-width:110px;">${newSubStageOpts}</select>
        <button id="btn-insp-add-sub" type="button" class="btn btn-sm btn-primary">＋新增</button>
      </div>
    </div>
  `;

  const parentBreadcrumbHtml = isSubtask ? `
    <div class="parent-breadcrumb">
      <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">↳ 子任務 · 母項目：<strong>${escapeHtml(parentInfo ? parentInfo.title : task.parent_task_id)}</strong></span>
      <div style="display:flex;gap:5px;flex-shrink:0;">
        ${parentInfo ? `<button id="btn-back-parent" type="button" class="btn btn-sm btn-ghost">← 回母任務</button>` : ""}
        <button id="btn-promote-self" type="button" class="btn btn-sm btn-subtle" title="轉成看板上的獨立卡片">↑ 轉獨立卡</button>
      </div>
    </div>
  ` : "";

  container.innerHTML = `
    <div class="inspector-header">
      <span class="hint-text mono">${escapeHtml(task.id)}</span>
      <div style="display:flex;gap:6px;">
        <button id="btn-inspector-close" class="btn btn-sm btn-ghost">← 總覽</button>
        <button id="btn-inspector-delete" class="btn btn-sm btn-danger">🗑 刪除</button>
      </div>
    </div>

    ${parentBreadcrumbHtml}

    <input id="insp-title" class="inspector-title-input" type="text" value="${escapeHtml(task.title)}" placeholder="任務標題" />

    <div class="form-grid-2">
      <div class="form-group">
        <label>目前階段</label>
        <select id="insp-stage">${stageOptions}</select>
      </div>
      <div class="form-group">
        <label>優先級</label>
        <select id="insp-priority">${prioOptions}</select>
      </div>
    </div>

    <div style="display:flex;gap:8px;">
      ${!isSubtask && !isActive && activeStage ? `<button id="btn-insp-start" class="btn btn-primary btn-sm" style="flex:1;">⚡ 設為現在進行中</button>` : ""}
      ${doneStage && task.stage_id !== doneStage.id ? `<button id="btn-insp-done" class="btn btn-success btn-sm" style="flex:1;">✓ 標記已完成</button>` : ""}
    </div>

    ${subtasksBlockHtml}

    <!-- Time & Schedule Block -->
    <div class="inspector-block">
      <div class="block-title-row">
        <span class="block-title">⏱ 起訖時間與花費工時</span>
        ${canEditTimeline
          ? `<button id="btn-insp-timeline" type="button" class="btn-mini" title="開啟時間軸對照、修改或新增時間段">🕒 時間軸 / ＋時段</button>`
          : `<span class="hint-text" title="先將卡片移出進行中即可編輯時間段">⚡ 工作中</span>`}
      </div>
      <div class="time-summary-row">
        <div class="time-kpi">
          <div class="time-kpi-label">累計耗時</div>
          <div id="insp-total-clock" class="time-kpi-val mono" style="color:var(--accent)">${formatDuration(totalSecs)}</div>
        </div>
        <div class="time-kpi">
          <div class="time-kpi-label">首次開始</div>
          <div class="time-kpi-val mono">${formatShortDateTime(task.actual_start_at) || "—"}</div>
        </div>
        <div class="time-kpi">
          <div class="time-kpi-label">完成時間</div>
          <div class="time-kpi-val mono">${formatShortDateTime(task.actual_end_at) || "—"}</div>
        </div>
      </div>
      <div class="form-grid-2">
        <div class="form-group">
          <label>預定開始時間</label>
          <input id="insp-planned-start" type="datetime-local" value="${toDatetimeLocalValue(task.planned_start_at)}" />
        </div>
        <div class="form-group">
          <label>預定結束時間</label>
          <input id="insp-planned-end" type="datetime-local" value="${toDatetimeLocalValue(task.planned_end_at)}" />
        </div>
      </div>
    </div>

    <!-- Description -->
    <div class="form-group">
      <label>任務描述 / 備註</label>
      <textarea id="insp-desc" placeholder="記錄任務細節、驗收條件或相關筆記...">${escapeHtml(task.description || "")}</textarea>
    </div>

    <!-- Dynamic Custom Fields Block -->
    <div class="inspector-block">
      <div class="block-title-row">
        <span class="block-title">🧩 動態自定義欄位</span>
        <button id="btn-insp-new-field" class="btn-mini">＋ 定義新欄位</button>
      </div>
      <div id="insp-custom-fields" style="display:flex;flex-direction:column;gap:9px;">
        ${cfHtml}
      </div>
      <div class="adhoc-row" title="直接輸入任意新欄位名稱與值，立即無痛寫入並自動註冊到資料庫">
        <input id="adhoc-key" type="text" placeholder="新欄位名（如：客戶）" />
        <input id="adhoc-val" type="text" placeholder="欄位值" />
        <button id="btn-adhoc-insert" class="btn btn-sm btn-primary" title="無痛新增並寫入">＋插入</button>
      </div>
    </div>

    <!-- Work Sessions & Transition Log -->
    <div class="inspector-block">
      <div class="tabs">
        <button class="tab-btn ${STATE.inspectorTab === "sessions" ? "active" : ""}" data-tab="sessions">工時起訖紀錄 (${(task.sessions || []).length})</button>
        <button class="tab-btn ${STATE.inspectorTab === "transitions" ? "active" : ""}" data-tab="transitions">階段流轉 (${(task.transitions || []).length})</button>
      </div>
      <div class="timeline-list">${historyHtml}</div>
    </div>
  `;

  bindInspectorEvents(container, task);
}

function renderInspectorCustomFieldsHtml(task) {
  const cf = task.custom_fields || {};
  if (STATE.fields.length === 0) {
    return `<div class="hint-text">尚未定義自定義欄位，可點擊上方「＋ 定義新欄位」或在下方直接無痛插入！</div>`;
  }

  return STATE.fields.map((f) => {
    const val = cf[f.field_key];
    const keyAttr = escapeHtml(f.field_key);

    if (f.field_type === "checkbox") {
      return `
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
          <input type="checkbox" data-cf-key="${keyAttr}" data-cf-type="checkbox" ${val ? "checked" : ""} />
          <span>${escapeHtml(f.label)}</span>
        </label>
      `;
    }

    if (f.field_type === "select") {
      const opts = [`<option value="">（未選擇）</option>`].concat(
        (f.options || []).map((o) => `<option value="${escapeHtml(o)}" ${val === o ? "selected" : ""}>${escapeHtml(o)}</option>`)
      ).join("");
      return `
        <div class="form-group">
          <label>${escapeHtml(f.label)}</label>
          <select data-cf-key="${keyAttr}" data-cf-type="select">${opts}</select>
        </div>
      `;
    }

    if (f.field_type === "multiselect") {
      const selectedArr = Array.isArray(val) ? val : [];
      const allOpts = Array.from(new Set([...(f.options || []), ...selectedArr]));
      const chips = allOpts.map((o) => {
        const isSel = selectedArr.includes(o);
        return `<button type="button" class="multi-chip ${isSel ? "selected" : ""}" data-cf-multi="${keyAttr}" data-opt="${escapeHtml(o)}">${escapeHtml(o)}</button>`;
      }).join("");
      return `
        <div class="form-group">
          <label>${escapeHtml(f.label)}</label>
          <div class="multi-chips">${chips}</div>
          <input type="text" data-cf-multi-add="${keyAttr}" placeholder="輸入新選項按 Enter 添加..." style="margin-top:4px;padding:4px 8px;font-size:12px;" />
        </div>
      `;
    }

    if (f.field_type === "url") {
      return `
        <div class="form-group">
          <label>${escapeHtml(f.label)} ${val ? `<a href="${escapeHtml(val)}" target="_blank" rel="noopener" style="color:var(--accent);margin-left:6px;">↗ 開啟連結</a>` : ""}</label>
          <input type="url" data-cf-key="${keyAttr}" data-cf-type="url" value="${escapeHtml(val ?? "")}" placeholder="https://..." />
        </div>
      `;
    }

    const inputType = f.field_type === "number"
      ? "number"
      : f.field_type === "date"
        ? "date"
        : f.field_type === "datetime"
          ? "datetime-local"
          : "text";

    const displayVal = f.field_type === "datetime" ? toDatetimeLocalValue(val) : (val ?? "");

    return `
      <div class="form-group">
        <label>${escapeHtml(f.label)}</label>
        <input type="${inputType}" ${f.field_type === "number" ? 'step="any"' : ""} data-cf-key="${keyAttr}" data-cf-type="${f.field_type}" value="${escapeHtml(displayVal)}" />
      </div>
    `;
  }).join("");
}

function bindInspectorEvents(container, task) {
  const savePatch = async (patch) => {
    try {
      await api(`/api/tasks/${encodeURIComponent(task.id)}`, {
        method: "PATCH",
        body: patch,
      });
      await loadBootstrap(true);
    } catch (err) {
      showToast(`更新失敗：${err.message}`, "error");
    }
  };

  container.querySelector("#btn-inspector-close").addEventListener("click", () => {
    STATE.selectedTaskId = null;
    STATE.selectedTaskDetail = null;
    renderBoardSelection();
    renderRightPane();
  });

  container.querySelector("#btn-inspector-delete").addEventListener("click", async () => {
    const subs = task.parent_task_id ? [] : getSubtasksFor(task.id);
    const subWarn = subs.length > 0 ? `（連同其下 ${subs.length} 個子任務）` : "";
    if (!confirm(`確定要刪除任務「${task.title}」${subWarn}及其所有工時紀錄嗎？`)) return;
    const parentId = task.parent_task_id || null;
    await api(`/api/tasks/${encodeURIComponent(task.id)}`, { method: "DELETE" });
    STATE.selectedTaskId = parentId;
    STATE.selectedTaskDetail = null;
    showToast(`已刪除任務「${task.title}」`, "info");
    await loadBootstrap(Boolean(parentId));
  });

  // Sub-task inspector navigation & promote
  const backParentBtn = container.querySelector("#btn-back-parent");
  if (backParentBtn && task.parent_task_id) {
    backParentBtn.addEventListener("click", () => loadTaskDetail(task.parent_task_id));
  }
  const promoteSelfBtn = container.querySelector("#btn-promote-self");
  if (promoteSelfBtn) {
    promoteSelfBtn.addEventListener("click", async () => {
      await savePatch({ parent_task_id: null });
      showToast(`已將「${task.title}」轉為獨立看板卡片`, "success");
    });
  }

  // Sub-task list interactions inside parent inspector
  container.querySelectorAll("[data-insp-open-sub]").forEach((el) => {
    el.addEventListener("click", () => loadTaskDetail(el.dataset.inspOpenSub));
  });
  container.querySelectorAll("[data-insp-sub-stage]").forEach((sel) => {
    sel.addEventListener("change", () => moveTaskToStage(sel.dataset.inspSubStage, sel.value));
  });
  container.querySelectorAll("[data-insp-promote-sub]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const subId = btn.dataset.inspPromoteSub;
      await api(`/api/tasks/${encodeURIComponent(subId)}`, {
        method: "PATCH",
        body: { parent_task_id: null },
      });
      showToast("已將子任務拆出為獨立卡片", "success");
      await loadBootstrap(true);
    });
  });
  container.querySelectorAll("[data-insp-del-sub]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const subId = btn.dataset.inspDelSub;
      const sub = STATE.tasks.find((t) => t.id === subId);
      if (!confirm(`確定刪除子任務「${sub ? sub.title : subId}」？`)) return;
      await api(`/api/tasks/${encodeURIComponent(subId)}`, { method: "DELETE" });
      showToast("已刪除子任務", "info");
      await loadBootstrap(true);
    });
  });

  const addSubInline = async () => {
    const titleEl = container.querySelector("#insp-new-sub-title");
    const stageEl = container.querySelector("#insp-new-sub-stage");
    if (!titleEl) return;
    const title = titleEl.value.trim();
    if (!title) {
      titleEl.focus();
      return;
    }
    try {
      await api("/api/tasks", {
        method: "POST",
        body: {
          title,
          parent_task_id: task.id,
          stage_id: stageEl ? stageEl.value : undefined,
        },
      });
      showToast(`📑 已新增子任務「${title}」`, "success", 2200);
      await loadBootstrap(true);
      const nextInput = document.getElementById("insp-new-sub-title");
      if (nextInput) nextInput.focus();
    } catch (err) {
      showToast(`新增子任務失敗：${err.message}`, "error");
    }
  };
  const addSubBtn = container.querySelector("#btn-insp-add-sub");
  if (addSubBtn) addSubBtn.addEventListener("click", addSubInline);
  const addSubInput = container.querySelector("#insp-new-sub-title");
  if (addSubInput) {
    addSubInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        addSubInline();
      }
    });
  }

  container.querySelector("#insp-title").addEventListener("change", (e) => {
    const val = e.target.value.trim();
    if (val) savePatch({ title: val });
  });

  container.querySelector("#insp-stage").addEventListener("change", (e) => {
    moveTaskToStage(task.id, e.target.value);
  });

  container.querySelector("#insp-priority").addEventListener("change", (e) => {
    savePatch({ priority: e.target.value });
  });

  container.querySelector("#insp-planned-start").addEventListener("change", (e) => {
    savePatch({ planned_start_at: fromDatetimeLocalValue(e.target.value) });
  });

  container.querySelector("#insp-planned-end").addEventListener("change", (e) => {
    savePatch({ planned_end_at: fromDatetimeLocalValue(e.target.value) });
  });

  container.querySelector("#insp-desc").addEventListener("change", (e) => {
    savePatch({ description: e.target.value });
  });

  const startBtn = container.querySelector("#btn-insp-start");
  if (startBtn) {
    startBtn.addEventListener("click", () => {
      const activeStage = getActiveStage();
      if (activeStage) moveTaskToStage(task.id, activeStage.id, 0);
    });
  }

  const doneBtn = container.querySelector("#btn-insp-done");
  if (doneBtn) {
    doneBtn.addEventListener("click", () => {
      const doneStage = getStageByKind("done");
      if (doneStage) moveTaskToStage(task.id, doneStage.id);
    });
  }

  container.querySelector("#btn-insp-new-field").addEventListener("click", () => openFieldModal(null));

  // Standard dynamic field inputs
  container.querySelectorAll("[data-cf-key]").forEach((input) => {
    input.addEventListener("change", () => {
      const key = input.dataset.cfKey;
      const type = input.dataset.cfType;
      let val;
      if (type === "checkbox") val = input.checked;
      else if (type === "number") val = input.value === "" ? null : Number(input.value);
      else if (type === "datetime") val = fromDatetimeLocalValue(input.value);
      else val = input.value;
      savePatch({ custom_fields: { [key]: val } });
    });
  });

  // Multiselect toggle chips
  container.querySelectorAll("[data-cf-multi]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.cfMulti;
      const opt = btn.dataset.opt;
      const current = Array.isArray(task.custom_fields?.[key]) ? [...task.custom_fields[key]] : [];
      const idx = current.indexOf(opt);
      if (idx >= 0) current.splice(idx, 1);
      else current.push(opt);
      savePatch({ custom_fields: { [key]: current } });
    });
  });

  // Multiselect add new option
  container.querySelectorAll("[data-cf-multi-add]").forEach((input) => {
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      const val = input.value.trim();
      if (!val) return;
      const key = input.dataset.cfMultiAdd;
      const current = Array.isArray(task.custom_fields?.[key]) ? [...task.custom_fields[key]] : [];
      if (!current.includes(val)) current.push(val);
      savePatch({ custom_fields: { [key]: current } });
    });
  });

  // Painless Ad-hoc dynamic field insert right on task!
  const doAdhocInsert = async () => {
    const kEl = container.querySelector("#adhoc-key");
    const vEl = container.querySelector("#adhoc-val");
    const k = kEl.value.trim();
    const rawV = vEl.value.trim();
    if (!k) {
      showToast("請輸入新欄位名稱", "warning");
      return;
    }
    let parsedVal = rawV;
    if (rawV !== "" && !Number.isNaN(Number(rawV))) {
      parsedVal = Number(rawV);
    }
    await savePatch({ custom_fields: { [k]: parsedVal }, auto_register_fields: true });
    showToast(`✨ 已無痛新增欄位「${k}」並寫入資料庫`, "success");
  };

  container.querySelector("#btn-adhoc-insert").addEventListener("click", doAdhocInsert);
  container.querySelector("#adhoc-val").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      doAdhocInsert();
    }
  });

  // Tabs
  container.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      STATE.inspectorTab = btn.dataset.tab;
      renderRightPane();
    });
  });

  // Session timeline editor & quick delete
  const openTlBtn = container.querySelector("#btn-insp-timeline");
  if (openTlBtn) {
    openTlBtn.addEventListener("click", () => openTimelineEditorModal(task.id));
  }
  container.querySelectorAll("[data-edit-session]").forEach((btn) => {
    btn.addEventListener("click", () => openTimelineEditorModal(task.id, btn.dataset.editSession));
  });
  container.querySelectorAll("[data-del-session]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!confirm("確定刪除此工作時段？系統將自動重算任務累計耗時。")) return;
      try {
        await api(`/api/sessions/${encodeURIComponent(btn.dataset.delSession)}`, { method: "DELETE" });
        showToast("已刪除工作時段並重算耗時", "info");
        await loadBootstrap(true);
      } catch (err) {
        showToast(`刪除失敗：${err.message}`, "error");
      }
    });
  });

  // Session note inline edit
  container.querySelectorAll("[data-session-note]").forEach((input) => {
    input.addEventListener("keydown", async (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      await api(`/api/sessions/${encodeURIComponent(input.dataset.sessionNote)}`, {
        method: "PATCH",
        body: { note: input.value },
      });
      showToast("已更新時段備註", "success", 1800);
      input.blur();
    });
  });
}

// ---------------------------------------------------------------------------
// Modals: Create Task / Stage Manager / Custom Field Manager
// ---------------------------------------------------------------------------

function openModal(title, bodyHtml, wide = false) {
  const dlg = document.getElementById("modal-dialog");
  dlg.classList.toggle("modal-wide", Boolean(wide));
  document.getElementById("modal-title").textContent = title;
  document.getElementById("modal-body").innerHTML = bodyHtml;
  document.getElementById("modal-backdrop").classList.remove("hidden");
}

function closeModal() {
  document.getElementById("modal-dialog").classList.remove("modal-wide");
  document.getElementById("modal-backdrop").classList.add("hidden");
}

function openCreateTaskModal(defaultStageId = null) {
  const backlog = getStageByKind("backlog") || STATE.stages[0];
  const initialStage = defaultStageId || (backlog ? backlog.id : "");

  const stageOpts = STATE.stages.map(
    (s) => `<option value="${escapeHtml(s.id)}" ${s.id === initialStage ? "selected" : ""}>${escapeHtml(s.icon || "")} ${escapeHtml(s.name)}</option>`
  ).join("");

  const customFieldsInputs = STATE.fields.map((f) => {
    const keyAttr = escapeHtml(f.field_key);
    if (f.field_type === "checkbox") {
      return `
        <label style="display:flex;align-items:center;gap:8px;">
          <input type="checkbox" data-new-cf="${keyAttr}" data-type="checkbox" ${f.default_value ? "checked" : ""} />
          <span>${escapeHtml(f.label)}</span>
        </label>
      `;
    }
    if (f.field_type === "select") {
      const opts = [`<option value="">（未選擇）</option>`].concat(
        (f.options || []).map((o) => `<option value="${escapeHtml(o)}">${escapeHtml(o)}</option>`)
      ).join("");
      return `<div class="form-group"><label>${escapeHtml(f.label)}</label><select data-new-cf="${keyAttr}" data-type="select">${opts}</select></div>`;
    }
    if (f.field_type === "multiselect") {
      return `<div class="form-group"><label>${escapeHtml(f.label)}（逗號分隔）</label><input type="text" data-new-cf="${keyAttr}" data-type="multiselect" placeholder="${escapeHtml((f.options || []).join(", "))}" /></div>`;
    }
    const itype = f.field_type === "number" ? "number" : f.field_type === "date" ? "date" : f.field_type === "datetime" ? "datetime-local" : f.field_type === "url" ? "url" : "text";
    return `<div class="form-group"><label>${escapeHtml(f.label)}</label><input type="${itype}" ${itype === "number" ? 'step="any"' : ""} data-new-cf="${keyAttr}" data-type="${f.field_type}" /></div>`;
  }).join("");

  openModal("＋ 建立新任務卡片", `
    <form id="create-task-form" style="display:flex;flex-direction:column;gap:12px;">
      <div class="form-group">
        <label>任務標題 *</label>
        <input id="nt-title" type="text" required placeholder="例如：撰寫 API 規格文件" autofocus />
      </div>
      <div class="form-grid-2">
        <div class="form-group">
          <label>初始階段</label>
          <select id="nt-stage">${stageOpts}</select>
        </div>
        <div class="form-group">
          <label>優先級</label>
          <select id="nt-priority">
            <option value="urgent">🔴 緊急</option>
            <option value="high">🟠 高</option>
            <option value="medium" selected>🔵 中</option>
            <option value="low">⚪ 低</option>
          </select>
        </div>
      </div>
      <div class="form-grid-2">
        <div class="form-group">
          <label>預定開始時間</label>
          <input id="nt-start" type="datetime-local" />
        </div>
        <div class="form-group">
          <label>預定結束時間</label>
          <input id="nt-end" type="datetime-local" />
        </div>
      </div>
      <div class="form-group">
        <label>任務描述</label>
        <textarea id="nt-desc" placeholder="補充說明..."></textarea>
      </div>
      ${customFieldsInputs ? `<div class="inspector-block"><div class="block-title">動態欄位</div>${customFieldsInputs}</div>` : ""}
      <div class="modal-footer">
        <button type="button" class="btn btn-ghost" id="nt-cancel">取消</button>
        <button type="submit" class="btn btn-primary">建立任務</button>
      </div>
    </form>
  `);

  document.getElementById("nt-cancel").addEventListener("click", closeModal);
  document.getElementById("nt-title").focus();

  document.getElementById("create-task-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const title = document.getElementById("nt-title").value.trim();
    if (!title) return;

    const custom_fields = {};
    document.querySelectorAll("[data-new-cf]").forEach((el) => {
      const k = el.dataset.newCf;
      const t = el.dataset.type;
      if (t === "checkbox") {
        custom_fields[k] = el.checked;
      } else if (t === "number") {
        if (el.value !== "") custom_fields[k] = Number(el.value);
      } else if (t === "datetime") {
        if (el.value) custom_fields[k] = fromDatetimeLocalValue(el.value);
      } else if (t === "multiselect") {
        if (el.value.trim()) {
          custom_fields[k] = el.value.split(",").map((s) => s.trim()).filter(Boolean);
        }
      } else if (el.value.trim()) {
        custom_fields[k] = el.value.trim();
      }
    });

    try {
      const res = await api("/api/tasks", {
        method: "POST",
        body: {
          title,
          stage_id: document.getElementById("nt-stage").value,
          priority: document.getElementById("nt-priority").value,
          description: document.getElementById("nt-desc").value,
          planned_start_at: fromDatetimeLocalValue(document.getElementById("nt-start").value),
          planned_end_at: fromDatetimeLocalValue(document.getElementById("nt-end").value),
          custom_fields,
        },
      });
      closeModal();
      STATE.selectedTaskId = res.task.id;
      showToast(`已建立任務「${res.task.title}」`, "success");
      await loadBootstrap(true);
    } catch (err) {
      showToast(`建立失敗：${err.message}`, "error");
    }
  });
}

function openCreateSubtaskModal(parentTask) {
  const backlog = getStageByKind("backlog") || STATE.stages[0];
  const initialStage = backlog ? backlog.id : "";
  const stageOpts = STATE.stages.map(
    (s) => `<option value="${escapeHtml(s.id)}" ${s.id === initialStage ? "selected" : ""}>${escapeHtml(s.icon || "")} ${escapeHtml(s.name)}</option>`
  ).join("");

  const existingSubs = getSubtasksFor(parentTask.id);
  const existingHint = existingSubs.length > 0
    ? `目前已拆出 ${existingSubs.length} 個子任務`
    : "將中大型任務拆成多個可獨立調整狀態的小項目";

  openModal(`📑 新增子任務 · ${parentTask.title}`, `
    <form id="create-subtask-form" style="display:flex;flex-direction:column;gap:12px;">
      <div class="hint-text">母任務：<strong>${escapeHtml(parentTask.title)}</strong>（${existingHint}）</div>
      <div class="form-group">
        <label>子任務名稱 *</label>
        <input id="nsub-title" type="text" required placeholder="例如：設計 API 規格、補齊單元測試..." autofocus />
      </div>
      <div class="form-grid-2">
        <div class="form-group">
          <label>初始狀態 / 階段（隨時可改）</label>
          <select id="nsub-stage">${stageOpts}</select>
        </div>
        <div class="form-group">
          <label>優先級</label>
          <select id="nsub-priority">
            <option value="urgent">🔴 緊急</option>
            <option value="high">🟠 高</option>
            <option value="medium" selected>🔵 中</option>
            <option value="low">⚪ 低</option>
          </select>
        </div>
      </div>
      <div class="form-group">
        <label>補充說明（選填）</label>
        <textarea id="nsub-desc" placeholder="可紀錄此小項目的驗收標準或細節..."></textarea>
      </div>
      <div class="modal-footer" style="justify-content:space-between;">
        <button type="button" class="btn btn-subtle" id="nsub-add-more">＋ 新增並繼續拆下一個</button>
        <div style="display:flex;gap:8px;">
          <button type="button" class="btn btn-ghost" id="nsub-cancel">取消</button>
          <button type="submit" class="btn btn-primary">建立子任務</button>
        </div>
      </div>
    </form>
  `);

  const titleInput = document.getElementById("nsub-title");
  titleInput.focus();
  document.getElementById("nsub-cancel").addEventListener("click", closeModal);

  const submitSubtask = async (keepOpen) => {
    const title = titleInput.value.trim();
    if (!title) {
      titleInput.focus();
      return;
    }
    try {
      await api("/api/tasks", {
        method: "POST",
        body: {
          title,
          parent_task_id: parentTask.id,
          stage_id: document.getElementById("nsub-stage").value,
          priority: document.getElementById("nsub-priority").value,
          description: document.getElementById("nsub-desc").value,
        },
      });
      STATE.collapsedSubtasks.delete(parentTask.id);
      showToast(`📑 已新增子任務「${title}」`, "success", 2400);
      await loadBootstrap(true);
      if (keepOpen) {
        titleInput.value = "";
        document.getElementById("nsub-desc").value = "";
        titleInput.focus();
      } else {
        closeModal();
      }
    } catch (err) {
      showToast(`建立子任務失敗：${err.message}`, "error");
    }
  };

  document.getElementById("nsub-add-more").addEventListener("click", () => submitSubtask(true));
  document.getElementById("create-subtask-form").addEventListener("submit", (e) => {
    e.preventDefault();
    submitSubtask(false);
  });
}

// ---------------------------------------------------------------------------
// Interactive Time-Segment Editor & Non-Completed Comparison Timeline Modal
// ---------------------------------------------------------------------------

function toLocalDateStr(d) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function msToLocalIso(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const absMin = Math.abs(offsetMin);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(Math.floor(absMin / 60))}:${pad(absMin % 60)}`
  );
}

function formatHHMM(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function openTimelineEditorModal(taskId, initialSessionId = null) {
  const taskRes = await api(`/api/tasks/${encodeURIComponent(taskId)}`);
  let task = taskRes.task;
  const activeStage = getActiveStage();
  if (activeStage && task.stage_id === activeStage.id && !task.parent_task_id) {
    showToast("此任務目前正在「現在進行中」，請先移出進行中（拿下）後再編輯時間段", "warning", 4200);
    return;
  }

  const closedSessions = () => (task.sessions || []).filter((s) => Boolean(s.ended_at));

  // Choose initial segment or draft new segment
  let selectedId = null; // null => creating a new draft segment
  let draftStartMs = 0;
  let draftEndMs = 0;
  let draftNote = "";

  const initDraftRange = (dateStr, centerHour = null) => {
    const base = new Date(`${dateStr}T00:00:00`);
    const now = new Date();
    const h = centerHour !== null ? centerHour : (dateStr === toLocalDateStr(now) ? Math.max(0, now.getHours() - 1) : 9);
    const s = new Date(base.getTime() + h * 3600000);
    draftStartMs = s.getTime();
    draftEndMs = draftStartMs + 3600000;
    draftNote = "";
  };

  const closedList = closedSessions();
  const initialSess = initialSessionId
    ? closedList.find((s) => s.id === initialSessionId)
    : closedList[0];

  let viewDate = toLocalDateStr(new Date());
  if (initialSess) {
    selectedId = initialSess.id;
    draftStartMs = new Date(initialSess.started_at).getTime();
    draftEndMs = new Date(initialSess.ended_at).getTime();
    draftNote = initialSess.note || "";
    viewDate = toLocalDateStr(new Date(draftStartMs));
  } else {
    selectedId = null;
    initDraftRange(viewDate);
  }

  const tlState = {
    unit: "min",        // "min" | "hour"
    step: 10,           // 1 | 10
    viewRange: "work",  // "full" (0-24) | "work" (7-22) | "am" (6-14) | "pm" (12-22)
    overrideConflicts: true,
    timelineSessions: [],
  };

  const RANGE_BOUNDS = {
    full: [0, 24],
    work: [7, 22],
    am: [6, 14],
    pm: [12, 22],
  };

  const loadTimelineData = async () => {
    const [tData, tlData] = await Promise.all([
      api(`/api/tasks/${encodeURIComponent(taskId)}`),
      api(`/api/timeline?date=${encodeURIComponent(viewDate)}&task_id=${encodeURIComponent(taskId)}`),
    ]);
    task = tData.task;
    tlState.timelineSessions = tlData.sessions || [];
  };

  const getStepMs = (overrideStep = null) => {
    const mult = overrideStep !== null ? overrideStep : tlState.step;
    return mult * (tlState.unit === "hour" ? 3600000 : 60000);
  };

  const getSnapMs = () => {
    if (tlState.unit === "min") return tlState.step * 60000;
    return tlState.step === 10 ? 3600000 : 900000; // 1h -> snap 15m, 10h -> snap 1h
  };

  const computeLiveConflicts = () => {
    const conflicts = [];
    for (const s of tlState.timelineSessions) {
      if (s.id === selectedId) continue;
      if (s.is_running || !s.ended_at) continue;
      if (s.stage_kind === "done" && s.task_id !== taskId) continue;
      const oStart = new Date(s.started_at).getTime();
      const oEnd = new Date(s.ended_at).getTime();
      const overlapStart = Math.max(draftStartMs, oStart);
      const overlapEnd = Math.min(draftEndMs, oEnd);
      if (overlapEnd > overlapStart) {
        conflicts.push({
          session: s,
          overlapStart,
          overlapEnd,
          overlapMinutes: Math.max(1, Math.round((overlapEnd - overlapStart) / 60000)),
        });
      }
    }
    return conflicts;
  };

  const renderModalContent = () => {
    const [startHour, endHour] = RANGE_BOUNDS[tlState.viewRange] || [0, 24];
    const dayMidnightMs = new Date(`${viewDate}T00:00:00`).getTime();
    const winStartMs = dayMidnightMs + startHour * 3600000;
    const winEndMs = dayMidnightMs + endHour * 3600000;
    const winSpanMs = winEndMs - winStartMs;

    const toPct = (ms) => ((ms - winStartMs) / winSpanMs) * 100;
    const clampPct = (p) => Math.max(0, Math.min(100, p));

    const allOwnClosed = closedSessions();
    const conflicts = computeLiveConflicts();
    const conflictSessionIds = new Set(conflicts.map((c) => c.session.id));

    // Group OTHER non-completed tasks that have sessions on this day
    const otherTracksMap = new Map();
    for (const s of tlState.timelineSessions) {
      if (s.task_id === taskId) continue;
      if (!otherTracksMap.has(s.task_id)) {
        otherTracksMap.set(s.task_id, {
          task_id: s.task_id,
          task_title: s.task_title,
          stage_name: s.stage_name,
          stage_color: s.stage_color || "#6366f1",
          sessions: [],
        });
      }
      otherTracksMap.get(s.task_id).sessions.push(s);
    }

    // Build hour ruler ticks
    const hourStep = (endHour - startHour) > 16 ? 2 : 1;
    let rulerHtml = "";
    let gridLinesHtml = "";
    for (let h = startHour; h <= endHour; h += hourStep) {
      const pct = ((h - startHour) / (endHour - startHour)) * 100;
      if (h < endHour) {
        rulerHtml += `<div class="tl-tick mono" style="left:${pct}%">${String(h).padStart(2, "0")}:00</div>`;
      }
      gridLinesHtml += `<div class="tl-gridline" style="left:${pct}%"></div>`;
    }

    const nowMs = Date.now();
    const nowLineHtml = nowMs >= winStartMs && nowMs <= winEndMs
      ? `<div class="tl-now-line" style="left:${toPct(nowMs)}%" title="現在時間"></div>`
      : "";

    // Build current task track bars
    let ownBarsHtml = "";
    for (const s of tlState.timelineSessions) {
      if (s.task_id !== taskId || s.id === selectedId || !s.ended_at) continue;
      const sMs = new Date(s.started_at).getTime();
      const eMs = new Date(s.ended_at).getTime();
      if (eMs <= winStartMs || sMs >= winEndMs) continue;
      const left = clampPct(toPct(sMs));
      const right = clampPct(toPct(eMs));
      const w = Math.max(0.8, right - left);
      const isConf = conflictSessionIds.has(s.id);
      ownBarsHtml += `
        <div class="tl-bar own-inactive ${isConf ? "has-conflict" : ""}" data-tl-pick-seg="${escapeHtml(s.id)}"
             style="left:${left}%;width:${w}%;" title="點擊切換編輯此段：${formatHHMM(sMs)}–${formatHHMM(eMs)}">
          ${formatHHMM(sMs)}–${formatHHMM(eMs)}
        </div>
      `;
    }

    // Active editing / draft bar
    if (draftEndMs > winStartMs && draftStartMs < winEndMs) {
      const left = clampPct(toPct(draftStartMs));
      const right = clampPct(toPct(draftEndMs));
      const w = Math.max(1.5, right - left);
      ownBarsHtml += `
        <div id="tl-active-bar" class="tl-bar own-editing ${selectedId === null ? "is-draft" : ""}"
             style="left:${left}%;width:${w}%;" title="拖曳本體平移時間，拖曳左右邊緣調整起訖時間">
          <div class="tl-handle tl-handle-left" data-tl-drag="left" title="拖曳調整開始時間">⋮</div>
          <span class="mono" style="pointer-events:none;">${formatHHMM(draftStartMs)}–${formatHHMM(draftEndMs)}</span>
          <div class="tl-handle tl-handle-right" data-tl-drag="right" title="拖曳調整結束時間">⋮</div>
        </div>
      `;
    }

    // Render conflict overlays on current track
    for (const c of conflicts) {
      if (c.overlapEnd <= winStartMs || c.overlapStart >= winEndMs) continue;
      const left = clampPct(toPct(c.overlapStart));
      const right = clampPct(toPct(c.overlapEnd));
      ownBarsHtml += `<div class="tl-conflict-overlay" style="left:${left}%;width:${Math.max(0.6, right - left)}%"></div>`;
    }

    // Build comparison tracks for other non-completed tasks
    let otherTracksHtml = "";
    if (otherTracksMap.size === 0) {
      otherTracksHtml = `
        <div class="tl-track-row">
          <div class="tl-label-cell"><span class="tl-label-sub">其他非已完成任務</span></div>
          <div class="tl-track-canvas" style="display:flex;align-items:center;padding-left:12px;color:var(--text-muted);font-size:12px;">
            ${gridLinesHtml}${nowLineHtml}
            <span style="z-index:2;">此日期尚無其他非已完成任務的工作時段</span>
          </div>
        </div>
      `;
    } else {
      for (const trk of otherTracksMap.values()) {
        let bars = "";
        for (const s of trk.sessions) {
          const sMs = new Date(s.started_at).getTime();
          const eMs = new Date(s.effective_ended_at || s.ended_at).getTime();
          if (eMs <= winStartMs || sMs >= winEndMs) continue;
          const left = clampPct(toPct(sMs));
          const right = clampPct(toPct(eMs));
          const isConf = conflictSessionIds.has(s.id);
          bars += `
            <div class="tl-bar other-task ${isConf ? "has-conflict" : ""}"
                 style="left:${left}%;width:${Math.max(0.8, right - left)}%;background:${escapeHtml(trk.stage_color)};"
                 title="${escapeHtml(trk.task_title)} (${formatHHMM(sMs)}–${s.is_running ? "進行中" : formatHHMM(eMs)})${isConf ? " ⚠️ 重疊衝突" : ""}">
              ${formatHHMM(sMs)}–${s.is_running ? "進行中" : formatHHMM(eMs)}
            </div>
          `;
        }
        otherTracksHtml += `
          <div class="tl-track-row">
            <div class="tl-label-cell">
              <div class="tl-label-title" title="${escapeHtml(trk.task_title)}">${escapeHtml(trk.task_title)}</div>
              <div class="tl-label-sub"><span style="color:${escapeHtml(trk.stage_color)}">●</span> ${escapeHtml(trk.stage_name)}</div>
            </div>
            <div class="tl-track-canvas">${gridLinesHtml}${nowLineHtml}${bars}</div>
          </div>
        `;
      }
    }

    // Segment pills strip (each segment independently editable!)
    const segPillsHtml = allOwnClosed.map((s, idx) => {
      const sMs = new Date(s.started_at).getTime();
      const eMs = new Date(s.ended_at).getTime();
      const dStr = toLocalDateStr(new Date(sMs)).slice(5);
      return `
        <button type="button" class="tl-seg-pill ${selectedId === s.id ? "active" : ""}" data-seg-select="${escapeHtml(s.id)}">
          <span class="mono">#${idx + 1}</span>
          <span class="mono">${dStr} ${formatHHMM(sMs)}–${formatHHMM(eMs)}</span>
          <span style="color:var(--text-muted)">(${formatDurationCompact(s.duration_seconds)})</span>
        </button>
      `;
    }).join("");

    const unitLabel = tlState.unit === "hour" ? "時" : "分";
    const durSecs = Math.max(0, Math.floor((draftEndMs - draftStartMs) / 1000));

    const conflictBannerHtml = conflicts.length > 0
      ? `
        <div class="tl-conflict-banner">
          <div><strong>⚠️ 偵測到 ${conflicts.length} 段時間衝突（新時段可覆蓋舊時段）：</strong></div>
          ${conflicts.map((c) => `
            <div class="mono" style="font-size:11.5px;">
              • 「${escapeHtml(c.session.task_title)}」 ${formatHHMM(new Date(c.session.started_at).getTime())}–${formatHHMM(new Date(c.session.ended_at).getTime())}（重疊約 ${c.overlapMinutes} 分鐘）
            </div>
          `).join("")}
          <label style="display:flex;align-items:center;gap:6px;margin-top:4px;cursor:pointer;color:var(--text-primary);">
            <input id="tl-override-chk" type="checkbox" ${tlState.overrideConflicts ? "checked" : ""} />
            <span>儲存時以新修改的時間段<strong>自動覆蓋／裁切／分割</strong>上述舊時段</span>
          </label>
        </div>
      `
      : `<div class="tl-ok-banner">✓ 與其他非已完成任務目前無時間重疊衝突</div>`;

    openModal(`🕒 工作時間軸與多時段編輯 · ${task.title}`, `
      <div class="tl-toolbar">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <button id="tl-prev-day" type="button" class="btn btn-sm btn-ghost">◀ 前一天</button>
          <input id="tl-date-picker" type="date" value="${escapeHtml(viewDate)}" style="padding:4px 8px;" />
          <button id="tl-today" type="button" class="btn btn-sm btn-ghost">今天</button>
          <button id="tl-next-day" type="button" class="btn btn-sm btn-ghost">後一天 ▶</button>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <div class="tl-btn-group">
            <button type="button" class="btn btn-sm ${tlState.viewRange === "full" ? "btn-primary" : "btn-ghost"}" data-tl-range="full">全天</button>
            <button type="button" class="btn btn-sm ${tlState.viewRange === "work" ? "btn-primary" : "btn-ghost"}" data-tl-range="work">07–22</button>
            <button type="button" class="btn btn-sm ${tlState.viewRange === "am" ? "btn-primary" : "btn-ghost"}" data-tl-range="am">上午</button>
            <button type="button" class="btn btn-sm ${tlState.viewRange === "pm" ? "btn-primary" : "btn-ghost"}" data-tl-range="pm">下午</button>
          </div>
          <button id="tl-add-new-seg" type="button" class="btn btn-sm btn-success">＋ 新增一段時間</button>
        </div>
      </div>

      <!-- Multi-segment independent selector -->
      <div class="tl-seg-strip">
        <span class="hint-text" style="margin:0;">此任務時段（各段獨立調整）：</span>
        ${segPillsHtml || `<span class="hint-text" style="margin:0;">尚無歷史時段</span>`}
        ${selectedId === null ? `<span class="tl-seg-pill draft active">✨ 新時間段（尚未儲存）</span>` : ""}
      </div>

      <!-- Interactive Comparison Timeline -->
      <div class="tl-board">
        <div class="tl-ruler-row">
          <div class="tl-label-cell" style="background:var(--bg-elevated);font-weight:700;color:var(--text-secondary);">任務時間軸對照</div>
          <div class="tl-ruler-canvas">${rulerHtml}</div>
        </div>
        <div class="tl-track-row is-current">
          <div class="tl-label-cell">
            <div class="tl-label-title" style="color:var(--accent);">★ ${escapeHtml(task.title)}</div>
            <div class="tl-label-sub">可拖曳條狀平移 / 拉左右邊縮放</div>
          </div>
          <div id="tl-current-canvas" class="tl-track-canvas" data-win-start="${winStartMs}" data-win-end="${winEndMs}">
            ${gridLinesHtml}${nowLineHtml}${ownBarsHtml}
          </div>
        </div>
        ${otherTracksHtml}
      </div>

      <!-- Precision +/- Time Controls (Hours / Minutes & 1 / 10 steps) -->
      <div class="tl-controls-card">
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <span class="block-title">⏱ 精準加減時間控制</span>
            <div class="tl-btn-group" title="切換時間單位：分鐘或小時">
              <button type="button" class="btn btn-sm ${tlState.unit === "min" ? "btn-primary" : "btn-ghost"}" data-tl-unit="min">分鐘</button>
              <button type="button" class="btn btn-sm ${tlState.unit === "hour" ? "btn-primary" : "btn-ghost"}" data-tl-unit="hour">小時</button>
            </div>
            <div class="tl-btn-group" title="切換主要調整檔位：1 檔或 10 檔">
              <button type="button" class="btn btn-sm ${tlState.step === 1 ? "btn-primary" : "btn-ghost"}" data-tl-step="1">1 檔</button>
              <button type="button" class="btn btn-sm ${tlState.step === 10 ? "btn-primary" : "btn-ghost"}" data-tl-step="10">10 檔</button>
            </div>
          </div>
          <div class="mono" style="font-size:13px;font-weight:700;color:var(--accent);">
            本段時長：${formatDuration(durSecs)}（步進 ±${tlState.step} ${unitLabel}）
          </div>
        </div>

        <div class="tl-nudge-row">
          <span class="tl-nudge-label">開始時間</span>
          <button type="button" class="tl-step-btn ${tlState.step === 10 ? "primary-step" : ""}" data-nudge="start" data-dir="-1" data-mult="10">-10${unitLabel}</button>
          <button type="button" class="tl-step-btn ${tlState.step === 1 ? "primary-step" : ""}" data-nudge="start" data-dir="-1" data-mult="1">-1${unitLabel}</button>
          <input id="tl-input-start" type="datetime-local" value="${toDatetimeLocalValue(msToLocalIso(draftStartMs))}" />
          <button type="button" class="tl-step-btn ${tlState.step === 1 ? "primary-step" : ""}" data-nudge="start" data-dir="1" data-mult="1">+1${unitLabel}</button>
          <button type="button" class="tl-step-btn ${tlState.step === 10 ? "primary-step" : ""}" data-nudge="start" data-dir="1" data-mult="10">+10${unitLabel}</button>
        </div>

        <div class="tl-nudge-row">
          <span class="tl-nudge-label">結束時間</span>
          <button type="button" class="tl-step-btn ${tlState.step === 10 ? "primary-step" : ""}" data-nudge="end" data-dir="-1" data-mult="10">-10${unitLabel}</button>
          <button type="button" class="tl-step-btn ${tlState.step === 1 ? "primary-step" : ""}" data-nudge="end" data-dir="-1" data-mult="1">-1${unitLabel}</button>
          <input id="tl-input-end" type="datetime-local" value="${toDatetimeLocalValue(msToLocalIso(draftEndMs))}" />
          <button type="button" class="tl-step-btn ${tlState.step === 1 ? "primary-step" : ""}" data-nudge="end" data-dir="1" data-mult="1">+1${unitLabel}</button>
          <button type="button" class="tl-step-btn ${tlState.step === 10 ? "primary-step" : ""}" data-nudge="end" data-dir="1" data-mult="10">+10${unitLabel}</button>
        </div>

        <div class="tl-nudge-row">
          <span class="tl-nudge-label">整段平移</span>
          <button type="button" class="tl-step-btn ${tlState.step === 10 ? "primary-step" : ""}" data-nudge="both" data-dir="-1" data-mult="10">◀ -10${unitLabel}</button>
          <button type="button" class="tl-step-btn ${tlState.step === 1 ? "primary-step" : ""}" data-nudge="both" data-dir="-1" data-mult="1">◀ -1${unitLabel}</button>
          <button type="button" class="tl-step-btn ${tlState.step === 1 ? "primary-step" : ""}" data-nudge="both" data-dir="1" data-mult="1">+1${unitLabel} ▶</button>
          <button type="button" class="tl-step-btn ${tlState.step === 10 ? "primary-step" : ""}" data-nudge="both" data-dir="1" data-mult="10">+10${unitLabel} ▶</button>
          <input id="tl-input-note" type="text" style="flex:1;min-width:160px;" placeholder="此時段備註（選填）..." value="${escapeHtml(draftNote)}" />
        </div>
      </div>

      ${conflictBannerHtml}

      <div class="modal-footer" style="justify-content:space-between;">
        <div>
          ${selectedId !== null ? `<button id="tl-btn-delete" type="button" class="btn btn-danger">🗑 刪除此時段</button>` : ""}
        </div>
        <div style="display:flex;gap:8px;">
          <button id="tl-btn-close" type="button" class="btn btn-ghost">關閉</button>
          <button id="tl-btn-save" type="button" class="btn btn-primary">
            ${selectedId === null ? "💾 新增此時間段" : "💾 儲存修改"}${conflicts.length > 0 && tlState.overrideConflicts ? "（覆蓋衝突）" : ""}
          </button>
        </div>
      </div>
    `, true);

    bindTimelineModalEvents();
  };

  const bindTimelineModalEvents = () => {
    const body = document.getElementById("modal-body");

    const shiftViewDate = async (deltaDays) => {
      const d = new Date(`${viewDate}T12:00:00`);
      d.setDate(d.getDate() + deltaDays);
      viewDate = toLocalDateStr(d);
      await loadTimelineData();
      renderModalContent();
    };

    body.querySelector("#tl-prev-day").addEventListener("click", () => shiftViewDate(-1));
    body.querySelector("#tl-next-day").addEventListener("click", () => shiftViewDate(1));
    body.querySelector("#tl-today").addEventListener("click", async () => {
      viewDate = toLocalDateStr(new Date());
      await loadTimelineData();
      renderModalContent();
    });
    body.querySelector("#tl-date-picker").addEventListener("change", async (e) => {
      if (!e.target.value) return;
      viewDate = e.target.value;
      await loadTimelineData();
      renderModalContent();
    });

    body.querySelectorAll("[data-tl-range]").forEach((btn) => {
      btn.addEventListener("click", () => {
        tlState.viewRange = btn.dataset.tlRange;
        renderModalContent();
      });
    });

    body.querySelectorAll("[data-tl-unit]").forEach((btn) => {
      btn.addEventListener("click", () => {
        tlState.unit = btn.dataset.tlUnit;
        renderModalContent();
      });
    });

    body.querySelectorAll("[data-tl-step]").forEach((btn) => {
      btn.addEventListener("click", () => {
        tlState.step = Number(btn.dataset.tlStep);
        renderModalContent();
      });
    });

    // Switch between existing segments of this task independently
    const pickSegment = async (segId) => {
      const found = closedSessions().find((s) => s.id === segId);
      if (!found) return;
      selectedId = found.id;
      draftStartMs = new Date(found.started_at).getTime();
      draftEndMs = new Date(found.ended_at).getTime();
      draftNote = found.note || "";
      const segDate = toLocalDateStr(new Date(draftStartMs));
      if (segDate !== viewDate) {
        viewDate = segDate;
        await loadTimelineData();
      }
      renderModalContent();
    };

    body.querySelectorAll("[data-seg-select]").forEach((btn) => {
      btn.addEventListener("click", () => pickSegment(btn.dataset.segSelect));
    });
    body.querySelectorAll("[data-tl-pick-seg]").forEach((bar) => {
      bar.addEventListener("click", (e) => {
        e.stopPropagation();
        pickSegment(bar.dataset.tlPickSeg);
      });
    });

    // Add new independent segment
    body.querySelector("#tl-add-new-seg").addEventListener("click", () => {
      selectedId = null;
      // Place after the latest segment on viewDate if one exists, otherwise default hour
      const daySegs = tlState.timelineSessions
        .filter((s) => s.ended_at)
        .sort((a, b) => new Date(b.ended_at).getTime() - new Date(a.ended_at).getTime());
      if (daySegs.length > 0) {
        draftStartMs = new Date(daySegs[0].ended_at).getTime();
        draftEndMs = draftStartMs + 3600000;
        draftNote = "";
      } else {
        initDraftRange(viewDate);
      }
      renderModalContent();
    });

    // +/- Precision nudging
    body.querySelectorAll("[data-nudge]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const target = btn.dataset.nudge;
        const dir = Number(btn.dataset.dir);
        const mult = Number(btn.dataset.mult);
        const delta = dir * getStepMs(mult);

        if (target === "start") {
          const next = draftStartMs + delta;
          if (next < draftEndMs - 60000) draftStartMs = next;
          else draftStartMs = draftEndMs - 60000;
        } else if (target === "end") {
          const next = draftEndMs + delta;
          if (next > draftStartMs + 60000) draftEndMs = next;
          else draftEndMs = draftStartMs + 60000;
        } else if (target === "both") {
          draftStartMs += delta;
          draftEndMs += delta;
        }

        const newDate = toLocalDateStr(new Date(draftStartMs));
        if (newDate !== viewDate) {
          viewDate = newDate;
          await loadTimelineData();
        }
        renderModalContent();
      });
    });

    // Direct datetime-local inputs
    body.querySelector("#tl-input-start").addEventListener("change", async (e) => {
      const ms = new Date(e.target.value).getTime();
      if (!Number.isNaN(ms)) {
        draftStartMs = ms;
        if (draftEndMs <= draftStartMs) draftEndMs = draftStartMs + 1800000;
        const newDate = toLocalDateStr(new Date(draftStartMs));
        if (newDate !== viewDate) {
          viewDate = newDate;
          await loadTimelineData();
        }
        renderModalContent();
      }
    });
    body.querySelector("#tl-input-end").addEventListener("change", (e) => {
      const ms = new Date(e.target.value).getTime();
      if (!Number.isNaN(ms) && ms > draftStartMs) {
        draftEndMs = ms;
        renderModalContent();
      } else {
        showToast("結束時間必須晚於開始時間", "warning", 2200);
        renderModalContent();
      }
    });
    body.querySelector("#tl-input-note").addEventListener("input", (e) => {
      draftNote = e.target.value;
    });

    const ovChk = body.querySelector("#tl-override-chk");
    if (ovChk) {
      ovChk.addEventListener("change", () => {
        tlState.overrideConflicts = ovChk.checked;
        renderModalContent();
      });
    }

    // Drag & Resize directly on the timeline track!
    const canvas = body.querySelector("#tl-current-canvas");
    const activeBar = body.querySelector("#tl-active-bar");
    if (canvas && activeBar) {
      const winStartMs = Number(canvas.dataset.winStart);
      const winEndMs = Number(canvas.dataset.winEnd);
      const winSpanMs = winEndMs - winStartMs;

      activeBar.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const mode = e.target.dataset.tlDrag || "move"; // "move" | "left" | "right"
        const rect = canvas.getBoundingClientRect();
        const origX = e.clientX;
        const origStart = draftStartMs;
        const origEnd = draftEndMs;
        const snapMs = getSnapMs();

        const onMove = (ev) => {
          const dxPx = ev.clientX - origX;
          const rawDeltaMs = (dxPx / rect.width) * winSpanMs;
          const snappedDelta = Math.round(rawDeltaMs / snapMs) * snapMs;

          if (mode === "move") {
            draftStartMs = origStart + snappedDelta;
            draftEndMs = origEnd + snappedDelta;
          } else if (mode === "left") {
            draftStartMs = Math.min(origEnd - 60000, origStart + snappedDelta);
          } else if (mode === "right") {
            draftEndMs = Math.max(origStart + 60000, origEnd + snappedDelta);
          }
          renderModalContent();
        };

        const onUp = () => {
          window.removeEventListener("mousemove", onMove);
          window.removeEventListener("mouseup", onUp);
        };

        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
      });
    }

    // Click empty space on current task track to place a new 1-hour segment there
    if (canvas) {
      canvas.addEventListener("dblclick", (e) => {
        if (e.target.closest(".tl-bar")) return;
        const rect = canvas.getBoundingClientRect();
        const winStartMs = Number(canvas.dataset.winStart);
        const winEndMs = Number(canvas.dataset.winEnd);
        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        const snapMs = getSnapMs();
        const clickedMs = winStartMs + Math.round((ratio * (winEndMs - winStartMs)) / snapMs) * snapMs;
        selectedId = null;
        draftStartMs = clickedMs;
        draftEndMs = clickedMs + 3600000;
        draftNote = "";
        renderModalContent();
      });
    }

    body.querySelector("#tl-btn-close").addEventListener("click", closeModal);

    // Delete current segment
    const delBtn = body.querySelector("#tl-btn-delete");
    if (delBtn && selectedId !== null) {
      delBtn.addEventListener("click", async () => {
        if (!confirm("確定刪除此時間段？")) return;
        try {
          await api(`/api/sessions/${encodeURIComponent(selectedId)}`, { method: "DELETE" });
          showToast("已刪除時間段並重算累計工時", "info");
          await loadTimelineData();
          await loadBootstrap(true);
          const remaining = closedSessions();
          if (remaining.length > 0) {
            selectedId = remaining[0].id;
            draftStartMs = new Date(remaining[0].started_at).getTime();
            draftEndMs = new Date(remaining[0].ended_at).getTime();
            draftNote = remaining[0].note || "";
          } else {
            selectedId = null;
            initDraftRange(viewDate);
          }
          renderModalContent();
        } catch (err) {
          showToast(`刪除失敗：${err.message}`, "error");
        }
      });
    }

    // Save (Create or Update with conflict override!)
    body.querySelector("#tl-btn-save").addEventListener("click", async () => {
      if (draftEndMs <= draftStartMs) {
        showToast("結束時間必須晚於開始時間", "error");
        return;
      }
      const payload = {
        started_at: msToLocalIso(draftStartMs),
        ended_at: msToLocalIso(draftEndMs),
        note: draftNote,
        override_conflicts: tlState.overrideConflicts,
      };
      try {
        let res;
        if (selectedId === null) {
          res = await api(`/api/tasks/${encodeURIComponent(taskId)}/sessions`, {
            method: "POST",
            body: payload,
          });
          selectedId = res.session.id;
        } else {
          res = await api(`/api/sessions/${encodeURIComponent(selectedId)}`, {
            method: "PATCH",
            body: payload,
          });
        }
        const ovCount = (res.overridden_sessions || []).length;
        if (ovCount > 0) {
          const names = Array.from(new Set(res.overridden_sessions.map((x) => `「${x.task_title}」`))).join("、");
          showToast(`✅ 已儲存時間段，並自動覆蓋調整了 ${names} 共 ${ovCount} 段重疊時段！`, "warning", 4800);
        } else {
          showToast("✅ 已儲存工作時間段並更新累計耗時", "success");
        }
        await loadTimelineData();
        await loadBootstrap(true);
        renderModalContent();
      } catch (err) {
        showToast(`儲存時間段失敗：${err.message}`, "error", 4800);
      }
    });
  };

  await loadTimelineData();
  renderModalContent();
}

function openStageModal(stage = null) {
  const isEdit = Boolean(stage);
  let selectedColor = stage ? stage.color : "#8b5cf6";

  const swatches = COLOR_PRESETS.map(
    (c) => `<button type="button" class="color-swatch ${c === selectedColor ? "selected" : ""}" style="background:${c}" data-color="${c}"></button>`
  ).join("");

  openModal(isEdit ? `編輯階段：${stage.name}` : "＋ 新增自定義階段", `
    <form id="stage-form" style="display:flex;flex-direction:column;gap:12px;">
      <div class="form-grid-2">
        <div class="form-group">
          <label>階段名稱 *</label>
          <input id="st-name" type="text" required value="${escapeHtml(stage ? stage.name : "")}" placeholder="例如：審核中、測試中" />
        </div>
        <div class="form-group">
          <label>圖示 (Emoji)</label>
          <input id="st-icon" type="text" value="${escapeHtml(stage ? stage.icon : "📌")}" maxlength="4" />
        </div>
      </div>
      <div class="form-group">
        <label>階段色標</label>
        <div class="color-palette">${swatches}</div>
      </div>
      ${isEdit && stage.is_system ? `<div class="hint-text">此為系統內建核心階段（可改名改色，無法刪除）。</div>` : ""}
      <div class="modal-footer" style="justify-content:space-between;">
        <div>
          ${isEdit && !stage.is_system ? `<button type="button" id="st-delete" class="btn btn-danger">🗑 刪除此階段</button>` : ""}
        </div>
        <div style="display:flex;gap:8px;">
          <button type="button" class="btn btn-ghost" id="st-cancel">取消</button>
          <button type="submit" class="btn btn-primary">${isEdit ? "儲存變更" : "新增階段"}</button>
        </div>
      </div>
    </form>
  `);

  document.querySelectorAll(".color-swatch").forEach((sw) => {
    sw.addEventListener("click", () => {
      selectedColor = sw.dataset.color;
      document.querySelectorAll(".color-swatch").forEach((x) => x.classList.remove("selected"));
      sw.classList.add("selected");
    });
  });

  document.getElementById("st-cancel").addEventListener("click", closeModal);

  const delBtn = document.getElementById("st-delete");
  if (delBtn) {
    delBtn.addEventListener("click", async () => {
      if (!confirm(`確定刪除階段「${stage.name}」？此階段內的任務將自動移回「待辦」。`)) return;
      await api(`/api/stages/${encodeURIComponent(stage.id)}`, { method: "DELETE" });
      closeModal();
      showToast(`已刪除階段「${stage.name}」`, "info");
      await loadBootstrap(true);
    });
  }

  document.getElementById("stage-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const payload = {
      name: document.getElementById("st-name").value.trim(),
      icon: document.getElementById("st-icon").value.trim() || "📌",
      color: selectedColor,
    };
    try {
      if (isEdit) {
        await api(`/api/stages/${encodeURIComponent(stage.id)}`, { method: "PATCH", body: payload });
        showToast(`已更新階段「${payload.name}」`, "success");
      } else {
        await api("/api/stages", { method: "POST", body: payload });
        showToast(`已新增自定義階段「${payload.name}」`, "success");
      }
      closeModal();
      await loadBootstrap(true);
    } catch (err) {
      showToast(`操作失敗：${err.message}`, "error");
    }
  });
}

function openFieldModal(field = null) {
  const isEdit = Boolean(field);
  const typeOpts = Object.entries(FIELD_TYPE_LABELS).map(
    ([k, v]) => `<option value="${k}" ${field && field.field_type === k ? "selected" : ""}>${v} (${k})</option>`
  ).join("");

  openModal(isEdit ? `編輯動態欄位：${field.label}` : "＋ 新增動態資料庫欄位", `
    <form id="field-form" style="display:flex;flex-direction:column;gap:12px;">
      <div class="form-grid-2">
        <div class="form-group">
          <label>欄位顯示名稱 *</label>
          <input id="cf-label" type="text" required value="${escapeHtml(field ? field.label : "")}" placeholder="例如：客戶名稱、工單編號" />
        </div>
        <div class="form-group">
          <label>資料型別</label>
          <select id="cf-type">${typeOpts}</select>
        </div>
      </div>
      ${!isEdit ? `
      <div class="form-group">
        <label>資料庫鍵名 field_key（可留空自動產生）</label>
        <input id="cf-key" type="text" placeholder="例如：client_name" />
      </div>` : `<div class="hint-text mono">field_key: ${escapeHtml(field.field_key)}</div>`}
      <div class="form-group" id="cf-options-wrap">
        <label>選項列表（單選/多選用，以逗號分隔）</label>
        <input id="cf-options" type="text" value="${escapeHtml(field && field.options ? field.options.join(", ") : "")}" placeholder="例如：前端, 後端, 測試" />
      </div>
      <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
        <input id="cf-show-card" type="checkbox" ${!field || field.show_on_card ? "checked" : ""} />
        <span>在任務卡片上顯示此欄位標籤</span>
      </label>
      <div class="modal-footer" style="justify-content:space-between;">
        <div>
          ${isEdit ? `<button type="button" id="cf-delete" class="btn btn-danger">🗑 刪除欄位</button>` : ""}
        </div>
        <div style="display:flex;gap:8px;">
          <button type="button" class="btn btn-ghost" id="cf-cancel">取消</button>
          <button type="submit" class="btn btn-primary">${isEdit ? "儲存欄位" : "立即新增至資料庫"}</button>
        </div>
      </div>
    </form>
  `);

  const typeSel = document.getElementById("cf-type");
  const optWrap = document.getElementById("cf-options-wrap");
  const syncOptVis = () => {
    const show = typeSel.value === "select" || typeSel.value === "multiselect";
    optWrap.classList.toggle("hidden", !show);
  };
  typeSel.addEventListener("change", syncOptVis);
  syncOptVis();

  document.getElementById("cf-cancel").addEventListener("click", closeModal);

  const delBtn = document.getElementById("cf-delete");
  if (delBtn) {
    delBtn.addEventListener("click", async () => {
      if (!confirm(`確定刪除動態欄位「${field.label}」？（既有任務 JSON 歷史資料仍會保留）`)) return;
      await api(`/api/fields/${encodeURIComponent(field.id)}`, { method: "DELETE" });
      closeModal();
      showToast(`已移除欄位「${field.label}」`, "info");
      await loadBootstrap(true);
    });
  }

  document.getElementById("field-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const optionsRaw = document.getElementById("cf-options").value;
    const options = optionsRaw.split(",").map((s) => s.trim()).filter(Boolean);
    const payload = {
      label: document.getElementById("cf-label").value.trim(),
      field_type: typeSel.value,
      options,
      show_on_card: document.getElementById("cf-show-card").checked,
    };
    if (!isEdit) {
      const k = document.getElementById("cf-key").value.trim();
      if (k) payload.field_key = k;
    }

    try {
      if (isEdit) {
        await api(`/api/fields/${encodeURIComponent(field.id)}`, { method: "PATCH", body: payload });
        showToast(`已更新欄位「${payload.label}」`, "success");
      } else {
        await api("/api/fields", { method: "POST", body: payload });
        showToast(`✨ 已新增動態欄位「${payload.label}」，所有卡片立即可用！`, "success");
      }
      closeModal();
      await loadBootstrap(true);
    } catch (err) {
      showToast(`操作失敗：${err.message}`, "error");
    }
  });
}

// ---------------------------------------------------------------------------
// Live 1-Second Clock Tick
// ---------------------------------------------------------------------------

function tickLiveClocks() {
  const activeTask = getActiveTask();
  if (!activeTask || !activeTask.active_session || activeTask.active_session.ended_at) {
    return;
  }

  const sessSecs = getLiveSessionSeconds(activeTask.active_session);
  const totalSecs = getLiveTaskTotalSeconds(activeTask);

  const sClock = document.getElementById("active-session-clock");
  if (sClock) sClock.textContent = formatDuration(sessSecs);

  const tClock = document.getElementById("active-total-clock");
  if (tClock) tClock.textContent = formatDuration(totalSecs);

  const miniTimer = document.getElementById("mini-active-timer");
  if (miniTimer) miniTimer.textContent = formatDuration(sessSecs);

  if (STATE.selectedTaskId === activeTask.id) {
    const inspClock = document.getElementById("insp-total-clock");
    if (inspClock) inspClock.textContent = formatDuration(totalSecs);
  }

  if (STATE.summary && STATE.summary.today_sessions) {
    const todaySecs = STATE.summary.today_sessions.reduce((acc, s) => {
      if (!s.ended_at) return acc + getLiveSessionSeconds(s);
      return acc + (s.duration_seconds || 0);
    }, 0);
    const statEl = document.getElementById("stat-today-time");
    if (statEl) statEl.textContent = formatDuration(todaySecs);
    const ovEl = document.getElementById("overview-today-clock");
    if (ovEl) ovEl.textContent = formatDuration(todaySecs);
  }
}

// ---------------------------------------------------------------------------
// Resizable 3-Pane Splitters
// ---------------------------------------------------------------------------

function setupSplitters() {
  document.querySelectorAll(".splitter").forEach((splitter) => {
    const side = splitter.dataset.splitter;
    splitter.addEventListener("mousedown", (e) => {
      e.preventDefault();
      splitter.classList.add("dragging");
      const startX = e.clientX;
      const root = document.documentElement;
      const pane = document.getElementById(side === "left" ? "left-pane" : "right-pane");
      const startWidth = pane.getBoundingClientRect().width;

      const onMove = (ev) => {
        const dx = ev.clientX - startX;
        const nextW = side === "left"
          ? Math.min(420, Math.max(210, startWidth + dx))
          : Math.min(580, Math.max(290, startWidth - dx));
        root.style.setProperty(side === "left" ? "--left-width" : "--right-width", `${nextW}px`);
        refreshActiveTitleMarquees();
      };

      const onUp = () => {
        splitter.classList.remove("dragging");
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };

      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });
  });
}

// ---------------------------------------------------------------------------
// Theme & Desktop Lifecycle Heartbeat
// ---------------------------------------------------------------------------

function applyTheme(theme, persist = true) {
  STATE.theme = theme === "light" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", STATE.theme);
  const btn = document.getElementById("btn-theme");
  if (btn) btn.textContent = STATE.theme === "dark" ? "☀️" : "🌙";
  if (persist) {
    api("/api/settings", { method: "POST", body: { key: "theme", value: STATE.theme } }).catch(() => {});
  }
}

function setupHeartbeat() {
  const beat = () => fetch("/api/heartbeat", { method: "POST" }).catch(() => {});
  beat();
  setInterval(beat, 3000);

  window.addEventListener("beforeunload", () => {
    try {
      navigator.sendBeacon("/api/shutdown", "{}");
    } catch (_) {
      // ignore
    }
  });
}

// ---------------------------------------------------------------------------
// Global UI Wiring & Init
// ---------------------------------------------------------------------------

function wireGlobalEvents() {
  document.getElementById("btn-new-task").addEventListener("click", () => openCreateTaskModal());
  document.getElementById("btn-add-stage").addEventListener("click", () => openStageModal(null));
  document.getElementById("btn-board-add-stage").addEventListener("click", () => openStageModal(null));
  document.getElementById("btn-add-field").addEventListener("click", () => openFieldModal(null));
  document.getElementById("btn-theme").addEventListener("click", () => {
    applyTheme(STATE.theme === "dark" ? "light" : "dark", true);
  });

  document.getElementById("btn-today-overview").addEventListener("click", () => {
    STATE.selectedTaskId = null;
    STATE.selectedTaskDetail = null;
    renderBoardSelection();
    renderRightPane();
  });

  // Search
  const searchEl = document.getElementById("global-search");
  searchEl.addEventListener("input", () => {
    STATE.filters.search = searchEl.value;
    renderLeftPane();
    renderBoardLanes();
  });

  // Priority filters
  document.querySelectorAll("#priority-filter-bar .filter-chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      const p = btn.dataset.priority;
      STATE.filters.priority = STATE.filters.priority === p ? null : p;
      renderLeftPane();
      renderBoardLanes();
    });
  });

  document.getElementById("btn-clear-filters").addEventListener("click", () => {
    STATE.filters = { search: "", priority: null, stageFocus: null };
    searchEl.value = "";
    renderLeftPane();
    renderBoardLanes();
  });

  // Export menu
  const expBtn = document.getElementById("btn-export-menu");
  const expMenu = document.getElementById("export-menu");
  expBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    expMenu.classList.toggle("hidden");
  });
  document.addEventListener("click", () => expMenu.classList.add("hidden"));

  document.getElementById("btn-show-db-info").addEventListener("click", () => {
    const dbPath = STATE.summary?.db_path || "data/work_tracker.db";
    openModal("🗄 SQLite 資料庫資訊", `
      <div class="form-group">
        <label>目前資料庫檔案位置（可攜式 SQLite）</label>
        <input type="text" readonly value="${escapeHtml(dbPath)}" onclick="this.select()" />
      </div>
      <div class="hint-text">
        本應用程式採用 SQLite WAL + JSON1 混合架構：<br/>
        • 核心欄位（階段、起訖時間、工時段）以關聯表嚴格保護完整性<br/>
        • 動態欄位存於 <code>tasks.custom_fields</code> 並由 <code>custom_field_definitions</code> 自動註冊，新增欄位零鎖表、無痛 Insert！
      </div>
      <div class="modal-footer">
        <button class="btn btn-primary" onclick="document.getElementById('modal-backdrop').classList.add('hidden')">了解</button>
      </div>
    `);
  });

  // Modal close
  document.getElementById("modal-close").addEventListener("click", closeModal);
  document.getElementById("modal-backdrop").addEventListener("click", (e) => {
    if (e.target.id === "modal-backdrop") closeModal();
  });

  window.addEventListener("resize", refreshActiveTitleMarquees);

  // Keyboard shortcuts
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeModal();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      searchEl.focus();
      searchEl.select();
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "n") {
      e.preventDefault();
      openCreateTaskModal();
    }
  });
}

async function boot() {
  wireGlobalEvents();
  setupActiveZoneDrop();
  setupSplitters();
  setupHeartbeat();

  try {
    await loadBootstrap(false);
  } catch (err) {
    showToast(`無法連線至本機服務：${err.message}`, "error", 6000);
  }

  setInterval(tickLiveClocks, 1000);
}

document.addEventListener("DOMContentLoaded", boot);
