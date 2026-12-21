@echo off
setlocal
set "NODE_EXE=node"
"%NODE_EXE%" "%USERPROFILE%\.gemini\config\plugins\guanzhu-agy\antigravity-a2a.mjs" settings
if errorlevel 1 pause
