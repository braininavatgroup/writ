#!/usr/bin/env bash
# The one check. With no argument it runs both halves; CI runs `source` on
# Ubuntu (ci.yml) and `swift` on macOS (native.yml).
#   source   the fast check, then the slower site and live-check tests
#   swift    builds the app and runs its tests; needs Xcode, not only the
#            Command Line Tools, which lack the SwiftUI macro plugin
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

case "${1:-all}" in all | source | swift) ;; *) echo "usage: tools/check.sh [source|swift]" >&2; exit 2 ;; esac

if [[ ${1:-all} != swift ]]; then
  tools/pre-push
  node --test tools/read-only-browser.test.mjs
  python3 site/test_feature_map.py # also runs site/test_live_exit.py
fi
if [[ ${1:-all} != source ]]; then
  swift test --scratch-path .build-test
fi
echo "writ: ${1:-all} checks passed"
