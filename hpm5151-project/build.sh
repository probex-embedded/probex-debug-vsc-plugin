#!/bin/sh
set -eu
cd "$(dirname "$0")"
: "${HPM_SDK_BASE:?Set HPM_SDK_BASE to the HPM SDK checkout}"
if [ -z "${CROSS_COMPILE:-}" ]; then
    if command -v riscv-none-elf-gcc >/dev/null; then CROSS_COMPILE=riscv-none-elf-
    elif command -v riscv32-unknown-elf-gcc >/dev/null; then CROSS_COMPILE=riscv32-unknown-elf-
    else
        for gcc in /opt/xpack-riscv-none-elf-gcc-*/bin/riscv-none-elf-gcc; do
            if [ -x "$gcc" ]; then CROSS_COMPILE=${gcc%gcc}; break; fi
        done
    fi
fi
: "${CROSS_COMPILE:?Set CROSS_COMPILE to a RISC-V GCC toolchain prefix}"
soc="$HPM_SDK_BASE/soc/HPM5100/HPM5151"
board="$HPM_SDK_BASE/boards/hpm5100evk"
flash_size=$(awk '/on-board-flash:/ {nor=1} nor && $1=="size:" {print $2; exit}' "$board/hpm5100evk.yaml")
tmp=$(mktemp -d)
trap 'rm -f "$tmp/option.c" "$tmp/boot.o" "$tmp/option.o" "$tmp/main.o"; rmdir "$tmp"' EXIT

riscv_gcc() {
    "${CROSS_COMPILE}gcc" -march=rv32imac_zicsr -mabi=ilp32 -mno-relax \
        -msmall-data-limit=0 -ffreestanding "$@"
}

build_elf() {
    mode=$1
    xip=$2
    shift 2
    riscv_gcc -std=c11 -Og -Wall -Wextra -Werror -gdwarf-4 -g2 -ffile-prefix-map="$PWD"=. \
        -fno-toplevel-reorder -fno-reorder-blocks -fno-zero-initialized-in-bss \
        -DFLASH_XIP="$xip" -c main.c -o "$tmp/main.o"
    riscv_gcc "$@" -nostdlib -nostartfiles -static "$tmp/main.o" \
        -Wl,-T,"$soc/toolchains/gcc/$mode.ld",--defsym=_stack_size=512,--defsym=_heap_size=0 \
        -Wl,--defsym=_flash_size="${flash_size:?Missing board Flash size}",--build-id=none,--no-relax,-z,max-page-size=16 \
        -o "$mode.elf"
    "${CROSS_COMPILE}readelf" -lW "$mode.elf"
    "${CROSS_COMPILE}nm" -n "$mode.elf" | grep -E ' (_start|main|sample_tick|_SEGGER_RTT|xip_.*|ram_.*)$'
}

build_elf ram 0
# Reuse just the board NOR option and ROM header without linking peripheral code.
grep -F 'section(".nor_cfg_option")' "$board/board.c" > "$tmp/option.c"
riscv_gcc -include stdint.h -c "$tmp/option.c" -o "$tmp/option.o"
riscv_gcc -I"$HPM_SDK_BASE/drivers/inc" -c "$soc/boot/hpm_bootheader.c" -o "$tmp/boot.o"
build_elf flash_xip 1 "$tmp/option.o" "$tmp/boot.o"
