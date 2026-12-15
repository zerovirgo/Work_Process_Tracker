@echo off
chcp 65001 >nul
set "HTML_PATH=%~dp0WorkProcessTracker.html"
set "EDGE_X86=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
set "EDGE_X64=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"

if exist "%EDGE_X86%" (
    start "" "%EDGE_X86%" --app="file:///%HTML_PATH:\=/%" --window-size=1480,920
    exit /b 0
)
if exist "%EDGE_X64%" (
    start "" "%EDGE_X64%" --app="file:///%HTML_PATH:\=/%" --window-size=1480,920
    exit /b 0
)

start "" "%HTML_PATH%"
