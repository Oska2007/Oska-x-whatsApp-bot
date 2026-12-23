#!/usr/bin/env bash
set -Eeuo pipefail

# Rotate ONLY the wa-bot PM2 logs. This intentionally does not install the
# global pm2-logrotate module because that module can rotate every PM2 app.

LOGROTATE_BIN="$(command -v logrotate || true)"
CRONTAB_BIN="$(command -v crontab || true)"
if [[ -z "$LOGROTATE_BIN" ]]; then
  echo "ERROR: logrotate is not installed. Run: sudo apt-get install -y logrotate" >&2
  exit 1
fi
if [[ -z "$CRONTAB_BIN" ]]; then
  echo "ERROR: crontab is not installed. Run: sudo apt-get install -y cron" >&2
  exit 1
fi

PM2_HOME_DIR="${PM2_HOME:-$HOME/.pm2}"
LOG_DIR="$PM2_HOME_DIR/logs"
OUT_LOG="$LOG_DIR/wa-bot-out.log"
ERR_LOG="$LOG_DIR/wa-bot-error.log"
CONFIG_DIR="$HOME/.config/logrotate"
STATE_DIR="$HOME/.local/state"
CONFIG_FILE="$CONFIG_DIR/oska-wa-bot.conf"
STATE_FILE="$STATE_DIR/oska-wa-bot-logrotate.status"
MARKER="# OSKA_WA_BOT_LOGROTATE"

mkdir -p "$CONFIG_DIR" "$STATE_DIR" "$LOG_DIR"

cat > "$CONFIG_FILE" <<CONFIG
$OUT_LOG $ERR_LOG {
    size 10M
    rotate 5
    missingok
    notifempty
    compress
    delaycompress
    copytruncate
}
CONFIG
chmod 600 "$CONFIG_FILE"

# Install a five-minute user cron check; logrotate only acts when either of
# these two explicitly named Bot 1 logs exceeds 10 MB. No other PM2 log is read.
CURRENT_CRON="$("$CRONTAB_BIN" -l 2>/dev/null || true)"
FILTERED_CRON="$(printf '%s\n' "$CURRENT_CRON" | grep -Fv "$MARKER" || true)"
NEW_LINE="*/5 * * * * $LOGROTATE_BIN -s $STATE_FILE $CONFIG_FILE >/dev/null 2>&1 $MARKER"
{
  printf '%s\n' "$FILTERED_CRON"
  printf '%s\n' "$NEW_LINE"
} | sed '/^[[:space:]]*$/d' | "$CRONTAB_BIN" -

# Run once now so existing large Bot 1 log files are brought under the limit.
"$LOGROTATE_BIN" -s "$STATE_FILE" "$CONFIG_FILE"

echo "Installed Bot 1-only log rotation."
echo "Active log limit: 10 MB; retained archives: 5 compressed files per log."
echo "Config: $CONFIG_FILE"
echo "Cron: every 5 minutes"
echo "Other PM2 applications and wa-bot-2 are not included."
du -sh "$LOG_DIR" 2>/dev/null || true
