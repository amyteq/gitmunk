#!/usr/bin/env bash
# Install dev-clean as a daily systemd user timer, or remove it with --uninstall.
# The script is copied, not linked: the plugin cache path changes with every plugin version.
set -u
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
bin="$HOME/.local/bin/dev-clean"
layout="$HOME/.local/share/gitmunk/dev-clean/worktree-layout.json"
units="$HOME/.config/systemd/user"
dry=0 uninstall=0
for arg; do
  case $arg in
    --dry-run) dry=1 ;;
    --uninstall) uninstall=1 ;;
    -h | --help) echo "usage: install-timer.sh [--dry-run] [--uninstall]"; exit 0 ;;
    *) echo "install-timer.sh: unknown argument: $arg" >&2; exit 2 ;;
  esac
done

if [ -n "${DEV_SKILLS_CONFIG:-}" ]; then
  python3 "$here/dev_clean.py" --help >/dev/null || exit $?
fi

step() {
  echo "+ $*"
  [ "$dry" = 1 ] && return 0
  "$@" || { echo "install-timer.sh: step failed: $*" >&2; exit 1; }
}

if [ "$uninstall" = 1 ]; then
  step systemctl --user disable --now dev-clean.timer
  step rm -f "$bin" "$layout" "$units/dev-clean.service" "$units/dev-clean.timer"
  step systemctl --user daemon-reload
else
  step install -Dm644 "$here/../../../scripts/worktree-layout.json" "$layout"
  step install -Dm755 "$here/dev_clean.py" "$bin"
  step install -Dm644 -t "$units" "$here/dev-clean.service" "$here/dev-clean.timer"
  step systemctl --user daemon-reload
  step systemctl --user enable --now dev-clean.timer
fi
