#!/usr/bin/env python3
"""Build non-bootable, synthetic DWARF examples for the ProbeX preview.

Only the code paths in prototype/session.js are represented. Hand-written
assembly keeps the recorded PCs stable across toolchain versions. No vector
table, boot header, real peripherals or runtime are provided. Never flash.
"""
import base64
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
FILES = [".file 1 \"src/app/main.c\"", ".file 2 \"src/drivers/pwm.c\"",
         ".file 3 \"src/control/motor_control.c\""]
# Source line followed by the instructions that implement it in each example.
# Only the first instruction of a statement is a stop in the recorded trace.
THUMB = [
    (0x09B6, "main", 1, [
        (69, "push {r4, lr}"),
        (70, "bl board_init"),
        (71, "bl adc_init"),
        (72, "bl motor_init"),
        (75, ".Lloop:", "bl adc_ready", "cmp r0, #0", "beq .Lservice"),
        (76, "bl motor_update"),
        (77, "bl adc_release"),
        (79, ".Lservice:", "bl service_rtt"),
        (74, "b .Lloop"),
    ]),
    (0x0A00, "pwm_enable", 2, [
        (49, "ldr r3, [r5]", "movs r2, #1", "orrs r3, r2", "str r3, [r5]"),
        (50, "str r2, [r4, #16]"),
        (51, "bx lr"),
    ]),
    (0x0A10, "pwm_disable", 2, [
        (54, "ldr.w r3, [r5]", "movs r2, #1", "bics r3, r2", "str.w r3, [r5]"),
        (55, "movs r2, #0", "str r2, [r4, #16]"),
        (56, "bx lr"),
    ]),
    (0x0A24, "pwm_is_enabled", 2, [
        (60, "ldr r0, [r5]", "movs r1, #1", "ands r0, r1"),
        (61, "bx lr"),
    ]),
    (0x120A, "check_current", 3, [
        (119, "push {r4, r5, r6, lr}", "sub sp, #8", "mov r4, r0"),
        (120, "bl adc_max", "mov r1, r0", "str r1, [sp]"),
        (121, "mov r0, r1", "bl scale_adc", "mov r6, r0"),
        (122, "ldr.w r2, [r4, #8]"),
        (124, "str.w r6, [r4, #4]", "mov r0, r4", "ldr r1, [sp]"),
        (127, "ldr r6, [r4, #4]", "ldr r2, [r4, #8]", "cmp r6, r2", "bls .Lclear"),
        (128, "movs r3, #1", "str.w r3, [r0, #12]"),
        (129, "bl pwm_disable"),
        (130, ".Lreturn:", "add sp, #8", "pop {r4, r5, r6, pc}"),
        (133, ".Lclear:", "movs r3, #0", "str r3, [r4, #12]"),
        (134, "b .Lreturn"),
    ]),
    (0x1280, "motor_update", 3, [
        (136, "push {r4, lr}", "mov r0, r4"),
        (137, "bl check_current"),
        (138, "bl report_status"),
        (139, "pop {r4, pc}"),
    ]),
]
# ARMv6-M has 16-bit LDR/STR forms. Keep the same source locations as M4.
M0 = {
    54: ("mov r1, r5", "ldr r3, [r1]", "movs r2, #1", "bics r3, r2",
         "str r3, [r1]", "mov r0, r4"),
    122: ("ldr r2, [r4, #8]", "str r2, [sp, #4]"),
    124: ("str r6, [r4, #4]", "ldr r2, [sp, #4]", "mov r0, r4", "ldr r1, [sp]"),
    128: ("movs r3, #1", "mov r0, r4", "str r3, [r0, #12]"),
}
RV32 = [
    (0x09B4, "main", 1, [
        (69, "addi sp, sp, -16", "sw ra, 12(sp)"),
        (70, "jal ra, board_init"),
        (71, "jal ra, adc_init"),
        (72, "jal ra, motor_init"),
        (75, ".Lloop:", "jal ra, adc_ready", "c.beqz a0, .Lservice", "mv a0, s0"),
        (76, "jal ra, motor_update"),
        (77, "jal ra, adc_release"),
        (79, ".Lservice:", "jal ra, service_rtt"),
        (74, "j .Lloop"),
    ]),
    (0x0A00, "pwm_enable", 2, [
        (49, "lw a3, 0(a5)", "ori a3, a3, 1", "sw a3, 0(a5)"),
        (50, "li a2, 1", "sw a2, 16(a0)"),
        (51, "ret"),
    ]),
    (0x0A10, "pwm_disable", 2, [
        (54, "lw t0, 0(a5)", "andi t0, t0, -2", "sw t0, 0(a5)"),
        (55, "sw zero, 16(a0)"),
        (56, "ret"),
    ]),
    (0x0A24, "pwm_is_enabled", 2, [
        (60, "lw a0, 0(a5)", "andi a0, a0, 1"),
        (61, "ret"),
    ]),
    (0x1208, "check_current", 3, [
        (119, "addi sp, sp, -16", "sw ra, 12(sp)", "sw s0, 8(sp)", "mv s0, a0"),
        (120, "lhu a1, 0(a0)", "sw a1, 4(sp)", "mv a0, a1"),
        (121, "jal ra, scale_adc", "mv a1, a0", "mv a0, s0"),
        (122, "lw a2, 8(a0)", "sw a2, 0(sp)"),
        (124, "sw a1, 4(a0)", "lw a2, 0(sp)", "lw a1, 4(a0)", "mv a3, a0"),
        (127, "lw a1, 4(a3)", "lw a2, 8(a3)", "bgeu a2, a1, .Lclear"),
        (128, "li a4, 1", "sw a4, 12(a3)", "mv a0, s0"),
        (129, "jal ra, pwm_disable"),
        (130, ".Lreturn:", "lw ra, 12(sp)", "lw s0, 8(sp)", "addi sp, sp, 16", "ret"),
        (133, ".Lclear:", "sw zero, 12(a3)"),
        (134, "j .Lreturn"),
    ]),
    (0x1280, "motor_update", 3, [
        (136, "addi sp, sp, -16", "sw ra, 12(sp)"),
        (137, "jal ra, check_current"),
        (138, "jal ra, report_status"),
        (139, "lw ra, 12(sp)", "addi sp, sp, 16", "ret"),
    ]),
]

