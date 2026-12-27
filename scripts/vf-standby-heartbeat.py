#!/usr/bin/env python3
"""向量森林备用机轻量心跳与服务巡检守护（仅上报状态，不抢占主节点队列）。"""

from __future__ import annotations

import argparse
import base64
import datetime
import json
import os
import re
import shutil
import socket
import sqlite3
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path


def run_cmd(cmd, timeout=4):
    try:
        out = subprocess.check_output(cmd, stderr=subprocess.STDOUT, timeout=timeout, text=True)
        return 0, out.strip()
    except subprocess.CalledProcessError as e:
        return e.returncode, (e.output or "").strip()
    except Exception as e:
        return -1, str(e)


def detect_tunnel_host(default_host="huangremote-ssh.huangbai.top"):
    env_host = os.environ.get("VF_TUNNEL_HOST", "").strip()
    if env_host:
        return env_host
    cf_dir = Path.home() / ".cloudflared"
    try:
        if cf_dir.is_dir():
            for yml in sorted(cf_dir.glob("*.yml")):
                txt = yml.read_text(encoding="utf-8", errors="ignore")
                m = re.search(r"hostname:\s*([a-zA-Z0-9._-]+\.[a-zA-Z]{2,})", txt)
                if m and "ssh" in txt.lower():
                    return m.group(1).strip()
    except Exception:
        pass
    return default_host


def detect_hardware_model():
    env_model = os.environ.get("VF_STANDBY_MODEL", "").strip()
    if env_model:
        return env_model
    rc, hw_model = run_cmd(["/usr/sbin/sysctl", "-n", "hw.model"], timeout=2)
    rc_m, mem_b = run_cmd(["/usr/sbin/sysctl", "-n", "hw.memsize"], timeout=2)
    mem_gb = f"{round(int(mem_b) / (1024 ** 3))}GB" if (rc_m == 0 and mem_b.isdigit()) else "16GB"
    if rc == 0 and hw_model:
        if "MacBookPro16,1" in hw_model:
            return f"2019 16 寸 MacBook Pro (i7 / {mem_gb})"
        return f"{hw_model} ({mem_gb})"
    return f"MacBook Pro 备用机 ({mem_gb})"


def collect_uptime_seconds():
    rc, out = run_cmd(["/usr/sbin/sysctl", "-n", "kern.boottime"])
    if rc == 0:
        m = re.search(r"sec\s*=\s*(\d+)", out)
        if m:
            return max(0, int(time.time()) - int(m.group(1)))
    return None


def collect_cpu_and_load():
    cores = os.cpu_count() or 1
    try:
        l1, l5, l15 = os.getloadavg()
    except Exception:
        l1 = l5 = l15 = None
    cpu_pct = None
    rc, out = run_cmd(["/usr/bin/top", "-l", "1", "-n", "0"], timeout=6)
    if rc == 0:
        m = re.search(r"CPU usage:\s*([\d.]+)%\s*user,\s*([\d.]+)%\s*sys", out)
        if m:
            cpu_pct = round(min(100.0, float(m.group(1)) + float(m.group(2))), 1)
    if cpu_pct is None and l1 is not None:
        cpu_pct = round(min(100.0, (l1 / cores) * 100.0), 1)
    return {
        "cpuPercent": cpu_pct,
        "loadAvg1m": round(l1, 2) if l1 is not None else None,
        "loadAvg5m": round(l5, 2) if l5 is not None else None,
        "loadAvg15m": round(l15, 2) if l15 is not None else None,
        "cpuCores": cores,
    }


