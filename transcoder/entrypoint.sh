#!/bin/sh
# FFmpeg transcoder for ONE channel: live source (OBS/ffmpeg -> mediamtx) or built-in test pattern -> 4 GOP-aligned
# fMP4 tiers (360p / 540p / 720p / 1080p), each streamed to the gateway as an endless HTTP chunked POST to
# $GATEWAY/ingest/$CHANNEL/<tier>. Started per channel by channels.sh.
#   MODE=once  transcode the live source until it ends, then exit (channels.sh restarts it while the path is live)
#   MODE=auto  use the live source when it is being published, otherwise the test pattern (probe every PROBE_INTERVAL s)
#   MODE=test  always the test pattern          MODE=live  only the live source (retry until it exists)
#   MODE=files play every $FILE_DIR/*.mp4 in name order, endlessly, read straight from disk (no pusher, no mediamtx).
#              The files must share one format (concat demuxer): make them with tools/prepare-server-media.sh. One
#              ffmpeg plays the whole list; when it ends the folder is re-read (new files join) and the loop restarts.
set -u
set -f   # no globbing: ffmpeg expressions contain * and []

MODE="${MODE:-auto}"
SOURCE_URL="${SOURCE_URL:-rtsp://mediamtx:8554/live/stream}"
GATEWAY="${GATEWAY:-http://gateway:8080}"
CHANNEL="${CHANNEL:-test}"
PROBE_INTERVAL="${PROBE_INTERVAL:-5}"
PRESET="${X264_PRESET:-veryfast}"
LOGLEVEL="${FFMPEG_LOGLEVEL:-warning}"
FF_PID=""

log() { echo "[transcoder $CHANNEL $(date +%H:%M:%S)] $*"; }

stop_ff() {
  if [ -n "$FF_PID" ] && kill -0 "$FF_PID" 2>/dev/null; then
    kill -INT "$FF_PID" 2>/dev/null
    i=0; while kill -0 "$FF_PID" 2>/dev/null && [ $i -lt 30 ]; do sleep 0.1; i=$((i+1)); done
    kill -9 "$FF_PID" 2>/dev/null
  fi
  FF_PID=""
}
trap 'log "stopping"; stop_ff; exit 0' TERM INT

probe_live() {
  timeout 8 ffprobe -v error -rtsp_transport tcp -i "$SOURCE_URL" -show_entries stream=codec_type -of csv=p=0 2>/dev/null | grep -q video
}

wait_gateway() {
  until wget -q -O /dev/null "$GATEWAY/healthz"; do log "waiting for gateway $GATEWAY ..."; sleep 2; done
}

# scale+pad to exact WxH whatever the source aspect is
sc() { echo "scale=$1:$2:force_original_aspect_ratio=decrease,pad=$1:$2:(ow-iw)/2:(oh-ih)/2,setsar=1"; }

# All tiers: identical fps / GOP / keyframe times / audio => switchable at any IDR.
# -frag_duration 33000 = 1 video frame per fragment (~30 fragments/s; every fragment still carries a video frame).
# -bufsize = 0.5 s of bitrate: smaller IDR bursts every 2 s (less periodic queueing on links near capacity).
# -write_prft wallclock: a prft box (mux wallclock) before every moof; the gateway uses it for the mux->gateway lag.
tier_out() { # name vbitrate maxrate bufsize label level
  echo "-map [$5] -map $AMAP \
 -c:v libx264 -preset $PRESET -tune zerolatency -profile:v main -level:v $6 -pix_fmt yuv420p \
 -b:v $2 -maxrate $3 -bufsize $4 -r 30 -g 60 -keyint_min 60 -sc_threshold 0 -bf 0 \
 -force_key_frames expr:gte(t,n_forced*2) -x264-params rc-lookahead=0 \
 -c:a aac -profile:a aac_low -b:a 128k -ar 48000 -ac 2 \
 -f mp4 -movflags frag_keyframe+empty_moov+default_base_moof -frag_duration 33000 -write_prft wallclock -flush_packets 1 \
 -method POST -chunked_post 1 $GATEWAY/ingest/$CHANNEL/$1"
}

