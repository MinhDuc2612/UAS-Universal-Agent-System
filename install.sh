#!/bin/sh
# Installs or updates the UAS app on a Mac:
#   curl -fsSL https://raw.githubusercontent.com/MinhDuc2612/UAS-Universal-Agent-System/main/install.sh | sh
# UAS_FILE=<file.dmg> installs a file that you have already.
set -eu
main() {
  [ "$(uname)" = Darwin ] || { echo "This is for a Mac. For Windows and Linux, see the README." >&2; exit 1; }
  # A terminal for Intel programs says x86_64 on an Apple chip too.
  if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" = 1 ]; then ARCH=arm64; else ARCH=x64; fi
  APPS=${UAS_APPS:-/Applications}
  if [ ! -w "$APPS" ]; then APPS=$HOME/Applications; mkdir -p "$APPS"; fi
  if pgrep -f "^$APPS/UAS.app/Contents/MacOS/" >/dev/null; then
    echo "UAS is open. Close it (Cmd+Q), then run this again." >&2
    exit 1
  fi
  WORK=$(mktemp -d)
  trap 'hdiutil detach -quiet "$WORK/disk" 2>/dev/null || true; rm -rf "$WORK" "$APPS/.UAS-new.app"' EXIT
  DMG=${UAS_FILE:-$WORK/UAS.dmg}
  if [ -z "${UAS_FILE:-}" ]; then
    echo "Downloading UAS for $ARCH..."
    curl -fL --progress-bar -o "$DMG" \
      "https://github.com/MinhDuc2612/UAS-Universal-Agent-System/releases/latest/download/UAS-mac-$ARCH.dmg"
  fi
  hdiutil attach -quiet -nobrowse -readonly -mountpoint "$WORK/disk" "$DMG"
  codesign --verify --deep --strict "$WORK/disk/UAS.app" # the file is whole
  ditto "$WORK/disk/UAS.app" "$APPS/.UAS-new.app"
  # The old app goes away only when the new one is complete.
  rm -rf "$APPS/UAS.app"
  mv "$APPS/.UAS-new.app" "$APPS/UAS.app"
  echo "UAS is in $APPS. To open it: open \"$APPS/UAS.app\""
}
main # at the end: half a download does nothing