def collect_memory():
    rc, total_s = run_cmd(["/usr/sbin/sysctl", "-n", "hw.memsize"])
    if rc != 0 or not total_s.isdigit():
        return {}
    total_bytes = int(total_s)
    total_gb = round(total_bytes / (1024 ** 3), 2)
    rc2, vm_out = run_cmd(["/usr/bin/vm_stat"])
    if rc2 != 0:
        return {"memTotalGb": total_gb}
    m_ps = re.search(r"page size of (\d+) bytes", vm_out)
    page_size = int(m_ps.group(1)) if m_ps else 4096
    pages = {}
    for line in vm_out.splitlines():
        if ":" in line:
            k, v = line.split(":", 1)
            v = v.strip().rstrip(".")
            if v.isdigit():
                pages[k.strip()] = int(v)
    active = pages.get("Pages active", 0)
    wired = pages.get("Pages wired down", 0)
    compressed = pages.get("Pages occupied by compressor", 0)
    used_bytes = (active + wired + compressed) * page_size
    used_gb = round(min(total_gb, used_bytes / (1024 ** 3)), 2)
    pct = round(min(100.0, (used_gb / total_gb) * 100.0), 1) if total_gb > 0 else None
    return {
        "memUsedGb": used_gb,
        "memTotalGb": total_gb,
        "memPercent": pct,
    }


def collect_disk():
    try:
        usage = shutil.disk_usage("/")
        total_gb = round(usage.total / (1024 ** 3), 1)
        free_gb = round(usage.free / (1024 ** 3), 1)
        used_pct = round(((usage.total - usage.free) / usage.total) * 100.0, 1) if usage.total > 0 else None
        return {
            "diskFreeGb": free_gb,
            "diskTotalGb": total_gb,
            "diskUsedPercent": used_pct,
        }
    except Exception:
        return {}


def collect_battery():
    res = {}
    rc, out = run_cmd(["/usr/bin/pmset", "-g", "batt"])
    if rc == 0:
        m = re.search(r"(\d+)%", out)
        if m:
            res["batteryPercent"] = int(m.group(1))
        low = out.lower()
        res["batteryCharging"] = ("ac power" in low) or ("charging" in low and "discharging" not in low)
    rc2, limit_out = run_cmd(["/usr/bin/defaults", "read", "com.apphousekitchen.aldente-pro", "chargeVal"])
    if rc2 == 0 and limit_out.isdigit():
        res["chargeLimitPercent"] = int(limit_out)
    return res


def probe_local_ego_login_readiness():
    """复用 vf_overseas_collector.snapshot_slot_cookie_presence 只读统计备用机本机 7 槽位登录就绪度。"""
    kb_scripts = str(Path.home() / "orca/projects/Home/topic-reference-kb/scripts")
    try:
        if kb_scripts not in sys.path:
            sys.path.insert(0, kb_scripts)
        from vf_overseas_collector import snapshot_slot_cookie_presence  # type: ignore

        def_pres = snapshot_slot_cookie_presence("default")
        bkp_pres = snapshot_slot_cookie_presence("xhs-backup")
        slot_checks = [
            ("小红书1号", bool(def_pres.get("xiaohongshu"))),
            ("小红书2号", bool(bkp_pres.get("xiaohongshu"))),
            ("抖音", bool(def_pres.get("douyin") or bkp_pres.get("douyin"))),
            ("B站", bool(def_pres.get("bilibili"))),
            ("X", bool(def_pres.get("x"))),
            ("TikTok", bool(def_pres.get("tiktok"))),
            ("Instagram", bool(def_pres.get("instagram"))),
        ]
        missing = [label for label, ok in slot_checks if not ok]
        return len(slot_checks) - len(missing), len(slot_checks), missing
    except Exception:
        return None, 7, []


_TS_UTUN_HEADER_RE = re.compile(r"^(utun\d+):\s+flags=[0-9a-fA-F]+<([^>]*)>")
_TS_IPV4_CGNAT_RE = re.compile(
    r"\binet\s+(100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})\s+-->"
)
_TS_IPV6_ULA_RE = re.compile(r"\binet6\s+fd7a:115c:a1e0:[0-9a-f:]*", re.I)
_TS_STATE_LABELS = {
    "Stopped": "未连接",
    "NoState": "未连接",
    "NeedsLogin": "未登录",
    "NeedsMachineAuth": "待授权",
    "Starting": "启动中",
}


