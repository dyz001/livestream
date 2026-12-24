#!/bin/sh
# Build the Cocos Creator 3.8.8 demo (web-mobile) on macOS with the Creator CLI (Windows: build-cocos.ps1).
# Output cocos-demo/build/web-mobile is served by the gateway at /cocos/. Creator exits with 36 on success.
# Override the editor path with COCOS_CREATOR=/path/to/CocosCreator.app/Contents/MacOS/CocosCreator
set -u
cd "$(dirname "$0")/.."
CREATOR="${COCOS_CREATOR:-/Applications/Cocos/Creator/3.8.8/CocosCreator.app/Contents/MacOS/CocosCreator}"
"$CREATOR" --project "$PWD/cocos-demo" --build "platform=web-mobile;debug=false;md5Cache=false;sourceMaps=false"
code=$?
if [ "$code" -ne 36 ] && [ "$code" -ne 0 ]; then echo "Cocos build failed (exit $code)" >&2; exit 1; fi
echo "Cocos build OK (exit $code) -> cocos-demo/build/web-mobile  (/cocos/)"
