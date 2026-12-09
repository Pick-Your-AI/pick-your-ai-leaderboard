#!/usr/bin/env bash
# Idempotent backend VM directory and permission bootstrapper for Pick Your AI Leaderboard.
#
# Enforces the hosting-topology/v2 filesystem boundary:
#   /opt/leaderboard/                         0755 root:root               (immutable read-only release artifacts)
#   /opt/leaderboard/releases/                0755 root:root               (immutable release versions)
#   /etc/leaderboard/                         0750 root:leaderboard        (runtime config + Managed PG CA bundle)
#   /etc/leaderboard/tls/                     0700 root:root               (nginx Origin CA cert/key; unreadable by Node)
#   /var/lib/leaderboard/                     0750 leaderboard:leaderboard (private persistent state parent)
#   /var/lib/leaderboard/controls/            0700 leaderboard:leaderboard (node:sqlite dir; *.sqlite/*.db mode 0600)
#   /var/lib/leaderboard/checkpoints/         0700 leaderboard:leaderboard (collector checkpoint payloads)
#   /var/lib/leaderboard/checkpoint-authority/ 0700 leaderboard:leaderboard (retirement tombstones; strictly disjoint from checkpoints)
#
# Usage:
#   sudo bash infra/hosting/scripts/bootstrap-vm.sh          # create/harden layout
#   sudo bash infra/hosting/scripts/bootstrap-vm.sh --check  # verify layout without modifying
#
# Testing overrides (for unprivileged automated tests only):
#   ROOT_PREFIX=/tmp/mock-root SKIP_CHOWN=1 bash infra/hosting/scripts/bootstrap-vm.sh

set -euo pipefail
umask 077

CHECK_ONLY=0
if [ "${1:-}" = "--check" ]; then
  CHECK_ONLY=1
elif [ -n "${1:-}" ]; then
  echo "Usage: $0 [--check]" >&2
  exit 2
fi

ROOT_PREFIX="${ROOT_PREFIX:-}"
ROOT_PREFIX="${ROOT_PREFIX%/}"
SKIP_CHOWN="${SKIP_CHOWN:-0}"
SERVICE_USER="${SERVICE_USER:-leaderboard}"
SERVICE_GROUP="${SERVICE_GROUP:-leaderboard}"

OPT_ROOT="${ROOT_PREFIX}/opt/leaderboard"
OPT_RELEASES="${OPT_ROOT}/releases"
ETC_ROOT="${ROOT_PREFIX}/etc/leaderboard"
ETC_TLS="${ETC_ROOT}/tls"
STATE_ROOT="${ROOT_PREFIX}/var/lib/leaderboard"
CONTROLS_DIR="${STATE_ROOT}/controls"
CHECKPOINTS_DIR="${STATE_ROOT}/checkpoints"
AUTHORITY_DIR="${STATE_ROOT}/checkpoint-authority"

die() {
  echo "ERROR: $*" >&2
  exit 1
}

reject_symlink() {
  local path="$1"
  if [ -L "$path" ]; then
    die "Refusing symlink at managed path: $path"
  fi
}

stat_mode() {
  local path="$1"
  stat -c '%a' "$path"
}

ensure_service_account() {
  if [ "$SKIP_CHOWN" = "1" ] || [ "$CHECK_ONLY" = "1" ]; then
    return 0
  fi
  if ! getent group "$SERVICE_GROUP" >/dev/null 2>&1; then
    groupadd --system "$SERVICE_GROUP"
  fi
  if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
    useradd \
      --system \
      --gid "$SERVICE_GROUP" \
      --home-dir /nonexistent \
      --no-create-home \
      --shell /usr/sbin/nologin \
      --comment "Pick Your AI Leaderboard runtime" \
      "$SERVICE_USER"
  fi
}

ensure_dir() {
  local path="$1"
  local mode="$2"
  local owner="$3"
  local group="$4"

  reject_symlink "$path"

  if [ "$CHECK_ONLY" = "1" ]; then
    [ -d "$path" ] || die "Missing required directory: $path"
    local actual_mode
    actual_mode="$(stat_mode "$path")"
    [ "$actual_mode" = "$mode" ] || die "Directory $path has mode $actual_mode (expected $mode)"
    return 0
  fi

  if [ ! -e "$path" ]; then
    mkdir -p "$path"
  elif [ ! -d "$path" ]; then
    die "Managed path exists and is not a directory: $path"
  fi

  reject_symlink "$path"
  chmod "$mode" "$path"
  if [ "$SKIP_CHOWN" != "1" ]; then
    chown "${owner}:${group}" "$path"
  fi
}