start_ff() { # test|live
  if [ "$1" = test ]; then
    INPUT="-re -f lavfi -i testsrc2=size=1920x1080:rate=30 -re -f lavfi -i aevalsrc=exprs=if(lt(mod(t\,1)\,0.1)\,sin(2*PI*880*t)\,0):s=48000:c=stereo"
    AMAP="1:a"
  elif [ "$1" = files ]; then
    INPUT="-re -f concat -safe 0 -i $LIST"
    AMAP="0:a?"
  else
    # low-delay live ingest; 128KB / 300ms probe still finds the audio track reliably
    INPUT="-rtsp_transport tcp -fflags +nobuffer+genpts -flags low_delay -probesize 131072 -analyzeduration 300000 -i $SOURCE_URL"
    AMAP="0:a?"
  fi
  # files mode: burn in the wall clock (HH:MM:SS.mmm, $TZ) top-right, so viewers can read their lag off the picture
  # (local clock - clock in the video). textfile avoids shell/filtergraph escaping of the strftime colons.
  CLK=""
  if [ "$1" = files ] && [ "${CLOCK_OVERLAY:-1}" = 1 ]; then
    printf '%s' '%{localtime:%H\:%M\:%S.%3N}' > /tmp/clock.txt
    CLK="drawtext=fontfile=/usr/share/fonts/dejavu/DejaVuSansMono-Bold.ttf:textfile=/tmp/clock.txt:fontsize=h/20:fontcolor=white:box=1:boxcolor=black@0.5:boxborderw=8:x=w-tw-w/40:y=h/30,"
  fi
  FC="[0:v]fps=30,${CLK}format=yuv420p,split=4[s0][s1][s2][s3];[s0]$(sc 640 360)[vl];[s1]$(sc 960 540)[vm];[s2]$(sc 1280 720)[vh];[s3]$(sc 1920 1080)[vu]"
  # shellcheck disable=SC2046
  ffmpeg -hide_banner -nostdin -nostats -loglevel "$LOGLEVEL" $INPUT -filter_complex "$FC" \
    $(tier_out low 600k 700k 300k vl 3.0) \
    $(tier_out mid 1200k 1400k 600k vm 3.1) \
    $(tier_out high 2500k 2900k 1250k vh 3.1) \
    $(tier_out ultra 4500k 5200k 2250k vu 4.0) &
  FF_PID=$!
  log "ffmpeg ($1) started pid=$FF_PID -> $GATEWAY/ingest/$CHANNEL/{low,mid,high,ultra}"
}

if [ "$MODE" = files ]; then
  FILE_DIR="${FILE_DIR:-/media}"; LIST=/tmp/playlist-$CHANNEL.txt
  log "files from $FILE_DIR gateway=$GATEWAY"
  while true; do
    set +f; set -- "$FILE_DIR"/*.mp4; set -f
    if [ ! -f "$1" ]; then log "no .mp4 in $FILE_DIR, retry in 30s"; sleep 30; continue; fi
    : > "$LIST"
    for f in "$@"; do printf "file '%s'\n" "$(printf %s "$f" | sed "s/'/'\\\\''/g")" >> "$LIST"; done
    wait_gateway
    log "playing $# files: $(for f in "$@"; do printf '%s ' "$(basename "$f")"; done)"
    start_ff files
    wait "$FF_PID"; log "files ffmpeg exited ($?)"; FF_PID=""
    sleep 1
  done
fi

if [ "$MODE" = once ]; then
  log "source=$SOURCE_URL gateway=$GATEWAY"
  wait_gateway
  start_ff live
  wait "$FF_PID"; rc=$?; FF_PID=""
  log "live ffmpeg exited ($rc)"
  exit "$rc"
fi

log "mode=$MODE source=$SOURCE_URL gateway=$GATEWAY"
wait_gateway
while true; do
  if [ "$MODE" != test ] && probe_live; then
    log "live source found: $SOURCE_URL"
    start_ff live
    wait "$FF_PID"; log "live ffmpeg exited ($?)"; FF_PID=""
  elif [ "$MODE" = live ]; then
    log "live source not available, retry in 3s"; sleep 3; continue
  else
    start_ff test
    while kill -0 "$FF_PID" 2>/dev/null; do
      sleep "$PROBE_INTERVAL" &
      wait $!
      if [ "$MODE" = auto ] && probe_live; then log "OBS stream detected -> switching from test pattern to live"; stop_ff; break; fi
    done
    if [ -n "$FF_PID" ]; then wait "$FF_PID"; log "test ffmpeg exited ($?)"; FF_PID=""; fi
  fi
  sleep 1
  wait_gateway
done
