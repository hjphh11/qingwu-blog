#!/usr/bin/env python3
"""清吾 · 攻击 / 异常访问监测

每 1 小时由 qingwu-attack-watch.timer 拉起，看最近 60 分钟的：
  · /var/log/nginx/access.log（及轮转出的 .1）
  · /var/log/nginx/admin.log（后台登录失败）
  · /var/log/fail2ban.log（新封禁）
命中攻击特征就通过本机中继（127.0.0.1:8790）发邮件；同类告警有冷却期，
不会每小时重复轰炸。发信失败不写冷却状态，下一轮会重试。

阈值按 2026-12-05 ~ 12-19 真实日志标定（见 TH_* 与 COOLDOWN_H）。

用法：
  qingwu-attack-watch.py                 正常检查（systemd timer 调用）
  qingwu-attack-watch.py --test          打印最近窗口的统计与命中项，不发信、不写状态
  qingwu-attack-watch.py --test --window 1440  回看 24 小时（验证检测逻辑用）
  qingwu-attack-watch.py --mail-test     发一封测试邮件，验证发信链路
"""

from __future__ import annotations

import argparse
import collections
import datetime as dt
import hashlib
import json
import os
import re
import sys
import time
import urllib.request

STATE_DIR = "/var/lib/qingwu-attack-watch"
RELAY_CONF = "/data/mail-relay/config.json"

ACCESS_LOGS = ["/var/log/nginx/access.log", "/var/log/nginx/access.log.1"]
ADMIN_LOGS = ["/var/log/nginx/admin.log", "/var/log/nginx/admin.log.1"]
F2B_LOGS = ["/var/log/fail2ban.log", "/var/log/fail2ban.log.1"]

# 默认窗口：每小时跑一次，看最近 60 分钟（窗口长度 = 定时器间隔）。
WINDOW_MIN = 60

# 阈值（默认 60 分钟窗口内）—— 按 2026-12-05 ~ 12-19 日志基线标定：
#   常态：总请求 ~200/h（扫描波峰值 1895/h）；444 约 10~20/h；429=0；5xx=0；
#   单个扫描 IP 的 4xx 峰值约 250~570 / 小时（几乎每天都有，所以阈值放在 150 抓扫描波）；
#   fail2ban nginx-limit-req 近两周只在 12-18 那波扫描里出现过 1 次；
#   429 峰值 41/h（12-18 攻击）；5xx 峰值 31/h；sshd 封禁峰值 4/h；后台登录失败 0。
TH_429 = 10            # 429 限流响应
TH_5XX = 15            # 5xx（攻击打出的 503 也在此列）
TH_FLOOD_TOTAL = 5000  # 全站总请求（60 分钟；基线峰值 1895）
TH_SCAN_4XX = 150      # 单 IP 的 4xx/429/444 次数（60 分钟）
TH_ADMIN_FAIL = 5      # 后台登录 4xx/429 次数（60 分钟）
TH_SSH_BANS = 10       # sshd 新封禁数（60 分钟；基线峰值 4）

# 同类告警冷却（小时）。按类别而不是按 IP：扫描一波换个 IP 也不重复发。
COOLDOWN_H = {
    "rate": 1.0,
    "server5xx": 1.0,
    "flood": 1.0,
    "scan": 6.0,
    "admin": 1.0,
    "ssh": 2.0,
}

CATEGORY_LABEL = {
    "rate": "限流触发",
    "server5xx": "5xx 激增",
    "flood": "流量洪峰",
    "scan": "高频扫描",
    "admin": "后台爆破",
    "ssh": "SSH 爆破",
}

MONTH = {m: i + 1 for i, m in enumerate(
    ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
     "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"])}

TS_RE = re.compile(r"^(\S+) \S+ \S+ \[([^\]]+)\] (.*)$")
STATUS_RE = re.compile(r'"\s*(\d{3})\s+\d+\s+"')
F2B_RE = re.compile(
    r"^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}),\d+ .*?\[([^\]]+)\] Ban (\S+)")

BAD_SCAN_STATUS = {400, 401, 403, 404, 405, 429, 444}


def parse_nginx_ts(s: str) -> float:
    """`19/Dec/2026:00:01:02 +0800` -> epoch；手写月份表，避免 locale 差异。"""
    dp, tz = s.split(" ")
    date, hh, mm, ss = dp.split(":")
    dd, mon, yy = date.split("/")
    sign = 1 if tz[0] == "+" else -1
    off = int(tz[1:3]) * 3600 + int(tz[3:5]) * 60
    tzinfo = dt.timezone(dt.timedelta(seconds=sign * off))
    return dt.datetime(int(yy), MONTH[mon], int(dd),
                       int(hh), int(mm), int(ss), tzinfo=tzinfo).timestamp()


