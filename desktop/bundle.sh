#!/bin/sh
# Make the app that needs nothing else: no Node.js, no git, no terminal.
#
#   sh desktop/bundle.sh            on a Mac: the .app and the .dmg. On Windows, in Git Bash: the installer (.exe).
#
# The app gets UAS itself, its libraries and Node.js in the folder `uas`; on Windows also Git with its `bash`.
# It brings no key and no settings. The app has no paid signature: the system asks the user once if it may open.
set -eu
cd "$(dirname "$0")/.."

NODE=v22.24.0
GIT=2.56.1.2
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) OS=darwin ARCH=arm64 SHA=3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b ;;
  Darwin-x86_64) OS=darwin ARCH=x64 SHA=c31d8e8e0312aa534472f9bbc08745cc00df11ec32038a29a52c34a486478741 ;;
  MINGW64*-x86_64) OS=win32 ARCH=x64 SHA=4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366 ;;
  *) echo "Run this on a Mac or on 64-bit Windows." >&2 && exit 1 ;;
esac

# get <address> <sha256> <file>: download it once, and check it every time.
get() {
  [ -f "$3" ] || curl -fsSL -o "$3" "$1"
  echo "$2  $3" | if [ $OS = win32 ]; then sha256sum -c -; else shasum -a 256 -c -; fi
}
tauri() {
  (cd desktop && npx --yes @tauri-apps/cli@2.13.1 build --config tauri.bundle.json --bundles "$1")
}

OUT=desktop/target/uas
rm -rf "$OUT"
mkdir -p "$OUT/dashboard" "$OUT/node"

npm run compile
cp package.json package-lock.json LICENSE NOTICE "$OUT/"
cp dashboard/package.json "$OUT/dashboard/"
cp -R dist "$OUT/dist"
rm -rf "$OUT/dist/tests"
cp -R dashboard/dist "$OUT/dashboard/"

# Only what runs. The build tools are in the lock file as neighbours of the dashboard's libraries.
(cd "$OUT" && npm ci --omit=dev --workspaces=false --ignore-scripts --no-audit --no-fund)
(cd "$OUT/node_modules" && rm -rf vite esbuild rolldown lightningcss* @rolldown @esbuild @types .bin better-sqlite3/deps better-sqlite3/src)
find "$OUT/node_modules/better-sqlite3/prebuilds" -type f ! -name "$OS-$ARCH.node" -delete

WORK=$(mktemp -d) # not TMP: on Windows all programs read that name
if [ $OS = win32 ]; then
  ZIP=desktop/target/node-$NODE-win-$ARCH.zip
  get "https://nodejs.org/dist/$NODE/node-$NODE-win-$ARCH.zip" $SHA "$ZIP"
  "$SYSTEMROOT/System32/tar.exe" -xf "$ZIP" -C "$(cygpath -w "$WORK")" # Git Bash has no unzip
  (cd "$WORK/node-$NODE-win-$ARCH" && mkdir "$WORK/node" && mv node.exe LICENSE npm npm.cmd npx npx.cmd "$WORK/node/" && mkdir "$WORK/node/node_modules" && mv node_modules/npm "$WORK/node/node_modules/")
  cp -R "$WORK/node/." "$OUT/node/"

  # UAS checks commands by the rules of `bash`, so it needs one. The file unpacks itself.
  PORTABLE=desktop/target/PortableGit-$GIT-64-bit.7z.exe
  get "https://github.com/git-for-windows/git/releases/download/v${GIT%.*}.windows.${GIT##*.}/PortableGit-$GIT-64-bit.7z.exe" \
    61c3b2828a05e801c8b0f70abfd6df3d8af8c25dfd117d96aadb28f6f326f391 "$PORTABLE"
  "$PORTABLE" -y "-o$(cygpath -w "$PWD/$OUT/git")"
  # Files stay as they are, like on a Mac. Git for Windows would change the line ends.
  "$OUT/git/bin/git.exe" config -f "$OUT/git/etc/gitconfig" core.autocrlf false
  rm -rf "$OUT/git/mingw64/share/doc" "$OUT/git/usr/share/doc" "$WORK"

  tauri nsis
  mv desktop/target/release/bundle/nsis/UAS_*-setup.exe "desktop/target/UAS-windows-$ARCH.exe"
  ls -lh "desktop/target/UAS-windows-$ARCH.exe"
  exit
fi

mkdir -p "$OUT/node/bin" "$OUT/node/lib/node_modules"
TAR=desktop/target/node-$NODE-darwin-$ARCH.tar.gz
get "https://nodejs.org/dist/$NODE/node-$NODE-darwin-$ARCH.tar.gz" $SHA "$TAR"
tar -xzf "$TAR" -C "$WORK" --strip-components 1
cp "$WORK/bin/node" "$WORK/LICENSE" "$OUT/node/bin/"
cp -R "$WORK/lib/node_modules/npm" "$OUT/node/lib/node_modules/"
rm -rf "$WORK"
# npm and npx start many MCP servers. The originals are links, and a bundle does not keep links.
for name in npm npx; do
  printf '#!/bin/sh\nd=$(dirname "$0")\nexec "$d/node" "$d/../lib/node_modules/npm/bin/%s-cli.js" "$@"\n' "$name" >"$OUT/node/bin/$name"
  chmod +x "$OUT/node/bin/$name"
done

tauri app

# It must run without anything of this computer. Not here: Node.js would find the libraries of this folder.
DISK=$(mktemp -d)
NEW=$(mktemp -d)
cp -R desktop/target/release/bundle/macos/UAS.app "$DISK/"
codesign --verify --deep --strict "$DISK/UAS.app"
UAS="$DISK/UAS.app/Contents/Resources/uas"
(cd "$NEW" && env -i HOME="$NEW" PATH=/usr/bin:/bin "$UAS/node/bin/node" "$UAS/dist/src/control/cli/main.js" --version)
(cd "$NEW" && env -i HOME="$NEW" PATH=/usr/bin:/bin "$UAS/node/bin/npx" --version)

# The window that opens has the app and the Applications folder: drag one on the other. Not with Tauri's dmg
# tool: it controls the Finder, and that needs a permission and a person at the screen.
ln -s /Applications "$DISK/Applications"
DMG="desktop/target/UAS-mac-$ARCH.dmg"
hdiutil create -quiet -ov -volname UAS -srcfolder "$DISK" -format ULFO "$DMG"
rm -rf "$DISK" "$NEW"
ls -lh "$DMG"
