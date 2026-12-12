#!/bin/bash
set -euo pipefail
umask 022
cd /data/qingwu
exec >>/var/log/qingwu-deploy.log 2>&1
exec 9>/tmp/qingwu-deploy.lock
flock -n 9 || exit 0
exec python3 scripts/release.py auto
