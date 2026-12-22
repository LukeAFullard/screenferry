#!/bin/sh
# Rebuilds the committed WebAssembly from C. Needs clang + wasm-ld (any LLVM >= 15); nothing else.
set -e
cd "$(dirname "$0")/.."
FLAGS="--target=wasm32 -O3 -ffast-math -msimd128 -mbulk-memory -nostdlib -fvisibility=hidden -Wl,--no-entry -Wl,--export-dynamic -Wl,--initial-memory=1048576"
clang $FLAGS -o sim/kernel.wasm sim/kernel.c
if [ -f src/kernel.c ]; then
  clang $FLAGS -Wall -o src/kernel.wasm src/kernel.c
  { echo '// Generated from kernel.c by tools/build-wasm.sh. Do not edit.'
    echo '// prettier-ignore'
    printf "export const KERNEL_WASM = '"; base64 -w0 src/kernel.wasm; echo "';"; } > src/kernel-wasm.ts
  rm src/kernel.wasm
fi
ls -l sim/kernel.wasm src/kernel-wasm.ts 2>/dev/null
