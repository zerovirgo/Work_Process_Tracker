"""Generate single-file zero-install offline HTML edition of Work Process Tracker.

Uses Python standard library only. Bundles:
- app/static/index.html
- app/static/styles.css
- standalone/local_engine.js (IndexedDB + local JSON sync + atomic task engine)
- app/static/app.js (wired to use local_engine when running standalone)

Output:
- standalone/WorkProcessTracker.html (double-click directly in any browser!)
"""

from __future__ import annotations

from pathlib import Path

ROOT = Path(__file__).resolve().parent
STATIC_DIR = ROOT / "app" / "static"
STANDALONE_DIR = ROOT / "standalone"


STANDALONE_BOOTSTRAP_PATCH = """
// --- Standalone Offline Adapter ---
if (window.__WPT_STANDALONE__) {
  // Override api() to execute directly against the client-side IndexedDB engine
  api = async function standaloneApi(path, options = {}) {
    return window.__WPT_STANDALONE__.api(path, options);
  };

  // Disable server heartbeat / shutdown beacon in pure-browser offline mode
  setupHeartbeat = function noopHeartbeat() {};

  // Enhance export menu with client-side CSV/JSON download, JSON restore, and optional local file sync
  const _origWire = wireGlobalEvents;
  wireGlobalEvents = function standaloneWireGlobalEvents() {
    _origWire();
    const menu = document.getElementById("export-menu");
    if (!menu) return;

    const csvLink = menu.querySelector('a[href="/api/export/csv"]');
    if (csvLink) {
      csvLink.addEventListener("click", async (e) => {
        e.preventDefault();
        await window.__WPT_STANDALONE__.downloadCsv();
        showToast("📊 已匯出 Excel CSV（含所有動態欄位）", "success");
      });
    }

    const jsonLink = menu.querySelector('a[href="/api/export/json"]');
    if (jsonLink) {
      jsonLink.addEventListener("click", async (e) => {
        e.preventDefault();
        await window.__WPT_STANDALONE__.downloadJson();
        showToast("💾 已匯出完整 JSON 備份", "success");
      });
    }

    // Add Import JSON Backup button
    const importBtn = document.createElement("button");
    importBtn.type = "button";
    importBtn.textContent = "📂 匯入 JSON 備份還原";
    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept = ".json,application/json";
    fileInput.style.display = "none";
    document.body.appendChild(fileInput);

    importBtn.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", async () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      try {
        const text = await file.text();
        const res = await window.__WPT_STANDALONE__.importJsonText(text);
        showToast(`✅ 已匯入備份（${res.tasks} 筆任務、${res.fields} 個動態欄位）`, "success");
        await loadBootstrap(false);
      } catch (err) {
        showToast(`匯入失敗：${err.message}`, "error", 5000);
      } finally {
        fileInput.value = "";
      }
    });

    // Add Bind Local Disk File button (File System Access API when supported)
    const syncBtn = document.createElement("button");
    syncBtn.type = "button";
    syncBtn.textContent = "🔗 綁定本機 JSON 自動存檔";
    syncBtn.addEventListener("click", async () => {
      try {
        const name = await window.__WPT_STANDALONE__.linkLocalFile();
        showToast(`🔗 已綁定本機檔「${name}」，後續變更會自動同步寫入！`, "success", 4500);
        await loadBootstrap(true);
      } catch (err) {
        if (err && err.name === "AbortError") return;
        showToast(err.message || "無法綁定本機檔案", "warning", 5500);
      }
    });

    const dbInfoBtn = document.getElementById("btn-show-db-info");
    if (dbInfoBtn) {
      menu.insertBefore(importBtn, dbInfoBtn);
      menu.insertBefore(syncBtn, dbInfoBtn);
    } else {
      menu.appendChild(importBtn);
      menu.appendChild(syncBtn);
    }

    // Add subtle offline badge to subtitle & update storage hint
    const sub = document.querySelector(".brand-sub");
    if (sub) {
      sub.textContent = "工作進度追蹤器 · 單檔純離線版（免安裝）";
    }
    document.querySelectorAll(".hint-text").forEach((el) => {
      if (el.textContent.includes("SQLite")) {
        el.textContent = "隨時新增欄位，自動持久化儲存於本機";
      }
    });
  };
}
"""


def build_standalone_html() -> Path:
    html = (STATIC_DIR / "index.html").read_text(encoding="utf-8")
    css = (STATIC_DIR / "styles.css").read_text(encoding="utf-8")
    engine_js = (STANDALONE_DIR / "local_engine.js").read_text(encoding="utf-8")
    app_js = (STATIC_DIR / "app.js").read_text(encoding="utf-8")

    # Inline stylesheet
    html = html.replace(
        '<link rel="stylesheet" href="/styles.css" />',
        f"<style>\n{css}\n  </style>",
    )

    # Inline engine + app.js + standalone adapter
    combined_script = (
        f"<script>\n{engine_js}\n  </script>\n"
        f"  <script>\n{app_js}\n\n{STANDALONE_BOOTSTRAP_PATCH}\n  </script>"
    )
    html = html.replace('<script src="/app.js"></script>', combined_script)

    out_path = STANDALONE_DIR / "WorkProcessTracker.html"
    out_path.write_text(html, encoding="utf-8")
    print(f"Generated single-file offline HTML: {out_path} ({out_path.stat().st_size / 1024:.1f} KB)")
    return out_path


if __name__ == "__main__":
    build_standalone_html()
