#!/usr/bin/env bash
# Idempotent backend VM directory and permission bootstrapper for Pick Your AI Leaderboard.
#
# Enforces the hosting-topology/v2 filesystem boundary:
#   /opt/leaderboard/                         0755 root:root               (immutable read-only release artifacts)
#   /opt/leaderboard/releases/                0755 root:root               (immutable release versions)
#   /etc/leaderboard/                         0750 root:leaderboard        (runtime config + Managed PG CA bundle)
#   /etc/leaderboard/tls/                     0700 root:root               (nginx Origin CA cert/key; unreadable by Node)
#   /etc/leaderboard/backup/                  0700 root:root               (offline backup encryption key; unreadable by Node)
#   /var/lib/leaderboard/                     0750 root:leaderboard        (root-owned parent prevents child symlink swap)
#   /var/lib/leaderboard/controls/            0700 leaderboard:leaderboard (node:sqlite dir; *.sqlite/*.db + journals/WAL/SHM mode 0600)
#   /var/lib/leaderboard/checkpoints/         0700 leaderboard:leaderboard (collector checkpoint payloads)
#   /var/lib/leaderboard/checkpoint-authority/ 0700 leaderboard:leaderboard (retirement tombstones; strictly disjoint from checkpoints)
#
# Security design:
#   - /var/lib/leaderboard is owned by root:leaderboard (0750) so the leaderboard service user
#     cannot rename/replace its controls/, checkpoints/, or checkpoint-authority/ children.
#   - Files inside leaderboard-owned /var/lib/leaderboard/controls/ are inspected and chmod/chown'd
#     atomically via O_NOFOLLOW directory-anchored file descriptors (plus st_nlink == 1 verification),
#     eliminating symlink/hardlink TOCTOU privilege-escalation races when re-run as root.
#
# Usage:
#   sudo bash infra/hosting/scripts/bootstrap-vm.sh          # create/harden layout
#   sudo bash infra/hosting/scripts/bootstrap-vm.sh --check  # verify modes, ownership, and invariants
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
ETC_BACKUP="${ETC_ROOT}/backup"
STATE_ROOT="${ROOT_PREFIX}/var/lib/leaderboard"
CONTROLS_DIR="${STATE_ROOT}/controls"
CHECKPOINTS_DIR="${STATE_ROOT}/checkpoints"
AUTHORITY_DIR="${STATE_ROOT}/checkpoint-authority"
BACKUPS_DIR="${STATE_ROOT}/backups"

