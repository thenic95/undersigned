#!/usr/bin/env bash
# Runs a command from the repository root, with the tools that
# install-tools.sh keeps for this checkout on PATH. Installed ones work too.
set -euo pipefail
cd "$(dirname "$0")/../.."
paths=node_modules/.cache/cosponsor-tools/paths
if [ -f "$paths" ]; then PATH="$(paste -sd: - < "$paths"):$PATH"; export PATH; fi
command -v aiken >/dev/null || { echo "Aiken is missing. Run npm run setup:aiken once." >&2; exit 1; }
# Further arguments go to the last command.
command=$1; shift
exec bash -c "$command"' "$@"' with-tools "$@"
