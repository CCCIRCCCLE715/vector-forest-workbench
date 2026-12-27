#!/usr/bin/env bash
# 将备用机（如 MacBook Pro）提拔为向量森林顶班抓取节点：
# 1) 默认先向线上工作台查询当前主力机是否仍在线，防止 Mac mini 与备用机同时抢单（双主冲突）；
# 2) 切主成功后自动暂停本机备用待命心跳守护（com.huangbai.vf-standby-agent），避免同一台机器在面板上分身。
set -euo pipefail

FORCE=0
if [[ "${1:-}" == "--force" ]]; then
  FORCE=1
fi

CONF_DIR="$HOME/.config/vf-macmini-worker"
ENV_FILE="${CONF_DIR}/worker.env"
STANDBY_PLIST_TPL="${CONF_DIR}/com.huangbai.vf-macmini-worker.plist.standby"
PRIMARY_LABEL="com.huangbai.vf-macmini-worker"
STANDBY_LABEL="com.huangbai.vf-standby-agent"
DST="$HOME/Library/LaunchAgents/${PRIMARY_LABEL}.plist"
PY_BIN="$HOME/orca/projects/Home/topic-reference-kb/.venv/bin/python"

if [[ -f "$ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$ENV_FILE"
fi

if [[ "$FORCE" -ne 1 ]] && [[ -x "$PY_BIN" ]] && [[ -n "${VF_WORKBENCH_URL:-}" ]]; then
  CHECK_RC=0
  "$PY_BIN" - <<'PY' || CHECK_RC=$?
import json, os, ssl, sys, urllib.request

base_url = os.environ.get("VF_WORKBENCH_URL", "").rstrip("/")
api_key = os.environ.get("VF_AUTOMATION_API_KEY", "").strip()
ca_file = os.environ.get("VF_CA_CERT_FILE", "").strip()
if not base_url or not api_key:
    sys.exit(0)

# 通过 pollWorkerCommands(waitMs=0) 或轻量探测检查主力机 macmini 是否在线？注意只读不消费队列：
# 使用只读探测 macmini 局域网/Tailscale SSH 端口或由用户在确认主力离线后切主
import socket
for host in ("huangbaideMac-mini.local", "100.112.129.18"):
    try:
        with socket.create_connection((host, 22), timeout=1.5):
            print(f"⚠️  检测到主力机 Mac mini ({host}) 当前仍在联网运行中！", file=sys.stderr)
            print("为防止两台机器同时作为主节点抢占抓取队列，已取消切主。请先停用 Mac mini 上的 vf-macmini-worker，或使用 --force 强制接管。", file=sys.stderr)
            sys.exit(9)
    except OSError:
        continue
sys.exit(0)
PY
  if [[ "$CHECK_RC" -eq 9 ]]; then
    exit 9
  fi
fi

UID_NUM="$(id -u)"
# 暂停备用机待命心跳，防止顶班期间同一台机器在面板既当主节点又当备用机
launchctl bootout "gui/${UID_NUM}/${STANDBY_LABEL}" 2>/dev/null || true

cp "$STANDBY_PLIST_TPL" "$DST"
launchctl bootout "gui/${UID_NUM}/${PRIMARY_LABEL}" 2>/dev/null || true
launchctl bootstrap "gui/${UID_NUM}" "$DST"
launchctl kickstart -k "gui/${UID_NUM}/${PRIMARY_LABEL}"
echo "已将本机切换为向量森林顶班抓取节点（${PRIMARY_LABEL} 已启动，${STANDBY_LABEL} 已暂停）。"
