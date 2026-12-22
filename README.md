# Work Process Tracker (工作進度追蹤器)

免安裝、跨 Windows 11 / Windows 10 可攜式工作進度與工時追蹤桌面應用程式（同時提供 **單檔純 HTML 離線版** 與 **SQLite / `.exe` 桌面版**）。

---

## 🎬 功能操作示範（Demo Showcase）

以下 4 組動態示範皆由實際執行中的應用程式錄製，完整呈現日常操作流程：

### 1. 核心工作流：拖曳自動計時 ＋ 自動踢回「排隊中」＋ 長標題跑馬燈
> 將任務卡片拖入頂部專屬「**現在進行中**」焦點位即自動啟動碼表；若主任務名稱超過卡片顯示寬度，自動以無縫跑馬燈平滑捲動顯示（滑鼠移入暫停）。當有急件插單拖入時，前一個進行中任務會**自動結算耗時並移至「排隊中」頂端**。

![拖曳計時、跑馬燈與自動頂替排隊示範](docs/demos/01_drag_timer_bump_marquee.gif)

---

### 2. 任務拆分：點兩下快速新增子任務 ＋ 子項目獨立調整狀態
> 針對中大型任務卡片直接**點兩下**（或點右上角 `＋子`），即可連續拆出多個小項目。不需遵循僵硬的甘特圖順序，**每個子任務皆可在卡片內直接一鍵切換至任意階段**（`待辦`／`現在進行中`／`等待中`／`已完成`／自定義階段），即時更新完成進度條且不干擾母任務計時。

![點兩下拆分子任務與獨立切換狀態示範](docs/demos/02_subtasks_double_click.gif)

---

### 3. 工作時間軸對照：多時段獨立微調（拖曳／`±` 單位檔位）＋ 衝突自動覆蓋
> 每個非工作中的任務卡可開啟互動式**工作時間軸**，單一任務的多個時段皆可獨立編輯或新增，並與當日所有其他「非已完成」任務橫向對照。支援直接拖曳時間條平移／伸縮，或以 **`±` 按鈕（分鐘／小時 × 1 檔／10 檔）**精準微調；一旦重疊，紅斜線即時預警，儲存後自動裁切／分割／覆蓋舊時段並重算耗時。

![多時段時間軸對照與衝突自動覆蓋示範](docs/demos/03_timeline_conflict_override.gif)

---

### 4. 高度自定義：自由新增階段 ＋ 無痛動態資料庫欄位 ＋ 深淺主題切換
> 隨時新增自定義工作階段（如 `🔎 審核中`）與任意型別的動態資料庫欄位（支援 8 種型別，亦可在任務詳情直接輸入新欄位名即時自動註冊），並支援深／淺色主題切換與一鍵匯出 Excel CSV／JSON 備份。

![自定義階段、無痛動態欄位與主題切換示範](docs/demos/04_custom_fields_and_stages.gif)

---

## 核心特色

1. **左、中、右三欄式工作區（可自由拖曳調整寬度）**
   - **左視窗**：統計概覽、自定義階段管理（支援直接拖放卡片切換階段）、動態資料庫欄位管理與快速篩選。
   - **中視窗**：頂部專屬「**現在進行中**」單一焦點位（Single-WIP Focus Slot，長標題自動跑馬燈顯示）＋ 下方多階段可橫向捲動看板卡片區。
   - **右視窗**：任務詳細編輯器、預定/實際起訖時間、動態自定義欄位表單、完整工作時段紀錄（Work Sessions）與今日工時總覽。
2. **拖曳即自動計時 & 自動頂替排隊（Auto-Timer & Auto-Bump）**
   - 將任何任務卡片拖進「現在進行中」焦點區，立即自動標記開始時間並啟動即時碼表。
   - 將另一個任務拖進「現在進行中」時，系統會在單一資料庫交易中自動結算前一個任務的本次耗時、累加總花費時間，並將其自動移至「**排隊中**」頂端，同時為新任務開始計時。
3. **工作時間軸編排、多時段獨立修改與衝突自動覆蓋（Timeline Editor）**
   - 每個**非進行中（已拿下）**的任務卡皆可點擊卡片右上角 `🕒` 或右側「`🕒 時間軸 / ＋時段`」，針對單一任務的**任意多個工作時間段**進行獨立新增、修改或刪除。
   - **非已完成任務時間軸對照**：同一畫面橫向對照所有其他非已完成任務的當日工作時段，重疊區域即時紅斜線標示。
   - **新時段自動覆蓋舊時段**：若修改／新增的時間段與其他非已完成任務時段衝突，儲存時自動執行裁切、中間分割或取代，並即時重算所有受影響任務的累計工時。
   - **雙操作方式**：可直接在時間軸上**拖曳條狀平移／拖拉左右邊緣縮放**，或使用精準 **`±` 時間微調按鈕（單位可切換「分鐘／小時」，提供「1 檔／10 檔」）**。
