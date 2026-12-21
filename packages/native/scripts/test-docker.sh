#!/usr/bin/env bash
# Run @fast-firebird/native's tests inside a project-owned container that has
# Node 22, a C++ toolchain (the binding is compiled for linux there) and the
# Firebird 5 client library + embedded engine. Nothing is installed on the
# host. Talks to the running fast-firebird-test-fb* containers over the
# project network. Docker rules: plans/docker-safety.md.
#
#   bash packages/native/scripts/test-docker.sh            # native suite
#   NATIVE_TESTS=compat bash packages/native/scripts/test-docker.sh  # core suite subset over native
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
IMAGE=fast-firebird-native-test:fb5
NET=fast-firebird-test-net
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  docker build -t "$IMAGE" "$ROOT/docker/native-test"
fi
(cd "$ROOT/packages/core" && npm run build >/dev/null)

SERVERS="fb3=fast-firebird-test-fb3:3050,fb4=fast-firebird-test-fb4:3050,fb5=fast-firebird-test-fb5:3050"
if docker ps --format '{{.Names}}' | grep -qx fast-firebird-test-fb6; then
  SERVERS="$SERVERS,fb6=fast-firebird-test-fb6:3050"
fi

CONFIG=vitest.config.ts
[ "${NATIVE_TESTS:-}" = compat ] && CONFIG=vitest.compat.config.ts

docker run --rm --name "fast-firebird-native-test-run-$$" --network "$NET" \
  -v "$ROOT/packages:/repo/packages:ro" -v "$ROOT/tsconfig.base.json:/repo/tsconfig.base.json:ro" \
  -e FB_NATIVE_SERVERS="$SERVERS" -e FB_NATIVE_REQUIRED=1 -e FB_NATIVE_HOSTMAP="${SERVERS}" \
  "$IMAGE" bash -c '
set -e
mkdir -p /ws/node_modules/@fast-firebird /ws/packages
tar --exclude=node_modules -C /repo/packages -cf - core native | tar -C /ws/packages -xf -
cp /repo/tsconfig.base.json /ws/
ln -s /opt/harness/node_modules/* /ws/node_modules/
ln -s /ws/packages/core /ws/node_modules/@fast-firebird/core
cd /ws/packages/native
exec /opt/harness/node_modules/.bin/vitest run --config '"$CONFIG"' "$@"
' -- "$@"
