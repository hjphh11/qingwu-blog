"""
新春入场贺卡（爱弥斯拿信 + 打开信封看贺卡）的页面字体子集。

生成两份手/标题字体，写到 public/fonts/newyear-card/（@font-face 写在 src/styles/newyear.css）：
  · noto-serif-sc-v1.woff2   → "NY Card Serif"（贺卡标题 / 日期，Noto Serif SC 400..900 变量）
      走 Google Fonts text= 接口一次拉一个文件，只覆盖贺卡抬头用到的字。
  · ma-shan-zheng-v1.woff2   → "NY Card Hand"（气泡、贺卡正文、落款，Ma Shan Zheng）
      从本地 node_modules/@fontsource/ma-shan-zheng 的 92 个分片合并后再子集化。
      字集取 src/lib/newyear.ts 里 NY_BLESS 那一段（改贺卡文案自动跟上）。

改文案 / 抬头后重跑：python scripts/newyear-card-font.py
⚠️ /fonts/ 是 immutable 强缓存：内容变了把 VERSION 加一，并同步改
   src/styles/newyear.css 里两个 @font-face 的文件名。
"""

from __future__ import annotations

import glob
import hashlib
import os
import re
import subprocess
import sys
import urllib.parse

from fontTools.merge import Merger
from fontTools.subset import Options, Subsetter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, "public", "fonts", "newyear-card")
SRC_DATA = os.path.join(ROOT, "src", "lib", "newyear.ts")
VERSION = "v1"

# 贺卡上会用 "NY Card Serif" 渲染的文案（改标题同步这里）
DISPLAY_TEXT = "新春快乐岁次丁未贺卡给清吾小屋的你爱弥斯雪绒丁年正月初一·"

# 手写体额外会用到的字符（小羊标签、标点、数字）
HAND_EXTRA = "咩？！「」～ 0123456789"
LATIN_BASIC = " .,:;!?—-·…~～「」"


def fetch_google_serif(chars: str) -> bytes:
    text = "".join(sorted(set(chars) - {"\n", "\r", "\t"}))
    q = urllib.parse.quote(text, safe="")
    url = (
        "https://fonts.googleapis.com/css2?family=Noto+Serif+SC:wght@400..900"
        f"&text={q}&display=swap"
    )
    ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
    css = subprocess.run(
        ["curl", "-sS", "-L", "-m", "70", "-A", ua, url],
        check=True,
        stdout=subprocess.PIPE,
    ).stdout.decode("utf-8")
    m = re.search(r"url\((https://[^)]+)\)", css)
    if not m:
        raise RuntimeError("Google Fonts 没有返回字体 URL：" + css[:200])
    data = subprocess.run(
        ["curl", "-sS", "-L", "-m", "90", "-A", ua, m.group(1)],
        check=True,
        stdout=subprocess.PIPE,
    ).stdout
    if len(data) < 500:
        raise RuntimeError("下载到的字体太小：" + str(len(data)))
    return data


def build_hand(chars: str) -> tuple[bytes, list[str]]:
    files = glob.glob(
        os.path.join(ROOT, "node_modules", "@fontsource", "ma-shan-zheng", "files", "*.woff2")
    )
    cjk = [f for f in files if "-latin-" not in os.path.basename(f)]

    def idx(p: str) -> int:
        for part in os.path.basename(p).split("-"):
            if part.isdigit():
                return int(part)
        return 0

    cjk.sort(key=idx)
    if not cjk:
        raise SystemExit("没找到 @fontsource/ma-shan-zheng 的 woff2 分片，先 npm i")
    merged = Merger().merge(cjk)

    cmap = merged.getBestCmap() or {}
    missing = [c for c in sorted(set(chars)) if ord(c) not in cmap and not c.isspace()]

    opts = Options()
    opts.flavor = "woff2"
    opts.desubroutinize = True
    opts.drop_tables += ["DSIG"]
    opts.layout_features = ["*"]
    opts.name_IDs = ["*"]
    opts.notdef_outline = True
    opts.recalc_bounds = True
    opts.recalc_timestamp = False
    sub = Subsetter(options=opts)
    sub.populate(text="".join(sorted(set(chars))))
    sub.subset(merged)
    merged.flavor = "woff2"
    tmp = os.path.join(OUT_DIR, "_hand.tmp.woff2")
    merged.save(tmp)
    data = open(tmp, "rb").read()
    os.remove(tmp)
    return data, missing


def main() -> None:
    os.makedirs(OUT_DIR, exist_ok=True)

    serif_chars = set(DISPLAY_TEXT + LATIN_BASIC)
    serif_data = fetch_google_serif("".join(serif_chars))
    serif_path = os.path.join(OUT_DIR, f"noto-serif-sc-{VERSION}.woff2")
    with open(serif_path, "wb") as fh:
        fh.write(serif_data)
    print(
        f"NY Card Serif: {len(serif_data) / 1024:.1f} KB, {len(serif_chars)} 字, "
        f"sha={hashlib.sha256(serif_data).hexdigest()[:8]}, 字集={' '.join(sorted(set(DISPLAY_TEXT)))}"
    )

    src = open(SRC_DATA, encoding="utf-8").read()
    m = re.search(r"export const NY_BLESS[\s\S]*?\n\};", src)
    if not m:
        raise SystemExit("没在 newyear.ts 里找到 NY_BLESS 定义")
    hand_chars = set(m.group(0) + HAND_EXTRA + LATIN_BASIC)
    hand_data, missing = build_hand("".join(hand_chars))
    hand_path = os.path.join(OUT_DIR, f"ma-shan-zheng-{VERSION}.woff2")
    with open(hand_path, "wb") as fh:
        fh.write(hand_data)
    print(
        f"NY Card Hand: {len(hand_data) / 1024:.1f} KB, {len(hand_chars)} 字, "
        f"sha={hashlib.sha256(hand_data).hexdigest()[:8]}"
    )
    if missing:
        print("⚠️ Ma Shan Zheng 缺这些字（会回退到系统楷体）：", "".join(missing))
    print("→", OUT_DIR)


if __name__ == "__main__":
    sys.exit(main())
