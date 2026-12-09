#!/usr/bin/env bash
# Runs the tests against real stores it starts itself: the core tier, with --full both tiers.
# Other arguments go to deno test, such as a file or --filter "<part of a test name>".
set -euo pipefail
cd "$(dirname "$0")/.."

args=()
for arg in "$@"; do
    if [ "$arg" = --full ]; then export ESDM_TEST_TIER=full; else args+=("$arg"); fi
done
if ! printf '%s\n' "${args[@]:-}" | grep -q '_test\.ts$'; then args+=(tests/); fi

if [ -z "${ESDM_IT_POSTGRES_URL:-}" ]; then
    trap 'scripts/stores.sh down' EXIT
    eval "$(scripts/stores.sh up)"
fi
deno test -A "${args[@]}"
