#!/bin/sh
set -eu

: "${POSTGRES_USER:?POSTGRES_USER must be supplied}"
: "${POSTGRES_PASSWORD:?POSTGRES_PASSWORD must be supplied}"
: "${POSTGRES_DB:?POSTGRES_DB must be supplied}"
: "${PGBOUNCER_UPSTREAM_HOST:?PGBOUNCER_UPSTREAM_HOST must be supplied}"

escape_ini() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'
}

user=$(escape_ini "$POSTGRES_USER")
password=$(escape_ini "$POSTGRES_PASSWORD")
database=$(escape_ini "$POSTGRES_DB")
host=$(escape_ini "$PGBOUNCER_UPSTREAM_HOST")
port=${PGBOUNCER_UPSTREAM_PORT:-5432}

umask 077
printf '"%s" "%s"\n' "$user" "$password" > /tmp/userlist.txt
cat > /tmp/pgbouncer.ini <<EOF
[databases]
${database} = host=${host} port=${port} dbname=${database} user=${user} password="${password}"

[pgbouncer]
listen_addr = 0.0.0.0
listen_port = 6432
auth_type = plain
auth_file = /tmp/userlist.txt
pool_mode = transaction
max_client_conn = ${PGBOUNCER_MAX_CLIENT_CONN:-1000}
default_pool_size = ${PGBOUNCER_DEFAULT_POOL_SIZE:-50}
reserve_pool_size = ${PGBOUNCER_RESERVE_POOL_SIZE:-10}
server_idle_timeout = 600
server_lifetime = 3600
ignore_startup_parameters = extra_float_digits,options
logfile = /dev/stdout
pidfile = /tmp/pgbouncer.pid
unix_socket_dir = /tmp
EOF

exec pgbouncer /tmp/pgbouncer.ini
