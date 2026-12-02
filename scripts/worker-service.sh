#!/bin/sh
# Runs the feed worker as a macOS launchd user agent (M1-T13).
#
#   scripts/worker-service.sh install    write the plists, load them, start the worker
#   scripts/worker-service.sh uninstall  stop the worker and remove the plists
#   scripts/worker-service.sh start|stop|restart|status
#   scripts/worker-service.sh logs       follow today's worker log
#   scripts/worker-service.sh prune      delete logs older than GBTT_LOG_KEEP_DAYS (default 14)
#
# The worker runs under `caffeinate -is` (no idle sleep, no system sleep on
# mains power), restarts if it exits, and reads credentials from the repo's
# git-ignored .env itself (node --env-file-if-exists). No secret is written
# into the plist. A second agent prunes old logs every day at 04:15, and a
# third applies Network Rail's daily SCHEDULE update at 05:30
# (npm run schedule:update; it shares the database with the running worker).
set -eu

REPO="$(cd "$(dirname "$0")/.." && pwd)"
LABEL="uk.gbtt.worker"
PRUNE_LABEL="uk.gbtt.logprune"
AGENTS="$HOME/Library/LaunchAgents"
PLIST="$AGENTS/$LABEL.plist"
PRUNE_PLIST="$AGENTS/$PRUNE_LABEL.plist"
UPDATE_LABEL="uk.gbtt.schedule-update"
UPDATE_PLIST="$AGENTS/$UPDATE_LABEL.plist"
DOMAIN="gui/$(id -u)"
LOG_DIR="${GBTT_LOG_DIR:-$REPO/logs}"
case "$LOG_DIR" in /*) ;; *) LOG_DIR="$REPO/$LOG_DIR" ;; esac
KEEP_DAYS="${GBTT_LOG_KEEP_DAYS:-14}"
MOCK_ENV=""
NODE="$(command -v node || true)"

xml_escape() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

write_plists() {
  [ -n "$NODE" ] || { echo "node not found on PATH" >&2; exit 1; }
  mkdir -p "$AGENTS" "$LOG_DIR"
  r="$(xml_escape "$REPO")"
  n="$(xml_escape "$NODE")"
  l="$(xml_escape "$LOG_DIR")"
  p="$(xml_escape "$(dirname "$NODE"):/usr/bin:/bin:/usr/sbin:/sbin")"
  cat >"$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/caffeinate</string>
    <string>-is</string>
    <string>$n</string>
    <string>--env-file-if-exists=.env</string>
    <string>apps/worker/src/main.ts</string>
  </array>
  <key>WorkingDirectory</key><string>$r</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$p</string>
    <key>GBTT_LOG_DIR</key><string>$l</string>$MOCK_ENV
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ExitTimeOut</key><integer>30</integer>
  <!-- Standard, not Background: Background throttles CPU and disk I/O, which
       stalled the event loop past the server's 30 s TTL under load (17 Nov 2026). -->
  <key>ProcessType</key><string>Standard</string>
  <key>LowPriorityIO</key><false/>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>$l/worker.stderr.log</string>
</dict>
</plist>
EOF
  cat >"$PRUNE_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$PRUNE_LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>$r/scripts/worker-service.sh</string>
    <string>prune</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>GBTT_LOG_DIR</key><string>$l</string>
    <key>GBTT_LOG_KEEP_DAYS</key><string>$KEEP_DAYS</string>
  </dict>
  <key>StartCalendarInterval</key>
  <dict><key>Hour</key><integer>4</integer><key>Minute</key><integer>15</integer></dict>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>/dev/null</string>
</dict>
</plist>
EOF
  # Update files are published overnight; 05:30 local leaves a margin and is
  # before the morning peak. Exit 2 = a day was missed (full reload needed),
  # exit 3 = today's file not out yet; both are logged loudly.
  cat >"$UPDATE_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$UPDATE_LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$n</string>
    <string>--env-file-if-exists=.env</string>
    <string>apps/worker/src/cli/schedule-update.ts</string>
  </array>
  <key>WorkingDirectory</key><string>$r</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$p</string>
    <key>GBTT_LOG_DIR</key><string>$l</string>
  </dict>
  <key>StartCalendarInterval</key>
  <dict><key>Hour</key><integer>5</integer><key>Minute</key><integer>30</integer></dict>
  <key>ProcessType</key><string>Standard</string>
  <key>StandardOutPath</key><string>$l/schedule-update.log</string>
  <key>StandardErrorPath</key><string>$l/schedule-update.log</string>
</dict>
</plist>
EOF
  plutil -lint "$PLIST" "$PRUNE_PLIST" "$UPDATE_PLIST" >/dev/null
}

loaded() { launchctl print "$DOMAIN/$1" >/dev/null 2>&1; }
# bootout returns before the job is gone (the worker gets up to ExitTimeOut to
# flush), and bootstrapping too early fails with "Input/output error".
bootout() {
  loaded "$1" || return 0
  launchctl bootout "$DOMAIN/$1" 2>/dev/null || true
  n=0
  while loaded "$1" && [ "$n" -lt 40 ]; do sleep 1; n=$((n + 1)); done
}

prune() {
  [ -d "$LOG_DIR" ] || return 0
  # Daily worker files and smoke-run files older than KEEP_DAYS.
  find "$LOG_DIR" -maxdepth 1 -type f \( -name 'worker-*.jsonl' -o -name 'smoke-*.jsonl' -o -name 'schedule-update-*.jsonl' \) -mtime +"$KEEP_DAYS" -delete
  # stderr (crashes) and the update's output grow slowly; keep the last 1000 lines once one passes 5 MB.
  for e in "$LOG_DIR/worker.stderr.log" "$LOG_DIR/schedule-update.log"; do
    if [ -f "$e" ] && [ "$(wc -c <"$e")" -gt 5242880 ]; then
      tail -n 1000 "$e" >"$e.tmp" && mv "$e.tmp" "$e"
    fi
  done
}

cmd="${1:-status}"
case "$cmd" in
  install)
    # Without NR credentials the live worker exits with a config error (and
    # launchd restarts it every 30 s), so refuse unless demo data is asked for.
    if [ "${2:-}" = "--allow-mock" ]; then MOCK_ENV="
    <key>DATA_MODE</key><string>mock</string>"; fi
    if [ "${2:-}" != "--allow-mock" ] && [ "$(cd "$REPO" && sh scripts/check-env.sh .env 2>/dev/null | grep -cE '^NR_(USERNAME|PASSWORD): SET$')" != 2 ]; then
      echo "NR_USERNAME / NR_PASSWORD are not both set in .env; refusing to install (pass --allow-mock to run demo data)" >&2
      exit 1
    fi
    write_plists
    bootout "$LABEL"; bootout "$PRUNE_LABEL"; bootout "$UPDATE_LABEL"
    launchctl bootstrap "$DOMAIN" "$PRUNE_PLIST"
    launchctl bootstrap "$DOMAIN" "$UPDATE_PLIST"
    launchctl bootstrap "$DOMAIN" "$PLIST"
    echo "installed $PLIST, $PRUNE_PLIST and $UPDATE_PLIST; worker started"
    ;;
  uninstall)
    bootout "$LABEL"; bootout "$PRUNE_LABEL"; bootout "$UPDATE_LABEL"
    rm -f "$PLIST" "$PRUNE_PLIST" "$UPDATE_PLIST"
    echo "worker stopped; plists removed"
    ;;
  start)
    loaded "$LABEL" || { echo "not installed: run '$0 install'" >&2; exit 1; }
    launchctl kickstart "$DOMAIN/$LABEL"
    ;;
  stop)
    # bootout sends SIGTERM: the worker writes its last batch and exits.
    # KeepAlive would restart a plain kill, so stopping means unloading.
    bootout "$LABEL"
    echo "worker stopped (plist kept; '$0 install' or 'launchctl bootstrap $DOMAIN $PLIST' to start again)"
    ;;
  restart)
    loaded "$LABEL" || { echo "not installed: run '$0 install'" >&2; exit 1; }
    launchctl kickstart -k "$DOMAIN/$LABEL"
    ;;
  status)
    if loaded "$LABEL"; then
      launchctl print "$DOMAIN/$LABEL" | grep -E '^\t(state|pid|runs|last exit code) =' || true
      # Match node's own command line; caffeinate's helper process carries
      # the same arguments after /usr/bin/caffeinate.
      pid="$(pgrep -f "^[^ ]*node --env-file-if-exists=.env apps/worker/src/main.ts" | head -n 1 || true)"
      if [ -n "$pid" ]; then
        echo "worker pid: $pid"
        listening="$(lsof -nP -iTCP -sTCP:LISTEN -a -p "$pid" 2>/dev/null || true)"
        if [ -z "$listening" ]; then echo "listening ports: none"; else echo "$listening"; fi
      fi
    else
      echo "not loaded"
    fi
    for j in "$PRUNE_LABEL" "$UPDATE_LABEL"; do
      if loaded "$j"; then
        echo "$j: loaded, $(launchctl print "$DOMAIN/$j" | sed -n 's/^[[:space:]]*\(last exit code = .*\)$/\1/p' | head -n 1)"
      else
        echo "$j: not loaded"
      fi
    done
    if [ -f "$LOG_DIR/schedule-update.log" ]; then echo "last schedule update: $(tail -n 1 "$LOG_DIR/schedule-update.log")"; fi
    ;;
  logs)
    f="$LOG_DIR/worker-$(TZ=Europe/London date +%Y-%m-%d).jsonl"
    echo "following $f (Ctrl-C to stop)"
    tail -n 20 -F "$f"
    ;;
  prune)
    prune
    ;;
  *)
    sed -n '2,10p' "$0" >&2
    exit 2
    ;;
esac
