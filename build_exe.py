# /// script
# requires-python = ">=3.10"
# dependencies = [
#     "pyinstaller>=6.0.0",
# ]
# ///
"""Build script for portable zero-install Windows executable (Win11 / Win10).

Pure source-code build via uv (single command, no manual venv/pip needed):
    uv run build_exe.py
"""

from __future__ import annotations

import struct
import subprocess
import sys
import zipfile
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent
ASSETS_DIR = ROOT / "assets"
DIST_DIR = ROOT / "dist"
ICON_PATH = ASSETS_DIR / "app_icon.ico"


def _png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)


def _encode_png(width: int, height: int, rgba: bytearray) -> bytes:
    """Encode an RGBA pixel buffer to PNG using only Python standard library."""
    raw = bytearray()
    stride = width * 4
    for y in range(height):
        raw.append(0)  # Filter type 0 (None)
        raw.extend(rgba[y * stride : (y + 1) * stride])
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", zlib.compress(bytes(raw), level=9))
        + _png_chunk(b"IEND", b"")
    )


def _draw_icon_png(size: int) -> bytes:
    """Render a crisp 3-pane app icon at `size x size` purely in stdlib Python."""
    buf = bytearray(size * size * 4)

    def fill_round_rect(x0: float, y0: float, x1: float, y1: float, r: float, color: tuple[int, int, int, int]) -> None:
        ix0, iy0 = max(0, int(x0)), max(0, int(y0))
        ix1, iy1 = min(size, int(x1) + 1), min(size, int(y1) + 1)
        cr, cg, cb, ca = color
        for y in range(iy0, iy1):
            py = y + 0.5
            for x in range(ix0, ix1):
                px = x + 0.5
                # Distance to rounded rectangle interior
                dx = max(x0 + r - px, 0.0, px - (x1 - r))
                dy = max(y0 + r - py, 0.0, py - (y1 - r))
                if dx * dx + dy * dy <= r * r:
                    idx = (y * size + x) * 4
                    # Simple alpha blend
                    a = ca / 255.0
                    inv = 1.0 - a
                    buf[idx] = int(cr * a + buf[idx] * inv)
                    buf[idx + 1] = int(cg * a + buf[idx + 1] * inv)
                    buf[idx + 2] = int(cb * a + buf[idx + 2] * inv)
                    buf[idx + 3] = min(255, int(ca + buf[idx + 3] * inv))

    s = size / 256.0
    # Indigo-blue rounded badge
    fill_round_rect(14 * s, 14 * s, 242 * s, 242 * s, 52 * s, (37, 99, 235, 255))
    fill_round_rect(24 * s, 24 * s, 232 * s, 232 * s, 44 * s, (59, 130, 246, 255))
    # Left sidebar pane
    fill_round_rect(46 * s, 62 * s, 86 * s, 194 * s, 11 * s, (255, 255, 255, 230))
    # Center active spotlight card (amber/gold)
    fill_round_rect(98 * s, 62 * s, 166 * s, 118 * s, 11 * s, (250, 204, 21, 255))
    # Center kanban cards area
    fill_round_rect(98 * s, 130 * s, 166 * s, 194 * s, 11 * s, (255, 255, 255, 240))
    # Right inspector pane
    fill_round_rect(178 * s, 62 * s, 210 * s, 194 * s, 11 * s, (255, 255, 255, 205))

    return _encode_png(size, size, buf)


def generate_app_icon(path: Path) -> None:
    """Generate a multi-resolution PNG-in-ICO file (Win10/Win11 native) using stdlib only."""
    path.parent.mkdir(parents=True, exist_ok=True)
    sizes = [256, 64, 48, 32, 16]
    images = [(sz, _draw_icon_png(sz)) for sz in sizes]

    header = struct.pack("<HHH", 0, 1, len(images))
    offset = 6 + 16 * len(images)
    entries = bytearray()
    payload = bytearray()

    for sz, png_bytes in images:
        dim = 0 if sz >= 256 else sz
        entries.extend(struct.pack("<BBBBHHII", dim, dim, 0, 0, 1, 32, len(png_bytes), offset))
        payload.extend(png_bytes)
        offset += len(png_bytes)

    path.write_bytes(header + bytes(entries) + bytes(payload))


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