def iter_access(paths: list[str], cutoff: float, now: float):
    for path in paths:
        try:
            fh = open(path, encoding="utf-8", errors="replace")
        except OSError:
            continue
        with fh:
            for line in fh:
                m = TS_RE.match(line)
                if not m:
                    continue
                ip, ts, rest = m.groups()
                try:
                    t = parse_nginx_ts(ts)
                except Exception:
                    continue
                if t < cutoff or t > now + 60:
                    continue
                sm = STATUS_RE.search(rest)
                if not sm:
                    continue
                status = int(sm.group(1))
                parts = rest.split('"')
                request = parts[1] if len(parts) > 1 else ""
                req_bits = request.split(" ")
                method = req_bits[0] if req_bits else ""
                req_path = req_bits[1] if len(req_bits) >= 2 else request
                ua_m = re.search(r'"([^"]*)"\s*$', rest.rstrip())
                ua = ua_m.group(1) if ua_m else ""
                yield {
                    "t": t,
                    "ip": ip,
                    "status": status,
                    "method": method,
                    "path": req_path[:160],
                    "ua": ua[:200],
                }


def iter_bans(cutoff: float, now: float):
    for path in F2B_LOGS:
        try:
            fh = open(path, encoding="utf-8", errors="replace")
        except OSError:
            continue
        with fh:
            for line in fh:
                if " Ban " not in line:
                    continue
                m = F2B_RE.match(line)
                if not m:
                    continue
                try:
                    t = dt.datetime.strptime(m.group(1), "%Y-%m-%d %H:%M:%S").timestamp()
                except ValueError:
                    continue
                if t < cutoff or t > now + 60:
                    continue
                yield {"t": t, "jail": m.group(2), "ip": m.group(3), "line": line.strip()}


def analyze(window_min: int, now: float | None = None) -> dict:
    now = now or time.time()
    cutoff = now - window_min * 60
    rows = list(iter_access(ACCESS_LOGS, cutoff, now))
    admin_rows = [
        r for r in iter_access(ADMIN_LOGS, cutoff, now)
        if r["path"] in ("/api/admin/login", "/api/admin/verify")
        and r["status"] in (400, 401, 403, 429)
    ]
    bans = list(iter_bans(cutoff, now))

    st = collections.Counter(r["status"] for r in rows)
    total = len(rows)
    s429 = st[429]
    s5xx = sum(v for k, v in st.items() if k >= 500)
    s444 = st[444]
    s4xx_other = sum(v for k, v in st.items() if 400 <= k < 500 and k != 429)

    ip_stats: dict[str, dict] = {}
    for r in rows:
        d = ip_stats.setdefault(r["ip"], {
            "n": 0, "bad": 0, "st": collections.Counter(),
            "paths": [], "ua": "",
        })
        d["n"] += 1
        d["st"][r["status"]] += 1
        if r["status"] in BAD_SCAN_STATUS:
            d["bad"] += 1
            if len(d["paths"]) < 4 and r["path"] not in d["paths"]:
                d["paths"].append(r["path"])
        if not d["ua"] and r["ua"] and r["ua"] != "-":
            d["ua"] = r["ua"]

    top_ip = sorted(ip_stats.items(), key=lambda kv: (-kv[1]["n"], kv[0]))[:5]
    top_bad = sorted(
        ((ip, d) for ip, d in ip_stats.items() if d["bad"] > 0),
        key=lambda kv: (-kv[1]["bad"], kv[0]))[:5]
    scanners = [(ip, d) for ip, d in top_bad if d["bad"] >= TH_SCAN_4XX]

    http_bans = [b for b in bans if b["jail"] == "nginx-limit-req"]
    ssh_bans = [b for b in bans if b["jail"] == "sshd"]

    signals = []
    if s429 >= TH_429 or http_bans:
        bits = []
        if s429:
            bits.append(f"429 限流响应 {s429} 次")
        if http_bans:
            bits.append("fail2ban nginx-limit-req 新封禁 "
                        + "、".join(b["ip"] for b in http_bans[:5]))
        signals.append({"key": "rate", "label": CATEGORY_LABEL["rate"],
                        "detail": "；".join(bits)})
    if s5xx >= TH_5XX:
        detail5 = "、".join(f"{k}×{v}" for k, v in sorted(st.items()) if k >= 500)
        signals.append({"key": "server5xx", "label": CATEGORY_LABEL["server5xx"],
                        "detail": f"5xx 共 {s5xx} 次（{detail5}）"})
    if total >= TH_FLOOD_TOTAL:
        signals.append({"key": "flood", "label": CATEGORY_LABEL["flood"],
                        "detail": f"{window_min} 分钟总请求 {total} 次（阈值 {TH_FLOOD_TOTAL}）"})
    if scanners:
        detail_scan = "、".join(f"{ip} {d['bad']} 次" for ip, d in scanners[:3])
        signals.append({"key": "scan", "label": CATEGORY_LABEL["scan"],
                        "detail": f"单 IP 异常请求 ≥{TH_SCAN_4XX}：{detail_scan}"})
    if len(admin_rows) >= TH_ADMIN_FAIL:
        ips = collections.Counter(r["ip"] for r in admin_rows)
        detail_adm = "、".join(f"{ip}×{n}" for ip, n in ips.most_common(3))
        signals.append({"key": "admin", "label": CATEGORY_LABEL["admin"],
                        "detail": f"后台登录失败 {len(admin_rows)} 次：{detail_adm}"})
    if len(ssh_bans) >= TH_SSH_BANS:
        ips = collections.Counter(b["ip"] for b in ssh_bans)
        detail_ssh = "、".join(f"{ip}×{n}" for ip, n in ips.most_common(3))
        signals.append({"key": "ssh", "label": CATEGORY_LABEL["ssh"],
                        "detail": f"sshd 新封禁 {len(ssh_bans)} 个 IP：{detail_ssh}"})

    return {
        "now": now, "window_min": window_min,
        "total": total, "st": st, "s429": s429, "s5xx": s5xx, "s444": s444,
        "s4xx_other": s4xx_other,
        "top_ip": top_ip, "top_bad": top_bad,
        "admin_rows": admin_rows, "bans": bans,
        "http_bans": http_bans, "ssh_bans": ssh_bans,
        "signals": signals,
    }


