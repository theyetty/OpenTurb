#!/usr/bin/env bash
# Run once after downloading the source. Copies what comes from Microsoft's SDK out of your own copy of it, because its licence
# does not allow sharing those files here, then installs the packages from npm. Files that are there already are left alone.
set -euo pipefail
cd "$(dirname "$0")/../PackageSources"
SDK="${MSFS2024_SDK:-C:\\MSFS 2024 SDK\\}"
SDK="$(cygpath -u "$SDK")"
EFB="${SDK%/}/Samples/DevmodeProjects/EFB/PackageSources"
if [ ! -d "$EFB/efb_api/dist" ]; then
  echo "Could not find the EFB sample in: $EFB" >&2
  echo "Install the MSFS 2024 SDK with its samples. If it is somewhere else, set MSFS2024_SDK to its folder." >&2
  exit 1
fi
[ -d efb_api/dist ] || cp -r "$EFB/efb_api" .
[ -d vendor ] || cp -r "$EFB/vendor" .
if [ ! -f vendor/microsoft-msfs-sdk-2.1.1.tgz ]; then
  echo "This SDK has another version of msfs-sdk than 2.1.1. Change the name in tools/setup.sh to the one in PackageSources/vendor:" >&2
  ls vendor >&2
  exit 1
fi
for file in tsconfig.json .env; do
  [ -f "OpenTurbApp/$file" ] || cp "$EFB/TemplateApp/$file" "OpenTurbApp/$file"
done
[ -f OpenTurbApp/build.js ] || sed 's/TemplateApp/OpenTurbApp/g' "$EFB/TemplateApp/build.js" > OpenTurbApp/build.js
(cd efb_api && npm install --ignore-scripts --no-audit --no-fund)
(cd OpenTurbApp && npm install --ignore-scripts --no-audit --no-fund)
# The two that come from the SDK are not in package.json, because Dependabot stops at packages that are not on GitHub. The app finds
# them one folder up.
node - <<'EOF'
const { existsSync, mkdirSync, symlinkSync } = require("fs"), { dirname, resolve } = require("path");
for (const [name, from] of [["@efb/efb-api", "efb_api/dist"], ["@microsoft/msfs-sdk", "efb_api/node_modules/@microsoft/msfs-sdk"]]) {
  const link = resolve("node_modules", name);
  if (!existsSync(resolve(from))) throw new Error(`${from} is missing`);
  mkdirSync(dirname(link), { recursive: true });
  if (!existsSync(link)) symlinkSync(resolve(from), link, "junction");
}
EOF
echo "Ready to build."
