#!/bin/sh
# Build dist/terminal-bench/uas-linux-x64.tgz: compiled UAS, production packages and Node 22,
# for linux/amd64 (the Terminal-Bench task images). Needs Docker.
set -eu
cd "$(dirname "$0")/../.."
out=dist/terminal-bench
build=$out/build
mkdir -p "$build/dashboard"
npx tsc --outDir "$build/dist"
cp package.json package-lock.json "$build/"
cp dashboard/package.json "$build/dashboard/"
docker run --rm --platform linux/amd64 -v "$PWD/$build:/b" -w /b node:22-bookworm sh -c '
  npm ci --omit=dev --workspaces=false --include-workspace-root --no-audit --no-fund >/dev/null &&
  mkdir -p bin && cp /usr/local/bin/node bin/node'
# The Copilot SDK and the app build tools are not needed for `uas run`.
COPYFILE_DISABLE=1 tar --no-xattrs -czf "$out/uas-linux-x64.tgz" -C "$build" \
  --exclude='node_modules/@microsoft' --exclude='node_modules/@rolldown' --exclude='node_modules/esbuild' \
  --exclude='node_modules/@esbuild' --exclude='node_modules/lightningcss*' --exclude='node_modules/vite' \
  dist node_modules bin package.json
ls -lh "$out/uas-linux-x64.tgz"
