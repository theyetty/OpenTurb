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
  echo "This SDK has another version of msfs-sdk than 2.1.1. Change the name in OpenTurbApp/package.json to the one in PackageSources/vendor:" >&2
  ls vendor >&2
  exit 1
fi
for file in tsconfig.json .env; do
  [ -f "OpenTurbApp/$file" ] || cp "$EFB/TemplateApp/$file" "OpenTurbApp/$file"
done
[ -f OpenTurbApp/build.js ] || sed 's/TemplateApp/OpenTurbApp/g' "$EFB/TemplateApp/build.js" > OpenTurbApp/build.js
(cd efb_api && npm install --ignore-scripts --no-audit --no-fund)
(cd OpenTurbApp && npm install --ignore-scripts --no-audit --no-fund)
echo "Ready to build."
