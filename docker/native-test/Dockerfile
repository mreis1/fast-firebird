# Test image for @fast-firebird/native (experimental). Project-owned tag:
#   docker build -t fast-firebird-native-test:fb5 docker/native-test
# Node 22 (with a C++ toolchain for node-gyp) + the Firebird 5 client library
# and embedded engine copied from the official server image. Nothing is
# installed on the host. See plans/native.md and plans/docker-safety.md.
ARG FB_IMAGE=firebirdsql/firebird:5
FROM ${FB_IMAGE} AS fb

FROM node:22
COPY --from=fb /opt/firebird /opt/firebird
COPY --from=fb /usr/lib/x86_64-linux-gnu/libtommath.so.1* /usr/lib/x86_64-linux-gnu/
ENV FIREBIRD=/opt/firebird \
    FB_CLIENT_LIBRARY=/opt/firebird/lib/libfbclient.so \
    LD_LIBRARY_PATH=/opt/firebird/lib
# Harness deps compiled for linux (the host's node_modules are darwin builds).
WORKDIR /opt/harness
RUN npm init -y >/dev/null \
 && npm install --no-audit --no-fund node-firebird-native-api@3.3.0 vitest@3 iconv-lite@0.6 \
 && node -e "require('node-firebird-native-api')"
WORKDIR /work
