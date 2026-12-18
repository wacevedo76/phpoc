#!/usr/bin/env bash
# Build a rollback APK of phpoc-flutter at the phone's current commit (fb48737).
#
# The phone currently runs the `fb48737` build (versionName 0.1.0 / versionCode 1,
# installed 2026-11-15). This script checks that commit out into a throwaway git
# worktree, builds a debug APK, and copies it to live_test_data/ so it survives.
#
# Why a worktree: the main checkout may have uncommitted work (SESSION_HANDOFF,
# MAP, scripts). `git worktree add --detach` leaves the main working tree and
# HEAD untouched.
#
# Usage:
#   scripts/build_rollback_apk.sh [--commit REF] [--device SERIAL]
#
# Output:
#   live_test_data/phpoc-flutter-0.1.0-fb48737.apk
#
# Rollback on the phone:
#   adb -s <SERIAL> install -r live_test_data/phpoc-flutter-0.1.0-fb48737.apk
#   (new build has the same versionCode 1, so `install -r` is accepted in place;
#    app data is preserved.)

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMMIT="fb48737"
DEVICE=""
OUT_DIR="$REPO_ROOT/live_test_data"
APP_DIR="$REPO_ROOT/phpoc-flutter"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --commit) COMMIT="$2"; shift 2 ;;
    --device) DEVICE="$2"; shift 2 ;;
    --out-dir) OUT_DIR="$2"; shift 2 ;;
    -h|--help) sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

if [[ ! -d "$APP_DIR" ]]; then
  echo "error: $APP_DIR not found" >&2
  exit 1
fi

# Resolve the commit hash (short ref -> full) before creating the worktree.
FULL_COMMIT="$(git -C "$REPO_ROOT" rev-parse --verify "${COMMIT}^{commit}")"
SHORT_COMMIT="$(git -C "$REPO_ROOT" rev-parse --short "$FULL_COMMIT")"
echo "rollback commit: $SHORT_COMMIT ($(git -C "$REPO_ROOT" log -1 --format=%s "$FULL_COMMIT"))"

# Version from the checked-out pubspec (authoritative for the APK).
VERSION_LINE="$(git -C "$REPO_ROOT" show "$FULL_COMMIT:phpoc-flutter/pubspec.yaml" \
  | grep -E '^version:' | head -1 | awk '{print $2}')"
VERSION_NAME="${VERSION_LINE%%+*}"
VERSION_CODE="${VERSION_LINE##*+}"
echo "version: $VERSION_NAME (code $VERSION_CODE)"

WORKTREE="$(mktemp -d "${TMPDIR:-/tmp}/phpoc-rollback-XXXXXX")"
cleanup() {
  git -C "$REPO_ROOT" worktree remove --force "$WORKTREE" 2>/dev/null || rm -rf "$WORKTREE"
  git -C "$REPO_ROOT" worktree prune 2>/dev/null || true
}
trap cleanup EXIT

git -C "$REPO_ROOT" worktree add --detach "$WORKTREE" "$FULL_COMMIT"
WT_APP="$WORKTREE/phpoc-flutter"
if [[ ! -d "$WT_APP" ]]; then
  echo "error: worktree has no phpoc-flutter/ at $FULL_COMMIT" >&2
  exit 1
fi

# `assets/migrated_ledger.json` is gitignored, so it is NOT in the worktree.
# Copy it from the main checkout (the build fails without it).
if [[ -f "$APP_DIR/assets/migrated_ledger.json" ]]; then
  mkdir -p "$WT_APP/assets"
  cp "$APP_DIR/assets/migrated_ledger.json" "$WT_APP/assets/migrated_ledger.json"
else
  echo "warning: $APP_DIR/assets/migrated_ledger.json missing (gitignored asset)" >&2
fi

# Build the debug APK (same build configuration the phone currently runs).
(
  cd "$WT_APP"
  flutter pub get
  flutter build apk --debug
)

APK_SRC="$WT_APP/build/app/outputs/flutter-apk/app-debug.apk"
if [[ ! -f "$APK_SRC" ]]; then
  echo "error: build produced no APK at $APK_SRC" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
APK_DEST="$OUT_DIR/phpoc-flutter-${VERSION_NAME}-${SHORT_COMMIT}.apk"
cp "$APK_SRC" "$APK_DEST"
echo "rollback APK: $APK_DEST ($(du -h "$APK_DEST" | cut -f1))"

if [[ -n "$DEVICE" ]]; then
  echo "device: $DEVICE — installed version:"
  adb -s "$DEVICE" shell dumpsys package com.phpoc.phpoc_flutter 2>/dev/null \
    | grep -E "versionName|versionCode|lastUpdateTime" || true
  echo "to roll back: adb -s $DEVICE install -r $APK_DEST"
fi
