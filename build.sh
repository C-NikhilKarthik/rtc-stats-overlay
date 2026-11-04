#!/usr/bin/env bash
# Builds the Chrome Web Store upload zip (manifest.json at the zip root).
set -euo pipefail
cd "$(dirname "$0")"
VERSION=$(python3 -c "import json;print(json.load(open('manifest.json'))['version'])" 2>/dev/null \
  || node -p "require('./manifest.json').version")
mkdir -p dist
OUT="dist/rtc-stats-overlay-${VERSION}.zip"
rm -f "$OUT"
zip -r "$OUT" manifest.json inject.js icons/icon16.png icons/icon32.png icons/icon48.png icons/icon128.png LICENSE
echo "Built $OUT"
