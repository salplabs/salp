#!/bin/sh
# webkit.sh <folder of WebKit> <profile>: runs the browser and removes all that it leaves.
# It is a process of its own, so that it still cleans up when the bench crashes or is ended. The
# browser ends then as well, because its pipe closes.
trap '' HUP INT TERM
webkit=$1 profile=$2

# WebKit makes a copy of each file that a page writes, and never deletes it. The folder for them is
# named after the app, so a copy of the app with another name keeps ours apart from those of other
# projects. macOS refuses to delete the folder itself, so every run uses the same name.
name=dev.salp.bench
app=$profile/Playwright.app
copies="$(getconf DARWIN_USER_TEMP_DIR)com.apple.WebKit.Networking+$name"
cp -R "$webkit/Playwright.app" "$app"
plutil -replace CFBundleIdentifier -string $name "$app/Contents/Info.plist"
codesign --force --sign - --preserve-metadata=entitlements "$app"

# Settings and caches of the app go to the profile instead of the user's own library.
CFFIXED_USER_HOME=$profile DYLD_FRAMEWORK_PATH=$webkit DYLD_LIBRARY_PATH=$webkit \
  "$app/Contents/MacOS/Playwright" --inspector-pipe --headless "--user-data-dir=$profile/data"

# What is newer than this can belong to a run that starts right now.
touch "$profile/ended"
if pgrep -qf salp-bench-webkit-; then
  # Another run may still be writing, but not to a copy that old.
  find "$copies" -name 'FileSystemWritableStream*' -mmin +10 -delete
else
  find "$copies" -mindepth 1 ! -newer "$profile/ended" -delete
fi
rm -rf "$profile"
