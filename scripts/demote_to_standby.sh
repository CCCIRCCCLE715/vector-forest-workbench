#!/usr/bin/env bash
# 将备用机从顶班抓取节点退回日常待命状态，并自动恢复备用心跳上报守护。
set -euo pipefail

PRIMARY_LABEL="com.huangbai.vf-macmini-worker"
STANDBY_LABEL="com.huangbai.vf-standby-agent"
STANDBY_PLIST="$HOME/Library/LaunchAgents/${STANDBY_LABEL}.plist"
UID_NUM="$(id -u)"

launchctl bootout "gui/${UID_NUM}/${PRIMARY_LABEL}" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/${PRIMARY_LABEL}.plist"

if [[ -f "$STANDBY_PLIST" ]]; then
  launchctl bootout "gui/${UID_NUM}/${STANDBY_LABEL}" 2>/dev/null || true
  launchctl bootstrap "gui/${UID_NUM}" "$STANDBY_PLIST"
  launchctl kickstart -k "gui/${UID_NUM}/${STANDBY_LABEL}"
fi
echo "已退回备用待命状态（${PRIMARY_LABEL} 已停止，${STANDBY_LABEL} 已恢复待命上报）。"
