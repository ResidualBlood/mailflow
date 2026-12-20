#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

run_check() {
    local label=$1 log status
    shift
    log=$(mktemp "${TMPDIR:-/tmp}/mailflow-check.XXXXXXXX")
    printf 'Checking %s\n' "$label"
    if "$@" >"$log" 2>&1; then
        rm -f -- "$log"
    else
        status=$?
        printf 'FAIL: %s (exit %s). Full output: %s\n' "$label" "$status" "$log" >&2
        tail -c 4096 -- "$log" >&2 || return "$status"
        return "$status"
    fi
}

run_check 'backend entry point syntax' node --check backend/src/index.js

if [[ ! -x backend/node_modules/.bin/vitest ]]; then
    printf 'Backend Vitest is missing. Run npm --prefix backend ci from the repository root.\n' >&2
    exit 1
fi

run_check 'backend IMAP folder status tests' \
    npm --prefix backend test -- src/services/folderStatus.test.js
run_check 'frontend unread count snapshot tests' \
    node --test frontend/src/utils/countSnapshots.test.js

printf 'MailFlow quick check passed.\n'
