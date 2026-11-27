#!/bin/bash
# Internal launcher for the actively listening Node runner. Never uses live services.
set -euo pipefail
: "${LOVELIES_ANDROID_MANAGED_HTTP_ORIGIN:?Run via test-native-v21-refresh.sh}"
: "${LOVELIES_ANDROID_MANAGED_HTTP_MODE:?Run via test-native-v21-refresh.sh}"
: "${LOVELIES_HTTP_JSON_RUNTIME:?Set the existing qualified Android JSON runtime jar path}"
cd "$(dirname "$0")/../android"
exec ./gradlew --offline --console=plain --max-workers=2 \
  -PloveliesDownloadHttpJsonRuntime="$LOVELIES_HTTP_JSON_RUNTIME" \
  :app:testDebugUnitTest --tests '*ManagedRefreshRepositoryHttpTest' --rerun