def _pick_tailscale_ipv4(ips) -> str:
    if not isinstance(ips, list):
        return ""
    for item in ips:
        s = str(item or "").strip()
        if s and "." in s:
            return s
    for item in ips:
        s = str(item or "").strip()
        if s:
            return s
    return ""


def _parse_tailscale_status_json(raw_text: str) -> tuple[str, str]:
    txt = (raw_text or "").strip()
    if not txt:
        return "", ""
    brace_idx = txt.find("{")
    if brace_idx > 0:
        txt = txt[brace_idx:]
    data = json.loads(txt)
    if not isinstance(data, dict):
        return "", ""
    b_state = str(data.get("BackendState") or "").strip()
    ips = data.get("TailscaleIPs")
    if not isinstance(ips, list):
        self_node = data.get("Self")
        if isinstance(self_node, dict):
            ips = self_node.get("TailscaleIPs")
    return b_state, _pick_tailscale_ipv4(ips)


def _extract_utun_tailscale_ipv4(ifconfig_text: str, allow_without_ula: bool = False) -> str:
    if not ifconfig_text:
        return ""
    blocks: list[tuple[set[str], list[str]]] = []
    cur_flags: set[str] | None = None
    cur_lines: list[str] = []
    for line in ifconfig_text.splitlines():
        if line and not line[0].isspace():
            if cur_flags is not None:
                blocks.append((cur_flags, cur_lines))
            m = _TS_UTUN_HEADER_RE.match(line)
            if m:
                cur_flags = {f.strip().upper() for f in m.group(2).split(",") if f.strip()}
                cur_lines = [line]
            else:
                cur_flags = None
                cur_lines = []
        elif cur_flags is not None:
            cur_lines.append(line)
    if cur_flags is not None:
        blocks.append((cur_flags, cur_lines))

    for flags, lines in blocks:
        if "UP" not in flags or "RUNNING" not in flags:
            continue
        body = "\n".join(lines)
        m_v4 = _TS_IPV4_CGNAT_RE.search(body)
        if not m_v4:
            continue
        if _TS_IPV6_ULA_RE.search(body) or allow_without_ula:
            return m_v4.group(1)
    return ""


