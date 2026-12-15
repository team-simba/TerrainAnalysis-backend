@echo off
setlocal
cd /d "%~dp0" || exit /b 1
set "SCRIPT=TerrainAnalysis-backend\scripts\downloadUsb.mjs"
if exist "scripts\downloadUsb.mjs" set "SCRIPT=scripts\downloadUsb.mjs"
if "%~1"=="" (
  node "%SCRIPT%"
) else (
  node "%SCRIPT%" "%~1\."
)
if errorlevel 1 (
  echo Download failed. Check the internet connection and destination.
  pause
  exit /b 1
)
pause
