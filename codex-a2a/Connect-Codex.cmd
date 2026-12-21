@echo off
setlocal
chcp 65001 >nul
title Codex A2A
set "NODE_EXE=node"
if not exist "%LOCALAPPDATA%\CodexA2A\settings.json" (
  "%NODE_EXE%" "%~dp0codex-a2a.mjs" init
  if errorlevel 1 goto done
)
echo Codex A2A - Ctrl+C to stop. Keep this window open while online.
echo Settings: %LOCALAPPDATA%\CodexA2A\settings.json
"%NODE_EXE%" "%~dp0codex-a2a.mjs" connect
:done
pause
