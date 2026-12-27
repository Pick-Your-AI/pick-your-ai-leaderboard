#!/usr/bin/env bash
# Writes the deploy key, pinned host keys, and isolated SSH config for the
# `pyai-leaderboard` SSH alias. Never prints key material.
# Inputs (env): SSH_KEY, KNOWN_HOSTS, HOST, PORT, USER_NAME.
set -euo pipefail
: "${SSH_KEY:?}" "${KNOWN_HOSTS:?}" "${HOST:?}" "${USER_NAME:?}"
PORT="${PORT:-22}"

# Strictly validate config values to prevent OpenSSH directive injection.
[[ "$HOST" =~ ^[A-Za-z0-9._:-]+$ ]] || { echo "setup-ssh: invalid HOST" >&2; exit 1; }
[[ "$PORT" =~ ^[1-9][0-9]*$ ]] && [ "$PORT" -le 65535 ] || { echo "setup-ssh: invalid PORT" >&2; exit 1; }
[[ "$USER_NAME" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "setup-ssh: invalid USER_NAME" >&2; exit 1; }

umask 077
mkdir -p ~/.ssh
chmod 700 ~/.ssh

printf '%s\n' "$SSH_KEY" | tr -d '\r' >~/.ssh/pyai_leaderboard_key
printf '%s\n' "$KNOWN_HOSTS" | tr -d '\r' >~/.ssh/pyai_leaderboard_known_hosts
cat >~/.ssh/pyai_leaderboard_config <<EOF
Host pyai-leaderboard
  HostName $HOST
  Port $PORT
  User $USER_NAME
  IdentityFile ~/.ssh/pyai_leaderboard_key
  IdentitiesOnly yes
  UserKnownHostsFile ~/.ssh/pyai_leaderboard_known_hosts
  StrictHostKeyChecking yes
  BatchMode yes
  LogLevel ERROR
  ConnectTimeout 20
  ConnectionAttempts 3
  ServerAliveInterval 15
  ServerAliveCountMax 4
  ControlMaster auto
  ControlPath ~/.ssh/pyai-leaderboard-%C
  ControlPersist 600
EOF
chmod 600 ~/.ssh/pyai_leaderboard_key ~/.ssh/pyai_leaderboard_known_hosts ~/.ssh/pyai_leaderboard_config

include_line="Include ~/.ssh/pyai_leaderboard_config"
touch ~/.ssh/config
chmod 600 ~/.ssh/config
if ! grep -Fxq "$include_line" ~/.ssh/config; then
  tmp_cfg="$(mktemp ~/.ssh/config.XXXXXX)"
  {
    printf '%s\n' "$include_line"
    cat ~/.ssh/config
  } >"$tmp_cfg"
  chmod 600 "$tmp_cfg"
  mv "$tmp_cfg" ~/.ssh/config
fi

# Fail early (without echoing anything sensitive) if the key or host pin is wrong.
# Cap outer attempts to 1 (ConnectionAttempts 3 handles transient TCP handshake drops)
# to avoid worsening edge/host rate-limits when a runner is blocked.
for attempt in 1; do
  # Capture stderr to classify the failure; stdout goes straight to the log.
  if { err="$(ssh pyai-leaderboard 'echo "ssh ok: $(whoami)@$(hostname -s)"' 2>&1 >&3)"; } 3>&1; then
    break
  fi
  printf '%s\n' "$err" >&2
  exit 255
done
