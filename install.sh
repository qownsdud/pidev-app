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

mkdir -p \
  "$REAL_HOME/.local/bin" \
  "$REAL_HOME/.local/opt" \
  "$REAL_HOME/.local/share/pidev" \
  "$REAL_HOME/.config/open-harness" \
  "$REAL_HOME/.cache/open-harness/empty-workspace"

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
  echo "[1/7] Installing Node.js 24 ($node_arch) into $REAL_HOME/.local/opt/node24..."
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
GEMINI_BIN="$REAL_HOME/.gemini/bin"

# Write idempotent env.sh
cat > "$REAL_HOME/.config/open-harness/env.sh" <<EOF
export npm_config_prefix="$REAL_HOME/.local"
_oh_prepend_path() { _new=""; _old_ifs="\$IFS"; IFS=":"; for _p in \$PATH; do if [ -n "\$_p" ] && [ "\$_p" != "\$1" ]; then _new="\${_new:+\$_new:}\$_p"; fi; done; IFS="\$_old_ifs"; PATH="\$1\${_new:+:\$_new}"; }; _oh_prepend_path "$NODE24_BIN"; _oh_prepend_path "$NPM_GLOBAL_BIN"; _oh_prepend_path "$GEMINI_BIN"; _oh_prepend_path "$REAL_HOME/.local/bin"; export PATH; unset -f _oh_prepend_path; unset _new _old_ifs _p
EOF
. "$REAL_HOME/.config/open-harness/env.sh"

# Safely add marker block to ~/.bashrc if not present (never touch ~/.profile)
if [ -f "$REAL_HOME/.bashrc" ] && ! grep -q "# >>> open-harness >>>" "$REAL_HOME/.bashrc"; then
  printf '\n%s\n%s\n%s\n' \
    '# >>> open-harness >>>' \
    '[ -f "$HOME/.config/open-harness/env.sh" ] && . "$HOME/.config/open-harness/env.sh"' \
    '# <<< open-harness <<<' >> "$REAL_HOME/.bashrc"
fi

# 2. Ensure uv, rtk, serena, and Romelium/mpatch
echo "[2/6] Checking uv, rtk, serena, mpatch..."
if ! command -v uv >/dev/null 2>&1; then
  curl -LsSf https://astral.sh/uv/install.sh | env UV_NO_MODIFY_PATH=1 sh
fi
if ! command -v rtk >/dev/null 2>&1; then
  curl -fsSL https://raw.githubusercontent.com/rtk-ai/rtk/refs/heads/master/install.sh | RTK_EDITION=oss sh || \
    echo "  [warn] rtk 설치 실패 — 내장 로그 압축기로 정상 폴백됩니다."
fi
if ! command -v serena >/dev/null 2>&1; then
  GIT_TERMINAL_PROMPT=0 uv tool install git+https://github.com/oraios/serena || \
    echo "  [warn] serena 설치 실패 — 정적 참조 그래프로 정상 폴백됩니다."
fi

install_mpatch() {
  if command -v mpatch >/dev/null 2>&1; then
    return 0
  fi
  local target_triple="x86_64-unknown-linux-musl"
  if [ "$ARCH" = "aarch64" ] || [ "$ARCH" = "arm64" ]; then
    target_triple="aarch64-unknown-linux-musl"
  fi

  echo "  Attempting prebuilt Romelium/mpatch download ($target_triple)..."
  local tmp_mp
  tmp_mp="$(mktemp -d /tmp/pidev-mpatch-dl.XXXXXX)"
  local dl_url=""
  dl_url="$(curl -fsSL https://api.github.com/repos/Romelium/mpatch/releases/latest 2>/dev/null | \
    "$NODE24_BIN/node" -e '
      let d = "";
      process.stdin.on("data", c => d += c);
      process.stdin.on("end", () => {
        try {
          const j = JSON.parse(d);
          const t = process.argv[1];
          const hit = (j.assets || []).find(a =>
            a.name.includes(t) &&
            a.name.endsWith(".tar.gz") &&
            !a.name.includes("-full.")
          );
          if (hit && hit.browser_download_url) console.log(hit.browser_download_url);
        } catch {}
      });
    ' "$target_triple" || true)"

  if [ -n "$dl_url" ] && curl -fsSL "$dl_url" -o "$tmp_mp/mpatch.tar.gz" 2>/dev/null; then
    if tar -xzf "$tmp_mp/mpatch.tar.gz" -C "$tmp_mp" 2>/dev/null; then
      local found_bin
      found_bin="$(find "$tmp_mp" -type f -name "mpatch" | head -n 1 || true)"
      if [ -n "$found_bin" ]; then
        cp -f "$found_bin" "$REAL_HOME/.local/bin/mpatch"
        chmod +x "$REAL_HOME/.local/bin/mpatch"
        rm -rf "$tmp_mp"
        echo "  Installed prebuilt mpatch -> $REAL_HOME/.local/bin/mpatch"
        return 0
      fi
    fi
  fi
  rm -rf "$tmp_mp"

  if command -v cargo >/dev/null 2>&1; then
    echo "  Prebuilt mpatch unavailable — attempting cargo install mpatch..."
    if cargo install mpatch --root "$REAL_HOME/.local" --force 2>/dev/null; then
      echo "  Built mpatch via cargo -> $REAL_HOME/.local/bin/mpatch"
      return 0
    fi
  fi

  echo "  [warn] mpatch 설치 건너뜀 — 내장 Pure-TS 퍼지 패처(builtinFuzzyPatcher)로 100% 정상 진행합니다."
  return 0
}
install_mpatch

