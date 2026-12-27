#!/usr/bin/env bash
# install-chromium.sh <browser|libraries>: Playwright's Chromium with its system libraries, or (on a browser cache hit)
# the libraries alone, on a GitHub runner.
# The libraries come through apt, whose first mirror on these runners is Azure's. Some days it serves a runner at 20 to
# 70 kB/s, and apt, which gives up only on a connection that sends nothing, spent 5 to 20 minutes on a 16 s step. So
# the first try is bounded, and a second one leaves that mirror out.
set -euo pipefail
case "${1:-}" in
  browser) install=(install --with-deps chromium) ;;
  libraries) install=(install-deps chromium) ;;
  *) echo "usage: install-chromium.sh <browser|libraries>" >&2; exit 2 ;;
esac
try() { timeout --kill-after=5 "$1" pnpm --filter @nymbalhq/e2e exec playwright "${install[@]}"; }

try 90 && exit 0
echo "::warning::Chromium's install failed or took over 90 s; trying again without the Azure apt mirror"
# apt runs under sudo, which the timeout may not stop: what is left of it would hold dpkg's lock.
sudo pkill -x apt-get || true
timeout 30 sh -c 'while pgrep -x "apt-get|dpkg" >/dev/null; do sleep 1; done'
sudo dpkg --configure -a
sudo sed -i '/azure\.archive\.ubuntu\.com/d' /etc/apt/apt-mirrors.txt
try 300
