#!/bin/bash
# VPN4TV: build the console client for the monitor's probes (Linux amd64).
#
#   tools/monitor-client/build.sh <version> [output folder]
#
# The folder gets everything the program needs besides Node.js 18 or newer:
#
#   vpn4tv-client            launcher
#   client.cjs               the client's parser, generator and start transforms, bundled
#   core/sing-box            our core's command line, built here from ../sing-box-xhttp
#                            with the Linux daemon's tags and Go toolchain
#   core/libcronet.so        the naive engine of the release (bin/linux)
#   core/trusttunnel_client  the TrustTunnel client of the release (bin/linux)
#
# CORE_BINARY=<file> takes a core built earlier instead of building one.
set -euo pipefail
cd "$(dirname "$0")/../.."

VERSION=${1:?usage: build.sh <version> [output folder]}
OUT=${2:-"$PWD/release/monitor-client/$VERSION"}
CORE=${VPN4TV_CORE:-../sing-box-xhttp}
GO_VERSION=$(node -p 'require("./version.json").go_version')
DESKTOP_VERSION=$(node -p 'require("./version.json").version')
DESKTOP_COMMIT=$(git rev-parse --short HEAD)$(git diff --quiet HEAD -- src/main/vpn4tv tools/monitor-client || echo "+changes")
CORE_COMMIT=$(git -C "$CORE" rev-parse --short=9 HEAD)

mkdir -p "$OUT/core"

echo "==> typechecking"
node_modules/.bin/tsc -p tools/monitor-client/tsconfig.json

echo "==> bundling the client"
ESBUILD=$(ls -d node_modules/.pnpm/esbuild@*/node_modules/esbuild/bin/esbuild | sort -V | tail -1)
"$ESBUILD" tools/monitor-client/entry.ts --bundle --platform=node --target=node18 --format=cjs \
  --define:__CLIENT_VERSION__="\"$VERSION\"" \
  --define:__DESKTOP_VERSION__="\"$DESKTOP_VERSION\"" \
  --define:__DESKTOP_COMMIT__="\"$DESKTOP_COMMIT\"" \
  --define:__CORE_COMMIT__="\"$CORE_COMMIT\"" \
  --define:__BUILT_AT__="\"$(date -u +%Y-%m-%dT%H:%MZ)\"" \
  --outfile="$OUT/client.cjs" --log-level=warning

if [ -n "${CORE_BINARY:-}" ]; then
  echo "==> taking the core from $CORE_BINARY"
  cp "$CORE_BINARY" "$OUT/core/sing-box"
else
  echo "==> building the core $CORE_COMMIT for linux/amd64 with $GO_VERSION"
  CORE_VERSION=$(cd "$CORE" && GOTOOLCHAIN=$GO_VERSION go run ./cmd/internal/read_tag | tail -1)
  # The tags of the Linux daemon (cmd/internal/build_boxdd, cross-built without cgo), and one of the probes' own:
  # vpn4tv_probe makes a gRPC stream the server never answers say so in the log (a log line, nothing else).
  TAGS="$(tr -d '\n' < "$CORE/release/DEFAULT_BUILD_TAGS_OTHERS"),with_naive_outbound,with_purego,vpn4tv_probe"
  (cd "$CORE" && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GOTOOLCHAIN=$GO_VERSION go build -trimpath -buildvcs=false \
    -tags "$TAGS" \
    -ldflags "-X github.com/sagernet/sing-box/constant.Version=$CORE_VERSION -X runtime.godebugDefault=multipathtcp=0,tlssha1=1,tlsunsafeekm=1 -checklinkname=0 -s -w -buildid=" \
    -o "$OUT/core/sing-box" ./cmd/sing-box)
fi
chmod 755 "$OUT/core/sing-box"

echo "==> the bridges of the release"
cp bin/linux/libcronet.so "$OUT/core/libcronet.so"
cp bin/linux/trusttunnel_client "$OUT/core/trusttunnel_client"
chmod 755 "$OUT/core/trusttunnel_client"

cat > "$OUT/vpn4tv-client" <<'LAUNCHER'
#!/bin/sh
# VPN4TV console client for the monitor's probes. Needs Node.js 18 or newer.
exec node "$(dirname "$(readlink -f "$0")")/client.cjs" "$@"
LAUNCHER
chmod 755 "$OUT/vpn4tv-client"
cp tools/monitor-client/README.md "$OUT/README.md"

(cd "$OUT" && shasum -a 256 vpn4tv-client client.cjs core/sing-box core/libcronet.so core/trusttunnel_client README.md > SHA256SUMS)
ARCHIVE="$(dirname "$OUT")/vpn4tv-client-$VERSION-linux-amd64.tar.gz"
tar -C "$(dirname "$OUT")" -czf "$ARCHIVE" "$(basename "$OUT")"
(cd "$(dirname "$OUT")" && shasum -a 256 "$(basename "$ARCHIVE")" > "$(basename "$ARCHIVE").sha256")
echo "==> $OUT"
echo "==> $ARCHIVE"
cat "$ARCHIVE.sha256"
