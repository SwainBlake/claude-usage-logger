#!/usr/bin/env bash
# Installs the usage receiver. Idempotent — running it again is harmless and an
# existing token is preserved.
#
#   sudo ./install.sh          system service under /opt/claude-usage (preferred)
#   ./install.sh --user        no root, systemd --user in the current user's home
set -euo pipefail

MODE="system"
[[ "${1:-}" == "--user" ]] && MODE="user"
[[ $EUID -ne 0 && $MODE == "system" ]] && {
  echo "Not root: use 'sudo $0' or '$0 --user'." >&2
  exit 1
}

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ $MODE == "system" ]]; then
  APP_DIR=/opt/claude-usage
  DATA_DIR=/var/lib/claude-usage
  # The service should not run as root — sudo puts the real user in SUDO_USER.
  # When invoked as root directly, it has to be given explicitly.
  SVC_USER="${SVC_USER:-${SUDO_USER:-}}"
  [[ -z $SVC_USER ]] && {
    echo "Cannot determine a service user. Use: SVC_USER=<user> $0" >&2
    exit 1
  }
  UNIT=/etc/systemd/system/claude-usage-receiver.service
  SYSTEMCTL=(systemctl)
else
  APP_DIR="$HOME/.local/share/claude-usage"
  DATA_DIR="$APP_DIR/data"
  SVC_USER="$USER"
  UNIT="$HOME/.config/systemd/user/claude-usage-receiver.service"
  SYSTEMCTL=(systemctl --user)
  mkdir -p "$(dirname "$UNIT")"
fi

install -d -m 755 "$APP_DIR"
install -m 755 "$SRC/usage_receiver.py" "$APP_DIR/usage_receiver.py"
install -d -m 750 "$DATA_DIR"

TOKEN_FILE="$DATA_DIR/token"
if [[ -f $TOKEN_FILE ]]; then
  echo "Token already exists, keeping it."
else
  python3 -c "import secrets; print(secrets.token_urlsafe(32))" > "$TOKEN_FILE"
  echo "Generated a new token."
fi
chmod 600 "$TOKEN_FILE"

if [[ $MODE == "system" ]]; then
  id -u "$SVC_USER" >/dev/null 2>&1 || { echo "User $SVC_USER does not exist" >&2; exit 1; }
  chown -R "$SVC_USER":"$SVC_USER" "$DATA_DIR"
  sed -e "s/^User=.*/User=$SVC_USER/" -e "s/^Group=.*/Group=$SVC_USER/" \
    "$SRC/claude-usage-receiver.service" > "$UNIT"
else
  sed -e "/^User=/d" -e "/^Group=/d" \
      -e "s#^ExecStart=.*#ExecStart=/usr/bin/python3 $APP_DIR/usage_receiver.py serve#" \
      -e "s#^Environment=CLAUDE_USAGE_DIR=.*#Environment=CLAUDE_USAGE_DIR=$DATA_DIR#" \
      -e "s#^ReadWritePaths=.*#ReadWritePaths=$DATA_DIR#" \
      -e "/^ProtectHome=/d" -e "/^\[Install\]/,\$d" \
      "$SRC/claude-usage-receiver.service" > "$UNIT"
  printf '[Install]\nWantedBy=default.target\n' >> "$UNIT"
fi

"${SYSTEMCTL[@]}" daemon-reload
"${SYSTEMCTL[@]}" enable claude-usage-receiver.service
# restart, not "enable --now": --now leaves an already-running service alone, so
# re-installing would copy the new script and keep executing the old one.
"${SYSTEMCTL[@]}" restart claude-usage-receiver.service
sleep 1
"${SYSTEMCTL[@]}" --no-pager --lines=5 status claude-usage-receiver.service || true

PORT="$(grep -oP 'CLAUDE_USAGE_PORT=\K.*' "$UNIT" || echo 8787)"
echo
echo "Done."
echo "  Data file : $DATA_DIR/usage.jsonl"
echo "  Token     : $(cat "$TOKEN_FILE")"
echo "  Endpoint  : http://$(hostname -I | awk '{print $1}'):$PORT/ingest"
echo "  Report    : python3 $APP_DIR/usage_receiver.py report"
echo
echo "Enter token and endpoint in the Chrome extension options."
