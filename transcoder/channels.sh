#!/bin/sh
# Channel supervisor: one transcoder (entrypoint.sh, MODE=once) per live mediamtx path live/<channel>.
# Polls the mediamtx API every POLL seconds; a worker exits when its source ends and is restarted while the path is
# still ready. TEST_CHANNEL (default "test", empty = off) additionally runs the built-in test pattern as a channel.
set -u
MTX_API="${MTX_API:-http://mediamtx:9997}"
POLL="${POLL:-2}"
TEST_CHANNEL="${TEST_CHANNEL-test}"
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

log "mediamtx api=$MTX_API test channel=${TEST_CHANNEL:-off}"
while true; do
  if [ -n "$TEST_CHANNEL" ] && ! alive "$TEST_CHANNEL"; then spawn "$TEST_CHANNEL" test; fi
  ready=$(wget -q -T 3 -O - "$MTX_API/v3/paths/list?itemsPerPage=1000" 2>/dev/null \
    | jq -r '.items[] | select(.ready) | .name' 2>/dev/null | sed -n 's#^live/##p')
  for ch in $ready; do
    case "$ch" in *[!a-z0-9_-]*|"") continue ;; esac   # gateway channel names: [a-z0-9_-]
    [ "$ch" = "$TEST_CHANNEL" ] && continue
    alive "$ch" || spawn "$ch" once
  done
  sleep "$POLL" & wait $!
done
