#!/usr/bin/env bash
# Builds and signs the Freebuff Host APK.
#
# Needed:
#   JAVA_HOME      JDK 17 (default: /tmp/fbh-tools/jdk)
#   ANDROID_HOME   Android SDK with platforms/android-34 and build-tools/34.0.0
#                  (default: /tmp/fbh-tools/sdk)
# Optional:
#   FBH_KEYSTORE   signing keystore (default: android/keystore/freebuff-host.jks,
#                  created on first build). Keep it: Android only installs an
#                  update when the new APK has the same signing key.
#   FBH_KEY_ALIAS  key alias (default: freebuffhost)
#   FBH_KEY_PASS   store and key password (default: freebuffhost)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export JAVA_HOME="${JAVA_HOME:-/tmp/fbh-tools/jdk}"
export ANDROID_HOME="${ANDROID_HOME:-/tmp/fbh-tools/sdk}"
export PATH="$JAVA_HOME/bin:$PATH"

BUILD_TOOLS="$ANDROID_HOME/build-tools/34.0.0"
PLATFORM="$ANDROID_HOME/platforms/android-34/android.jar"
AAPT2="$BUILD_TOOLS/aapt2"
D8="$BUILD_TOOLS/d8"
ZIPALIGN="$BUILD_TOOLS/zipalign"
APKSIGNER="$BUILD_TOOLS/apksigner"

for tool in "$AAPT2" "$D8" "$ZIPALIGN" "$APKSIGNER" "$PLATFORM" "$JAVA_HOME/bin/javac" "$JAVA_HOME/bin/keytool"; do
  if [ ! -e "$tool" ]; then
    echo "Missing build tool: $tool" >&2
    echo "Set JAVA_HOME and ANDROID_HOME (Android SDK platform 34 + build-tools 34.0.0)." >&2
    exit 1
  fi
done

VERSION="$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' "$ROOT/package.json" | head -1)"
if [ -z "$VERSION" ]; then
  echo "Could not read the version from package.json" >&2
  exit 1
fi
# 2.0.0 -> 20000, 2.1.3 -> 20103 (always increasing for Android updates)
IFS=. read -r V_MAJOR V_MINOR V_PATCH <<< "$VERSION"
VERSION_CODE=$(( V_MAJOR * 10000 + V_MINOR * 100 + V_PATCH ))

ASSETS="$ROOT/android/app/src/main/assets"
if [ ! -s "$ASSETS/container/rootfs.tar.gz" ] || [ ! -s "$ASSETS/node/node" ] || [ ! -s "$ASSETS/proot/proot" ] || [ ! -f "$ASSETS/app/server.js" ]; then
  echo "Bundled assets are missing; fetching them ..."
  bash "$ROOT/scripts/fetch-android-assets.sh"
fi

BUILD="$ROOT/build/android"
rm -rf "$BUILD"
mkdir -p "$BUILD/gen" "$BUILD/classes" "$BUILD/dex" "$ROOT/dist"

echo "1/6 Compiling resources ..."
"$AAPT2" compile --dir "$ROOT/android/app/src/main/res" -o "$BUILD/res.zip"

echo "2/6 Linking resources and assets (version $VERSION / $VERSION_CODE) ..."
"$AAPT2" link \
  -o "$BUILD/unsigned.apk" \
  -I "$PLATFORM" \
  --manifest "$ROOT/android/app/src/main/AndroidManifest.xml" \
  -A "$ASSETS" \
  --java "$BUILD/gen" \
  --version-code "$VERSION_CODE" \
  --version-name "$VERSION" \
  -0 gz \
  --auto-add-overlay \
  "$BUILD/res.zip"

echo "3/6 Compiling Java ..."
find "$ROOT/android/app/src/main/java" "$BUILD/gen" -name '*.java' | sort > "$BUILD/sources.txt"
"$JAVA_HOME/bin/javac" \
  -encoding UTF-8 --release 8 -nowarn \
  -classpath "$PLATFORM" \
  -d "$BUILD/classes" @"$BUILD/sources.txt"

echo "4/6 Running d8 ..."
find "$BUILD/classes" -name '*.class' | sort > "$BUILD/classes.txt"
"$D8" --lib "$PLATFORM" --min-api 26 --output "$BUILD/dex" @"$BUILD/classes.txt"

cp "$BUILD/unsigned.apk" "$BUILD/app-unsigned.apk"
(cd "$BUILD/dex" && zip -q -X "$BUILD/app-unsigned.apk" classes.dex)

echo "5/6 Aligning ..."
"$ZIPALIGN" -f -p 4 "$BUILD/app-unsigned.apk" "$BUILD/app-aligned.apk"

echo "6/6 Signing ..."
KEYSTORE="${FBH_KEYSTORE:-$ROOT/android/keystore/freebuff-host.jks}"
KEY_ALIAS="${FBH_KEY_ALIAS:-freebuffhost}"
KEY_PASS="${FBH_KEY_PASS:-freebuffhost}"
mkdir -p "$(dirname "$KEYSTORE")"
if [ ! -f "$KEYSTORE" ]; then
  echo "Creating a new signing key: $KEYSTORE"
  echo "Keep this file safe and backed up. Future updates must be signed with the same key."
  "$JAVA_HOME/bin/keytool" -genkeypair \
    -keystore "$KEYSTORE" -storepass "$KEY_PASS" -keypass "$KEY_PASS" \
    -alias "$KEY_ALIAS" -keyalg RSA -keysize 2048 -validity 10000 -noprompt \
    -dname "CN=Freebuff Host, OU=BRL26, O=BRL26, C=US"
fi

OUTAPK="$ROOT/dist/freebuff-host-$VERSION.apk"
rm -f "$OUTAPK"
"$APKSIGNER" sign \
  --ks "$KEYSTORE" --ks-key-alias "$KEY_ALIAS" \
  --ks-pass "pass:$KEY_PASS" --key-pass "pass:$KEY_PASS" \
  --out "$OUTAPK" "$BUILD/app-aligned.apk"

"$APKSIGNER" verify --verbose "$OUTAPK" | head -8
echo
echo "APK: $OUTAPK ($(du -h "$OUTAPK" | cut -f1))"
echo "versionName=$VERSION versionCode=$VERSION_CODE"
