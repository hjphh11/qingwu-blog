"""自建站发布。工作目录是仓库根目录，调用期间持有同一把 flock。"""
import ctypes
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import urllib.request

LIVE = Path("dist")
STAGE = Path(".dist-next")
PREVIOUS = Path(".dist-prev")
PAGES = ("index.html", "chat/index.html", "links/index.html", "music/index.html",
         "projects/index.html", "account/index.html", "blog/index.html",
         "search-index.json", "rag-index.json", "rss.xml", "sitemap-index.xml", "admin/posts/index.html")


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def exchange(a, b):
    """在同一 Linux 文件系统中原子交换两个非空目录，不支持时保留旧站并报错。"""
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.renameat2(-100, os.fsencode(a), -100, os.fsencode(b), 2):
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err))


def validate(root):
    for name in PAGES:
        path = root / "client" / name
        if not path.is_file() or not path.stat().st_size:
            raise RuntimeError(f"缺少构建产物 {path}")


def keep_assets():
    # 记录本次生成的文件，下一轮只沿用一代，防止旧资源无限累积。
    folder = Path("client/_astro")
    current = STAGE / folder
    manifest = ".asset-list"
    names = sorted(p.name for p in current.iterdir() if p.is_file())
    if not names:
        raise RuntimeError("静态资源目录为空")
    (STAGE / manifest).write_text("\n".join(names))
    old = LIVE / folder
    if not old.is_dir():
        return
    previous = LIVE / manifest
    keep = set(previous.read_text().splitlines()) if previous.exists() else None
    for path in old.iterdir():
        if keep is not None and path.name not in keep:
            continue
        dest = current / path.name
        if path.is_file() and not dest.exists():
            os.link(path, dest)


def check_api():
    for _ in range(20):
        try:
            request = urllib.request.Request("http://127.0.0.1:8787/site-summary",
                                             headers={"Cache-Control": "no-cache"})
            with urllib.request.urlopen(request, timeout=3) as r:
                if json.load(r).get("ok") is True:
                    return
        except (OSError, ValueError):
            pass
        time.sleep(1)
    raise RuntimeError("Worker 读库检查失败，未切换静态站")


def publish(auto):
    if any(p.is_symlink() for p in (LIVE, STAGE, PREVIOUS)):
        raise RuntimeError("发布目录不能是软链接")
    if auto:
        git("fetch", "--quiet", "origin", "main")
        target = git("rev-parse", "FETCH_HEAD")
        head = git("rev-parse", "HEAD")
        if head != target:
            if subprocess.run(["git", "merge-base", "--is-ancestor", target, head]).returncode == 0:
                print("本地有未推送提交，跳过自动发布")
                return
            git("merge", "--ff-only", target)
    head = git("rev-parse", "HEAD")
    marker = LIVE / ".deployed"
    if auto and marker.exists() and marker.read_text().strip() == head:
        try:
            validate(LIVE)
            return
        except RuntimeError as err:
            print("线上产物不完整，重新生成", err)
    if "QINGWU_STAGE" not in Path("astro.config.mjs").read_text(encoding="utf-8"):
        raise RuntimeError("当前 Astro 配置不支持独立发布目录")
    print(time.strftime("%F %T"), "准备发布", head, flush=True)
    # 只清理专用于构建的目录，绝不让 Astro 原地清空线上目录。
    if STAGE.exists():
        shutil.rmtree(STAGE)
    env = dict(os.environ, PUBLIC_HIT_WORKER_URL="/api", QINGWU_STAGE="1")
    env.setdefault("PUBLIC_TURNSTILE_SITE_KEY", "")
    subprocess.run(["npm", "run", "check"], env=env, check=True)
    subprocess.run(["npm", "--prefix", "worker", "run", "typecheck"], check=True)
    subprocess.run(["npm", "run", "build"], env=env, check=True)
    validate(STAGE)
    keep_assets()
    if git("rev-parse", "HEAD") != head:
        raise RuntimeError("构建期间代码版本发生变化，请重新生成")
    # 手动发文通常不用重启 API；不得替此前失败的自动发布标记成功。
    if auto:
        subprocess.run(["systemctl", "restart", "qingwu-api"], check=True)
        check_api()
        (STAGE / ".deployed").write_text(head)
    elif marker.exists():
        (STAGE / ".deployed").write_text(marker.read_text())
    if LIVE.exists():
        if PREVIOUS.exists():
            shutil.rmtree(PREVIOUS)
        exchange(STAGE, LIVE)
        try:
            validate(LIVE)
            STAGE.rename(PREVIOUS)
        except Exception:
            exchange(STAGE, LIVE)
            raise
    else:
        STAGE.rename(LIVE)
    print(time.strftime("%F %T"), "发布完成", head)


if __name__ == "__main__":
    if sys.argv[1:] not in (["auto"], ["manual"]):
        raise SystemExit("release.py auto | manual")
    publish(sys.argv[1] == "auto")
