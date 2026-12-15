@echo off
setlocal
cd /d "%~dp0" || exit /b 1
docker compose version || goto error
docker info --format "{{.OSType}}/{{.Architecture}}" || goto error
echo Checking the offline archive...
powershell.exe -NoProfile -Command "$ErrorActionPreference='Stop'; if ((Get-FileHash -LiteralPath 'images.tar.gz' -Algorithm SHA256).Hash -ne ((Get-Content -LiteralPath 'SHA256SUMS' -First 1) -split ' ')[0]) {throw 'Archive checksum mismatch. Copy the package again.'}" || goto error
docker load -i images.tar.gz || goto error
docker compose -f compose.yaml up -d --no-build --pull never --wait --wait-timeout 240 || goto error
echo Open http://127.0.0.1:8080
pause
exit /b 0

:error
echo Could not start. Check Docker Desktop, Linux containers, disk space and port 8080.
docker compose -f compose.yaml logs --tail 30
pause
exit /b 1
