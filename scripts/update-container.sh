#!/usr/bin/env bash
set -euo pipefail

project_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$project_dir"

node_image="$(awk '$1 == "FROM" { print $2; exit }' Dockerfile)"
docker pull "$node_image"

docker run --rm \
  --user "$(id -u):$(id -g)" \
  --env HOME=/tmp \
  --mount "type=bind,source=$project_dir,target=/app" \
  --workdir /app \
  "$node_image" npm update --package-lock-only --ignore-scripts

docker compose build --pull bot
docker compose up -d --wait --wait-timeout 120 bot
