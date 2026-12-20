#!/usr/bin/env bash
# Atualiza o ZapClaude para a versão mais nova do GitHub
set -e
cd "$(dirname "$0")"
git pull
docker compose --env-file .env up -d --build
echo "Atualizado."
