# End-to-end verification (stack must be running: docker compose up -d --build)
$ErrorActionPreference = "Continue"
$port = if ($env:WEB_PORT) { $env:WEB_PORT } else { "8088" }
$base = "http://localhost:$port"
foreach ($p in "/", "/pkg/wasm_player_bg.wasm", "/pkg/wasm_player.js", "/worker.js", "/soft-decoder-worker.js", "/monitor.html", "/api/metrics") {
  try { $r = Invoke-WebRequest -UseBasicParsing "$base$p" -TimeoutSec 5; "{0,-28} {1} {2} bytes {3}" -f $p, $r.StatusCode, $r.RawContentLength, $r.Headers["Content-Type"] }
  catch { "{0,-28} FAILED {1}" -f $p, $_.Exception.Message }
}
$m = Invoke-RestMethod "$base/api/metrics"
$m.ingest | Format-Table name, live, width, height, videoCodec, bitrateKbps, fragPerSec, keyframes, fragments, gopFragments -AutoSize
# WebSocket test client runs inside the gateway container (Node 22 has a built-in WebSocket)
docker compose exec -T gateway node tools/ws-test.mjs ws://localhost:8080/ws 1 2
docker compose exec -T gateway node tools/ws-test.mjs ws://localhost:8080/ws 2 0
# LAN HTTPS (self-signed cert from certs\, checked without trust = like curl -k)
$https = if ($env:HTTPS_PORT) { $env:HTTPS_PORT } else { "8443" }
$lan = (Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.InterfaceAlias -notmatch 'vEthernet|VNIC|VPN|Loopback' } | Sort-Object { if ($_.PrefixOrigin -eq 'Dhcp') { 0 } else { 1 } } | Select-Object -First 1).IPAddress
foreach ($h in @("localhost", $lan)) { if ($h) { $c = curl.exe -k -s -o NUL -w "%{http_code}" "https://$($h):$https/"; "https://$($h):$https/  -> $c" } }
# Real browser playback test (headless Chrome via DevTools protocol), both decoder modes
if (Get-Command node -ErrorAction SilentlyContinue) {
  foreach ($mode in "auto", "wasm") { "=== browser test, decoder mode: $mode"; $env:DECODER = $mode; node (Join-Path $PSScriptRoot "..\tools\browser-test.mjs") $base }
  Remove-Item Env:DECODER -ErrorAction SilentlyContinue
}