4. **子任務拆分與獨立狀態管理（Sub-tasks）**
   - 每個可拖曳的母任務卡都支援拆分為多個子任務：**直接點兩下任務卡片**（或點擊卡片右上角 `＋子`／右側詳情面板）即可快速新增並連續拆分小項目。
   - 不受甘特圖順序限制，**每個子任務都與母任務一樣可隨時獨立調整狀態**（`待辦`、`排隊中`、`現在進行中`、`等待中`、`已完成`或任何自定義階段），調整子任務狀態不會誤踢母任務出焦點區，且隨時可將子任務 `↑ 拆出成為獨立卡片`。
4. **可自定義階段（Custom Stages）**
   - 內建常用預設狀態：`現在進行中`、`排隊中`、`待辦`、`等待中`、`已完成`。
   - 可自由新增、重新命名、改色、調整順序或刪除自定義階段。
5. **無痛動態擴充欄位資料庫（Hybrid Relational + JSON1 + Field Registry）**
   - 採用 SQLite（WAL 模式 + 原生 JSON1）混合式架構，並具備**自動版本遷移**機制（舊版資料庫啟動即自動升級）。
   - 隨時新增任意型別欄位（文字、數字、日期、日期時間、單選、多選、核取方塊、網址），不需鎖表遷移即可即時存取、篩選與匯出。
   - 透過 API 寫入未預先定義的新欄位時，系統亦會自動無痛寫入並自動註冊欄位定義（Auto-Register on Insert）。
6. **雙版本免安裝使用（單檔純 HTML 離線版 ＋ Windows 可攜 `.exe`）**
   - **單檔純 HTML 版**：免安裝任何語言，雙擊 `standalone/WorkProcessTracker.html` 用瀏覽器開跑。
   - **Windows 可攜 `.exe`**：雙擊 `dist/WorkProcessTracker.exe` 即用（支援 Win11 / Win10），資料庫自動建立於同目錄 `data/work_tracker.db`。

## 舊版升級與資料庫無痛遷移（v1.0 → v2.0 自動相容）

本次新增子任務功能（`tasks.parent_task_id` 欄位）**完全向下相容舊版資料，無需手動執行任何 SQL 或資料轉換**：

- **SQLite / `uv` / `.exe` 版（全自動遷移）**：
  - 直接執行 `git pull origin main`（或以新版 `WorkProcessTracker.exe` 覆蓋舊版，保留原本的 `data\work_tracker.db`）。
  - 啟動瞬間程式會自動偵測並補上 `parent_task_id` 欄位與索引，所有既有任務、動態欄位與工時紀錄 100% 完整保留。
- **單檔純 HTML 離線版（同路徑自動相容／異路徑 JSON 還原）**：
  - **原地覆蓋升級**：將新版 `WorkProcessTracker.html` 直接覆蓋原本相同資料夾、相同檔名的舊檔案，重新打開瀏覽器即自動讀取既有資料並無痛升級至 v2。
  - **換資料夾或換電腦遷移**：在舊版右上角點 `⬇ 匯出 → 💾 匯出完整 JSON 備份`，再於新版點 `⬇ 匯出 → 📂 匯入 JSON 備份還原` 即可（新舊版與 SQLite 版 JSON 格式完全互通）。

## 資料庫設計（SQLite Hybrid Schema）

```
stages                    工作階段定義（含 active / queue / backlog / waiting / done / custom）
tasks                     任務主表（核心欄位 + actual/planned 起訖時間 + total_active_seconds + custom_fields JSON）
custom_field_definitions  動態欄位註冊表（key、顯示名稱、型別、選項、預設值、是否顯示於卡片）
time_sessions             每一次進行中工作時段紀錄（started_at、ended_at、duration_seconds、end_reason、bumped_by_task_id）
stage_transitions         卡片狀態流轉完整稽核紀錄
app_settings              應用程式設定
```

