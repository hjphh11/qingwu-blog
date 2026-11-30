#!/bin/bash
# 只构建、不拉代码（后台「保存文章」之后用它，约 40 秒）
#
# 为什么不复用 auto-deploy.sh：那个脚本会先 git fetch 比对，本地有未推送的提交
# 就直接退出（`--is-ancestor` 守卫，见 2026-11-27 事故注释）。后台存文章走的是
# 「先写文件 → 再构建」，它一定会看到「本地领先」，于是什么都不做。
set -uo pipefail
LOG=/var/log/qingwu-deploy.log
REPO=/data/qingwu

cd "$REPO" || exit 1

# dist 是给 nginx 读的：umask 077 会让它变成 700（全站 403，2026-11-10 踩过）
umask 022

PREV="$REPO/.dist-prev"
if [ -d "$REPO/dist" ]; then
  rm -rf "$PREV"
  cp -a "$REPO/dist" "$PREV" 2>/dev/null || true
fi

{
  echo "===== $(date '+%F %T') 手动构建（后台发布文章）====="
} >>"$LOG"

if ! PUBLIC_HIT_WORKER_URL=/api PUBLIC_TURNSTILE_SITE_KEY= npm run build >>"$LOG" 2>&1; then
  echo "$(date '+%F %T') 构建失败，回滚 dist" >>"$LOG"
  if [ -d "$PREV" ]; then
    rm -rf "$REPO/dist"
    mv "$PREV" "$REPO/dist"
  fi
  exit 1
fi

chmod -R a+rX "$REPO/dist"
echo "$(date '+%F %T') 完成（后台发布）" >>"$LOG"
