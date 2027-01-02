#!/bin/bash
# VPN4TV: run the converter unit tests without the full Electron toolchain.
#
# Only the Electron-free modules are compiled here (the service that creates
# profiles needs Electron and vite's __APP_VERSION__ define; pnpm typecheck
# covers those).
# The repo pins Node 26 + pnpm for the app build; the converter is plain
# TypeScript depending only on node: builtins, so it compiles and runs under any
# modern Node. TypeScript and @types/node are installed into a temp dir, so this
# touches neither the repo's node_modules nor anything global. From the repo root:
#
#   scripts/test-converter.sh
set -e
cd "$(dirname "$0")/.."

OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT

echo "==> checking for circular imports"
node scripts/check-cycles.mjs

echo "==> installing a throwaway TypeScript toolchain in $OUT"
npm install --silent --prefix "$OUT" typescript@5.7 @types/node@22 >/dev/null

cat > "$OUT/tsconfig.json" <<EOF
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "CommonJS",
    "moduleResolution": "Node",
    "strict": true,
    "skipLibCheck": true,
    "esModuleInterop": true,
    "types": ["node"],
    "typeRoots": ["$OUT/node_modules/@types"],
    "outDir": "$OUT/js"
  },
  "include": [
    "$PWD/src/main/vpn4tv/support.ts",
    "$PWD/src/main/vpn4tv/parser.ts",
    "$PWD/src/main/vpn4tv/keyPage.ts",
    "$PWD/src/main/vpn4tv/keyPage.test.ts",
    "$PWD/src/main/vpn4tv/generator.ts",
    "$PWD/src/main/vpn4tv/onboarding.ts",
    "$PWD/src/main/vpn4tv/httpAnswer.ts",
    "$PWD/src/main/vpn4tv/infra.ts",
    "$PWD/src/main/vpn4tv/mirrorList.ts",
    "$PWD/src/main/vpn4tv/mirrors.ts",
    "$PWD/src/main/vpn4tv/mirrors.test.ts",
    "$PWD/src/main/vpn4tv/pairingPoller.ts",
    "$PWD/src/main/vpn4tv/pairingPoller.test.ts",
    "$PWD/src/main/vpn4tv/pollPlaces.ts",
    "$PWD/src/main/vpn4tv/keyDownload.ts",
    "$PWD/src/main/vpn4tv/keyDownload.test.ts",
    "$PWD/src/main/vpn4tv/refreshPlan.ts",
    "$PWD/src/main/vpn4tv/refreshPlan.test.ts",
    "$PWD/src/main/vpn4tv/dns.ts",
    "$PWD/src/main/vpn4tv/ipv6.ts",
    "$PWD/src/main/vpn4tv/deviceTime.ts",
    "$PWD/src/main/vpn4tv/deviceTime.test.ts",
    "$PWD/src/main/vpn4tv/russiaDirect.ts",
    "$PWD/src/main/vpn4tv/russiaDirectLists.generated.ts",
    "$PWD/src/main/vpn4tv/ruleSets.generated.ts",
    "$PWD/src/main/vpn4tv/russiaDirectRuntime.ts",
    "$PWD/src/main/vpn4tv/russiaDirectProbe.ts",
    "$PWD/src/main/vpn4tv/dns.test.ts",
    "$PWD/src/main/vpn4tv/russiaDirect.test.ts",
    "$PWD/src/main/vpn4tv/russiaDirectRuntime.test.ts",
    "$PWD/src/main/vpn4tv/converter.test.ts",
    "$PWD/src/main/vpn4tv/onboarding.test.ts",
    "$PWD/src/main/vpn4tv/integration.test.ts",
    "$PWD/src/main/vpn4tv/crashDumps.ts",
    "$PWD/src/main/vpn4tv/crashDumps.test.ts",
    "$PWD/src/main/vpn4tv/outlineDynamic.ts",
    "$PWD/src/main/vpn4tv/outlineDynamic.test.ts",
    "$PWD/src/main/vpn4tv/generation.ts",
    "$PWD/src/main/vpn4tv/generation.test.ts",
    "$PWD/src/main/vpn4tv/supportReportText.ts",
    "$PWD/src/main/vpn4tv/endWatch.ts",
    "$PWD/src/main/vpn4tv/runRecord.ts",
    "$PWD/src/main/vpn4tv/session.test.ts",
    "$PWD/src/main/vpn4tv/supportReportText.test.ts",
    "$PWD/src/main/vpn4tv/serversOrder.ts",
    "$PWD/src/main/vpn4tv/serversOrder.test.ts",
    "$PWD/src/main/vpn4tv/pastTunnel.ts",
    "$PWD/src/main/vpn4tv/pastTunnel.test.ts",
    "$PWD/src/main/vpn4tv/outboundSkip.ts",
    "$PWD/src/main/vpn4tv/outboundSkip.test.ts",
    "$PWD/src/main/vpn4tv/serverNames.test.ts",
    "$PWD/src/main/vpn4tv/bridgeAuth.ts",
    "$PWD/src/main/vpn4tv/bridgeAuth.test.ts"
  ]
}
EOF

echo "==> typechecking + compiling"
"$OUT/node_modules/.bin/tsc" -p "$OUT/tsconfig.json"

echo "==> running tests"
cd "$OUT/js"
node --test
