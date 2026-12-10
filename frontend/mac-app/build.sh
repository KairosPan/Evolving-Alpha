#!/bin/bash
# Builds 轮回.app (the workbench page in a Mac window of its own, see main.swift)
# and installs it to ~/Applications, replacing the copy there. Run it again
# after changing main.swift, icon.svg or Info.plist:
#   frontend/mac-app/build.sh
# Needs Xcode's swiftc and Homebrew's rsvg-convert (brew install librsvg).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
dest="${DEST:-$HOME/Applications}"
app_name="轮回"
bundle_id="com.lunhui.workbench.mac"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
app="$work/$app_name.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"

# The window. The SDK can be newer than this Mac, so the target is set: macOS 14 and up.
swiftc -O -swift-version 5 -target arm64-apple-macos14.0 \
  -o "$app/Contents/MacOS/Lunhui" "$here/main.swift"

# The icon, drawn at every size macOS asks for.
iconset="$work/AppIcon.iconset"
mkdir "$iconset"
for size in 16 32 128 256 512; do
  rsvg-convert -w "$size" -h "$size" "$here/icon.svg" -o "$iconset/icon_${size}x${size}.png"
  rsvg-convert -w "$((size * 2))" -h "$((size * 2))" "$here/icon.svg" -o "$iconset/icon_${size}x${size}@2x.png"
done
iconutil -c icns "$iconset" -o "$app/Contents/Resources/AppIcon.icns"

cp "$here/Info.plist" "$app/Contents/Info.plist"
codesign --force --sign - "$app"

# Replace the installed copy; quit it first if it is open.
if pgrep -f "$dest/$app_name.app/Contents/MacOS/Lunhui" >/dev/null; then
  osascript -e "tell application id \"$bundle_id\" to quit" || true
  sleep 1
fi
mkdir -p "$dest"
rm -rf "${dest:?}/$app_name.app"
ditto "$app" "$dest/$app_name.app"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$dest/$app_name.app"
echo "装好了：$dest/$app_name.app"
