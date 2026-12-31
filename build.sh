#!/usr/bin/env bash
#
# Build, sign, package (app, zip, dmg, pkg), and optionally notarize XDM for Safari.
#
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT="$PROJECT_ROOT/XDM Safari Extension.xcodeproj"
SCHEME="XDM Browser Monitor"
MANIFEST="$PROJECT_ROOT/Browser Extension/Resources/manifest.json"
APP_ENTITLEMENTS="$PROJECT_ROOT/XDM Extension/XDM_Extension.entitlements"
EXT_ENTITLEMENTS="$PROJECT_ROOT/Browser Extension/Browser_Extension.entitlements"

APP_DISPLAY_NAME="XDM for Safari"
ARTIFACT_PREFIX="XDM-for-Safari"
PKG_IDENTIFIER="org.sperixlabs.xdm.pkg"

CONFIGURATION="Release"
ARCH_MODE="universal"
FORMATS="app,zip,dmg,pkg"
OUT_DIR="$PROJECT_ROOT/dist"
UNSIGNED=0
APP_IDENTITY="${APP_SIGN_IDENTITY:-}"
INSTALLER_IDENTITY="${INSTALLER_SIGN_IDENTITY:-}"
NOTARY_PROFILE="${NOTARY_PROFILE:-}"
KEEP_WORK=0

usage() {
  cat <<EOF
Usage: ./build.sh [options]

Builds, signs, and packages XDM for Safari into distributable macOS artifacts.

Options:
  -f, --formats LIST           Comma-separated formats: app,zip,dmg,pkg (default: app,zip,dmg,pkg)
  -a, --arch MODE              Architecture: universal | arm64 | x86_64 (default: universal)
  -c, --configuration CONFIG   Xcode configuration: Release | Debug (default: Release)
  -o, --out DIR                Output directory (default: ./dist)
      --app-identity ID        Developer ID Application name or SHA-1 hash (auto-detected if omitted)
      --installer-identity ID  Developer ID Installer name or SHA-1 hash (auto-detected if omitted)
      --notarize PROFILE       Notarize & staple using xcrun notarytool --keychain-profile PROFILE
      --unsigned               Build unsigned local artifacts (skips Developer ID signing)
      --keep-work              Keep temporary build staging directory on exit
  -h, --help                   Show this help message

Examples:
  ./build.sh                                   # Signed universal .app, .zip, .dmg, .pkg
  ./build.sh --formats dmg,pkg                 # Signed universal .dmg and .pkg only
  ./build.sh --notarize xdm-notary             # Signed + notarized + stapled artifacts
  ./build.sh --unsigned --arch arm64           # Fast unsigned local arm64 build
EOF
}

log() {
  printf '\033[1;34m==>\033[0m %s\n' "$*"
}

warn() {
  printf '\033[1;33mWARN:\033[0m %s\n' "$*" >&2
}

die() {
  printf '\033[1;31mERROR:\033[0m %s\n' "$*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -f|--formats) FORMATS="$2"; shift 2 ;;
    -a|--arch) ARCH_MODE="$2"; shift 2 ;;
    -c|--configuration) CONFIGURATION="$2"; shift 2 ;;
    -o|--out) OUT_DIR="$2"; shift 2 ;;
    --app-identity) APP_IDENTITY="$2"; shift 2 ;;
    --installer-identity) INSTALLER_IDENTITY="$2"; shift 2 ;;
    --notarize) NOTARY_PROFILE="$2"; shift 2 ;;
    --unsigned) UNSIGNED=1; shift ;;
    --keep-work) KEEP_WORK=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "Unknown option: $1 (use --help)" ;;
  esac
done

case "$ARCH_MODE" in
  universal) ARCHS="arm64 x86_64" ;;
  arm64)     ARCHS="arm64" ;;
  x86_64)    ARCHS="x86_64" ;;
  *) die "Unsupported --arch '$ARCH_MODE' (expected: universal, arm64, x86_64)" ;;
esac

has_format() {
  [[ ",$FORMATS," == *",$1,"* ]]
}

# Validate requested formats
IFS=',' read -r -a _fmt_list <<< "$FORMATS"
for f in "${_fmt_list[@]}"; do
  case "$f" in
    app|zip|dmg|pkg) ;;
    *) die "Unknown format '$f' (expected: app, zip, dmg, pkg)" ;;
  esac
done

