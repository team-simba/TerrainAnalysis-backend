#!/bin/sh
set -eu
cd "$(dirname "$0")"
docker compose version
docker info --format '{{.OSType}}/{{.Architecture}}'
sha256sum -c SHA256SUMS
docker load -i images.tar.gz
docker compose -f compose.yaml up -d --no-build --pull never --wait --wait-timeout 240
echo "Open http://127.0.0.1:8080"
