#!/usr/bin/env python3
"""清吾 · 服务器巡检

两个模式：
  check  轻量检查（每 30 分钟），**只在异常时发信**，同一异常 6 小时内不重复
  daily  完整简报（每天 08:00），**总是发信**

为什么用 Python 而不是 bash：要拼 JSON、算天数、分类告警，bash 里全是引号地狱。
只依赖标准库 + 系统里的 curl / openssl / rclone，机器上不用装任何东西。

发信走本机中继 127.0.0.1:8790（见 /data/mail-relay/relay.py），
凭据从 config.json 读，不在本文件里硬编码。
"""

from __future__ import annotations

import fcntl
import glob
import json
import os
import shutil
import socket
import subprocess
import sys
import time
import urllib.request

SITE = "https://www.qingwu.ink"
CERT = "/etc/letsencrypt/live/qingwu.ink/cert.pem"
BACKUP_DIR = "/data/backup"
RELAY_CONF = "/data/mail-relay/config.json"
R2_CONF = "/etc/qingwu-r2.conf"
R2_PREFIX = "backup"
STATE_DIR = "/var/lib/qingwu-health"

SERVICES = ["nginx", "qingwu-api", "qingwu-mail", "matrix-synapse", "fail2ban"]
ONESHOT_UNITS = ["qingwu-deploy.service", "qingwu-backup.service"]

# 阈值
DISK_WARN = 85          # %
MEM_WARN = 150          # MB 可用
CERT_WARN_DAYS = 20
BACKUP_STALE_H = 26     # 备份超过 26 小时算失败
ALERT_COOLDOWN_H = 6    # 同一类告警的静默期
DEPLOY_LOCK = "/tmp/qingwu-deploy.lock"
DEPLOY_WAIT_S = 240     # 巡检撞上自动发布时最多等它让出锁（unit 的 TimeoutStartSec 要更大）
TRANSIENT_STATES = ("activating", "deactivating", "reloading")
TRANSIENT_RETRY = 4     # is-active 处于过渡态时的重试次数
TRANSIENT_WAIT_S = 2


def run(cmd: list[str], timeout: int = 20) -> tuple[int, str]:
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return p.returncode, (p.stdout or "").strip()
    except subprocess.TimeoutExpired:
        return 124, ""
    except FileNotFoundError:
        return 127, ""


def sh(cmd: str, timeout: int = 20) -> str:
    try:
        p = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=timeout)
        return (p.stdout or "").strip()
    except Exception:
        return ""


def wait_for_deploy() -> bool:
    """等自动发布结束再巡检。

    2026-12-15 踩过：release.py 每次自动发布都会 `systemctl restart qingwu-api`，
    正好和 21:00 的巡检撞上——接口读不到、服务处于 deactivating，发了一封假告警。
    发布全程持有 /tmp/qingwu-deploy.lock，这里等它让出锁即可。
    """
    deadline = time.time() + DEPLOY_WAIT_S
    while True:
        try:
            fd = os.open(DEPLOY_LOCK, os.O_CREAT | os.O_RDWR, 0o644)
        except OSError:
            return False
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            os.close(fd)
            if time.time() >= deadline:
                return False
            time.sleep(2)
            continue
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)
        return True


def service_state(name: str) -> str:
    """is-active 的包装：重启/停止过渡态多等两轮，别把瞬态当故障。"""
    st = "未知"
    for attempt in range(TRANSIENT_RETRY):
        _, st = run(["systemctl", "is-active", name])
        st = st or "未知"
        if st == "active" or st not in TRANSIENT_STATES:
            break
        if attempt < TRANSIENT_RETRY - 1:
            time.sleep(TRANSIENT_WAIT_S)
    return st


# ---------- 各项检查：返回 (ok, level, title, detail) ----------

