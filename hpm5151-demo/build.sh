#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ -z "${CROSS_COMPILE:-}" ]; then
    if command -v riscv-none-elf-gcc >/dev/null; then CROSS_COMPILE=riscv-none-elf-
    elif command -v riscv32-unknown-elf-gcc >/dev/null; then CROSS_COMPILE=riscv32-unknown-elf-
    else CROSS_COMPILE=/opt/xpack-riscv-none-elf-gcc-15.2.0-1/bin/riscv-none-elf-
    fi
fi

set -- -march=rv32imac_zicsr -mabi=ilp32 -mno-relax
trap 'rm -f hpm5151.o' EXIT
"${CROSS_COMPILE}gcc" "$@" -msmall-data-limit=0 -ffunction-sections \
    -std=c11 -Wall -Wextra -Werror -Og -fno-reorder-blocks -gdwarf-4 -g2 -ffile-prefix-map="$PWD"=. \
    -ffreestanding -fno-stack-protector -c main.c -o hpm5151.o
"${CROSS_COMPILE}gcc" "$@" -nostdlib -nostartfiles -static \
    -Wl,-T,hpm5151.ld,-Map,hpm5151.map,--build-id=none,--no-relax,-z,max-page-size=16 \
    -o hpm5151.elf hpm5151.o

"${CROSS_COMPILE}readelf" -lW hpm5151.elf
"${CROSS_COMPILE}objdump" -dl hpm5151.elf
