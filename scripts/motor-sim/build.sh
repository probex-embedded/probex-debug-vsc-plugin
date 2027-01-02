#!/bin/sh
set -eu
cd "$(dirname "$0")"
mkdir -p ../../outputs/motor-sim
output=motor
set --
if [ "${MOTOR_BOARD:-hpm6e00evk}" = hpm5100evk ]; then
    output=motor-5151
    set -- -Wl,--defsym=__dlm_size=131072
fi
"${CROSS_COMPILE:-riscv-none-elf-}gcc" -march=rv32imac_zicsr -mabi=ilp32 -mno-relax -msmall-data-limit=0 \
    -Og -Wall -Wextra -Werror -gdwarf-4 -g2 -ffreestanding -fno-zero-initialized-in-bss \
    -nostdlib -nostartfiles -static main.c "$@" -Wl,-T,ram.ld \
    -Wl,--build-id=none,--no-relax,-z,max-page-size=16 \
    -o "../../outputs/motor-sim/$output.elf"
