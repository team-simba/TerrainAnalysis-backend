@echo off
rem Terrain Analysis - closed network: starts the site (and a bundled database, if there is one). Stop with Ctrl+C.
rem Guide: INSTALL-he.md
title Terrain Analysis server
cd /d "%~dp0"
if not exist "dist\offline.js" (
  echo ERROR: dist\offline.js is missing - this folder was not prepared ^(npm run prepare-offline^).
  pause
  exit /b 1
)
rem Node.js: a bundled runtime\node\node.exe if present, otherwise the Node.js installed on this computer
set "TA_NODE=node"
if exist "runtime\node\node.exe" set "TA_NODE=runtime\node\node.exe"
where "%TA_NODE%" >nul 2>nul
if errorlevel 1 if not exist "%TA_NODE%" (
  echo ERROR: Node.js was not found. Install Node.js 20 or newer, or prepare the folder with --bundle-runtime.
  pause
  exit /b 1
)
"%TA_NODE%" dist\offline.js
if errorlevel 1 pause
