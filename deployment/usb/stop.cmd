@echo off
cd /d "%~dp0" || exit /b 1
docker compose -f compose.yaml stop
if errorlevel 1 pause
