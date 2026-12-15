<#
.SYNOPSIS
    使用 uv 從純原始碼一鍵測試並編譯 WorkProcessTracker.exe（支援 Windows 11 / Windows 10）
.DESCRIPTION
    自動使用 uv 管理 Python 3.12 與獨立建置環境（僅需 PyInstaller），
    不需手動建立 venv、不需預先安裝任何 Python 套件。
#>

$ErrorActionPreference = "Stop"

if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
    Write-Host "[錯誤] 尚未安裝 uv，請先執行以下任一指令安裝 uv：" -ForegroundColor Red
    Write-Host '  winget install --id=astral-sh.uv -e' -ForegroundColor Yellow
    Write-Host '  或: powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"' -ForegroundColor Yellow
    exit 1
}

Write-Host "==> [1/2] 執行自動化單元與 API 測試..." -ForegroundColor Cyan
uv run python -m unittest discover -s tests -v
if ($LASTEXITCODE -ne 0) {
    Write-Host "[錯誤] 測試失敗，中止打包。" -ForegroundColor Red
    exit $LASTEXITCODE
}

Write-Host "==> [2/2] 使用 uv 編譯單一免安裝執行檔 (WorkProcessTracker.exe)..." -ForegroundColor Cyan
uv run build_exe.py
if ($LASTEXITCODE -ne 0) {
    Write-Host "[錯誤] 編譯失敗。" -ForegroundColor Red
    exit $LASTEXITCODE
}

Write-Host ""
Write-Host "✅ 編譯完成！產出檔案位於 dist\ 目錄：" -ForegroundColor Green
Write-Host "   - dist\WorkProcessTracker.exe"
Write-Host "   - dist\WorkProcessTracker_Portable_Win.zip"