def probe_tailscale_status(
    *,
    ps_text: str = "",
    socket_path: str = "/var/run/tailscaled.socket",
    ipnport_dir: str = "/Library/Tailscale",
    cli_bins: tuple[str, ...] | None = None,
    exec_cmd_fn=None,
    http_get_fn=None,
    ifconfig_fn=None,
) -> tuple[bool, str, str]:
    """
    多通道探测本机异地组网直连状态，避免命令行守护 tailscaled 与桌面版系统扩展并存（一活一停）
    或应用目录迁移导致的漏检与误报关闭。
    """
    if cli_bins is None:
        candidates = [
            "/opt/homebrew/bin/tailscale",
            "/usr/local/bin/tailscale",
            "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
            str(Path.home() / "Applications/Tailscale.app/Contents/MacOS/Tailscale"),
            str(Path.home() / "Applications_Backup/Tailscale.app/Contents/MacOS/Tailscale"),
        ]
        seen_b: set[str] = set()
        cli_bins = tuple(b for b in candidates if not (b in seen_b or seen_b.add(b)))

    if exec_cmd_fn is None:
        c_env = {**os.environ, "LC_ALL": "C", "LANG": "C"}

        def _default_exec(cmd: list[str], timeout: float = 2.5) -> tuple[int, str]:
            try:
                p = subprocess.run(cmd, capture_output=True, text=True, env=c_env, timeout=timeout)
                return p.returncode, p.stdout or ""
            except Exception:
                return -1, ""

        exec_cmd_fn = _default_exec

    if http_get_fn is None:
        no_proxy_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

        def _default_http_get(url: str, headers: dict[str, str], timeout: float = 2.0) -> tuple[int, str]:
            try:
                req = urllib.request.Request(url, headers=headers, method="GET")
                with no_proxy_opener.open(req, timeout=timeout) as resp:
                    return int(getattr(resp, "status", 200)), resp.read().decode("utf-8", errors="replace")
            except Exception:
                return -1, ""

        http_get_fn = _default_http_get

    if ifconfig_fn is None:
        def _default_ifconfig() -> str:
            rc, out = exec_cmd_fn(["/sbin/ifconfig"], 2.0)
            return out if rc == 0 else ""

        ifconfig_fn = _default_ifconfig

    existing_bins = [b for b in cli_bins if os.path.exists(b)]
    seen_states: list[str] = []
    running_ip = ""
    is_running = False

    # 1) 优先直查 /var/run/tailscaled.socket（防止 CLI 在 macOS 下默认连到已停止的 ipnport 系统扩展）
    if socket_path and os.path.exists(socket_path) and existing_bins:
        for ts_bin in existing_bins:
            rc, out = exec_cmd_fn([ts_bin, f"--socket={socket_path}", "status", "--json"], 2.5)
            if rc == 0 and out.strip():
                try:
                    b_state, ip = _parse_tailscale_status_json(out)
                    if b_state == "Running":
                        is_running = True
                        running_ip = ip
                        break
                    if b_state:
                        seen_states.append(b_state)
                    break
                except Exception:
                    continue

    # 2) 探测桌面版 / 系统扩展 LocalAPI（/Library/Tailscale/ipnport + sameuserproof-ro-<port>）
    if not is_running and ipnport_dir:
        ipnport_link = os.path.join(ipnport_dir, "ipnport")
        if os.path.islink(ipnport_link):
            try:
                port_str = os.readlink(ipnport_link).strip()
                if port_str.isdigit():
                    proof = ""
                    for prefix in ("sameuserproof-ro-", "sameuserproof-"):
                        pf = os.path.join(ipnport_dir, f"{prefix}{port_str}")
                        if os.path.isfile(pf) and os.access(pf, os.R_OK):
                            proof = Path(pf).read_text(encoding="utf-8", errors="ignore").strip()
                            if proof:
                                break
                    headers: dict[str, str] = {}
                    if proof:
                        token = base64.b64encode(f":{proof}".encode("utf-8")).decode("ascii")
                        headers["Authorization"] = f"Basic {token}"
                    st_code, body = http_get_fn(f"http://127.0.0.1:{port_str}/localapi/v0/status", headers, 2.0)
                    if st_code == 200 and body.strip():
                        b_state, ip = _parse_tailscale_status_json(body)
                        if b_state == "Running":
                            is_running = True
                            running_ip = ip
                        elif b_state:
                            seen_states.append(b_state)
            except Exception:
                pass

    # 3) 遍历所有 CLI 默认通道（遇到 Stopped 不提前终止）
    if not is_running:
        for ts_bin in existing_bins:
            rc, out = exec_cmd_fn([ts_bin, "status", "--json"], 2.5)
            if rc != 0 or not out.strip():
                continue
            try:
                b_state, ip = _parse_tailscale_status_json(out)
                if b_state == "Running":
                    is_running = True
                    running_ip = ip
                    break
                if b_state:
                    seen_states.append(b_state)
            except Exception:
                continue

    # 4) 内核 utun 网卡真值校验与 IP 补全
    if not is_running or not running_ip:
        ifconfig_text = ifconfig_fn()
        has_ts_proc = bool(re.search(r"tailscaled|io\.tailscale\.ipn|Tailscale", ps_text or ""))
        allow_no_ula = is_running or (has_ts_proc and not seen_states)
        utun_ip = _extract_utun_tailscale_ipv4(ifconfig_text, allow_without_ula=allow_no_ula)
        if utun_ip:
            is_running = True
            if not running_ip:
                running_ip = utun_ip

    if is_running:
        detail = f"在线 ({running_ip})" if running_ip else "在线"
        return True, running_ip, detail

    for preferred in ("NeedsLogin", "NeedsMachineAuth", "Starting", "Stopped", "NoState"):
        if preferred in seen_states:
            return False, "", _TS_STATE_LABELS[preferred]
    if seen_states:
        first_state = seen_states[0]
        return False, "", _TS_STATE_LABELS.get(first_state, "未连接")
    return False, "", "未连接"


