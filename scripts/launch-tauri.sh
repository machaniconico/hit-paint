#!/usr/bin/env bash
set -euo pipefail

project_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ -n "${WSL_DISTRO_NAME:-}" || -d /mnt/wslg ]]; then
  if [[ -n "${HOME:-}" && -f "$HOME/.profile" ]]; then
    set +eu
    # shellcheck source=/dev/null
    source "$HOME/.profile"
    set -eu
  fi

  export XCURSOR_SIZE="${XCURSOR_SIZE:-16}"
  cursor_dir="$project_dir/.hit-paint/wslg-cursor-theme"
  if ! python3 "$project_dir/scripts/build-wslg-cursors.py" --ensure "$cursor_dir"; then
    echo "Could not generate WSLg cursor themes. Starting HIT Paint EX with available themes." >&2
  fi
  if [[ -d "$cursor_dir" ]]; then
    default_cursor_path="/usr/share/icons:/usr/share/pixmaps"
    if [[ -n "${HOME:-}" ]]; then
      default_cursor_path="${XDG_DATA_HOME:-$HOME/.local/share}/icons:$HOME/.icons:$default_cursor_path:$HOME/.cursors"
    fi
    default_cursor_path="$default_cursor_path:/usr/share/cursors/xorg-x11"
    export XCURSOR_PATH="$cursor_dir:${XCURSOR_PATH:-$default_cursor_path}"
  fi
fi

target_dir="${CARGO_TARGET_DIR:-$project_dir/src-tauri/target}"
for profile in release debug; do
  bin="$target_dir/$profile/hit-paint-desktop"
  if [[ -x "$bin" ]]; then
    exec "$bin" "$@"
  fi
done

echo "HIT Paint EX binary not found. Build it with npm run tauri:build." >&2
exit 1