die() {
  echo "ERROR: $*" >&2
  exit 1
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

ensure_service_account

# Use Python's O_NOFOLLOW + dir_fd + fchmod/fchown primitives so every directory and file
# check/hardening step is immune to symlink/hardlink TOCTOU races and verifies both mode
# and owner:group when SKIP_CHOWN=0.
python3 - \
  "$CHECK_ONLY" "$SKIP_CHOWN" "$SERVICE_USER" "$SERVICE_GROUP" \
  "$OPT_ROOT" "$OPT_RELEASES" "$ETC_ROOT" "$ETC_TLS" "$ETC_BACKUP" \
  "$STATE_ROOT" "$CONTROLS_DIR" "$CHECKPOINTS_DIR" "$AUTHORITY_DIR" "$BACKUPS_DIR" <<'PYEOF'
import errno
import fnmatch
import grp
import os
import pathlib
import pwd
import stat
import sys

(
    check_only_raw,
    skip_chown_raw,
    service_user,
    service_group,
    opt_root,
    opt_releases,
    etc_root,
    etc_tls,
    etc_backup,
    state_root,
    controls_dir,
    checkpoints_dir,
    authority_dir,
    backups_dir,
) = sys.argv[1:]

check_only = check_only_raw == "1"
skip_chown = skip_chown_raw == "1"


def die(msg: str) -> None:
    print(f"ERROR: {msg}", file=sys.stderr)
    raise SystemExit(1)


def resolve_ids(owner: str, group: str) -> tuple[int, int]:
    try:
        uid = pwd.getpwnam(owner).pw_uid
    except KeyError:
        die(f"Unknown system user: {owner}")
    try:
        gid = grp.getgrnam(group).gr_gid
    except KeyError:
        die(f"Unknown system group: {group}")
    return uid, gid


def check_owner(st: os.stat_result, owner: str, group: str, label: str) -> None:
    if skip_chown:
        return
    uid, gid = resolve_ids(owner, group)
    if st.st_uid != uid or st.st_gid != gid:
        try:
            actual_u = pwd.getpwuid(st.st_uid).pw_name
        except KeyError:
            actual_u = str(st.st_uid)
        try:
            actual_g = grp.getgrgid(st.st_gid).gr_name
        except KeyError:
            actual_g = str(st.st_gid)
        die(f"{label} has owner {actual_u}:{actual_g} (expected {owner}:{group})")


def ensure_dir(path_str: str, mode: int, owner: str, group: str) -> None:
    path = pathlib.Path(path_str)
    if path.is_symlink():
        die(f"Refusing symlink at managed path: {path_str}")

    if not check_only:
        # Ensure non-symlink parent directories exist before opening with O_NOFOLLOW
        parent = path.parent
        if not parent.exists():
            parent.mkdir(parents=True, mode=0o755, exist_ok=True)
        try:
            os.mkdir(path_str, mode)
        except FileExistsError:
            pass

    try:
        fd = os.open(path_str, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            die(f"Refusing symlink at managed path: {path_str}")
        if exc.errno == errno.ENOTDIR:
            die(f"Managed path exists and is not a directory: {path_str}")
        if exc.errno == errno.ENOENT:
            die(f"Missing required directory: {path_str}")
        die(f"Cannot open managed directory {path_str}: {exc}")

    try:
        st = os.fstat(fd)
        if not stat.S_ISDIR(st.st_mode):
            die(f"Managed path is not a directory: {path_str}")
        if check_only:
            actual_mode = stat.S_IMODE(st.st_mode)
            if actual_mode != mode:
                die(f"Directory {path_str} has mode {oct(actual_mode)[2:]} (expected {oct(mode)[2:]})")
            check_owner(st, owner, group, f"Directory {path_str}")
        else:
            os.fchmod(fd, mode)
            if not skip_chown:
                uid, gid = resolve_ids(owner, group)
                os.fchown(fd, uid, gid)
    finally:
        os.close(fd)


def verify_disjoint() -> None:
    real_checkpoints = pathlib.Path(checkpoints_dir).resolve(strict=True)
    real_authority = pathlib.Path(authority_dir).resolve(strict=True)
    real_opt = pathlib.Path(opt_root).resolve(strict=True)
    real_state = pathlib.Path(state_root).resolve(strict=True)

    if real_checkpoints == real_authority:
        die("checkpoint-authority must not equal checkpoints directory")
    if real_authority.is_relative_to(real_checkpoints):
        die("checkpoint-authority must be strictly outside checkpoints namespace")
    if real_checkpoints.is_relative_to(real_authority):
        die("checkpoints must not be nested inside checkpoint-authority")
    if real_opt == real_state:
        die("/opt/leaderboard must be separate from /var/lib/leaderboard")
    if real_state.is_relative_to(real_opt) or real_opt.is_relative_to(real_state):
        die("/opt/leaderboard and /var/lib/leaderboard must not be nested")


def open_regular_nofollow(dir_fd: int, name: str, full_label: str) -> int:
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=dir_fd)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            die(f"Refusing symlink at managed file: {full_label}")
        die(f"Cannot open managed file {full_label}: {exc}")
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        os.close(fd)
        die(f"Expected regular file at managed path: {full_label}")
    if st.st_nlink != 1:
        os.close(fd)
        die(f"Refusing hardlinked file (nlink={st.st_nlink}) at managed path: {full_label}")
    return fd


def harden_controls_sqlite_files() -> None:
    patterns = (
        "*.sqlite",
        "*.sqlite-journal",
        "*.sqlite-wal",
        "*.sqlite-shm",
        "*.db",
        "*.db-journal",
        "*.db-wal",
        "*.db-shm",
    )
    dir_fd = os.open(controls_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        entries = sorted(os.listdir(dir_fd))
        for name in entries:
            if not any(fnmatch.fnmatchcase(name, pat) for pat in patterns):
                continue
            full_label = os.path.join(controls_dir, name)
            fd = open_regular_nofollow(dir_fd, name, full_label)
            try:
                st = os.fstat(fd)
                if check_only:
                    actual_mode = stat.S_IMODE(st.st_mode)
                    if actual_mode != 0o600:
                        die(f"SQLite file {full_label} has mode {oct(actual_mode)[2:]} (expected 600)")
                    check_owner(st, service_user, service_group, f"SQLite file {full_label}")
                else:
                    os.fchmod(fd, 0o600)
                    if not skip_chown:
                        uid, gid = resolve_ids(service_user, service_group)
                        os.fchown(fd, uid, gid)
            finally:
                os.close(fd)
    finally:
        os.close(dir_fd)


def harden_optional_file(parent_dir: str, name: str, mode: int, owner: str, group: str) -> None:
    dir_fd = os.open(parent_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        full_label = os.path.join(parent_dir, name)
        try:
            lst = os.lstat(name, dir_fd=dir_fd)
        except FileNotFoundError:
            return
        if stat.S_ISLNK(lst.st_mode):
            die(f"Refusing symlink at secret/config path: {full_label}")
        fd = open_regular_nofollow(dir_fd, name, full_label)
        try:
            st = os.fstat(fd)
            if check_only:
                actual_mode = stat.S_IMODE(st.st_mode)
                if actual_mode != mode:
                    die(f"{full_label} has mode {oct(actual_mode)[2:]} (expected {oct(mode)[2:]})")
                check_owner(st, owner, group, full_label)
            else:
                os.fchmod(fd, mode)
                if not skip_chown:
                    uid, gid = resolve_ids(owner, group)
                    os.fchown(fd, uid, gid)
        finally:
            os.close(fd)
    finally:
        os.close(dir_fd)


# 1. Immutable executable artifact tree (read-only to service user)
ensure_dir(opt_root, 0o755, "root", "root")
ensure_dir(opt_releases, 0o755, "root", "root")

# 2. Root-managed runtime config, TLS credentials, and offline backup key
ensure_dir(etc_root, 0o750, "root", service_group)
ensure_dir(etc_tls, 0o700, "root", "root")
ensure_dir(etc_backup, 0o700, "root", "root")

# 3. Private mutable backend state: parent is root:leaderboard so service user cannot swap child dirs
ensure_dir(state_root, 0o750, "root", service_group)
ensure_dir(controls_dir, 0o700, service_user, service_group)
ensure_dir(checkpoints_dir, 0o700, service_user, service_group)
ensure_dir(authority_dir, 0o700, service_user, service_group)
ensure_dir(backups_dir, 0o700, "root", "root")

# 4. Invariant verification and file hardening
verify_disjoint()
harden_controls_sqlite_files()

harden_optional_file(etc_root, "runtime.env", 0o640, "root", service_group)
harden_optional_file(etc_root, "secrets.env", 0o600, "root", "root")
harden_optional_file(etc_root, "host-config.json", 0o640, "root", service_group)
harden_optional_file(etc_root, "ca-certificate.crt", 0o644, "root", service_group)
harden_optional_file(etc_root, "github-app.pem", 0o640, "root", service_group)
harden_optional_file(etc_root, "nginx-origin-secret.conf", 0o600, "root", "root")
harden_optional_file(etc_tls, "origin-cert.pem", 0o644, "root", "root")
harden_optional_file(etc_tls, "origin-key.pem", 0o600, "root", "root")
harden_optional_file(etc_backup, "backup-key.bin", 0o600, "root", "root")
harden_optional_file(etc_backup, "backup.env", 0o600, "root", "root")

if check_only:
    print("OK: backend VM directory layout, ownership, and permissions verified.")
else:
    print("OK: backend VM directory layout, ownership, and permissions configured.")
PYEOF
