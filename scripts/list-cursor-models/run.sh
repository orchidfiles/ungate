#!/usr/bin/env bash
# Shows the built-in models from Cursor's local catalog: ids, labels, slugs,
# aliases, parameters with their values, and default variants. Read-only, works
# while Cursor is open. The catalog is the copy Cursor saved after its last
# request to the server. Models added by the user are skipped.
#
# Usage:
#   run.sh                  summary of every model
#   run.sh <text>           summary of models whose name contains the text
#   run.sh --json           full records, one JSON object per line
#   run.sh --json <name>    full record of one model, exact name
#
# CURSOR_DB overrides the database path.

set -euo pipefail

DB="${CURSOR_DB:-$HOME/Library/Application Support/Cursor/User/globalStorage/state.vscdb}"
KEY="src.vs.platform.reactivestorage.browser.reactiveStorageServiceImpl.persistentStorage.applicationUser"

fail() {
  echo "Error: $1" >&2
  exit 1
}

# query_only instead of -readonly: a WAL database without its -wal and -shm
# files (Cursor closed) cannot be opened with -readonly.
query() {
  sqlite3 -bail -cmd ".timeout 10000" -cmd "pragma query_only=on" "$DB" "$1"
}

[[ -f "$DB" ]] || fail "database not found: $DB"

format="summary"

if [[ "${1:-}" == "--json" ]]; then
  format="json"
  shift
fi

[[ $# -le 1 && "${1:-}" != -* ]] || fail "unknown arguments: $*"

filter="${1:-}"
[[ "$filter" =~ ^[A-Za-z0-9._-]*$ ]] || fail "a model name has only letters, digits, dots, dashes and underscores: $filter"

source="from ItemTable i, json_each(i.value, '\$.availableDefaultModels2') m
  where i.key = '$KEY' and coalesce(json_extract(m.value, '\$.isUserAdded'), 0) = 0"

if [[ "$format" == "json" ]]; then
  if [[ -n "$filter" ]]; then
    source="$source and json_extract(m.value, '\$.name') = '$filter'"
  fi

  result="$(query "select m.value $source order by m.key;")"
else
  if [[ -n "$filter" ]]; then
    source="$source and instr(lower(json_extract(m.value, '\$.name')), lower('$filter')) > 0"
  fi

  result="$(query "
    select json_extract(m.value, '\$.name')
      || char(10) || '  label:       ' || coalesce(json_extract(m.value, '\$.clientDisplayName'), '-')
      || char(10) || '  vendor:      ' || coalesce(json_extract(m.value, '\$.vendorName'), '-')
      || char(10) || '  server name: ' || coalesce(json_extract(m.value, '\$.serverModelName'), '-')
      || char(10) || '  context:     ' || coalesce(json_extract(m.value, '\$.contextTokenLimit'), '-')
        || ', max mode ' || coalesce(json_extract(m.value, '\$.contextTokenLimitForMaxMode'), '-')
      || char(10) || '  supports:    ' || coalesce((
        select group_concat(substr(s.key, 9), ', ') from json_each(m.value) s
        where s.key like 'supports%' and s.type = 'true'), '-')
      || char(10) || '  aliases:     ' || coalesce((
        select group_concat(a.value, ', ') from json_each(m.value, '\$.idAliases') a), '-')
      || char(10) || '  slugs:       ' || coalesce((
        select group_concat(l.value, ', ') from json_each(m.value, '\$.legacySlugs') l), '-')
      || char(10) || '  parameters:  ' || coalesce((
        select group_concat(json_extract(p.value, '\$.id') || '=' || coalesce((
          select group_concat(json_extract(v.value, '\$.value'), '/')
          from json_each(p.value, '\$.parameterType') t, json_each(t.value, '\$.values') v), '?'), '  ')
        from json_each(m.value, '\$.parameterDefinitions') p), '-')
      || char(10) || '  variants:    ' || coalesce(json_array_length(m.value, '\$.variants'), 0)
      || char(10) || '  default:     ' || coalesce((
        select json_extract(v.value, '\$.variantStringRepresentation') from json_each(m.value, '\$.variants') v
        where json_extract(v.value, '\$.isDefaultNonMaxConfig') = 1 limit 1), '-')
      || char(10) || '  default max: ' || coalesce((
        select json_extract(v.value, '\$.variantStringRepresentation') from json_each(m.value, '\$.variants') v
        where json_extract(v.value, '\$.isDefaultMaxConfig') = 1 limit 1), '-')
      || char(10)
    $source order by m.key;")"
fi

[[ -n "$result" ]] || fail "no built-in models found${filter:+ for: $filter}"

printf '%s\n' "$result"
