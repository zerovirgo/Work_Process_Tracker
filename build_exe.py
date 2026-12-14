"""Build script for portable zero-install Windows executable (Win11 / Win10)."""

from __future__ import annotations

import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent
ASSETS_DIR = ROOT / "assets"
DIST_DIR = ROOT / "dist"
ICON_PATH = ASSETS_DIR / "app_icon.ico"


def generate_app_icon(path: Path) -> None:
    """Generate a crisp multi-resolution Windows .ico file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    size = 256
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    # Rounded gradient-like indigo/blue badge
    draw.rounded_rectangle([14, 14, size - 14, size - 14], radius=56, fill=(37, 99, 235, 255))
    draw.rounded_rectangle([24, 24, size - 24, size - 24], radius=48, fill=(59, 130, 246, 255))

    # Stylized 3-pane columns + lightning accent
    # Left bar
    draw.rounded_rectangle([46, 62, 86, 194], radius=12, fill=(255, 255, 255, 225))
    # Center active top spotlight card
    draw.rounded_rectangle([98, 62, 166, 118], radius=12, fill=(250, 204, 21, 255))
    # Center lower card
    draw.rounded_rectangle([98, 130, 166, 194], radius=12, fill=(255, 255, 255, 235))
    # Right inspector bar
    draw.rounded_rectangle([178, 62, 210, 194], radius=12, fill=(255, 255, 255, 200))

    img.save(
        path,
        format="ICO",
        sizes=[(256, 256), (128, 128), (64, 64), (48, 48), (32, 32), (16, 16)],
    )


def build_executable() -> Path:
    generate_app_icon(ICON_PATH)

    cmd = [
        sys.executable,
        "-m",
        "PyInstaller",
        "--noconfirm",
        "--clean",
        "--onefile",
        "--windowed",
        "--name",
        "WorkProcessTracker",
        "--icon",
        str(ICON_PATH),
        "--add-data",
        f"{ROOT / 'app' / 'static'};app/static",
        str(ROOT / "main.py"),
    ]
    print("Running:", " ".join(cmd))
    subprocess.run(cmd, cwd=str(ROOT), check=True)

    exe_path = DIST_DIR / "WorkProcessTracker.exe"
    if not exe_path.is_file():
        raise FileNotFoundError(f"Expected built executable at {exe_path}")

    # Create portable ZIP bundle for easy distribution
    readme_txt = (
        "Work Process Tracker (工作進度追蹤器) — Windows 免安裝可攜版\n"
        "=============================================================\n\n"
        "【使用方式】\n"
        "1. 直接雙擊 WorkProcessTracker.exe 即可啟動（免安裝、支援 Win11 / Win10）。\n"
        "2. 系統會自動在執行檔同目錄建立 data/work_tracker.db 儲存所有任務、自定義欄位與工時紀錄。\n"
        "3. 關閉應用程式視窗後，背景服務會自動安全結束並釋放資源。\n"
        "4. 若要搬移至其他電腦，只要把 WorkProcessTracker.exe 與 data 資料夾一起複製即可。\n"
    )
    guide_path = DIST_DIR / "使用說明.txt"
    guide_path.write_text(readme_txt, encoding="utf-8")

    zip_path = DIST_DIR / "WorkProcessTracker_Portable_Win.zip"
    if zip_path.exists():
        zip_path.unlink()
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.write(exe_path, arcname="WorkProcessTracker/WorkProcessTracker.exe")
        zf.write(guide_path, arcname="WorkProcessTracker/使用說明.txt")

    print(f"Built standalone EXE: {exe_path} ({exe_path.stat().st_size / (1024*1024):.2f} MB)")
    print(f"Built portable ZIP:   {zip_path} ({zip_path.stat().st_size / (1024*1024):.2f} MB)")
    return exe_path


if __name__ == "__main__":
    build_executable()
