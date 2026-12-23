#!/usr/bin/env bash
set -Eeuo pipefail

if ! command -v pm2 >/dev/null 2>&1; then
  echo "ERROR: PM2 was not found for this Linux user. Install/use PM2 as the same user that runs the bot (do not use sudo)." >&2
  exit 1
fi

if ! pm2 ping >/dev/null 2>&1; then
  echo "ERROR: The PM2 daemon is not responding for this user. Start/check PM2 first." >&2
  exit 1
fi

echo "Installing/updating the PM2 log rotation module..."
pm2 install pm2-logrotate@latest

# Keep each current log near 10 MB, retain up to seven compressed old logs,
# and also rotate daily so quiet bot logs do not stay open indefinitely.
pm2 set pm2-logrotate:max_size 10M
pm2 set pm2-logrotate:retain 7
pm2 set pm2-logrotate:compress true
pm2 set pm2-logrotate:dateFormat YYYY-MM-DD_HH-mm-ss
pm2 set pm2-logrotate:workerInterval 30
pm2 set pm2-logrotate:rotateInterval '0 0 * * *'
pm2 set pm2-logrotate:rotateModule true

echo
echo "PM2 log rotation configuration:"
pm2 conf | grep -A 12 -B 2 'pm2-logrotate' || true

echo
echo "Current PM2 log directory usage:"
du -sh "${PM2_HOME:-$HOME/.pm2}/logs" 2>/dev/null || true

echo
echo "Done. The module will rotate PM2 logs when they reach 10 MB and daily at midnight."