if [[ $UNSIGNED -eq 1 && -n "$NOTARY_PROFILE" ]]; then
  die "--notarize cannot be combined with --unsigned"
fi

# Resolve version from manifest.json
VERSION="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$MANIFEST")"
[[ -n "$VERSION" ]] || die "Could not read version from $MANIFEST"

# Pick the valid certificate matching a prefix with the latest expiration date (returns SHA-1).
find_latest_cert_sha1() {
  local prefix="$1"
  local policy_flag="$2"
  local candidates
  candidates="$(security find-identity -v $policy_flag 2>/dev/null \
    | grep "$prefix" \
    | awk '{print $2}' \
    | sort -u || true)"

  if [[ -z "$candidates" ]]; then
    return 1
  fi

  python3 - "$prefix" "$candidates" <<'PY'
import datetime, subprocess, sys

prefix = sys.argv[1]
hashes = [h.strip() for h in sys.argv[2].splitlines() if h.strip()]

best_hash = None
best_expiry = None
now = datetime.datetime.now(datetime.timezone.utc)

# Export all matching certs from login/system keychains and match SHA-1 + expiry.
pem_blob = subprocess.check_output(["security", "find-certificate", "-a", "-c", prefix, "-p"], text=True)
certs = []
cur = []
for line in pem_blob.splitlines(True):
    if "BEGIN CERTIFICATE" in line:
        cur = [line]
    elif "END CERTIFICATE" in line:
        cur.append(line)
        certs.append("".join(cur))
        cur = []
    elif cur:
        cur.append(line)

for pem in certs:
    fp_out = subprocess.check_output(
        ["openssl", "x509", "-noout", "-fingerprint", "-sha1", "-enddate"],
        input=pem,
        text=True,
    )
    sha1 = None
    expiry = None
    for ln in fp_out.splitlines():
        if ln.startswith("SHA1 Fingerprint=") or ln.startswith("sha1 Fingerprint="):
            sha1 = ln.split("=", 1)[1].replace(":", "").strip().upper()
        elif ln.startswith("notAfter="):
            raw = ln.split("=", 1)[1].strip()
            expiry = datetime.datetime.strptime(raw, "%b %d %H:%M:%S %Y %Z").replace(tzinfo=datetime.timezone.utc)
    if sha1 in hashes and expiry and expiry > now:
        if best_expiry is None or expiry > best_expiry:
            best_expiry = expiry
            best_hash = sha1

if best_hash:
    print(best_hash)
else:
    # Fallback to first valid identity hash reported by security find-identity
    print(hashes[0])
PY
}

if [[ $UNSIGNED -eq 0 ]]; then
  if [[ -z "$APP_IDENTITY" ]]; then
    APP_IDENTITY="$(find_latest_cert_sha1 "Developer ID Application:" "-p codesigning" || true)"
    [[ -n "$APP_IDENTITY" ]] || die "No 'Developer ID Application' certificate found. Pass --app-identity or --unsigned."
  fi
  if has_format pkg && [[ -z "$INSTALLER_IDENTITY" ]]; then
    INSTALLER_IDENTITY="$(find_latest_cert_sha1 "Developer ID Installer:" "-p basic" || true)"
    [[ -n "$INSTALLER_IDENTITY" ]] || die "No 'Developer ID Installer' certificate found. Pass --installer-identity or omit pkg from --formats."
  fi
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/xdm-safari-release.XXXXXX")"
cleanup() {
  if [[ $KEEP_WORK -eq 0 ]]; then
    rm -rf "$WORK_DIR"
  else
    log "Kept temporary work directory: $WORK_DIR"
  fi
}
trap cleanup EXIT

mkdir -p "$OUT_DIR"
ARCHIVE_PATH="$WORK_DIR/XDM.xcarchive"
DERIVED_DATA="$WORK_DIR/DerivedData"
STAGE_APP="$WORK_DIR/$APP_DISPLAY_NAME.app"

log "Building $APP_DISPLAY_NAME v$VERSION ($CONFIGURATION, $ARCH_MODE)"
if [[ $UNSIGNED -eq 0 ]]; then
  log "App signing identity:       $APP_IDENTITY"
  if has_format pkg; then
    log "Installer signing identity: $INSTALLER_IDENTITY"
  fi
else
  warn "Building UNSIGNED artifacts (--unsigned)"
fi

