#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 1 ] || [ -z "$1" ]; then
  echo "usage: $0 <instance>" >&2
  exit 2
fi

instance="$1"
state_dir="${HOME}/.local/state/orch"
pipeline_log="${state_dir}/defect-log.md"
project_key="$(printf '%s' "$instance" | LC_ALL=C tr '[:upper:]' '[:lower:]' | LC_ALL=C sed 's/[^a-z0-9]/_/g')"

mkdir -p "$state_dir"

env_file="${HOME}/.config/orch/${instance}.env"
if [ -f "$env_file" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$env_file"
  set +a
fi

log_line() {
  local what="$1" fix="$2"
  printf '%s | %s | architect-weekly | %s | %s\n' \
    "$(date '+%Y-%m-%d %H:%M')" "$project_key" "$what" "$fix" >> "$pipeline_log"
}

terminal="${ORCH_ARCHITECT_TERMINAL:-}"
orca_cmd="${ORCA_CLI_COMMAND:-}"
missing=""
[ -n "$terminal" ] || missing="ORCH_ARCHITECT_TERMINAL"
if [ -z "$orca_cmd" ]; then
  missing="${missing:+$missing and }ORCA_CLI_COMMAND"
fi
if [ -n "$missing" ]; then
  log_line "weekly wake undelivered: ${missing} unset for instance ${instance}" \
    "set ORCH_ARCHITECT_TERMINAL and ORCA_CLI_COMMAND in ~/.config/orch/${instance}.env and enable orch-architect-weekly@${instance}.timer"
  exit 1
fi

if [ "$orca_cmd" = "orca" ] || [[ "$orca_cmd" == */usr/bin/orca ]]; then
  log_line "weekly wake undelivered: ORCA_CLI_COMMAND must be the exact Orca CLI executable, not bare orca (instance ${instance})" \
    "set the real executable path in ~/.config/orch/${instance}.env"
  exit 1
fi

resolver="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/runner/architect-terminal.ts"
resolve_status=0
terminal="$(cd "${HOME}/Projects/${instance}" && ORCH_ARCHITECT_TERMINAL="$terminal" ORCA_CLI_COMMAND="$orca_cmd" node "$resolver" 2>&1)" || resolve_status=$?
if [ "$resolve_status" -ne 0 ]; then
  log_line "weekly wake undelivered: ${terminal} (instance ${instance})" \
    "check ORCH_ARCHITECT_TERMINAL and the architect pane title in ~/.config/orch/${instance}.env"
  exit 1
fi

prompt="Weekly batch: read ~/Projects/orch/prompts/architect.md section \"Defect logs and weekly batch\", then run this project's weekly batch now."
send_output=""
send_status=0
send_output="$("$orca_cmd" terminal send --terminal "$terminal" --enter --json --text "$prompt")" || send_status=$?
if [ "$send_status" -ne 0 ] || grep -Eq '"ok"[[:space:]]*:[[:space:]]*false' <<< "$send_output"; then
  log_line "weekly wake undelivered: terminal send failed for instance ${instance}" \
    "check ORCH_ARCHITECT_TERMINAL and ORCA_CLI_COMMAND in ~/.config/orch/${instance}.env"
  exit 1
fi
if [ -n "$send_output" ]; then
  printf '%s\n' "$send_output"
fi
