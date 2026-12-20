#!/bin/sh
# Channel supervisor: one transcoder (entrypoint.sh, MODE=once) per channel the gateway wants transcoded
# (GET $GATEWAY/api/transcode: published in mediamtx AND watched now or within IDLE_STOP_MS = on demand).
# Polls every POLL seconds: starts missing workers, stops workers of channels no longer wanted. A worker exits when its
# source ends. TEST_CHANNEL (default "test", empty = off) additionally runs the built-in test pattern, always.
# FILE_CHANNEL (empty = off) additionally plays the video files in FILE_DIR (default /media) in a loop, always.
set -u
GATEWAY="${GATEWAY:-http://gateway:8080}"
POLL="${POLL:-2}"
TEST_CHANNEL="${TEST_CHANNEL-test}"
FILE_CHANNEL="${FILE_CHANNEL:-}"
RUN=/tmp/channels; mkdir -p "$RUN"
log() { echo "[channels $(date +%H:%M:%S)] $*"; }

alive() { [ -f "$RUN/$1.pid" ] && kill -0 "$(cat "$RUN/$1.pid")" 2>/dev/null; }
spawn() { # channel mode
  CHANNEL="$1" MODE="$2" SOURCE_URL="rtsp://mediamtx:8554/live/$1" /entrypoint.sh &
  echo $! > "$RUN/$1.pid"
  log "started $1 ($2) pid=$!"
}
stop_all() {
  log "stopping"
  for f in "$RUN"/*.pid; do [ -f "$f" ] && kill -TERM "$(cat "$f")" 2>/dev/null; done
  wait; exit 0
}
trap stop_all TERM INT

log "gateway=$GATEWAY test channel=${TEST_CHANNEL:-off} file channel=${FILE_CHANNEL:-off}"
while true; do
  if [ -n "$TEST_CHANNEL" ] && ! alive "$TEST_CHANNEL"; then spawn "$TEST_CHANNEL" test; fi
  if [ -n "$FILE_CHANNEL" ] && ! alive "$FILE_CHANNEL"; then spawn "$FILE_CHANNEL" files; fi
  want=$(wget -q -T 3 -O - "$GATEWAY/api/transcode" 2>/dev/null | jq -r '.channels[]' 2>/dev/null)
  for ch in $want; do
    case "$ch" in *[!a-z0-9_-]*|"") continue ;; esac   # gateway channel names: [a-z0-9_-]
    [ "$ch" = "$TEST_CHANNEL" ] || [ "$ch" = "$FILE_CHANNEL" ] && continue
    alive "$ch" || spawn "$ch" once
  done
  # on demand: stop channels nobody watches any more (only when the gateway answered)
  if [ -n "$want" ] || wget -q -T 3 -O /dev/null "$GATEWAY/healthz" 2>/dev/null; then
    for f in "$RUN"/*.pid; do
      [ -f "$f" ] || continue
      ch=$(basename "$f" .pid)
      [ "$ch" = "$TEST_CHANNEL" ] || [ "$ch" = "$FILE_CHANNEL" ] && continue
      if alive "$ch" && ! echo "$want" | grep -qx "$ch"; then
        log "stopping $ch (no viewers)"; kill -TERM "$(cat "$f")" 2>/dev/null; rm -f "$f"
      fi
    done
  fi
  sleep "$POLL" & wait $!
done
