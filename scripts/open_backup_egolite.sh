#!/usr/bin/env bash
set -euo pipefail

BACKUP_DIR="${VF_EGO_BACKUP_DIR:-${HOME}/Library/Application Support/Citro Labs/ego-lite-backup}"
SERVER_NAME="${VF_EGO_SERVER_NAME:-xhs-backup}"

mkdir -p "$BACKUP_DIR"

# 若备用实例已在运行，直接复用；否则以独立数据目录和独立服务名启动
if pgrep -f -- "--ego-server-name=${SERVER_NAME}" >/dev/null 2>&1; then
  echo "备用 Ego Lite (${SERVER_NAME}) 已在运行中。"
else
  open -n -a "/Applications/ego lite.app" --args \
    --user-data-dir="$BACKUP_DIR" \
    --ego-server-name="$SERVER_NAME"
  echo "已启动独立备用 Ego Lite (${SERVER_NAME})。"
fi
