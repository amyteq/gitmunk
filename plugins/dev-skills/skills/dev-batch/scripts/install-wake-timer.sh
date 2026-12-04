#!/usr/bin/env bash
# Install only on the owner's explicit opt-in. Re-run enable after a plugin cache update.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
helper="$HOME/.local/share/gitmunk/dev-batch-wake"
case "${1:-}" in
  enable)
    node_bin=$(node -p 'process.execPath')
    command -v flock >/dev/null
    (cd "$here" && "$node_bin" --input-type=module -e "await import('ws'); await import('./wake.mjs')")
    install -d "$units" "$helper"
    ln -sfn "$node_bin" "$helper/node"
    ln -sfn "$here/batch.mjs" "$helper/batch.mjs"
    install -m644 -t "$units" "$here/dev-batch-wake.service" "$here/dev-batch-wake.timer"
    systemctl --user daemon-reload
    systemctl --user enable --now dev-batch-wake.timer
    ;;
  disable) systemctl --user disable --now dev-batch-wake.timer ;;
  *) echo 'usage: install-wake-timer.sh enable|disable' >&2; exit 2 ;;
esac