def collect_services_and_ts_ip():
    rc_lctl, lctl_out = run_cmd(["/bin/launchctl", "list"])
    running_labels = set()
    if rc_lctl == 0:
        for line in lctl_out.splitlines():
            parts = line.split()
            if len(parts) >= 3 and parts[0] != "-":
                running_labels.add(parts[2])

    rc_ps, ps_out = run_cmd(["/bin/ps", "-eo", "comm="])
    ps_text = ps_out if rc_ps == 0 else ""

    ts_running, ts_ip, ts_detail = probe_tailscale_status(ps_text=ps_text)

    worker_running = "com.huangbai.vf-macmini-worker" in running_labels
    kb_root = Path.home() / "orca/projects/Home/topic-reference-kb"
    venv_py = kb_root / ".venv/bin/python"
    worker_py = kb_root / "scripts/vf-macmini-worker.py"
    eks_py = kb_root / "scripts/egolite_keyword_search.py"
    bili_py = Path.home() / "orca/projects/Home/topic-assistant-public/backend/.venv/bin/python"
    worker_ready = venv_py.is_file() and worker_py.is_file() and eks_py.is_file() and bili_py.is_file()

    if worker_running:
        worker_status = "running"
        worker_detail = "已顶班运行中"
    elif worker_ready:
        ready_cnt, total_cnt, missing_slots = probe_local_ego_login_readiness()
        worker_status = "ready"
        if ready_cnt is None:
            worker_detail = "已预备待命（不抢主队列）"
        elif not missing_slots:
            worker_detail = f"已预备待命 · {ready_cnt}/{total_cnt} 槽位已就绪"
        else:
            short_miss = "、".join(missing_slots[:2]) + ("等" if len(missing_slots) > 2 else "")
            worker_detail = f"已预备待命 · {ready_cnt}/{total_cnt} 槽已登（待登：{short_miss}）"
    else:
        worker_status = "stopped"
        worker_detail = "部分抓片依赖未就绪"

    aldente_running = "AlDente" in ps_text
    rc_lim, lim_out = run_cmd(["/usr/bin/defaults", "read", "com.apphousekitchen.aldente-pro", "chargeVal"])
    lim_text = f"锁电 {lim_out}%" if (rc_lim == 0 and lim_out.isdigit()) else "运行中"

    vf_desktop_running = ("向量森林" in ps_text) or ("Orca" in ps_text)
    vf_desktop_installed = os.path.exists("/Applications/向量森林.app")
    tunnel_host = detect_tunnel_host()

    services = [
        {
            "id": "tailscale",
            "label": "异地组网直连",
            "status": "running" if ts_running else "stopped",
            "detail": ts_detail,
        },
        {
            "id": "cloudflared-ssh",
            "label": "独立外网通道",
            "status": "running" if "com.huangbai.cloudflared-ssh" in running_labels else "stopped",
            "detail": tunnel_host if "com.huangbai.cloudflared-ssh" in running_labels else "未运行",
        },
        {
            "id": "keepawake",
            "label": "防休眠守护",
            "status": "running" if "com.huangbai.keepawake" in running_labels else "stopped",
            "detail": "插电永不休眠" if "com.huangbai.keepawake" in running_labels else "未运行",
        },
        {
            "id": "terminal-autoclose",
            "label": "空闲终端清理",
            "status": "running" if "com.huangbai.terminal-autoclose" in running_labels else "stopped",
            "detail": "10 分钟自动关窗" if "com.huangbai.terminal-autoclose" in running_labels else "未运行",
        },
        {
            "id": "vf-worker",
            "label": "向量森林抓取程序",
            "status": worker_status,
            "detail": worker_detail,
        },
        {
            "id": "aldente",
            "label": "电池锁电保护",
            "status": "running" if aldente_running else "stopped",
            "detail": lim_text if aldente_running else "未运行",
        },
        {
            "id": "vf-desktop",
            "label": "向量森林桌面端",
            "status": "running" if vf_desktop_running else ("ready" if vf_desktop_installed else "stopped"),
            "detail": "运行中" if vf_desktop_running else ("已安装待命" if vf_desktop_installed else "未安装"),
        },
    ]
    return services, ts_ip