# Unmapped helper symbols deliberately exercise disassembly without source.
def helpers(rv):
    ret = "ret" if rv else "bx lr"
    for name in ["board_init", "adc_init", "motor_init", "adc_release",
                 "service_rtt", "report_status"]:
        yield name, [ret]
    yield "adc_ready", ["li a0, 1" if rv else "movs r0, #1", ret]
    if not rv:
        yield "adc_max", ["ldr r0, [r0]", ret]
    # Fixed 3.84f for the single recorded peak of 3072 ADC counts.
    yield "scale_adc", (["li a0, 0x4075c28f"] if rv else [
        "movs r0, #0x40", "lsls r0, r0, #8", "adds r0, #0x75",
        "lsls r0, r0, #8", "adds r0, #0xc2", "lsls r0, r0, #8",
        "adds r0, #0x8f"]) + [ret]


def tool_prefix(rv):
    default = "riscv-none-elf-" if rv else "arm-none-eabi-"
    prefix = os.environ.get("RISCV_PREFIX" if rv else "ARM_PREFIX", default)
    if shutil.which(prefix + "as"):
        return prefix
    for binary in sorted(Path("/opt").glob(f"xpack-*/bin/{prefix}as"), reverse=True):
        return str(binary)[:-2]
    raise FileNotFoundError(f"Cannot find GNU assembler: {prefix}as")


def build(name, base, flags):
    rv = name == "hpm5151"
    prefix = tool_prefix(rv)
    asm = [".option norelax"] if rv else [".syntax unified", ".thumb"]
    asm += FILES
    linker = ["ENTRY(main)", "SECTIONS {"]

    def section(symbol, offset):
        key = ".text." + symbol
        linker.append(f"  {key} {base+offset:#x} : {{ *({key}) }}")
        asm.append(f'.section {key}, "ax"')

    def function(symbol):
        asm.extend([f".globl {symbol}", f".type {symbol}, %function"])
        if not rv:
            asm.append(".thumb_func")
        asm.append(symbol + ":")

    for offset, symbol, file_id, statements in (RV32 if rv else THUMB):
        section(symbol, offset)
        function(symbol)
        for line, *code in statements:
            asm.append(f".loc {file_id} {line} 0")
            asm.extend(M0.get(line, code) if name == "cm0plus" else code)
        asm.append(f".size {symbol}, .-{symbol}")
    section("mock", 0x1300)
    for symbol, code in helpers(rv):
        function(symbol)
        asm.extend(code)
        asm.append(f".size {symbol}, .-{symbol}")
    linker.append("}")

    with tempfile.TemporaryDirectory() as directory:
        tmp = Path(directory)
        (tmp / "sample.s").write_text("\n".join(asm) + "\n")
        (tmp / "layout.ld").write_text("\n".join(linker) + "\n")
        subprocess.run([prefix + "as", *flags, "--gdwarf-4",
                        f"--debug-prefix-map={tmp}=.", "-o", "sample.o", "sample.s"],
                       check=True, cwd=tmp)
        subprocess.run([prefix + "ld", "-n", "-T", "layout.ld", "-o", "image.elf", "sample.o"],
                       check=True, cwd=tmp)
        binary = (tmp / "image.elf").read_bytes()
        if str(tmp).encode() in binary:
            raise ValueError("Unexpected build path in ELF")
        return binary


def main():
    images = {
        "cm4.elf": build("cm4", 0x10000000, ["-mcpu=cortex-m4", "-mthumb"]),
        "cm0plus.elf": build("cm0plus", 0x10010000, ["-mcpu=cortex-m0plus", "-mthumb"]),
        "hpm5151.elf": build("hpm5151", 0x80000000, ["-march=rv32imac", "-mabi=ilp32"]),
    }
    (ROOT / "fixtures").mkdir(exist_ok=True)
    for filename, binary in images.items():
        (ROOT / "fixtures" / filename).write_bytes(binary)
    encoded = {k: base64.b64encode(v).decode("ascii") for k, v in images.items()}
    (ROOT / "prototype/fixtures.js").write_text(
        "// Generated by scripts/build-fixtures.py. For offline inspection only.\n"
        "const demoElfs = " + json.dumps(encoded, indent=2) + ";\n")


if __name__ == "__main__":
    main()
