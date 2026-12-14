#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
OUT_DIR="$SCRIPT_DIR/release"
WITH_BINARY=0
for arg in "$@"; do
  [ "$arg" = "--with-binary" ] && WITH_BINARY=1
done

mkdir -p "$OUT_DIR"

TMP_STAGE="$(mktemp -d /tmp/pidev-release-stage.XXXXXX)"
trap 'rm -rf "$TMP_STAGE"' EXIT

echo "[1/3] Staging pidev-app files..."
mkdir -p "$TMP_STAGE/pidev-app"
for item in assets electron public src package.json package-lock.json install.sh install.ps1 Install-pidev.bat uninstall-desktop.sh .gitignore; do
  if [ -e "$SCRIPT_DIR/$item" ]; then
    cp -a "$SCRIPT_DIR/$item" "$TMP_STAGE/pidev-app/"
  fi
done

if [ "$WITH_BINARY" -eq 1 ]; then
  if [ ! -x "$SCRIPT_DIR/dist/linux-unpacked/pidev-desktop" ]; then
    echo "Building linux-unpacked for --with-binary..."
    (cd "$SCRIPT_DIR" && npm run build:linux)
  fi
  mkdir -p "$TMP_STAGE/pidev-app/dist"
  cp -a "$SCRIPT_DIR/dist/linux-unpacked" "$TMP_STAGE/pidev-app/dist/"
fi

# --- Build Linux self-extracting installer (pidev-install-linux.sh) ---
echo "[2/3] Generating $OUT_DIR/pidev-install-linux.sh..."
LINUX_OUT="$OUT_DIR/pidev-install-linux.sh"
TAR_PAYLOAD="$TMP_STAGE/pidev-app.tar.gz"
tar -czf "$TAR_PAYLOAD" -C "$TMP_STAGE" pidev-app

cat > "$LINUX_OUT" <<'HEADER'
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
  trap 'rc=$?; echo ""; if [ "$rc" -eq 0 ]; then echo "pidev 설치가 완료되었습니다."; else echo "설치 중 오류가 발생했습니다 (exit $rc)."; fi; read -rp "Enter를 누르면 창이 닫힙니다..." _ </dev/tty || true' EXIT
fi

REAL_HOME="$(cd "$HOME" && pwd -P)"
TARGET_PARENT="$REAL_HOME/.local/src"
TARGET_DIR="$TARGET_PARENT/pidev-app"

echo "[pidev-installer] Extracting embedded pidev-app into $TARGET_DIR..."
mkdir -p "$TARGET_PARENT"
rm -rf "$TARGET_DIR"

ARCHIVE_LINE="$(awk '/^__PIDEV_ARCHIVE_BELOW__$/ {print NR + 1; exit 0;}' "$0")"
tail -n +"$ARCHIVE_LINE" "$0" | tar -xz -C "$TARGET_PARENT"

chmod +x "$TARGET_DIR/install.sh" "$TARGET_DIR/uninstall-desktop.sh"
echo "[pidev-installer] Starting installation/update..."
if [ "$PAUSE_ON_EXIT" -eq 1 ]; then
  exec "$TARGET_DIR/install.sh" --pause
else
  exec "$TARGET_DIR/install.sh"
fi
exit 0
__PIDEV_ARCHIVE_BELOW__
HEADER

cat "$TAR_PAYLOAD" >> "$LINUX_OUT"
chmod +x "$LINUX_OUT"

# --- Build Windows self-extracting installer (pidev-install-windows.ps1) ---
echo "[3/3] Generating $OUT_DIR/pidev-install-windows.ps1..."
WIN_OUT="$OUT_DIR/pidev-install-windows.ps1"
python3 - "$TMP_STAGE/pidev-app" "$WIN_OUT" <<'PY'
import base64, io, os, sys, zipfile

src_dir = sys.argv[1]
out_path = sys.argv[2]

buf = io.BytesIO()
with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    for root, dirs, files in os.walk(src_dir):
        # Skip linux-unpacked binary for Windows zip
        dirs[:] = [d for d in dirs if d != "dist"]
        for fn in files:
            full = os.path.join(root, fn)
            rel = os.path.relpath(full, src_dir).replace("\\", "/")
            zf.write(full, rel)

b64 = base64.b64encode(buf.getvalue()).decode("ascii")
# Wrap at 100 chars for readable ps1
wrapped = "\n".join(b64[i:i+100] for i in range(0, len(b64), 100))

ps1 = f"""#Requires -Version 5.1
$ErrorActionPreference = "Stop"

$TargetDir = Join-Path $env:LOCALAPPDATA "pidev\\src\\pidev-app"
Write-Host "[pidev-installer] Extracting embedded pidev-app into $TargetDir..."
if (Test-Path $TargetDir) {{ Remove-Item -Recurse -Force $TargetDir }}
New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null

$ZipB64 = @"
{wrapped}
"@

$ZipPath = Join-Path $env:TEMP "pidev-app-payload.zip"
[IO.File]::WriteAllBytes($ZipPath, [Convert]::FromBase64String(($ZipB64 -replace '\\s','')))
Expand-Archive -Path $ZipPath -DestinationPath $TargetDir -Force
Remove-Item -Force $ZipPath

Write-Host "[pidev-installer] Starting Windows installation..."
& (Join-Path $TargetDir "install.ps1")
"""

with open(out_path, "w", encoding="utf-8", newline="\r\n") as f:
    f.write(ps1)
PY

echo ""
echo "Standalone zero-GitHub installers generated:"
ls -lh "$LINUX_OUT" "$WIN_OUT"
