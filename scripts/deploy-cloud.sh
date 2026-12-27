#!/usr/bin/env bash
# 安全发布工作台代码与构建产物到火山云服务器（永久排除生产 data/、.env、node_modules/ 与 .git/）
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REMOTE_HOST="${VF_DEPLOY_HOST:-root@118.196.95.140}"
REMOTE_DIR="${VF_DEPLOY_DIR:-/opt/vector-forest-workbench}"

cd "${REPO_DIR}"
npm run build

rsync -az --no-owner --no-group \
  --exclude '/data/' \
  --exclude '/data' \
  --exclude '/.env' \
  --exclude '/.env.*' \
  --exclude '/node_modules' \
  --exclude '/node_modules/' \
  --exclude '/.git' \
  --exclude '/.git/' \
  --exclude '/scripts/__pycache__/' \
  --exclude '*.sqlite*' \
  ./ "${REMOTE_HOST}:${REMOTE_DIR}/"

ssh "${REMOTE_HOST}" "systemctl restart vector-forest-workbench.service && sleep 2 && systemctl is-active vector-forest-workbench.service"