XCODE_LOG="$WORK_DIR/xcodebuild.log"
if ! xcodebuild \
  -project "$PROJECT" \
  -scheme "$SCHEME" \
  -configuration "$CONFIGURATION" \
  -derivedDataPath "$DERIVED_DATA" \
  -archivePath "$ARCHIVE_PATH" \
  ARCHS="$ARCHS" \
  ONLY_ACTIVE_ARCH=NO \
  CODE_SIGNING_ALLOWED=NO \
  archive > "$XCODE_LOG" 2>&1; then
  tail -n 60 "$XCODE_LOG" >&2
  die "xcodebuild archive failed (see above)"
fi

BUILT_APP="$(find "$ARCHIVE_PATH/Products/Applications" -maxdepth 1 -name '*.app' | head -n 1)"
[[ -d "$BUILT_APP" ]] || die "Archive succeeded but no .app bundle found under $ARCHIVE_PATH/Products/Applications"

ditto "$BUILT_APP" "$STAGE_APP"

# Remove any Finder metadata or quarantine attributes before signing
/usr/bin/xattr -cr "$STAGE_APP" >/dev/null 2>&1 || find "$STAGE_APP" -exec /usr/bin/xattr -c {} + >/dev/null 2>&1 || true

if [[ $UNSIGNED -eq 0 ]]; then
  log "Signing app and embedded Safari Web Extension (Hardened Runtime + timestamp)"

  EXT_APPEX="$(find "$STAGE_APP/Contents/PlugIns" -maxdepth 1 -name '*.appex' | head -n 1)"
  [[ -d "$EXT_APPEX" ]] || die "Embedded .appex not found in $STAGE_APP/Contents/PlugIns"

  # 1. Sign any embedded frameworks / dylibs inside the extension and app first
  while IFS= read -r -d '' bin; do
    codesign --force --options runtime --timestamp --sign "$APP_IDENTITY" "$bin"
  done < <(find "$STAGE_APP/Contents" \( -name '*.dylib' -o -name '*.framework' \) -print0 2>/dev/null)

  # 2. Sign the Safari Web Extension with its entitlements
  codesign \
    --force \
    --options runtime \
    --timestamp \
    --entitlements "$EXT_ENTITLEMENTS" \
    --sign "$APP_IDENTITY" \
    "$EXT_APPEX"

  # 3. Sign the host application with its entitlements
  codesign \
    --force \
    --options runtime \
    --timestamp \
    --entitlements "$APP_ENTITLEMENTS" \
    --sign "$APP_IDENTITY" \
    "$STAGE_APP"

  log "Verifying code signature"
  codesign --verify --deep --strict --verbose=2 "$STAGE_APP"
fi

# Verify bundled architectures
MAIN_BIN="$STAGE_APP/Contents/MacOS/$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$STAGE_APP/Contents/Info.plist")"
log "Architectures: $(lipo -archs "$MAIN_BIN")"

ARTIFACTS=()

if has_format app; then
  DEST_APP="$OUT_DIR/$APP_DISPLAY_NAME.app"
  rm -rf "$DEST_APP"
  ditto "$STAGE_APP" "$DEST_APP"
  log "Wrote $DEST_APP"
fi

if has_format zip; then
  ZIP_PATH="$OUT_DIR/${ARTIFACT_PREFIX}-${VERSION}.zip"
  rm -f "$ZIP_PATH"
  log "Creating $ZIP_PATH"
  ditto -c -k --sequesterRsrc --keepParent "$STAGE_APP" "$ZIP_PATH"
  if [[ -n "$NOTARY_PROFILE" ]]; then
    log "Notarizing $ZIP_PATH (profile: $NOTARY_PROFILE)"
    xcrun notarytool submit "$ZIP_PATH" --keychain-profile "$NOTARY_PROFILE" --wait
    log "Stapling notarization ticket to $STAGE_APP"
    xcrun stapler staple "$STAGE_APP"
    # Rebuild zip with stapled app so standalone zip also includes the ticket
    rm -f "$ZIP_PATH"
    ditto -c -k --sequesterRsrc --keepParent "$STAGE_APP" "$ZIP_PATH"
    if has_format app; then
      rm -rf "$OUT_DIR/$APP_DISPLAY_NAME.app"
      ditto "$STAGE_APP" "$OUT_DIR/$APP_DISPLAY_NAME.app"
    fi
  fi
  ARTIFACTS+=("$ZIP_PATH")
fi

