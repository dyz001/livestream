# Build the Rust/WASM player core into web/pkg and run unit tests
$ErrorActionPreference = "Stop"
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
$env:CARGO_HTTP_CHECK_REVOKE = "false"
Push-Location (Join-Path $PSScriptRoot "..\wasm-player")
try {
  cargo test
  # WebAssembly MVP + a few old features, std rebuilt to match (needs `rustup component add rust-src`): Rust >= 1.82
  # enables reference-types by default, and wasm-bindgen's externref table then crashes Safari 15.x
  # ("Out of bounds table access" in push_packet, then "recursive use of an object"); see LAG_FIXES.md #7.
  # Second build web/pkg-legacy: plain MVP (Safari 14 has no sign-ext / nontrapping-fptoint / bulk-memory), only used
  # by the classic-worker copies for browsers without module workers (LAG_FIXES.md #9).
  $env:RUSTC_BOOTSTRAP = "1"
  $env:RUSTFLAGS = "-C target-cpu=mvp -C target-feature=+mutable-globals,+sign-ext,+nontrapping-fptoint,+bulk-memory"
  wasm-pack build . --target web --release --out-dir ../web/pkg -- -Z build-std=panic_abort,std
  if ($LASTEXITCODE) { throw "wasm-pack (web/pkg) failed" }
  $env:RUSTFLAGS = "-C target-cpu=mvp"
  wasm-pack build . --target web --release --out-dir ../web/pkg-legacy -- -Z build-std=panic_abort,std
  if ($LASTEXITCODE) { throw "wasm-pack (web/pkg-legacy) failed" }
  foreach ($d in "pkg", "pkg-legacy") {
    if (Select-String -Path ../web/$d/wasm_player.js -Pattern "externref" -Quiet) { throw "web/$d uses externref: Safari 15 will crash" }
  }
  node ../scripts/build-classic-workers.mjs   # classic worker copies (+ pkg-legacy) for Safari < 15
  if ($LASTEXITCODE) { throw "build-classic-workers failed" }
} finally { Pop-Location }
