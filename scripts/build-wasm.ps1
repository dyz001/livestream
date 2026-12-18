# Build the Rust/WASM player core into web/pkg and run unit tests
$ErrorActionPreference = "Stop"
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
$env:CARGO_HTTP_CHECK_REVOKE = "false"
Push-Location (Join-Path $PSScriptRoot "..\wasm-player")
try {
  cargo test
  wasm-pack build --target web --release --out-dir ../web/pkg
} finally { Pop-Location }