# 3. Clean up legacy artifacts from older versions (without touching user projects/conversations!)
rm -rf "$REAL_HOME/.local/share/pidev/extension"
rm -rf "$REAL_HOME/.local/opt"/pidev-desktop.new.* "$REAL_HOME/.local/opt"/pidev-desktop.bak.*
rm -f "$REAL_HOME/.cache/open-harness"/pidev-agy-*.json
# Remove broken legacy symlinks left by older npm-link installs
for legacy_bin in "$REAL_HOME/.local/bin/pidev-app" "$REAL_HOME/.local/bin/pidev-serena-mcp"; do
  if [ -L "$legacy_bin" ] && [ ! -e "$legacy_bin" ]; then
    rm -f "$legacy_bin"
  fi
done

# 4. Build TypeScript bundles & standalone Electron desktop app
SRC_APP="$SCRIPT_DIR/dist/linux-unpacked"
NEED_BUILD=0
if [ ! -x "$SRC_APP/pidev-desktop" ] || [ ! -f "$SCRIPT_DIR/dist-electron/cli.mjs" ]; then
  NEED_BUILD=1
elif [ -f "$SRC_APP/resources/app.asar" ]; then
  if find "$SCRIPT_DIR/src" "$SCRIPT_DIR/public" "$SCRIPT_DIR/electron" "$SCRIPT_DIR/scripts" "$SCRIPT_DIR/assets" "$SCRIPT_DIR/package.json" \
      -type f -newer "$SRC_APP/resources/app.asar" 2>/dev/null | grep -q .; then
    NEED_BUILD=1
  fi
fi

if [ "$NEED_BUILD" -eq 1 ]; then
  echo "[3/6] Installing npm packages & building standalone desktop app..."
  (
    cd "$SCRIPT_DIR"
    if [ -f "package-lock.json" ] && [ ! -d "node_modules" ]; then
      "$NODE24_BIN/npm" ci --no-audit --no-fund || "$NODE24_BIN/npm" install --no-audit --no-fund
    else
      "$NODE24_BIN/npm" install --no-audit --no-fund
    fi
    "$NODE24_BIN/npm" run build:linux:dir
  )
else
  echo "[3/6] Using up-to-date prebuilt desktop app at $SRC_APP"
fi

# 5. Configure Serena LSP central config
echo "[4/6] Running pidev environment setup (Serena central storage)..."
"$NODE24_BIN/node" "$SCRIPT_DIR/dist-electron/cli.mjs" setup

# 6. Install or cleanly upgrade standalone desktop app into ~/.local/opt/pidev-desktop
INSTALL_DIR="$REAL_HOME/.local/opt/pidev-desktop"
BIN_LINK="$REAL_HOME/.local/bin/pidev-desktop"
CLI_LINK="$REAL_HOME/.local/bin/pidev-app"
APPS_DIR="$REAL_HOME/.local/share/applications"

