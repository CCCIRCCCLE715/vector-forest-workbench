#!/usr/bin/env python3
"""向量森林备用机轻量心跳与服务巡检守护（仅上报状态，不抢占主节点队列）。"""

import argparse
import datetime
import json
import os
import re
import shutil
import ssl
import subprocess
import sys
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


def collect_services():
    rc_lctl, lctl_out = run_cmd(["/bin/launchctl", "list"])
    running_labels = set()
    if rc_lctl == 0:
        for line in lctl_out.splitlines():
            parts = line.split()
            if len(parts) >= 3 and parts[0] != "-":
                running_labels.add(parts[2])

    rc_ps, ps_out = run_cmd(["/bin/ps", "-eo", "comm="])
    ps_text = ps_out if rc_ps == 0 else ""

    ts_running = False
    ts_detail = "未连接"
    rc_ts, ts_out = run_cmd(["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "status", "--json"], timeout=4)
    if rc_ts == 0:
        try:
            ts_j = json.loads(ts_out)
            if ts_j.get("BackendState") == "Running":
                ts_running = True
                ips = ts_j.get("TailscaleIPs") or []
                ts_detail = f"在线 ({ips[0]})" if ips else "在线"
            elif ts_j.get("BackendState") == "Stopped":
                ts_detail = "未连接"
            else:
                ts_detail = ts_j.get("BackendState") or "已停止"
        except Exception:
            pass

    worker_running = "com.huangbai.vf-macmini-worker" in running_labels
    venv_py = Path.home() / "orca/projects/Home/topic-reference-kb/.venv/bin/python"
    worker_py = Path.home() / "orca/projects/Home/topic-reference-kb/scripts/vf_macmini_worker.py"
    worker_ready = venv_py.is_file() and worker_py.is_file()

    aldente_running = "AlDente" in ps_text
    rc_lim, lim_out = run_cmd(["/usr/bin/defaults", "read", "com.apphousekitchen.aldente-pro", "chargeVal"])
    lim_text = f"锁电 {lim_out}%" if (rc_lim == 0 and lim_out.isdigit()) else "运行中"

    vf_desktop_running = ("向量森林" in ps_text) or ("Orca" in ps_text)

    return [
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
            "detail": "huangremote-ssh.huangbai.top" if "com.huangbai.cloudflared-ssh" in running_labels else "未运行",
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
            "status": "running" if worker_running else ("ready" if worker_ready else "stopped"),
            "detail": "已顶班运行中" if worker_running else ("已预备待命（不抢主队列）" if worker_ready else "未部署"),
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
            "status": "running" if vf_desktop_running else "ready",
            "detail": "运行中" if vf_desktop_running else "已安装待命",
        },
    ]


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

    payload = {
        "action": "ops.standbyHeartbeat",
        "input": {
            "workerId": worker_id,
            "name": worker_name,
            "host": "huangremote · 100.101.80.100",
            "model": "2019 16 寸 MacBook Pro (i7 / 16GB)",
            "role": "standby",
            "optionalOnline": True,
            "sshAlias": "ssh huangremote",
            "nextHeartbeatInSeconds": interval_sec,
            "systemMetrics": metrics,
            "services": collect_services(),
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
            code, _ = send_heartbeat(args.url, api_key, ca_file, args.worker_id, args.worker_name, args.interval)
            print(f"[{ts}] standby heartbeat ok ({code})", flush=True)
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