# ---------- 发信（与 qingwu-health.py 同一套本机中继） ----------

def relay_conf() -> tuple[str, str, str]:
    with open(RELAY_CONF, encoding="utf-8") as f:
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
    except Exception as e:  # noqa: BLE001
        print("发信失败: %r" % (e,), file=sys.stderr)
        return False


def render_report(info: dict) -> tuple[str, str, str]:
    when = dt.datetime.fromtimestamp(info["now"]).strftime("%Y-%m-%d %H:%M")
    st = info["st"]
    sigs = info["signals"]
    wm = info["window_min"]

    status_bits = [
        f"总请求 {info['total']}",
        f"2xx/3xx {sum(v for k, v in st.items() if k < 400)}",
        f"4xx {info['s4xx_other']}",
        f"429 {info['s429']}",
        f"444 {info['s444']}",
        f"5xx {info['s5xx']}",
    ]
    overview = " · ".join(status_bits)
    labels = "、".join(s["label"] for s in sigs)

    t = [
        f"清吾 · 攻击检测告警 · {when}",
        f"窗口：最近 {wm} 分钟",
        f"命中：{labels}",
        "",
        "判定依据：",
    ]
    for s in sigs:
        t.append(f"  · [{s['label']}] {s['detail']}")
    t += ["", "窗口概况：" + overview, "", "异常来源 Top："]
    if info["top_bad"]:
        for ip, d in info["top_bad"]:
            parts = " ".join(f"{k}:{v}" for k, v in sorted(d["st"].items()))
            t.append(f"  {ip:<16} 共 {d['n']} 次（{parts}）")
            if d["paths"]:
                t.append(f"    示例路径：{'、'.join(d['paths'])}")
            if d["ua"]:
                t.append(f"    UA：{d['ua'][:120]}")
    else:
        t.append("  （无 4xx/444 来源）")
    if info["http_bans"] or info["ssh_bans"]:
        t += ["", "fail2ban 新封禁："]
        for b in info["bans"][:10]:
            t.append(f"  [{b['jail']}] {b['ip']}  "
                     f"{dt.datetime.fromtimestamp(b['t']).strftime('%H:%M:%S')}")
    if info["admin_rows"]:
        t.append("")
        t.append("后台登录失败：")
        for r in info["admin_rows"][:8]:
            t.append(f"  {r['ip']} {r['method']} {r['path']} → {r['status']}  "
                     f"{dt.datetime.fromtimestamp(r['t']).strftime('%H:%M:%S')}")
    t += [
        "",
        "说明：nginx 限流 / 黑名单 / fail2ban 已自动处置；如需手动封 IP：",
        "  fail2ban-client set nginx-limit-req banip <IP>",
        "  （或 ufw deny from <IP>）",
        f"自动检测每 1 小时运行一次（看最近 60 分钟），同类告警冷却期内不重复发送。",
    ]
    text = "\n".join(t)

    tr = []
    for s in sigs:
        tr.append(
            '<tr><td style="padding:7px 12px;border-bottom:1px solid #eee;color:#c0392b;'
            f'white-space:nowrap">告警</td><td style="padding:7px 12px;border-bottom:1px solid #eee">'
            f"{s['label']}</td><td style=\"padding:7px 12px;border-bottom:1px solid #eee;"
            f"color:#333\">{s['detail']}</td></tr>")
    ip_rows = []
    for ip, d in info["top_bad"]:
        parts = " ".join(f"{k}:{v}" for k, v in sorted(d["st"].items()))
        sample = "、".join(d["paths"]) or "-"
        ua = d["ua"][:100] or "-"
        ip_rows.append(
            f'<tr><td style="padding:6px 10px;border-bottom:1px solid #f0f0f0">{ip}</td>'
            f'<td style="padding:6px 10px;border-bottom:1px solid #f0f0f0;white-space:nowrap">{d["n"]} 次</td>'
            f'<td style="padding:6px 10px;border-bottom:1px solid #f0f0f0">{parts}</td>'
            f'<td style="padding:6px 10px;border-bottom:1px solid #f0f0f0;font-size:12px;color:#555">{sample}</td>'
            f'<td style="padding:6px 10px;border-bottom:1px solid #f0f0f0;font-size:12px;color:#777">{ua}</td></tr>')
    ban_html = ""
    if info["bans"]:
        items = "".join(
            f"<li>[{b['jail']}] {b['ip']}（{dt.datetime.fromtimestamp(b['t']).strftime('%H:%M:%S')}）</li>"
            for b in info["bans"][:10])
        ban_html = (
            f'<div style="margin-top:16px;font-size:13px;color:#333">'
            f'<b>fail2ban 新封禁</b><ul style="margin:6px 0 0;padding-left:20px">{items}</ul></div>')
    admin_html = ""
    if info["admin_rows"]:
        items = "".join(
            f"<li>{r['ip']} {r['method']} {r['path']} → {r['status']}"
            f"（{dt.datetime.fromtimestamp(r['t']).strftime('%H:%M:%S')}）</li>"
            for r in info["admin_rows"][:8])
        admin_html = (
            f'<div style="margin-top:12px;font-size:13px;color:#333">'
            f'<b>后台登录失败</b><ul style="margin:6px 0 0;padding-left:20px">{items}</ul></div>')

    html = f"""<div style="font-family:-apple-system,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;max-width:760px;margin:0 auto;color:#222">
<div style="padding:18px 0;border-bottom:1px solid #eee">
  <div style="font-size:18px;color:#111">清吾 · 攻击检测告警</div>
  <div style="font-size:13px;color:#c0392b;margin-top:6px">{when} · 最近 {wm} 分钟 · 命中：{labels}</div>
</div>
<table style="width:100%;border-collapse:collapse;font-size:13px;margin-top:10px">{''.join(tr)}</table>
<div style="margin-top:12px;font-size:13px;color:#333"><b>窗口概况</b>：{overview}</div>
<div style="margin-top:16px;font-size:13px;color:#333"><b>异常来源 Top</b></div>
<table style="width:100%;border-collapse:collapse;font-size:12px;margin-top:6px">
<tr style="text-align:left;color:#777"><th style="padding:4px 10px">IP</th><th style="padding:4px 10px">请求</th><th style="padding:4px 10px">状态分布</th><th style="padding:4px 10px">示例路径</th><th style="padding:4px 10px">UA</th></tr>
{''.join(ip_rows) or '<tr><td style="padding:6px 10px;color:#777" colspan="5">无</td></tr>'}
</table>
{ban_html}{admin_html}
<div style="margin-top:18px;padding-top:12px;border-top:1px solid #eee;font-size:12px;color:#888">
nginx 限流 / 黑名单 / fail2ban 已自动处置；如需手动封禁：<code>fail2ban-client set nginx-limit-req banip &lt;IP&gt;</code> 或 <code>ufw deny from &lt;IP&gt;</code>。<br>
自动检测每 1 小时运行一次 · 同类告警冷却期内不重复发送 · 来源：nginx access/admin 日志 + fail2ban.log
</div></div>"""

    subject = "[清吾·攻击告警] " + "、".join(s["label"] for s in sigs[:3])
    subject += " · " + when
    return subject, text, html


