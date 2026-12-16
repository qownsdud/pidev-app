#!/usr/bin/env bash
set -euo pipefail

PAUSE_ON_EXIT=0
for arg in "$@"; do
  [ "$arg" = "--pause" ] && PAUSE_ON_EXIT=1
done

# If launched from file manager ("Run as a Program") without a TTY, open a visible terminal
if [ ! -t 1 ] && [ -z "${PIDEV_IN_TERM:-}" ] && { [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; }; then
  export PIDEV_IN_TERM=1
  if command -v gnome-terminal >/dev/null 2>&1; then
    exec gnome-terminal --wait -- bash "$0" --pause "$@"
  elif command -v x-terminal-emulator >/dev/null 2>&1; then
    exec x-terminal-emulator -e bash "$0" --pause "$@"
  fi
fi

if [ "$PAUSE_ON_EXIT" -eq 1 ]; then
  trap 'rc=$?; echo ""; if [ "$rc" -eq 0 ]; then echo "설치가 완료되었습니다."; else echo "설치 중 오류가 발생했습니다 (exit $rc)."; fi; read -rp "Enter를 누르면 창이 닫힙니다..." _ </dev/tty || true' EXIT
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REAL_HOME="$(cd "$HOME" && pwd -P)"
ARCH="$(uname -m)"

mkdir -p "$REAL_HOME/.local/bin" "$REAL_HOME/.local/opt" "$REAL_HOME/.config/open-harness" "$REAL_HOME/.cache/open-harness/empty-workspace"

# Load existing env if present
[ -f "$REAL_HOME/.config/open-harness/env.sh" ] && . "$REAL_HOME/.config/open-harness/env.sh"

# 1. Ensure Node.js >= 24.15.0 (user-space, zero-sudo)
ensure_node24() {
  if command -v node >/dev/null 2>&1; then
    local ver major minor
    ver="$(node -v | sed 's/^v//')"
    major="${ver%%.*}"
    minor="$(echo "$ver" | cut -d. -f2)"
    if [ "$major" -gt 24 ] || { [ "$major" -eq 24 ] && [ "$minor" -ge 15 ]; }; then
      NODE24_BIN="$(cd "$(dirname "$(command -v node)")" && pwd -P)"
      return 0
    fi
  fi

  local node_arch="linux-x64"
  [ "$ARCH" = "aarch64" ] && node_arch="linux-arm64"
  echo "[1/6] Installing Node.js 24 ($node_arch) into $REAL_HOME/.local/opt/node24..."
  local tar_name
  tar_name="$(curl -fsSL https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt | awk -v a="$node_arch" '$2 ~ ("node-v24\\.[0-9]+\\.[0-9]+-" a "\\.tar\\.xz$") {print $2; exit}')"
  local tmp_tar="/tmp/$tar_name"
  curl -fsSL "https://nodejs.org/dist/latest-v24.x/$tar_name" -o "$tmp_tar"
  rm -rf "$REAL_HOME/.local/opt/node24"
  mkdir -p "$REAL_HOME/.local/opt/node24"
  tar -xJf "$tmp_tar" -C "$REAL_HOME/.local/opt/node24" --strip-components=1
  rm -f "$tmp_tar"
  NODE24_BIN="$REAL_HOME/.local/opt/node24/bin"
}

echo "[1/6] Checking Node.js >= 24.15.0..."
ensure_node24
export npm_config_prefix="$REAL_HOME/.local"
NPM_GLOBAL_BIN="$REAL_HOME/.local/bin"

# Write idempotent env.sh
cat > "$REAL_HOME/.config/open-harness/env.sh" <<EOF
export npm_config_prefix="$REAL_HOME/.local"
_oh_prepend_path() { _new=""; _old_ifs="\$IFS"; IFS=":"; for _p in \$PATH; do if [ -n "\$_p" ] && [ "\$_p" != "\$1" ]; then _new="\${_new:+\$_new:}\$_p"; fi; done; IFS="\$_old_ifs"; PATH="\$1\${_new:+:\$_new}"; }; _oh_prepend_path "$NODE24_BIN"; _oh_prepend_path "$NPM_GLOBAL_BIN"; _oh_prepend_path "$REAL_HOME/.local/bin"; export PATH; unset -f _oh_prepend_path; unset _new _old_ifs _p
EOF
. "$REAL_HOME/.config/open-harness/env.sh"

# Safely add marker block to ~/.bashrc if not present (never touch ~/.profile)
if [ -f "$REAL_HOME/.bashrc" ] && ! grep -q "# >>> open-harness >>>" "$REAL_HOME/.bashrc"; then
  printf '\n%s\n%s\n%s\n' \
    '# >>> open-harness >>>' \
    '[ -f "$HOME/.config/open-harness/env.sh" ] && . "$HOME/.config/open-harness/env.sh"' \
    '# <<< open-harness <<<' >> "$REAL_HOME/.bashrc"
fi

# 2. Ensure uv, pi, context-mode, rtk, serena
echo "[2/6] Checking uv, pi, context-mode, rtk, serena..."
if ! command -v uv >/dev/null 2>&1; then
  curl -LsSf https://astral.sh/uv/install.sh | env UV_NO_MODIFY_PATH=1 sh
fi
if ! command -v pi >/dev/null 2>&1; then
  "$NODE24_BIN/npm" install -g --no-audit --no-fund @earendil-works/pi-coding-agent
fi
if ! command -v context-mode >/dev/null 2>&1; then
  "$NODE24_BIN/npm" install -g --no-audit --no-fund context-mode
fi
if ! command -v rtk >/dev/null 2>&1; then
  curl -fsSL https://raw.githubusercontent.com/rtk-ai/rtk/refs/heads/master/install.sh | RTK_EDITION=oss sh
fi
if ! command -v serena >/dev/null 2>&1; then
  GIT_TERMINAL_PROMPT=0 uv tool install git+https://github.com/oraios/serena
fi

# 3. Configure Pi + Serena + RTK + context-mode with dynamic absolute paths
echo "[3/6] Running pidev setup (MCP, Serena central storage, RTK hook, AGENTS.md)..."
"$NODE24_BIN/node" "$SCRIPT_DIR/src/cli.mjs" setup --central-serena

# 4. Build standalone Electron desktop app if missing or outdated compared to sources
SRC_APP="$SCRIPT_DIR/dist/linux-unpacked"
NEED_BUILD=0
if [ ! -x "$SRC_APP/pidev-desktop" ]; then
  NEED_BUILD=1
elif [ -f "$SRC_APP/resources/app.asar" ]; then
  if find "$SCRIPT_DIR/src" "$SCRIPT_DIR/public" "$SCRIPT_DIR/electron" "$SCRIPT_DIR/assets" "$SCRIPT_DIR/package.json" \
      -type f -newer "$SRC_APP/resources/app.asar" 2>/dev/null | grep -q .; then
    NEED_BUILD=1
  fi
fi

if [ "$NEED_BUILD" -eq 1 ]; then
  echo "[4/6] Building standalone desktop app..."
  (cd "$SCRIPT_DIR" && "$NODE24_BIN/npm" install --no-audit --no-fund && "$NODE24_BIN/npm" run build:linux)
else
  echo "[4/6] Using up-to-date prebuilt desktop app at $SRC_APP"
fi

# 5. Install or cleanly upgrade standalone desktop app into ~/.local/opt/pidev-desktop
INSTALL_DIR="$REAL_HOME/.local/opt/pidev-desktop"
BIN_LINK="$REAL_HOME/.local/bin/pidev-desktop"
APPS_DIR="$REAL_HOME/.local/share/applications"

if [ -d "$INSTALL_DIR" ] || [ -x "$BIN_LINK" ]; then
  echo "[5/6] Existing pidev installation detected — upgrading in place (preserving login, projects, chats, and attachments)..."
  # Gracefully stop any running pidev-desktop instance before replacing binaries
  if command -v pkill >/dev/null 2>&1; then
    pkill -TERM -f "$INSTALL_DIR/pidev-desktop" >/dev/null 2>&1 || true
    sleep 1
    pkill -KILL -f "$INSTALL_DIR/pidev-desktop" >/dev/null 2>&1 || true
  fi
else
  echo "[5/6] Installing standalone desktop app to $INSTALL_DIR..."
fi

STAGE_INSTALL_DIR="${INSTALL_DIR}.new.$$"
rm -rf "$STAGE_INSTALL_DIR"
mkdir -p "$STAGE_INSTALL_DIR" "$APPS_DIR"
cp -a "$SRC_APP/." "$STAGE_INSTALL_DIR/"
rm -rf "$INSTALL_DIR"
mv "$STAGE_INSTALL_DIR" "$INSTALL_DIR"

cat > "$BIN_LINK" <<EOF
#!/usr/bin/env bash
[ -f "\$HOME/.config/open-harness/env.sh" ] && . "\$HOME/.config/open-harness/env.sh"
exec "$INSTALL_DIR/pidev-desktop" --no-sandbox "\$@"
EOF
chmod +x "$BIN_LINK"

DESKTOP_DIR_TMP="$(mktemp -d /tmp/pidev-desktop.XXXXXX)"
DESKTOP_TMP="$DESKTOP_DIR_TMP/pidev.desktop"
ICON_VALUE="utilities-terminal"
if [ -f "$SCRIPT_DIR/assets/icon.svg" ]; then
  ICON_DIR="$REAL_HOME/.local/share/icons/hicolor/scalable/apps"
  mkdir -p "$ICON_DIR"
  cp -a "$SCRIPT_DIR/assets/icon.svg" "$ICON_DIR/pidev.svg"
  ICON_VALUE="pidev"
fi
if [ -f "$SCRIPT_DIR/assets/icon.png" ]; then
  ICON_PNG_DIR="$REAL_HOME/.local/share/icons/hicolor/512x512/apps"
  mkdir -p "$ICON_PNG_DIR"
  cp -a "$SCRIPT_DIR/assets/icon.png" "$ICON_PNG_DIR/pidev.png"
  # Copy with content-hash filename inside INSTALL_DIR so GNOME/Ubuntu Dock busts its icon cache immediately
  ICON_HASH="$(sha256sum "$SCRIPT_DIR/assets/icon.png" | cut -c1-8)"
  rm -f "$INSTALL_DIR"/pidev-icon*.png
  cp -a "$SCRIPT_DIR/assets/icon.png" "$INSTALL_DIR/pidev-icon-${ICON_HASH}.png"
  ICON_VALUE="$INSTALL_DIR/pidev-icon-${ICON_HASH}.png"
fi
gtk-update-icon-cache -f -t "$REAL_HOME/.local/share/icons/hicolor" >/dev/null 2>&1 || true
cat > "$DESKTOP_TMP" <<EOF
[Desktop Entry]
Type=Application
Name=pidev
Comment=Open Harness Desktop Console (Pi + Serena + RTK + context-mode)
Exec=$BIN_LINK
Icon=$ICON_VALUE
StartupWMClass=pidev
Terminal=false
Categories=Development;IDE;
StartupNotify=true
EOF
rm -f "$APPS_DIR"/pidev.*.desktop
desktop-file-install --dir="$APPS_DIR" "$DESKTOP_TMP"
touch "$APPS_DIR/pidev.desktop"
rm -rf "$DESKTOP_DIR_TMP"
update-desktop-database "$APPS_DIR" >/dev/null 2>&1 || true

# 6. Verify with doctor
echo "[6/6] Running pidev doctor verification..."
"$NODE24_BIN/node" "$SCRIPT_DIR/src/cli.mjs" doctor --handshake || true

echo ""
echo "=========================================="
echo "pidev Desktop App installed successfully!"
echo "  App dir : $INSTALL_DIR"
echo "  Command : pidev-desktop"
echo "  Desktop : $APPS_DIR/pidev.desktop"
echo "=========================================="
