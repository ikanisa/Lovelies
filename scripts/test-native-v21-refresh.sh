#!/bin/bash
# Requires macOS and an explicitly disposable loopback PostgreSQL 17 cluster.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${TEST_DATABASE_URL:?Set a disposable loopback PostgreSQL TEST_DATABASE_URL}"
: "${LOVELIES_HTTP_JSON_RUNTIME:?Set the existing qualified Android JSON runtime jar path}"
: "${ANDROID_HOME:?Set the Android SDK path}"
: "${JAVA_HOME:?Set the pinned Android JDK path}"
export LOVELIES_HTTP_JSON_RUNTIME
work=$(mktemp -d "${TMPDIR:-/tmp}/lovelies-managed-native.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
native=(CoreWire NativeLocalAuthentication DeviceIdentity CameraRecovery UploadRecovery UploadFileTransport BackendRepository)
inputs=()
for source in "${native[@]}"; do inputs+=("ios/Lovelies/Native/$source.swift"); done
xcrun swiftc -module-cache-path "$work/cache" -o "$work/journey" "${inputs[@]}" ios/Tests/NativeManagedRefreshHTTPJourney.swift
LOVELIES_SWIFT_MANAGED_HTTP_BIN="$work/journey" LOVELIES_ANDROID_MANAGED_HTTP_RUNNER="$PWD/scripts/test-v21-android-host.sh" \
  node --experimental-transform-types --test --test-name-pattern='native (Swift|Android) v21|full registered logout' services/supabase-api/test/managed-auth-custody.test.mjs