def test_mail() -> int:
    when = time.strftime("%Y-%m-%d %H:%M")
    subject = f"[清吾·攻击告警] 测试邮件 · {when}"
    text = ("清吾攻击监测 · 测试邮件\n\n"
            "收到这封信说明攻击检测的发信链路正常。\n"
            "脚本：/usr/local/bin/qingwu-attack-watch.py（systemd timer 每 1 小时运行）\n"
            "真实告警会带上命中类别、来源 IP、状态码与示例路径。\n")
    html = ("<div style=\"font-family:-apple-system,'Segoe UI',Arial,sans-serif;max-width:640px;margin:0 auto\">"
            "<div style=\"font-size:18px;color:#111\">清吾 · 攻击检测测试邮件</div>"
            f"<div style=\"font-size:13px;color:#555;margin-top:8px\">{when}</div>"
            "<div style=\"font-size:13px;color:#333;margin-top:12px\">收到这封信说明发信链路正常。"
            "真实告警会带上命中类别、来源 IP、状态码与示例路径。</div>"
            "<div style=\"font-size:12px;color:#888;margin-top:16px\">脚本：/usr/local/bin/qingwu-attack-watch.py · 每 1 小时运行</div>"
            "</div>")
    ok = send(subject, text, html)
    print(("已发送：" if ok else "发送失败：") + subject)
    return 0 if ok else 1


