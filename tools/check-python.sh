#!/usr/bin/env bash
# Runs Ruff with ruff.toml's rules on every Python file here, scripts with no
# extension included (BIV-2256). tools/pre-push runs this.
#
# To take this check in a repository that already has findings, fix what is
# quick, then list the rest once with `tools/check-python.sh --baseline ISSUE`:
# it adds `# noqa: <rule> ISSUE` to each line, so only new ones fail.
#
# braininavatgroup/repo-template owns this file; other repositories hold a copy
# written by its tools/agent-basics.mjs. Change it there.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

version=0.17.8
options=()
if [ "${1:-}" = --baseline ]; then
  [[ "${2:-}" =~ ^[A-Z]+-[0-9]+$ ]] || { echo 'usage: tools/check-python.sh [--baseline ISSUE]' >&2; exit 2; }
  options=("--add-noqa=$2")
elif [ $# -gt 0 ]; then
  echo 'usage: tools/check-python.sh [--baseline ISSUE]' >&2
  exit 2
fi

# Assigned first, so a git failure stops the script instead of reading as no files.
listed=$(git -c core.quotePath=off ls-files --cached --others --exclude-standard -- ':!:**/vendor/**' ':!:**/node_modules/**')
files=()
while IFS= read -r file; do
  [ -f "$file" ] || continue
  case "${file##*/}" in
    *.py | *.pyi) files+=("$file") ;;
    *.*) ;;
    *)
      first=
      IFS= read -r first < "$file" || true
      case "$first" in '#!'*python*) files+=("$file") ;; esac
      ;;
  esac
done <<< "$listed"
if [ ${#files[@]} -eq 0 ]; then echo 'python: no Python files'; exit 0; fi

# Conductor Cloud and the Macs have uv; GitHub's runners have pipx.
if command -v uvx > /dev/null; then ruff=(uvx "ruff@$version"); else ruff=(pipx run "ruff==$version"); fi
"${ruff[@]}" check --quiet --no-cache --config ruff.toml ${options[@]+"${options[@]}"} "${files[@]}"
echo "python: ${#files[@]} files pass Ruff $version"