### 為什麼這樣設計能「自由加欄位 + 無痛 Insert」？
- 固定核心欄位（如標題、階段、起訖時間、累積秒數）放在強型別關聯欄位，確保排序、交易與完整性高效可靠。
- 所有動態擴充欄位統一存於 `tasks.custom_fields`（JSON 物件），並以 `custom_field_definitions` 管理顯示名稱、型別與 UI 元件。
- 新增欄位只需寫入一筆欄位定義（或直接於新增任務時帶入新欄位自動註冊），完全不需要 `ALTER TABLE` 或遷移舊資料；同時仍可使用 SQLite 原生 `json_extract(custom_fields, '$."key"')` 進行高效 SQL 查詢與篩選。

## 本機執行與自行編譯（純 Source Code 方案）

本專案倉庫為 **100% 純文字原始碼**（不含任何 `.exe` 或 `.ico` 二進位檔），提供 **兩種免安裝使用路線**：

---

### ⭐ 路線 1：單一純 HTML 零安裝離線版（完全不需 Python / Node / uv / 編譯！）

最適合無法安裝開發環境、或限制執行外部 `.exe` 的電腦（Windows 11 / Windows 10 / macOS / Linux 皆可直接開啟）：

1. 取得 [standalone/WorkProcessTracker.html](standalone/WorkProcessTracker.html)（單一檔案，約 144 KB，100% 離線無外部相依）。
2. **直接雙擊 `standalone/WorkProcessTracker.html`** 用 Edge / Chrome 開啟即可使用！
   - 若想在 Windows 以無分頁列的**獨立桌面視窗**開啟，直接雙擊 [standalone/啟動桌面視窗.bat](standalone/啟動桌面視窗.bat)。
3. **資料儲存與動態欄位機制**：
   - 所有任務、自定義階段、動態欄位與工時起訖紀錄自動持久化儲存於瀏覽器本機資料庫（`file://` 直開使用 `localStorage`，本機/網頁伺服器使用 `IndexedDB`，支援任意動態加欄位與無痛寫入）。
   - 右上角「⬇ 匯出」選單支援：**📊 匯出 Excel CSV（含所有動態欄位）**、**💾 匯出 JSON 備份**、**📂 匯入 JSON 還原**（與 Python SQLite 版備份格式完全互通！）以及 **🔗 綁定本機 JSON 自動存檔**（支援 File System Access API 之瀏覽器）。

> 若開發時修改了 `app/static/`，執行 `python build_standalone_html.py` 即可重新產出單檔版。

---

### 路線 2：SQLite 桌面版（使用 `uv` 執行或一鍵編譯單一 `.exe`）

使用 [`uv`](https://docs.astral.sh/uv/) 可自動管理 Python 3.12 與獨立建置環境，**免手動建 venv、免手動 pip install**，在 Windows 11 / Windows 10 上一行指令即可執行或編譯出單一 `.exe`！

### 0. 取得原始碼並確認安裝 `uv`

```powershell
# 取得原始碼
git clone https://github.com/zerovirgo/Work_Process_Tracker.git
cd Work_Process_Tracker

# 若尚未安裝 uv（擇一安裝）
winget install --id=astral-sh.uv -e
# 或 PowerShell 安裝：
# powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"
```

### 方式 A：使用 `uv` 直接從原始碼啟動（零第三方套件）

本程式執行期 100% 使用 Python 標準函式庫（`sqlite3`、`http.server`、`json`、`threading`）：

```powershell
# 直接啟動桌面應用程式視窗（若本機沒有 Python，uv 會自動下載 Python 3.12）
uv run main.py
```

> 若要指定埠號並自行以瀏覽器開啟：`uv run main.py --port 8765 --headless`（開啟 `http://127.0.0.1:8765/`）

### 方式 B：使用 `uv` 一鍵編譯為單一 Windows `.exe`（推薦）

`build_exe.py` 已內建 PEP 723 腳本相依宣告（僅需 `pyinstaller`，連應用程式 `.ico` 圖示皆以純 Python 標準庫繪製），直接執行即可在隔離環境自動完成 `.exe` 打包：

```powershell
# 一行指令直接編譯
uv run build_exe.py
```

或執行一鍵測試＋編譯腳本：

```powershell
powershell -ExecutionPolicy Bypass -File .\build_with_uv.ps1
```

編譯完成後會產出：
- `dist\WorkProcessTracker.exe`（單一免安裝執行檔，雙擊啟動）
- `dist\WorkProcessTracker_Portable_Win.zip`（含使用說明的可攜式壓縮包）

### 方式 C：傳統 Python + `venv`（無 `uv` 時備援）

```powershell
# 直接執行（零套件）
python main.py

# 或自行編譯 .exe
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements-build.txt
python build_exe.py
```

### 執行自動化測試

```powershell
uv run python -m unittest discover -s tests -v
```