def build_opener(base_url, ca_file):
    parsed = urllib.parse.urlparse(base_url)
    host_lower = (parsed.hostname or "").lower()
    if parsed.scheme != "https" and host_lower not in ("127.0.0.1", "localhost", "::1"):
        raise RuntimeError(f"拒绝非 HTTPS 上报地址: {base_url}")
    handlers = [urllib.request.ProxyHandler({})]
    if parsed.scheme == "https":
        if ca_file and os.path.isfile(ca_file):
            ctx = ssl.create_default_context(cafile=ca_file)
        else:
            ctx = ssl.create_default_context()
        handlers.append(urllib.request.HTTPSHandler(context=ctx))
    return urllib.request.build_opener(*handlers)


def send_heartbeat(base_url, api_key, ca_file, worker_id, worker_name, interval_sec):
    metrics = {
        "collectedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "uptimeSeconds": collect_uptime_seconds(),
    }
    metrics.update(collect_cpu_and_load())
    metrics.update(collect_memory())
    metrics.update(collect_disk())
    metrics.update(collect_battery())

    services, ts_ip = collect_services_and_ts_ip()
    ssh_alias = os.environ.get("VF_STANDBY_SSH_ALIAS", f"ssh {worker_id}").strip()
    explicit_host = os.environ.get("VF_STANDBY_HOST", "").strip()
    if explicit_host:
        host_display = explicit_host
    elif ts_ip:
        host_display = f"{worker_id} · {ts_ip}"
    else:
        host_display = f"{worker_id} · {socket.gethostname()}"

    payload = {
        "action": "ops.standbyHeartbeat",
        "input": {
            "workerId": worker_id,
            "name": worker_name,
            "host": host_display,
            "model": detect_hardware_model(),
            "role": "standby",
            "optionalOnline": True,
            "sshAlias": ssh_alias,
            "nextHeartbeatInSeconds": interval_sec,
            "systemMetrics": metrics,
            "services": services,
        },
    }

    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        base_url.rstrip("/") + "/api/workbench",
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "X-VF-Automation-Key": api_key,
            "Authorization": f"Bearer {api_key}",
        },
    )
    opener = build_opener(base_url, ca_file)
    with opener.open(req, timeout=20) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
        return resp.status, raw