# ---------- 冷却状态 ----------

def _state_path(key: str) -> str:
    return os.path.join(STATE_DIR, "last-" + hashlib.md5(key.encode()).hexdigest()[:12])


def in_cooldown(key: str, now: float) -> bool:
    p = _state_path(key)
    if not os.path.exists(p):
        return False
    try:
        last = float(open(p, encoding="utf-8").read().strip() or 0)
    except (OSError, ValueError):
        return False
    return now - last < COOLDOWN_H.get(key, 1.0) * 3600


def mark_alert(key: str, now: float) -> None:
    os.makedirs(STATE_DIR, exist_ok=True)
    with open(_state_path(key), "w", encoding="utf-8") as f:
        f.write(str(int(now)))


def format_metrics(info: dict) -> str:
    st = info["st"]
    parts = " ".join(f"{k}:{v}" for k, v in sorted(st.items()))
    return (f"窗口 {info['window_min']} 分钟 · 请求 {info['total']} · "
            f"429={info['s429']} 5xx={info['s5xx']} 444={info['s444']} · 状态 {parts or '-'}")


def main() -> int:
    ap = argparse.ArgumentParser(description="清吾攻击检测")
    ap.add_argument("--test", action="store_true", help="只打印结果，不发信、不写状态")
    ap.add_argument("--mail-test", action="store_true", help="发一封测试邮件")
    ap.add_argument("--window", type=int, default=0, help="覆盖窗口分钟数（默认 60）")
    args = ap.parse_args()

    if args.mail_test:
        return test_mail()

    now = time.time()
    window = args.window or WINDOW_MIN
    info = analyze(window, now)

    if args.test:
        print(format_metrics(info))
        for s in info["signals"]:
            print(f"[命中] {s['label']}: {s['detail']}")
        if not info["signals"]:
            print("（无命中）")
        print(f"top_bad={[(ip, d['bad']) for ip, d in info['top_bad'][:5]]}")
        print(f"http_bans={[(b['ip'], b['jail']) for b in info['http_bans'][:5]]} "
              f"ssh_bans={len(info['ssh_bans'])} admin_fail={len(info['admin_rows'])}")
        return 0

    if not info["signals"]:
        print(time.strftime("%Y-%m-%d %H:%M") + " 无异常 · " + format_metrics(info))
        return 0

    fresh = [s for s in info["signals"] if not in_cooldown(s["key"], now)]
    suppressed = [s["key"] for s in info["signals"] if s not in fresh]
    if not fresh:
        print(time.strftime("%Y-%m-%d %H:%M") + " 命中 " +
              "、".join(s["label"] for s in info["signals"]) +
              "，但均在冷却期，跳过：" + ",".join(suppressed))
        return 0

    # 邮件里只列本次可发（非冷却）的信号 + 原始信息
    report_info = dict(info)
    report_info["signals"] = fresh
    subject, text, html = render_report(report_info)
    ok = send(subject, text, html)
    if ok:
        for s in fresh:
            mark_alert(s["key"], now)
        print(("已发送：" if ok else "发送失败：") + subject)
        return 0
    print("发信失败，未写冷却状态（下一轮重试）：" + subject, file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
