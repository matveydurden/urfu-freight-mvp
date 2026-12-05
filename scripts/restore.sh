#!/usr/bin/env bash
# Восстановление из бэкапа: ./scripts/restore.sh backups/20261205-031500 [TARGET_DATABASE_URL]
# Проверяет SHA256SUMS, восстанавливает БД (pg_restore --clean) и хранилище.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
[ -f "$ROOT/.env" ] && set -a && . "$ROOT/.env" && set +a
SRC="${1:?укажите каталог бэкапа}"
TARGET="${2:-$DATABASE_URL}"
DATA_DIR="${DATA_DIR:-$ROOT/data}"
PG_RESTORE="${PG_BIN:+$PG_BIN/}pg_restore"
if ! command -v "$PG_RESTORE" >/dev/null 2>&1 && [ -x "$HOME/.local/pgsql16/usr/lib/postgresql/16/bin/pg_restore" ]; then
  PG_RESTORE="$HOME/.local/pgsql16/usr/lib/postgresql/16/bin/pg_restore"
  export LD_LIBRARY_PATH="$HOME/.local/pgsql16/usr/lib/x86_64-linux-gnu${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
fi
( cd "$SRC" && sha256sum -c SHA256SUMS )
"$PG_RESTORE" --clean --if-exists --no-owner --dbname "$TARGET" "$SRC/db.dump"
[ -f "$SRC/storage.tar.gz" ] && mkdir -p "$DATA_DIR" && tar -C "$DATA_DIR" -xzf "$SRC/storage.tar.gz"
[ -f "$SRC/ledger-replica.tar.gz" ] && tar -C "$DATA_DIR" -xzf "$SRC/ledger-replica.tar.gz"
echo "restore ok from $SRC"