def apply_desired_toggles(toggles):
    """根据工作台运维页下发的后台程序开关，在备用值班机本机自动启停对应守护服务。"""
    if not isinstance(toggles, dict):
        return
    uid = str(os.getuid())
    rc_lctl, lctl_out = run_cmd(["/bin/launchctl", "list"])
    running_labels = set()
    if rc_lctl == 0:
        for line in lctl_out.splitlines():
            parts = line.split()
            if len(parts) >= 3 and parts[0] != "-":
                running_labels.add(parts[2])

    def sync_agent(label, plist_path, want_on):
        is_on = label in running_labels
        if want_on and not is_on and plist_path.is_file():
            run_cmd(["/bin/launchctl", "bootstrap", f"gui/{uid}", str(plist_path)], timeout=4)
            run_cmd(["/bin/launchctl", "kickstart", "-k", f"gui/{uid}/{label}"], timeout=4)
        elif (not want_on) and is_on:
            run_cmd(["/bin/launchctl", "bootout", f"gui/{uid}/{label}"], timeout=4)

    la_dir = Path.home() / "Library" / "LaunchAgents"
    if isinstance(toggles.get("keepawake"), bool):
        sync_agent("com.huangbai.keepawake", la_dir / "com.huangbai.keepawake.plist", toggles["keepawake"])
    if isinstance(toggles.get("terminalAutoclose"), bool):
        sync_agent("com.huangbai.terminal-autoclose", la_dir / "com.huangbai.terminal-autoclose.plist", toggles["terminalAutoclose"])
    if isinstance(toggles.get("dutyAutostart"), bool):
        sync_agent("com.huangbai.cloudflared-ssh", la_dir / "com.huangbai.cloudflared-ssh.plist", toggles["dutyAutostart"])

    # 网页一键切换抓片执行：开启时拉起本机 vf-macmini-worker（保持备用心跳低频同步以便后续可从网页切回），关闭时卸载退回待命
    if isinstance(toggles.get("scraperWorker"), bool):
        want_worker = toggles["scraperWorker"]
        worker_label = "com.huangbai.vf-macmini-worker"
        worker_on = worker_label in running_labels
        tpl = Path.home() / ".config" / "vf-macmini-worker" / f"{worker_label}.plist.standby"
        dst = la_dir / f"{worker_label}.plist"
        if want_worker and not worker_on and tpl.is_file():
            try:
                shutil.copy2(tpl, dst)
                run_cmd(["/bin/launchctl", "bootstrap", f"gui/{uid}", str(dst)], timeout=5)
                run_cmd(["/bin/launchctl", "kickstart", "-k", f"gui/{uid}/{worker_label}"], timeout=5)
            except Exception:
                pass
        elif (not want_worker) and (worker_on or dst.is_file()):
            run_cmd(["/bin/launchctl", "bootout", f"gui/{uid}/{worker_label}"], timeout=5)
            try:
                dst.unlink(missing_ok=True)
            except Exception:
                pass


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--url", default=os.environ.get("VF_WORKBENCH_URL", "https://work.huangbai.online"))
    p.add_argument("--worker-id", default=os.environ.get("VF_STANDBY_ID", "huangremote"))
    p.add_argument("--worker-name", default=os.environ.get("VF_STANDBY_NAME", "MacBook Pro 备用机"))
    p.add_argument("--interval", type=int, default=120)
    p.add_argument("--once", action="store_true")
    args = p.parse_args()

    api_key = os.environ.get("VF_AUTOMATION_API_KEY", "").strip()
    ca_file = os.environ.get("VF_CA_CERT_FILE", "").strip()
    if not api_key:
        print("缺少 VF_AUTOMATION_API_KEY", file=sys.stderr, flush=True)
        sys.exit(2)

    while True:
        ts = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        try:
            code, raw_resp = send_heartbeat(args.url, api_key, ca_file, args.worker_id, args.worker_name, args.interval)
            print(f"[{ts}] standby heartbeat ok ({code})", flush=True)
            try:
                parsed_resp = json.loads(raw_resp)
                if isinstance(parsed_resp, dict) and isinstance(parsed_resp.get("desiredToggles"), dict):
                    apply_desired_toggles(parsed_resp["desiredToggles"])
            except Exception:
                pass
            if args.once:
                return
        except urllib.error.HTTPError as e:
            err_body = ""
            try:
                err_body = e.read().decode("utf-8", errors="replace")[:200]
            except Exception:
                pass
            print(f"[{ts}] standby heartbeat http error {e.code}: {err_body}", file=sys.stderr, flush=True)
            if args.once:
                sys.exit(1)
        except Exception as e:
            print(f"[{ts}] standby heartbeat error: {e}", file=sys.stderr, flush=True)
            if args.once:
                sys.exit(1)
        time.sleep(max(30, args.interval))


if __name__ == "__main__":
    main()
