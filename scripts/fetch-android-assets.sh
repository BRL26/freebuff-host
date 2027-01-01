#!/usr/bin/env bash
# Fetches and verifies everything that is bundled into the APK:
#   - Debian "trixie" arm64 root filesystem (Termux proot-distro build)
#   - Node.js v20.18.1 linux-arm64 (runs inside the container)
#   - Termux proot + loader + libraries (bionic, run on the Android side)
#   - the Freebuff Host server and panel (this repository)
# Results go to android/app/src/main/assets/ and are gitignored.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CACHE="${FBH_ASSET_CACHE:-$ROOT/.cache/android-assets}"
OUT="$ROOT/android/app/src/main/assets"

ROOTFS_VERSION="debian-trixie-aarch64-pd-4.29.0"
ROOTFS_ASSET="debian-trixie-aarch64-pd-v4.29.0.tar.xz"
ROOTFS_URL="https://github.com/termux/proot-distro/releases/download/v4.29.0/${ROOTFS_ASSET}"
ROOTFS_SHA="3834a11cbc6496935760bdc20cca7e2c25724d0cd8f5e4926da8fd5ca1857918"
NODE_VERSION="node-v20.18.1-linux-arm64"
NODE_URL="https://nodejs.org/dist/v20.18.1/${NODE_VERSION}.tar.xz"
NODE_SHA="44d1ffc5905c005ace4515ca6f8c090c4c7cfce3a9a67df0dba35c727590b8f6"

TERMUX_BASE="https://packages.termux.dev/apt/termux-main/pool/main"
PROOT_FILE="proot_5.1.107.107_aarch64.deb"
PROOT_URL="$TERMUX_BASE/p/proot/$PROOT_FILE"
PROOT_SHA="5436ecca1fa271ec1dfb8e48dd5df9bd2a6eba4e29c7f5066a07bddc7906beb3"
TALLOC_FILE="libtalloc_2.6.0_aarch64.deb"
TALLOC_URL="$TERMUX_BASE/libt/libtalloc/$TALLOC_FILE"
TALLOC_SHA="9e1a28ccd53d96cf3f45ee51275f006f642cada4ee551dc38a1a96d4978d753d"
SHMEM_FILE="libandroid-shmem_0.7_aarch64.deb"
SHMEM_URL="$TERMUX_BASE/liba/libandroid-shmem/$SHMEM_FILE"
SHMEM_SHA="0da3a24d558b93c92bcf8d611e0826a99ff96e396b148e6cdf33b47c47c57ff6"

mkdir -p "$CACHE"

fetch() { # url sha256 file
  local url="$1" sha="$2" file="$3"
  if [ -f "$CACHE/$file" ] && echo "$sha  $CACHE/$file" | sha256sum -c --status; then
    return 0
  fi
  echo "Downloading $file ..."
  rm -f "$CACHE/$file.tmp"
  curl -fL --retry 3 --retry-delay 2 --connect-timeout 20 -o "$CACHE/$file.tmp" "$url"
  echo "$sha  $CACHE/$file.tmp" | sha256sum -c -
  mv "$CACHE/$file.tmp" "$CACHE/$file"
}

extract_deb() { # deb cachedir outdir
  local deb="$1" dir="$2"
  if [ -f "$dir/.ok" ]; then return 0; fi
  rm -rf "$dir"
  mkdir -p "$dir"
  if command -v dpkg-deb >/dev/null 2>&1; then
    dpkg-deb -x "$deb" "$dir"
  else
    (cd "$dir" && ar x "$deb" && tar -xf data.tar.* && rm -f data.tar.* control.tar.* debian-binary)
  fi
  touch "$dir/.ok"
}

fetch "$ROOTFS_URL" "$ROOTFS_SHA" "debian-rootfs.tar.xz"
fetch "$NODE_URL" "$NODE_SHA" "node-arm64.tar.xz"
fetch "$PROOT_URL" "$PROOT_SHA" "$PROOT_FILE"
fetch "$TALLOC_URL" "$TALLOC_SHA" "$TALLOC_FILE"
fetch "$SHMEM_URL" "$SHMEM_SHA" "$SHMEM_FILE"

echo "Unpacking proot tools ..."
extract_deb "$CACHE/$PROOT_FILE" "$CACHE/x-proot"
extract_deb "$CACHE/$TALLOC_FILE" "$CACHE/x-libtalloc"
extract_deb "$CACHE/$SHMEM_FILE" "$CACHE/x-shmem"
PREFIX="data/data/com.termux/files/usr"

rm -rf "$OUT/proot" "$OUT/node" "$OUT/container" "$OUT/app"
mkdir -p "$OUT/proot/lib" "$OUT/node" "$OUT/container" "$OUT/app"

cp "$CACHE/x-proot/$PREFIX/bin/proot" "$OUT/proot/proot"
cp "$CACHE/x-proot/$PREFIX/libexec/proot/loader" "$OUT/proot/loader"
cp "$CACHE/x-libtalloc/$PREFIX/lib/libtalloc.so.2.6.0" "$OUT/proot/lib/libtalloc.so.2"
cp "$CACHE/x-shmem/$PREFIX/lib/libandroid-shmem.so" "$OUT/proot/lib/libandroid-shmem.so"
chmod 644 "$OUT/proot/proot" "$OUT/proot/loader" "$OUT/proot/lib/"*

echo "Unpacking Node.js runtime ..."
rm -rf "$CACHE/node"
mkdir -p "$CACHE/node"
tar -xJf "$CACHE/node-arm64.tar.xz" -C "$CACHE/node" --strip-components=1 "$NODE_VERSION/bin/node"
cp "$CACHE/node/bin/node" "$OUT/node/node"
chmod 644 "$OUT/node/node"

# Convert the rootfs once to gzip (Android's GZIPInputStream reads gzip, not xz).
ROOTFS_STAMP="$CACHE/rootfs-gz.stamp"
if [ ! -s "$OUT/container/rootfs.tar.gz" ] || [ "$(cat "$ROOTFS_STAMP" 2>/dev/null || true)" != "$ROOTFS_SHA" ]; then
  echo "Converting Debian rootfs to tar.gz (takes about a minute) ..."
  rm -f "$OUT/container/rootfs.tar.gz.tmp"
  xz -dc "$CACHE/debian-rootfs.tar.xz" | gzip -6 -n > "$OUT/container/rootfs.tar.gz.tmp"
  gzip -t "$OUT/container/rootfs.tar.gz.tmp"
  mv "$OUT/container/rootfs.tar.gz.tmp" "$OUT/container/rootfs.tar.gz"
  echo "$ROOTFS_SHA" > "$ROOTFS_STAMP"
fi

echo "Copying app server and panel ..."
cp "$ROOT/server.js" "$ROOT/package.json" "$OUT/app/"
cp -R "$ROOT/src" "$OUT/app/src"
cp -R "$ROOT/public" "$OUT/app/public"

echo
echo "Bundled assets:"
du -h "$OUT/proot/proot" "$OUT/proot/loader" "$OUT/proot/lib/"* "$OUT/node/node" "$OUT/container/rootfs.tar.gz" | sed "s#$ROOT/##"
echo "App files: $(find "$OUT/app" -type f | wc -l) files"
echo "Done."
