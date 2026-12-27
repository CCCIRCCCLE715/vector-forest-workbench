#!/usr/bin/env bash
# 向量森林 · Mac mini 小管家开机自启常驻服务一键配置与环境切换脚本 (launchd)
# 安全机制：密钥仅写入 0600 权限的 worker.env 通过环境变量注入，绝不拼入命令行参数（防 ps 泄露）。
# 用法：
#   1) 首次挂载并启动常驻（通过环境变量传入密钥，全程不进进程参数）：
#      VF_AUTOMATION_API_KEY="<密钥>" bash scripts/install_vf_worker_service.sh --url "https://118.196.95.140" [--ca-cert "$HOME/.config/vf-macmini-worker/ca.pem"]
#   2) 热切换工作台 HTTPS 地址（保留已有 0600 worker.env 密钥）：
#      bash scripts/install_vf_worker_service.sh --url "https://118.196.95.140"
#   3) 查看运行状态与日志：
#      bash scripts/install_vf_worker_service.sh --status

set -euo pipefail

LABEL="com.huangbai.vf-macmini-worker"
PLIST_PATH="$HOME/Library/LaunchAgents/${LABEL}.plist"
CONF_DIR="$HOME/.config/vf-macmini-worker"
ENV_FILE="${CONF_DIR}/worker.env"
RUNNER_SH="${CONF_DIR}/run_worker.sh"
LOG_OUT="$HOME/Library/Logs/vf-macmini-worker.log"
LOG_ERR="$HOME/Library/Logs/vf-macmini-worker.err.log"

PY_BIN="/Users/huangbai/orca/projects/Home/topic-reference-kb/.venv/bin/python"
WORKER_PY="/Users/huangbai/orca/projects/Home/topic-reference-kb/scripts/vf_macmini_worker.py"
SCRAPER_PY="/Users/huangbai/orca/projects/Home/topic-reference-kb/scripts/vf_macmini_scraper.py"

URL_ARG=""
KEY_ARG=""
CA_CERT_ARG=""
INGEST_ARG=""
WORKER_NAME_ARG=""
STATUS_ONLY=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --url) URL_ARG="$2"; shift 2 ;;
    --api-key) KEY_ARG="$2"; shift 2 ;;
    --ca-cert) CA_CERT_ARG="$2"; shift 2 ;;
    --ingest-action) INGEST_ARG="$2"; shift 2 ;;
    --worker-name) WORKER_NAME_ARG="$2"; shift 2 ;;
    --status) STATUS_ONLY=1; shift ;;
    *) echo "未知参数: $1" >&2; exit 2 ;;
  esac
done

if [[ "$STATUS_ONLY" -eq 1 ]]; then
  launchctl list | grep "$LABEL" || echo "服务尚未加载: $LABEL"
  tail -n 25 "$LOG_OUT" "$LOG_ERR" 2>/dev/null || true
  exit 0
fi

mkdir -p "$CONF_DIR" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
chmod 700 "$CONF_DIR"

if [[ -f "$ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$ENV_FILE"
fi

FINAL_URL="${URL_ARG:-${VF_WORKBENCH_URL:-https://118.196.95.140}}"
FINAL_KEY="${KEY_ARG:-${VF_AUTOMATION_API_KEY:-}}"
FINAL_CA_CERT="${CA_CERT_ARG:-${VF_CA_CERT_FILE:-}}"
FINAL_INGEST="${INGEST_ARG:-${VF_INGEST_ACTION:-topics.importWeeklyHot}}"
FINAL_NAME="${WORKER_NAME_ARG:-${VF_WORKER_NAME:-Mac mini 抓取机}}"
FINAL_GEMINI_KEY="${VF_GEMINI_API_KEY:-${GEMINI_API_KEY:-}}"
FINAL_GEMINI_MODEL="${VF_TOPIC_GEMINI_MODEL:-gemini-3.1-flash-lite-preview}"

if [[ -z "$FINAL_KEY" ]]; then
  echo "错误：首次安装请预先导出环境变量 VF_AUTOMATION_API_KEY 后执行" >&2
  exit 2
fi

if [[ ! "$FINAL_URL" =~ ^https:// ]] && [[ ! "$FINAL_URL" =~ ^http://(127\.0\.0\.1|localhost)(:|/|$) ]]; then
  echo "错误：生产环境工作台地址必须使用 https:// 加密传输（当前: ${FINAL_URL}）" >&2
  exit 2
fi

cat > "$ENV_FILE" <<EOF
export VF_WORKBENCH_URL="${FINAL_URL}"
export VF_AUTOMATION_API_KEY="${FINAL_KEY}"
export VF_CA_CERT_FILE="${FINAL_CA_CERT}"
export VF_INGEST_ACTION="${FINAL_INGEST}"
export VF_WORKER_NAME="${FINAL_NAME}"
export VF_EGO_SERVER_NAME="xhs-backup"
export GEMINI_API_KEY="${FINAL_GEMINI_KEY}"
export VF_TOPIC_GEMINI_MODEL="${FINAL_GEMINI_MODEL}"
export PATH="${HOME}/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
EOF
chmod 600 "$ENV_FILE"

cat > "$RUNNER_SH" <<EOF
#!/usr/bin/env bash
set -euo pipefail
source "${ENV_FILE}"
exec "${PY_BIN}" "${WORKER_PY}" \\
  --url "\${VF_WORKBENCH_URL}" \\
  --worker-name "\${VF_WORKER_NAME}" \\
  --scraper-cmd "${PY_BIN} ${SCRAPER_PY}"
EOF
chmod 700 "$RUNNER_SH"

cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${RUNNER_SH}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>/Users/huangbai/orca/projects/Home/topic-reference-kb</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>15</integer>
  <key>StandardOutPath</key>
  <string>${LOG_OUT}</string>
  <key>StandardErrorPath</key>
  <string>${LOG_ERR}</string>
</dict>
</plist>
EOF

UID_NUM="$(id -u)"
launchctl bootout "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1 || true
launchctl bootstrap "gui/${UID_NUM}" "$PLIST_PATH"
launchctl kickstart -k "gui/${UID_NUM}/${LABEL}"

echo "✅ 已注册并启动开机自启常驻服务: ${LABEL}"
echo "   上报地址: ${FINAL_URL}"
echo "   日志文件: ${LOG_OUT}"
