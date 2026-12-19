#!/usr/bin/env bash
set -Eeuo pipefail
color="${1:?blue|green}"
config="${2:?router config path}"
[[ "$color" == blue || "$color" == green ]] || exit 2
[[ -f "$config" ]] || { echo "Router configuration not found: $config" >&2; exit 2; }
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COLOR_FILE="${COLOR_FILE:-$ROOT_DIR/active-color}"
ACTIVE_UPSTREAM_CONFIG="${ACTIVE_UPSTREAM_CONFIG:-$ROOT_DIR/nginx/active-upstream.conf}"
previous_color="$(sed -n 's/^active=\(blue\|green\)$/\1/p' "$config" | head -n 1)"
[[ "$previous_color" == blue || "$previous_color" == green ]] || {
  echo "No valid active color in $config" >&2
  exit 2
}

write_active_color() {
  local target="$1" temporary
  temporary="$(mktemp "${config}.tmp.XXXXXX")"
  sed -e "s/^active=.*/active=$target/" "$config" > "$temporary"
  chmod --reference="$config" "$temporary"
  mv -f "$temporary" "$config"
}

write_upstream() {
  local target="$1" temporary
  mkdir -p "$(dirname "$ACTIVE_UPSTREAM_CONFIG")"
  temporary="$(mktemp "${ACTIVE_UPSTREAM_CONFIG}.tmp.XXXXXX")"
  cat > "$temporary" <<EOF
upstream soroban_active {
  server $target:3001;
  keepalive 32;
}
EOF
  chmod 644 "$temporary"
  mv -f "$temporary" "$ACTIVE_UPSTREAM_CONFIG"
}

write_color_state() {
  local target="$1" temporary
  mkdir -p "$(dirname "$COLOR_FILE")"
  temporary="$(mktemp "${COLOR_FILE}.tmp.XXXXXX")"
  printf '%s\n' "$target" > "$temporary"
  chmod 600 "$temporary"
  mv -f "$temporary" "$COLOR_FILE"
}

reload_router() {
  if [[ -n "${TRAFFIC_RELOAD_COMMAND:-}" ]]; then
    bash -Eeuo pipefail -c "$TRAFFIC_RELOAD_COMMAND"
  else
    docker compose -f "$ROOT_DIR/docker-compose.yml" \
      -p "${COMPOSE_PROJECT:-soroban-identity}" exec -T router nginx -s reload
  fi
}

# Drain the color we are switching away from so in-flight requests finish
# before the router stops routing to it. The instance's /healthz endpoint
# reports 503 once it has received the drain signal, which tells the load
# balancer to stop sending new traffic while existing connections complete.
DRAIN_TIMEOUT_SECONDS="${DRAIN_TIMEOUT_SECONDS:-30}"
DRAIN_POLL_INTERVAL_SECONDS="${DRAIN_POLL_INTERVAL_SECONDS:-0.5}"
DRAIN_HEALTHZ_TIMEOUT_SECONDS="${DRAIN_HEALTHZ_TIMEOUT_SECONDS:-1}"

healthz_url_for() {
  local target="$1"
  if [[ -n "${DRAIN_HEALTHZ_URL_TEMPLATE:-}" ]]; then
    printf '%s' "${DRAIN_HEALTHZ_URL_TEMPLATE//\{color\}/$target}"
  else
    printf 'http://%s:3001/healthz' "$target"
  fi
}

healthz_status() {
  local url="$1" status
  status="$(curl -sS -o /dev/null -w '%{http_code}' \
    --max-time "$DRAIN_HEALTHZ_TIMEOUT_SECONDS" "$url" 2>/dev/null || true)"
  printf '%s' "${status:-000}"
}

drain_color() {
  local target="$1" url status deadline
  url="$(healthz_url_for "$target")"
  deadline=$(( $(date +%s) + DRAIN_TIMEOUT_SECONDS ))

  # Wait for /healthz to report 503 (drain acknowledged) before proceeding.
  while :; do
    status="$(healthz_status "$url")"
    if [[ "$status" == 503 ]]; then
      break
    fi
    if (( $(date +%s) >= deadline )); then
      echo "Drain signal not acknowledged by $target ($url returned $status); continuing" >&2
      return 0
    fi
    sleep "$DRAIN_POLL_INTERVAL_SECONDS"
  done

  # Allow the drain window for in-flight requests to complete gracefully.
  while :; do
    status="$(healthz_status "$url")"
    if [[ "$status" == 000 ]]; then
      break
    fi
    if (( $(date +%s) >= deadline )); then
      break
    fi
    sleep "$DRAIN_POLL_INTERVAL_SECONDS"
  done
}

# The Nginx upstream include is separate from router.conf's regional route
# metadata. Both files are replaced before a graceful reload is requested.
drain_color "$previous_color"
write_active_color "$color"
write_upstream "$color"

reload_status=0
reload_router || reload_status=$?
if [[ "$reload_status" == 0 ]]; then
  if write_color_state "$color"; then exit 0; fi
  reload_status=1
fi

# A failed reload leaves the running router on its previously loaded upstream.
# Restore the files to match that still-active color before returning failure.
echo "Router reload failed; restoring its previous $previous_color upstream" >&2
write_active_color "$previous_color" || true
write_upstream "$previous_color" || true
reload_router || echo 'Router reload also failed while restoring the previous upstream.' >&2
exit "$reload_status"
