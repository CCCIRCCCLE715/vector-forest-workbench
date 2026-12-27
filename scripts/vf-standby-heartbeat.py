#!/usr/bin/env python3
"""向量森林备用机轻量心跳与服务巡检守护（仅上报状态，不抢占主节点队列）。"""

import argparse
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
    """轻量只读统计备用机本机 Ego Lite 默认槽与备用槽 Cookie 就绪度（绝不写库或弹窗）。"""
    citro_base = Path.home() / "Library" / "Application Support" / "Citro Labs"
    default_db = citro_base / "Ego" / "Default" / "Cookies"
    backup_db = citro_base / "ego-lite-backup" / "Default" / "Cookies"

    def check_db_cookies(db_path, checks):
        if not db_path.is_file():
            return {k: False for k in checks}
        tmp_dir = tempfile.mkdtemp(prefix="vf-sb-ck-")
        try:
            dst = Path(tmp_dir) / "Cookies"
            shutil.copy2(db_path, dst)
            for ext in ("-wal", "-shm"):
                src_ext = Path(str(db_path) + ext)
                if src_ext.is_file():
                    shutil.copy2(src_ext, Path(str(dst) + ext))
            conn = sqlite3.connect(f"file:{dst}?mode=ro", uri=True, timeout=1.5)
            try:
                out = {}
                for key, (host_like, names) in checks.items():
                    q_marks = ",".join("?" for _ in names)
                    cur = conn.execute(
                        f"SELECT COUNT(1) FROM cookies WHERE host_key LIKE ? AND name IN ({q_marks})",
                        (host_like, *names),
                    )
                    row = cur.fetchone()
                    out[key] = bool(row and row[0] > 0)
                return out
            finally:
                conn.close()
        except Exception:
            return {k: False for k in checks}
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)

    def_checks = {
        "小红书1号": ("%xiaohongshu.com%", ("web_session",)),
        "抖音": ("%douyin.com%", ("sessionid", "sessionid_ss", "sid_tt")),
        "B站": ("%bilibili.com%", ("SESSDATA",)),
        "X": ("%.x.com%", ("auth_token",)),
        "TikTok": ("%tiktok.com%", ("sessionid", "sessionid_ss", "sid_tt")),
        "Instagram": ("%instagram.com%", ("sessionid",)),
    }
    res_def = check_db_cookies(default_db, def_checks)
    if not res_def.get("X"):
        res_tw = check_db_cookies(default_db, {"X": ("%.twitter.com%", ("auth_token",))})
        res_def["X"] = bool(res_tw.get("X"))
    res_bkp = check_db_cookies(backup_db, {"小红书2号": ("%xiaohongshu.com%", ("web_session",))})

    all_slots = {**res_def, **res_bkp}
    missing = [label for label, ok in all_slots.items() if not ok]
    ready_cnt = len(all_slots) - len(missing)
    return ready_cnt, len(all_slots), missing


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

    ts_running = False
    ts_ip = ""
    ts_detail = "未连接"
    for ts_bin in (
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        "/opt/homebrew/bin/tailscale",
        "/usr/local/bin/tailscale",
    ):
        if not os.path.exists(ts_bin):
            continue
        rc_ts, ts_out = run_cmd([ts_bin, "status", "--json"], timeout=4)
        if rc_ts == 0:
            try:
                ts_j = json.loads(ts_out)
                if ts_j.get("BackendState") == "Running":
                    ts_running = True
                    ips = ts_j.get("TailscaleIPs") or []
                    ts_ip = ips[0] if ips else ""
                    ts_detail = f"在线 ({ts_ip})" if ts_ip else "在线"
                elif ts_j.get("BackendState") == "Stopped":
                    ts_detail = "未连接"
                else:
                    ts_detail = ts_j.get("BackendState") or "已停止"
            except Exception:
                pass
        break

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
        if not missing_slots:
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
