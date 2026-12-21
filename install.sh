#!/usr/bin/env bash
# Instala o ZapClaude num servidor Ubuntu/Debian novo.
# Uso (dentro da pasta do projeto):  sudo bash install.sh
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Rode como root:  sudo bash install.sh"; exit 1
fi
cd "$(dirname "$0")"
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a NEEDRESTART_SUSPEND=1

echo "==> Instalando pacotes básicos"
apt-get update -y
apt-get install -y -o Dpkg::Options::=--force-confold curl git ca-certificates openssl

if [ ! -f /swapfile ] && [ "$(awk '/MemTotal/ {print $2}' /proc/meminfo)" -lt 1800000 ]; then
  echo "==> Criando 2 GB de swap (servidor com pouca memória)"
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  grep -q '/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "==> Instalando Docker"
  curl -fsSL https://get.docker.com | sh
fi

IP="$(curl -4 -fsS https://api.ipify.org || hostname -I | awk '{print $1}')"

if [ ! -f .env ]; then
  echo "==> Gerando configuração (.env)"
  DOMAIN="${DOMAIN:-$(echo "$IP" | tr . -).sslip.io}"
  MCP_TOKEN="$(openssl rand -hex 24)"
  PANEL_PASSWORD="$(openssl rand -base64 24 | tr -dc 'A-Za-z0-9' | head -c 16)"
  cat > .env <<EOF
DOMAIN=${DOMAIN}
PUBLIC_URL=https://${DOMAIN}
MCP_TOKEN=${MCP_TOKEN}
PANEL_USER=admin
PANEL_PASSWORD=${PANEL_PASSWORD}
TZ=America/Sao_Paulo
SEND_MIN_INTERVAL_SEC=8
SEND_MAX_PER_DAY=60
ALLOW_NEW_NUMBERS=false
READ_ONLY=false
EOF
  chmod 600 .env
fi

mkdir -p data
chown -R 1000:1000 data   # usuário "node" do container

if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  ufw allow 80/tcp; ufw allow 443/tcp
fi

echo "==> Subindo os serviços (pode levar alguns minutos na primeira vez)"
docker compose --env-file .env up -d --build

# shellcheck disable=SC1091
set -a; . ./.env; set +a
cat <<EOF

============================================================
 ZapClaude instalado!

 1) Painel (para conectar o WhatsApp):
    https://${DOMAIN}/painel
    usuário: ${PANEL_USER}
    senha:   ${PANEL_PASSWORD}

 2) Endereço do conector para o Claude (segredo!):
    https://${DOMAIN}/mcp/${MCP_TOKEN}

 Guarde estes dados num lugar seguro (ex.: app Senhas do iPhone).
 Não cole a senha nem o endereço do conector em conversas.
 Para ver de novo:  cat $(pwd)/.env
============================================================
EOF
