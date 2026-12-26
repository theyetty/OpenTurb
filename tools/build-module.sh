#!/usr/bin/env bash
# Compiles the WASM module with the SDK's own compiler (same flags as its Release|MSFS platform).
# No Visual Studio needed.
set -euo pipefail
cd "$(dirname "$0")/.."
SDK="${MSFS2024_SDK:-C:\\MSFS 2024 SDK\\}"
SDK="$(cygpath -m "$SDK")"; SDK="${SDK%/}"
W="$SDK/WASM"; L="$W/wasi-sysroot/lib/wasm32-wasi"
export MSYS2_ARG_CONV_EXCL='*'
mkdir -p build PackageSources/modules
"$W/llvm/bin/clang-cl.exe" /c /nologo /O2 /Oi /Gy /GS- /W3 /std:c++17 --target=wasm32-unknown-wasi \
  /Zc:__cplusplus "/clang:--sysroot=$W/wasi-sysroot" /clang:-mbulk-memory /clang:-fstack-size-section \
  /clang:-fvisibility=hidden /clang:-ffunction-sections /clang:-fdata-sections /clang:-fno-stack-protector \
  /clang:-fno-exceptions /clang:-fms-extensions /clang:-fwritable-strings -Werror=return-type \
  -Wno-unused-command-line-argument \
  /DNDEBUG /D_MSFS_WASM /D_STRING_H_CPLUSPLUS_98_CONFORMANCE_ /D_WCHAR_H_CPLUSPLUS_98_CONFORMANCE_ \
  /D_LIBCPP_NO_EXCEPTIONS /D_LIBCPP_HAS_NO_THREADS \
  "/I$W/wasi-sysroot/include/c++/v1" "/I$W/wasi-sysroot/include" "/I$W/include" "/I$SDK/SimConnect SDK/include" \
  /Fobuild/OpenTurb.o module/OpenTurb.cpp
"$W/llvm/bin/wasm-ld.exe" build/OpenTurb.o -o PackageSources/modules/OpenTurb.wasm --no-entry \
  --stack-guard-page --allow-undefined --export-dynamic --export malloc --export free --export __wasm_call_ctors \
  --export-table --export mallinfo --export mchunkit_begin --export mchunkit_next --export get_pages_state \
  --export mark_decommit_pages -L "$L" -lc++ -lc++abi -lc "$L/libclang_rt.builtins-wasm32.a" -lc \
  "$W/WasmVersions/MSFS_WasmVersions.a" --export GetSimConnectVersion --export GetExtensionVersion \
  --export GetExtensionVersionBuffer --strip-debug --gc-sections -O3 --lto-O3
ls -l PackageSources/modules/OpenTurb.wasm