def check_site() -> list[tuple[bool, str, str, str]]:
    rc, code = run(["curl", "-k", "-s", "-o", "/dev/null", "-w", "%{http_code}",
                    "--max-time", "10", "-H", "Host: www.qingwu.ink", "https://127.0.0.1/"])
    ok = code == "200"
    out = [(ok, "danger", "站点首页", "HTTP " + (code or "无响应"))]
    # 打点能力接口永远返回 200，改查真实读库结果和采集启用状态。
    for endpoint, field in (("site-summary", "ok"), ("hit", "enabled")):
        ok = False
        for attempt in range(3):
            rc, body = run(["curl", "-kfsS", "-H", "Cache-Control: no-cache", "--max-time", "10", "-H", "Host: www.qingwu.ink",
                            "https://127.0.0.1/api/" + endpoint])
            try:
                data = json.loads(body)
                ok = rc == 0 and isinstance(data, dict) and data.get(field) is True
            except ValueError:
                ok = False
            if ok:
                break
            if attempt < 2:
                time.sleep(2)
        out.append((ok, "danger", "接口 /api/" + endpoint, "正常" if ok else "读取失败或未开启"))
    return out


def check_services() -> list[tuple[bool, str, str, str]]:
    out = []
    for s in SERVICES:
        st = service_state(s)
        out.append((st == "active", "danger", "服务 " + s, st))
    return out


def check_oneshot() -> list[tuple[bool, str, str, str]]:
    """oneshot 服务平时是 inactive，只关心它上一次是不是失败了。

    2026-11-10 踩过：auto-deploy.sh 的执行位被一次 pull 重置成 644，
    systemd 报 203/EXEC，**自动部署静默坏了 25 分钟没人知道**——因为没人看不等于没失败。
    """
    out = []
    for s in ONESHOT_UNITS:
        _, st = run(["systemctl", "is-failed", s])
        label = s.replace(".service", "")
        out.append((st != "failed", "danger", "任务 " + label, st or "未知"))
    return out


def check_disk() -> list[tuple[bool, str, str, str]]:
    u = shutil.disk_usage("/")
    pct = round(u.used / u.total * 100)
    free_gb = u.free / 1024**3
    return [(pct < DISK_WARN, "warn", "磁盘", f"{pct}% 已用，剩 {free_gb:.1f} GB")]


def check_mem() -> list[tuple[bool, str, str, str]]:
    avail = 0
    with open("/proc/meminfo") as f:
        for line in f:
            if line.startswith("MemAvailable:"):
                avail = int(line.split()[1]) // 1024
                break
    return [(avail > MEM_WARN, "warn", "内存", f"可用 {avail} MB")]


