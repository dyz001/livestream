#!/bin/sh
# Build the Rust/WASM player core into web/pkg and run unit tests (macOS / Linux; Windows: build-wasm.ps1).
# WebAssembly MVP + a few old features, std rebuilt to match (needs `rustup component add rust-src`): Rust >= 1.82
# enables reference-types by default, and wasm-bindgen's externref table then crashes Safari 15.x
# ("Out of bounds table access" in push_packet, then "recursive use of an object"); see LAG_FIXES.md #7.
# Second build web/pkg-legacy: plain MVP (Safari 14 has no sign-ext / nontrapping-fptoint / bulk-memory), only used
# by the classic-worker copies for browsers without module workers (LAG_FIXES.md #9).
set -eu
cd "$(dirname "$0")/../wasm-player"
cargo test --release
RUSTC_BOOTSTRAP=1 RUSTFLAGS="-C target-cpu=mvp -C target-feature=+mutable-globals,+sign-ext,+nontrapping-fptoint,+bulk-memory" \
  wasm-pack build . --target web --release --out-dir ../web/pkg -- -Z build-std=panic_abort,std
RUSTC_BOOTSTRAP=1 RUSTFLAGS="-C target-cpu=mvp" \
  wasm-pack build . --target web --release --out-dir ../web/pkg-legacy -- -Z build-std=panic_abort,std
for d in pkg pkg-legacy; do
  if grep -q externref ../web/$d/wasm_player.js; then echo "web/$d uses externref: Safari 15 will crash" >&2; exit 1; fi
done
node ../scripts/build-classic-workers.mjs   # classic worker copies (+ pkg-legacy) for Safari < 15
echo "web/pkg + web/pkg-legacy ok (no externref)"
