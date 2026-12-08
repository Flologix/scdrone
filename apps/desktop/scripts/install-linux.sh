#!/usr/bin/env bash
# Install the built AppImage for this user, so scdrone appears in the app launcher.
#
#   ./apps/desktop/scripts/install-linux.sh            # after npm run dist -w @scdrone/desktop
#   ./apps/desktop/scripts/install-linux.sh --remove   # undo it (keeps your data)
#
# Puts the AppImage in ~/Applications, the icon in the hicolor theme and a .desktop entry in
# ~/.local/share/applications. Nothing system-wide, no root. Your data stays in
# ~/.config/scdrone either way.
set -euo pipefail
cd "$(dirname "$0")/.."

APPS="$HOME/Applications"
DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
ICON_DIR="$DATA/icons/hicolor/512x512/apps"
ENTRY="$DATA/applications/scdrone.desktop"

if [ "${1:-}" = "--remove" ]; then
  rm -f "$APPS/scdrone.AppImage" "$ICON_DIR/scdrone.png" "$ENTRY"
  command -v update-desktop-database >/dev/null && update-desktop-database "$DATA/applications" || true
  echo "removed (data in ~/.config/scdrone kept)"
  exit 0
fi

image=$(ls -t build/dist/scdrone-*.AppImage 2>/dev/null | head -1 || true)
if [ -z "$image" ]; then echo "no AppImage — run: npm run dist -w @scdrone/desktop" >&2; exit 1; fi

mkdir -p "$APPS" "$ICON_DIR" "$(dirname "$ENTRY")"
install -m 755 "$image" "$APPS/scdrone.AppImage"
if command -v magick >/dev/null; then magick assets/icon.png -resize 512x512 "$ICON_DIR/scdrone.png"; else install -m 644 assets/icon.png "$ICON_DIR/scdrone.png"; fi

# --no-sandbox as in the AppImage's own entry (electron-builder's default): Chromium's
# setuid sandbox helper cannot be setuid inside an AppImage. The window only ever loads
# this app, served from 127.0.0.1.
cat > "$ENTRY" <<EOF
[Desktop Entry]
Type=Application
Name=scdrone
Comment=Fleet command for drones
Exec=$APPS/scdrone.AppImage --no-sandbox %U
Icon=scdrone
Terminal=false
Categories=Utility;
StartupWMClass=scdrone
EOF

command -v update-desktop-database >/dev/null && update-desktop-database "$DATA/applications" || true
echo "installed $(basename "$image") → $APPS/scdrone.AppImage"
echo "launch it from your app launcher (search \"scdrone\"), or run: $APPS/scdrone.AppImage"
