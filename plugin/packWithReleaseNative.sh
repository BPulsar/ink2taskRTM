#!/bin/bash
# Builds the JS bundle and packs it with the compiled native part (app.npk)
# from an official Ink2Task release, so no JDK / Android SDK is needed.
# Only valid while plugin/android/ and the native deps are unchanged from
# that release (true for the RTM fork: its changes are JavaScript only).
#
# Usage: bash packWithReleaseNative.sh path/to/Ink2Task-1.5.9.snplg
set -euo pipefail
REL="$(realpath "$1")"
cd "$(dirname "$0")"
# Work outside the project: Metro hangs after bundling when the output (or the
# unpacked release) sits inside the folder it watches.
OUT="$(mktemp -d)"
mkdir -p "$OUT/pkg" "$OUT/rel" build/rtm
unzip -q "$REL" -d "$OUT/rel"
npx react-native bundle --entry-file index.js --platform android --dev false --max-workers 1 \
  --bundle-output "$OUT/pkg/Ink2Task.bundle" --assets-dest "$OUT/pkg" < /dev/null
cp "$OUT/rel/app.npk" "$OUT/rel/icon.png" "$OUT/pkg/"
python3 - "$OUT" <<'PY'
import json, sys
out = sys.argv[1]
rel = json.load(open(f'{out}/rel/PluginConfig.json'))
cfg = json.load(open('PluginConfig.json'))
cfg['iconPath'] = '/icon.png'
cfg['nativeCodePackage'] = rel['nativeCodePackage']
cfg['reactPackages'] = rel['reactPackages']
json.dump(cfg, open(f'{out}/pkg/PluginConfig.json', 'w'), indent=2, ensure_ascii=False)
PY
VER=$(python3 -c "import json;print(json.load(open('PluginConfig.json'))['versionName'])")
DEST="$PWD/build/rtm/Ink2Task-RTM-$VER.snplg"
rm -f "$DEST"
(cd "$OUT/pkg" && zip -q -r -X "$DEST" .)
rm -rf "$OUT"
echo "Built $DEST"
