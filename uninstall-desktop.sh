#!/usr/bin/env bash
set -euo pipefail

PAUSE_ON_EXIT=0
for arg in "$@"; do
  [ "$arg" = "--pause" ] && PAUSE_ON_EXIT=1
done

if [ ! -t 1 ] && [ -z "${PIDEV_IN_TERM:-}" ] && { [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; }; then
  export PIDEV_IN_TERM=1
  if command -v gnome-terminal >/dev/null 2>&1; then
    exec gnome-terminal --wait -- bash "$0" --pause "$@"
  elif command -v x-terminal-emulator >/dev/null 2>&1; then
    exec x-terminal-emulator -e bash "$0" --pause "$@"
  fi
fi

if [ "$PAUSE_ON_EXIT" -eq 1 ]; then
  trap 'rc=$?; echo ""; read -rp "Enter를 누르면 창이 닫힙니다..." _ </dev/tty || true' EXIT
fi

REAL_HOME="$(cd "$HOME" && pwd -P)"

if command -v pkill >/dev/null 2>&1; then
  pkill -TERM -f "$REAL_HOME/.local/opt/pidev-desktop/pidev-desktop" >/dev/null 2>&1 || true
fi

rm -rf "$REAL_HOME/.local/opt/pidev-desktop"
rm -rf "$REAL_HOME/.local/share/pidev/extension"
rmdir "$REAL_HOME/.local/share/pidev" >/dev/null 2>&1 || true
rm -f "$REAL_HOME/.local/bin/pidev-desktop"
rm -f "$REAL_HOME/.local/share/applications/pidev.desktop"
rm -f "$REAL_HOME/.local/share/icons/hicolor/scalable/apps/pidev.svg"
rm -f "$REAL_HOME/.local/share/icons/hicolor/512x512/apps/pidev.png"
gtk-update-icon-cache -f -t "$REAL_HOME/.local/share/icons/hicolor" >/dev/null 2>&1 || true
update-desktop-database "$REAL_HOME/.local/share/applications" >/dev/null 2>&1 || true

echo "pidev 데스크톱 앱 및 내장 확장 아티팩트가 깔끔하게 제거되었습니다."
echo "  - $REAL_HOME/.local/opt/pidev-desktop (삭제됨)"
echo "  - $REAL_HOME/.local/share/pidev/extension (삭제됨)"
echo "  - $REAL_HOME/.local/bin/pidev-desktop (삭제됨)"
echo "  - $REAL_HOME/.local/share/applications/pidev.desktop (삭제됨)"