verify_disjoint_authority() {
  local real_checkpoints real_authority real_opt real_state
  real_checkpoints="$(realpath "$CHECKPOINTS_DIR")"
  real_authority="$(realpath "$AUTHORITY_DIR")"
  real_opt="$(realpath "$OPT_ROOT")"
  real_state="$(realpath "$STATE_ROOT")"

  if [ "$real_checkpoints" = "$real_authority" ]; then
    die "checkpoint-authority must not equal checkpoints directory"
  fi
  case "$real_authority" in
    "${real_checkpoints}/"*) die "checkpoint-authority must be strictly outside checkpoints namespace" ;;
  esac
  case "$real_checkpoints" in
    "${real_authority}/"*) die "checkpoints must not be nested inside checkpoint-authority" ;;
  esac
  if [ "$real_opt" = "$real_state" ]; then
    die "/opt/leaderboard must be separate from /var/lib/leaderboard"
  fi
  case "$real_state" in
    "${real_opt}/"*) die "/var/lib/leaderboard must not be nested inside /opt/leaderboard" ;;
  esac
  case "$real_opt" in
    "${real_state}/"*) die "/opt/leaderboard must not be nested inside /var/lib/leaderboard" ;;
  esac
}

harden_controls_sqlite_files() {
  local entry name actual_mode
  shopt -s nullglob
  for entry in "${CONTROLS_DIR}"/*.sqlite "${CONTROLS_DIR}"/*.db; do
    reject_symlink "$entry"
    [ -f "$entry" ] || die "Expected regular file for SQLite database: $entry"
    if [ "$CHECK_ONLY" = "1" ]; then
      actual_mode="$(stat_mode "$entry")"
      [ "$actual_mode" = "600" ] || die "SQLite database $entry has mode $actual_mode (expected 600)"
    else
      chmod 0600 "$entry"
      if [ "$SKIP_CHOWN" != "1" ]; then
        chown "${SERVICE_USER}:${SERVICE_GROUP}" "$entry"
      fi
    fi
  done
  shopt -u nullglob
}

harden_optional_etc_files() {
  local env_file="${ETC_ROOT}/runtime.env"
  local secret_file="${ETC_ROOT}/nginx-origin-secret.conf"
  local ca_file="${ETC_ROOT}/ca-certificate.crt"
  local key_file="${ETC_TLS}/origin-key.pem"
  local actual_mode

  for f in "$env_file" "$secret_file" "$ca_file" "$key_file"; do
    if [ -L "$f" ]; then
      die "Refusing symlink at secret/config path: $f"
    fi
  done

  if [ -f "$env_file" ]; then
    if [ "$CHECK_ONLY" = "1" ]; then
      actual_mode="$(stat_mode "$env_file")"
      [ "$actual_mode" = "640" ] || die "$env_file has mode $actual_mode (expected 640)"
    else
      chmod 0640 "$env_file"
      [ "$SKIP_CHOWN" = "1" ] || chown "root:${SERVICE_GROUP}" "$env_file"
    fi
  fi

  if [ -f "$secret_file" ]; then
    if [ "$CHECK_ONLY" = "1" ]; then
      actual_mode="$(stat_mode "$secret_file")"
      [ "$actual_mode" = "600" ] || die "$secret_file has mode $actual_mode (expected 600)"
    else
      chmod 0600 "$secret_file"
      [ "$SKIP_CHOWN" = "1" ] || chown "root:root" "$secret_file"
    fi
  fi

  if [ -f "$key_file" ]; then
    if [ "$CHECK_ONLY" = "1" ]; then
      actual_mode="$(stat_mode "$key_file")"
      [ "$actual_mode" = "600" ] || die "$key_file has mode $actual_mode (expected 600)"
    else
      chmod 0600 "$key_file"
      [ "$SKIP_CHOWN" = "1" ] || chown "root:root" "$key_file"
    fi
  fi
}

ensure_service_account

# Immutable executable artifact tree (read-only to service user)
ensure_dir "$OPT_ROOT" "755" "root" "root"
ensure_dir "$OPT_RELEASES" "755" "root" "root"

# Root-managed runtime config and TLS credentials
ensure_dir "$ETC_ROOT" "750" "root" "$SERVICE_GROUP"
ensure_dir "$ETC_TLS" "700" "root" "root"

# Private mutable backend state (strictly separate from /opt/leaderboard)
ensure_dir "$STATE_ROOT" "750" "$SERVICE_USER" "$SERVICE_GROUP"
ensure_dir "$CONTROLS_DIR" "700" "$SERVICE_USER" "$SERVICE_GROUP"
ensure_dir "$CHECKPOINTS_DIR" "700" "$SERVICE_USER" "$SERVICE_GROUP"
ensure_dir "$AUTHORITY_DIR" "700" "$SERVICE_USER" "$SERVICE_GROUP"

verify_disjoint_authority
harden_controls_sqlite_files
harden_optional_etc_files

if [ "$CHECK_ONLY" = "1" ]; then
  echo "OK: backend VM directory layout and permissions verified."
else
  echo "OK: backend VM directory layout and permissions configured."
fi