def check_cert() -> list[tuple[bool, str, str, str]]:
    _, txt = run(["openssl", "x509", "-enddate", "-noout", "-in", CERT])
    if "notAfter=" not in txt:
        return [(False, "danger", "TLS 证书", "读不到证书")]
    raw = txt.split("notAfter=")[1].strip()
    try:
        exp = time.mktime(time.strptime(raw, "%b %d %H:%M:%S %Y %Z"))
    except ValueError:
        return [(True, "warn", "TLS 证书", "到期时间解析失败：" + raw)]
    days = int((exp - time.time()) // 86400)
    return [(days > CERT_WARN_DAYS, "warn", "TLS 证书", f"还有 {days} 天（{raw}）")]


def check_bridge() -> list[tuple[bool, str, str, str]]:
    """长亭互联是否还在走。

    为什么值得单独巡检：桥接失败是**静默**的 —— 站内照常聊天，只是大厅那边
    再也收不到我们的话。没有这条检查，可能一周后才发现（2026-12-01 加）。
    """
    import glob as _glob
    import sqlite3

    vars_path = "/data/qingwu/worker/.dev.vars"
    try:
        text = open(vars_path, encoding="utf-8").read()
    except OSError as e:
        return [(True, "info", "长亭互联", "读不到 .dev.vars（%s），跳过" % e)]
    if "MATRIX_ROOM=" not in text:
        return [(True, "info", "长亭互联", "没配 MATRIX_ROOM，视为未启用")]

    dbs = [x for x in _glob.glob(
        "/data/qingwu/worker/.wrangler/state/v3/d1/miniflare-D1DatabaseObject/*.sqlite")
        if "metadata" not in x]
    if len(dbs) != 1:
        return [(False, "warn", "长亭互联", "未能唯一确定本地数据库")]

    try:
        conn = sqlite3.connect("file:" + dbs[0] + "?mode=ro", uri=True)
        row = conn.execute("SELECT updated_at FROM chat_sync WHERE id = 1").fetchone()
        paused = conn.execute("SELECT paused FROM chat_bridge_state WHERE id = 1").fetchone()
        failed = conn.execute(
            "SELECT COUNT(*) FROM chat_outbox WHERE status = 'failed'").fetchone()
        overdue = conn.execute(
            "SELECT COUNT(*) FROM chat_outbox WHERE status IN ('queued','sending') AND next_at < ?",
            (int(time.time() * 1000) - 1200000,)).fetchone()[0]
        conn.close()
    except Exception as e:  # noqa: BLE001
        return [(False, "warn", "长亭互联", "查库失败：%r" % (e,))]

    if paused and paused[0]:
        return [(True, "info", "长亭互联", "已手动暂停（后台「长亭」里恢复）")]

    out = []
    if row and row[0]:
        lag_min = int((time.time() * 1000 - row[0]) / 60000)
        if lag_min > 20:
            out.append((False, "warn", "长亭互联",
                        "入站已停 %d 分钟（crontab 或 Synapse 可能有问题）" % lag_min))
        else:
            out.append((True, "ok", "长亭互联", "入站 %d 分钟前同步过" % max(0, lag_min)))
    else:
        out.append((False, "warn", "长亭互联", "chat_sync 没有游标（还没成功同步过）"))

    n_failed = failed[0] if failed else 0
    if overdue:
        out.append((False, "warn", "长亭积压", f"{overdue} 条已超时超过 20 分钟"))
    if n_failed > 5:
        out.append((False, "warn", "长亭出站",
                    "%d 条卡在 failed（看 /var/log/qingwu-api.log 的 [bridge]）" % n_failed))
    return out


def check_backup() -> list[tuple[bool, str, str, str]]:
    files = glob.glob(os.path.join(BACKUP_DIR, "qingwu-*.age"))
    if not files:
        return [(False, "danger", "本地备份", "一份都没有")]
    newest = max(files, key=os.path.getmtime)
    hours = (time.time() - os.path.getmtime(newest)) / 3600
    size = os.path.getsize(newest) / 1024
    return [(0 <= hours < BACKUP_STALE_H and size > 0, "danger", "本地备份",
             f"最新 {os.path.basename(newest)}（{hours:.1f} 小时前，{size:.0f} KB）")]


def check_r2() -> list[tuple[bool, str, str, str]]:
    if not os.path.exists(R2_CONF):
        return [(False, "warn", "R2 备份", "未配置，无法核实异地备份")]
    env = dict(os.environ)
    try:
        with open(R2_CONF) as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    k, v = line.split("=", 1)
                    env[k.strip()] = v.strip()
    except OSError:
        return [(False, "warn", "R2 备份", "读不到凭据文件")]
    env.update({
        "RCLONE_CONFIG_R2_TYPE": "s3",
        "RCLONE_CONFIG_R2_PROVIDER": "Cloudflare",
        "RCLONE_CONFIG_R2_ACCESS_KEY_ID": env.get("R2_ACCESS_KEY_ID", ""),
        "RCLONE_CONFIG_R2_SECRET_ACCESS_KEY": env.get("R2_SECRET_ACCESS_KEY", ""),
        "RCLONE_CONFIG_R2_ENDPOINT":
            f"https://{env.get('R2_ACCOUNT_ID','')}.r2.cloudflarestorage.com",
        "RCLONE_CONFIG_R2_REGION": "auto",
    })
    try:
        p = subprocess.run(["rclone", "lsf", "--files-only", "--format", "sp", "--separator", "|", f"r2:{env.get('R2_BUCKET','')}/{R2_PREFIX}/"],
                           capture_output=True, text=True, timeout=40, env=env)
    except subprocess.TimeoutExpired:
        return [(False, "warn", "R2 备份", "列举超时")]
    if p.returncode:
        return [(False, "danger", "R2 备份", "远端列举失败")]
    files = {}
    for line in p.stdout.splitlines():
        size, _, name = line.partition("|")
        if name.startswith("qingwu-") and name.endswith(".age") and size.strip().isdigit():
            files[name] = int(size)
    if not files:
        return [(False, "danger", "R2 备份", "没有识别到备份文件")]
    newest = max(files)
    # 文件名里带时间戳：qingwu-20261110-1907.tar.gz.age
    try:
        stamp = newest.replace("qingwu-", "")[:13]
        ts = time.mktime(time.strptime(stamp, "%Y%m%d-%H%M"))
        hours = (time.time() - ts) / 3600
    except Exception:
        return [(False, "warn", "R2 备份", f"最新 {newest}，时间解析失败")]
    return [(0 <= hours < BACKUP_STALE_H and files[newest] > 0, "danger", "R2 备份",
             f"最新 {newest}（{hours:.1f} 小时前，共 {len(files)} 份）")]


def check_traffic() -> list[tuple[bool, str, str, str]]:
    """5xx 与封禁数属于「信息」，不参与告警判定。"""
    log = "/var/log/nginx/access.log"
    err5 = "0"
    if os.path.exists(log):
        err5 = sh(f"tail -n 20000 {log} | awk '$9 ~ /^5/ {{c++}} END {{print c+0}}'") or "0"
    banned = "?"
    _, out = run(["fail2ban-client", "status", "sshd"])
    for line in out.splitlines():
        if "Currently banned" in line:
            banned = line.split(":")[-1].strip()
    load = os.getloadavg()[0]
    try:
        with open("/proc/uptime") as f:
            up_h = float(f.read().split()[0]) / 3600
    except OSError:
        up_h = 0
    return [(True, "info", "近 2 万行 5xx", err5),
            (True, "info", "SSH 当前封禁", banned),
            (True, "info", "负载 / 运行时长", f"{load:.2f} / {up_h:.0f} 小时")]


# ---------- 发信 ----------

def relay_conf() -> tuple[str, str, str]:
    with open(RELAY_CONF) as f:
        cfg = json.load(f)
    token = cfg.get("token") or ""
    sender = cfg.get("from") or cfg.get("smtp_user") or ""
    to = cfg.get("smtp_user") or ""
    return token, sender, to


def send(subject: str, text: str, html: str) -> bool:
    try:
        token, sender, to = relay_conf()
        if not token or not to:
            print("relay 未配置 token/收件人", file=sys.stderr)
            return False
        payload = json.dumps({"from": sender, "to": to, "subject": subject,
                              "text": text, "html": html}).encode()
        req = urllib.request.Request(
            "http://127.0.0.1:8790/send", data=payload,
            headers={"Authorization": "Bearer " + token,
                     "Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status == 200
    except Exception as e:
        print("发信失败: %r" % (e,), file=sys.stderr)
        return False


def render(rows, mode: str, when: str) -> tuple[str, str, bool]:
    bad = [r for r in rows if not r[0]]
    danger = [r for r in rows if not r[0] and r[1] == "danger"]
    color = {"danger": "#c0392b", "warn": "#b7791f", "info": "#555"}

    t = [f"清吾巡检 · {when}", ""]
    for ok, lvl, title, detail in rows:
        mark = "OK  " if ok else ("!!  " if lvl == "danger" else "?   ")
        t.append(f"{mark}{title:<14} {detail}")
    body_text = "\n".join(t)

    tr = []
    for ok, lvl, title, detail in rows:
        mark = "正常" if ok else ("异常" if lvl == "danger" else "注意")
        c = "#2e7d32" if ok else color.get(lvl, "#555")
        tr.append(
            f'<tr><td style="padding:7px 12px;border-bottom:1px solid #eee;color:{c};'
            f'white-space:nowrap">{mark}</td>'
            f'<td style="padding:7px 12px;border-bottom:1px solid #eee">{title}</td>'
            f'<td style="padding:7px 12px;border-bottom:1px solid #eee;color:#333">{detail}</td></tr>')

    head = "全部正常" if not bad else f"{len(bad)} 项需要注意"
    head_color = "#2e7d32" if not bad else ("#c0392b" if danger else "#b7791f")
    html = f"""<div style="font-family:-apple-system,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;max-width:640px;margin:0 auto">
<div style="padding:18px 0;border-bottom:1px solid #eee">
  <div style="font-size:18px;color:#111">清吾巡检 · {when}</div>
  <div style="font-size:13px;color:{head_color};margin-top:6px">{head}</div>
</div>
<table style="width:100%;border-collapse:collapse;font-size:13px;margin-top:8px">{''.join(tr)}</table>
<div style="margin-top:16px;font-size:12px;color:#999">
{'自动告警：同类异常 6 小时内不重复发送' if mode == 'check' else '每日 08:00 简报 · 异常会单独告警'}
</div></div>"""

    subject = ("[清吾] 巡检正常 " if not bad
               else "[清吾·告警] " + "、".join(r[2] for r in (danger or bad)[:3]) + " ")
    subject += when
    return subject, (body_text, html), bool(bad)


def _state_path(key: str) -> str:
    import hashlib
    h = hashlib.md5(key.encode("utf-8")).hexdigest()[:12]
    return os.path.join(STATE_DIR, "last-" + h)


def cooldown_ok(key: str) -> bool:
    """同一组异常 6 小时内只发一封；换了一组异常（比如又挂了别的东西）照样发。"""
    os.makedirs(STATE_DIR, exist_ok=True)
    p = _state_path(key)
    if os.path.exists(p) and time.time() - os.path.getmtime(p) < ALERT_COOLDOWN_H * 3600:
        return False
    open(p, "w").write(str(int(time.time())))
    return True


def clear_state() -> None:
    """恢复正常后清掉静默记录 —— 下次再出问题要立刻告警，不能等满 6 小时。"""
    if os.path.isdir(STATE_DIR):
        for f in glob.glob(os.path.join(STATE_DIR, "last-*")):
            try:
                os.remove(f)
            except OSError:
                pass


def main() -> int:
    mode = sys.argv[1] if len(sys.argv) > 1 else "check"
    if not wait_for_deploy():
        print("自动发布占用锁超过 %d 秒，按实际状态继续巡检" % DEPLOY_WAIT_S)
    now = time.strftime("%Y-%m-%d %H:%M")

    checks = [check_site, check_services, check_oneshot, check_disk, check_mem, check_bridge]
    if mode == "daily":
        checks += [check_cert, check_backup, check_r2, check_traffic]

    rows = []
    for fn in checks:
        try:
            rows.extend(fn())
        except Exception as e:
            rows.append((False, "warn", fn.__name__, "检查自身出错：%r" % (e,)))

    subject, (text, html), has_issue = render(rows, mode, now)

    if mode == "check":
        if not has_issue:
            clear_state()
            print("巡检正常，不发信")
            return 0
        key = "|".join(sorted(r[2] for r in rows if not r[0]))
        if not cooldown_ok(key):
            print("异常仍在（%s），但处于 6 小时静默期" % key)
            return 0

    ok = send(subject, text, html)
    print(("已发送：" if ok else "发送失败：") + subject)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
