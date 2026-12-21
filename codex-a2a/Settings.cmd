@echo off
setlocal
set "NODE_EXE=node"
"%NODE_EXE%" "%~dp0codex-a2a.mjs" settings
if errorlevel 1 pause