if has_format dmg; then
  DMG_PATH="$OUT_DIR/${ARTIFACT_PREFIX}-${VERSION}.dmg"
  DMG_STAGE="$WORK_DIR/dmg-stage"
  rm -rf "$DMG_STAGE" "$DMG_PATH"
  mkdir -p "$DMG_STAGE"
  ditto "$STAGE_APP" "$DMG_STAGE/$APP_DISPLAY_NAME.app"
  ln -s /Applications "$DMG_STAGE/Applications"

  log "Creating $DMG_PATH"
  hdiutil create \
    -volname "$APP_DISPLAY_NAME $VERSION" \
    -srcfolder "$DMG_STAGE" \
    -ov \
    -format UDZO \
    -imagekey zlib-level=9 \
    "$DMG_PATH" >/dev/null

  if [[ $UNSIGNED -eq 0 ]]; then
    log "Signing $DMG_PATH"
    codesign --force --timestamp --sign "$APP_IDENTITY" "$DMG_PATH"
    codesign --verify --verbose=2 "$DMG_PATH"
  fi

  if [[ -n "$NOTARY_PROFILE" ]]; then
    log "Notarizing $DMG_PATH (profile: $NOTARY_PROFILE)"
    xcrun notarytool submit "$DMG_PATH" --keychain-profile "$NOTARY_PROFILE" --wait
    xcrun stapler staple "$DMG_PATH"
    xcrun stapler validate "$DMG_PATH"
  fi
  ARTIFACTS+=("$DMG_PATH")
fi

if has_format pkg; then
  PKG_PATH="$OUT_DIR/${ARTIFACT_PREFIX}-${VERSION}.pkg"
  COMPONENT_PKG="$WORK_DIR/component.pkg"
  DIST_XML="$WORK_DIR/distribution.xml"
  rm -f "$PKG_PATH" "$COMPONENT_PKG" "$DIST_XML"

  log "Creating component package"
  pkgbuild \
    --component "$STAGE_APP" \
    --install-location "/Applications" \
    --identifier "$PKG_IDENTIFIER" \
    --version "$VERSION" \
    "$COMPONENT_PKG" >/dev/null

  cat > "$DIST_XML" <<EOF
<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="2">
    <title>$APP_DISPLAY_NAME $VERSION</title>
    <organization>org.sperixlabs</organization>
    <options customize="never" require-scripts="false" hostArchitectures="arm64,x86_64"/>
    <domains enable_anywhere="false" enable_currentUserHome="false" enable_localSystem="true"/>
    <choices-outline>
        <line choice="default">
            <line choice="$PKG_IDENTIFIER"/>
        </line>
    </choices-outline>
    <choice id="default"/>
    <choice id="$PKG_IDENTIFIER" visible="false">
        <pkg-ref id="$PKG_IDENTIFIER"/>
    </choice>
    <pkg-ref id="$PKG_IDENTIFIER" version="$VERSION" onConclusion="none">component.pkg</pkg-ref>
</installer-gui-script>
EOF

  log "Creating distribution installer $PKG_PATH"
  if [[ $UNSIGNED -eq 0 ]]; then
    productbuild \
      --distribution "$DIST_XML" \
      --package-path "$WORK_DIR" \
      --sign "$INSTALLER_IDENTITY" \
      --timestamp \
      "$PKG_PATH" >/dev/null
    log "Verifying installer signature"
    pkgutil --check-signature "$PKG_PATH"
  else
    productbuild \
      --distribution "$DIST_XML" \
      --package-path "$WORK_DIR" \
      "$PKG_PATH" >/dev/null
  fi

  if [[ -n "$NOTARY_PROFILE" ]]; then
    log "Notarizing $PKG_PATH (profile: $NOTARY_PROFILE)"
    xcrun notarytool submit "$PKG_PATH" --keychain-profile "$NOTARY_PROFILE" --wait
    xcrun stapler staple "$PKG_PATH"
    xcrun stapler validate "$PKG_PATH"
  fi
  ARTIFACTS+=("$PKG_PATH")
fi

if [[ ${#ARTIFACTS[@]} -gt 0 ]]; then
  SUMS_PATH="$OUT_DIR/SHA256SUMS.txt"
  (
    cd "$OUT_DIR"
    shasum -a 256 "${ARTIFACTS[@]##*/}" > "$SUMS_PATH"
  )
  log "Checksums written to $SUMS_PATH"
  cat "$SUMS_PATH"
fi

log "Done! Artifacts in $OUT_DIR:"
ls -lh "$OUT_DIR"