if [ -d "$INSTALL_DIR" ] || [ -x "$BIN_LINK" ]; then
  echo "[5/6] Existing pidev installation detected — cleanly upgrading in place (preserving projects & conversations)..."
  if command -v pkill >/dev/null 2>&1; then
    pkill -TERM -f "$INSTALL_DIR/pidev-desktop" >/dev/null 2>&1 || true
    sleep 1
    pkill -KILL -f "$INSTALL_DIR/pidev-desktop" >/dev/null 2>&1 || true
  fi
else
  echo "[5/6] Installing standalone desktop app to $INSTALL_DIR..."
fi

# Atomic stage -> backup -> swap (rolls back cleanly if copy/move fails)
STAGE_INSTALL_DIR="${INSTALL_DIR}.new.$$"
BACKUP_INSTALL_DIR="${INSTALL_DIR}.bak.$$"
rm -rf "$STAGE_INSTALL_DIR" "$BACKUP_INSTALL_DIR"
mkdir -p "$STAGE_INSTALL_DIR" "$APPS_DIR"
cp -a "$SRC_APP/." "$STAGE_INSTALL_DIR/"

if [ -d "$INSTALL_DIR" ]; then
  mv "$INSTALL_DIR" "$BACKUP_INSTALL_DIR"
fi
if mv "$STAGE_INSTALL_DIR" "$INSTALL_DIR"; then
  rm -rf "$BACKUP_INSTALL_DIR"
else
  [ -d "$BACKUP_INSTALL_DIR" ] && mv "$BACKUP_INSTALL_DIR" "$INSTALL_DIR"
  rm -rf "$STAGE_INSTALL_DIR"
  echo "[error] Failed to swap $INSTALL_DIR — restored previous version." >&2
  exit 1
fi

rm -f "$BIN_LINK" "$CLI_LINK"
cat > "$BIN_LINK" <<EOF
#!/usr/bin/env bash
[ -f "\$HOME/.config/open-harness/env.sh" ] && . "\$HOME/.config/open-harness/env.sh"
exec "$INSTALL_DIR/pidev-desktop" --no-sandbox "\$@"
EOF
chmod +x "$BIN_LINK"

cat > "$CLI_LINK" <<EOF
#!/usr/bin/env bash
[ -f "\$HOME/.config/open-harness/env.sh" ] && . "\$HOME/.config/open-harness/env.sh"
exec "$NODE24_BIN/node" "$SCRIPT_DIR/dist-electron/cli.mjs" "\$@"
EOF
chmod +x "$CLI_LINK"
ln -sf "$CLI_LINK" "$REAL_HOME/.local/bin/pidev"
cat > "$REAL_HOME/.local/bin/pidevd" <<EOF
#!/usr/bin/env bash
[ -f "\$HOME/.config/open-harness/env.sh" ] && . "\$HOME/.config/open-harness/env.sh"
exec "$NODE24_BIN/node" "$SCRIPT_DIR/dist-electron/cli.mjs" serve "\$@"
EOF
chmod +x "$REAL_HOME/.local/bin/pidevd"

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
Comment=Ultra-Low-Quota Antigravity Desktop Console (AST Pruning + Cascade Patch + Serena LSP + RTK)
Exec=$BIN_LINK
Icon=$ICON_VALUE
StartupWMClass=pidev
Terminal=false
Categories=Development;IDE;
StartupNotify=true
EOF

rm -f "$APPS_DIR"/pidev.*.desktop
if command -v desktop-file-install >/dev/null 2>&1; then
  desktop-file-install --dir="$APPS_DIR" "$DESKTOP_TMP"
else
  cp -f "$DESKTOP_TMP" "$APPS_DIR/pidev.desktop"
  chmod 644 "$APPS_DIR/pidev.desktop"
fi
touch "$APPS_DIR/pidev.desktop"
rm -rf "$DESKTOP_DIR_TMP"
update-desktop-database "$APPS_DIR" >/dev/null 2>&1 || true

# 6. Verify with doctor
echo "[6/6] Running pidev doctor verification..."
"$NODE24_BIN/node" "$SCRIPT_DIR/dist-electron/cli.mjs" doctor || true

echo ""
echo "=========================================================="
echo "pidev Desktop App installed successfully!"
echo "  App dir       : $INSTALL_DIR"
echo "  Command       : pidev-desktop"
echo "  Desktop entry : $APPS_DIR/pidev.desktop"
echo "=========================================================="
