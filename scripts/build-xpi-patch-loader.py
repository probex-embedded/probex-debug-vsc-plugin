# SPDX-License-Identifier: BSD-3-Clause
"""Build the transient XPI breakpoint image from an unpacked probex-backend.
Use HPM SDK 1.13.0 and rv32imac multilib GCC 16.1.0. The host pins the
resulting digest and verifies the entry table before loading the image.
"""
from pathlib import Path
import hashlib, os, shutil, subprocess, sys, tempfile

here = Path(__file__).resolve().parent
source = Path(sys.argv[1]).resolve() / "flashloader"
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    src = root / "unified"
    shutil.copytree(source / "unified", src)
    shutil.copytree(source / "include", root / "include")
    # Reuse the upstream cache, FPU, ROM version and hybrid-XPI handling.
    code = (src / "loader.c").read_text()
    def function(name):
        start = code.index("uint32_t flash_" + name + "(")
        return code[start:code.index("\n}", start) + 2] + "\n"
    prefix = code[:code.index("/* A stable host ABI")]
    prefix = prefix.replace('__attribute__ ((section(".flash_algo.text"))) ', '')
    prefix = prefix.replace('__attribute__ ((section(".flash_algo.data"))) ', '')
    (src / "loader.c").write_text(prefix + ''.join(function(n) for n in
        ("program", "read", "get_info", "deinit")) + (here / "xpi-patch-loader.c").read_text())
    table = (src / "func_table.S").read_text().split("  jal flash_program_ping_pong")[0]
    table = table.replace("jal flash_erase_chip", ".word 0x00100073")
    (src / "func_table.S").write_text(table + "  jal flash_patch_sector\n  ebreak\n")
    layout = src / "linker.ld"
    layout.write_text(layout.read_text().replace("__etext = .;",
        "*(.data*) *(.sdata*) *(.bss*) *(.sbss*)\n        __etext = .;"))
    env = dict(os.environ, HPM_SDK_TOOLCHAIN_VARIANT="gcc")
    build = root / "build"
    subprocess.run(["cmake", "-S", src, "-B", build, "-GNinja", "-DBOARD=hpm5100evk",
                    "-DHPM_BUILD_TYPE=ram"], env=env, check=True)
    subprocess.run(["cmake", "--build", build, "-j6"], env=env, check=True)
    image = (build / "output/demo.bin").read_bytes()
    if len(image) > 0x700 or len(image) % 4:
        raise ValueError(f"unexpected loader size {len(image)}")
    for i in range(9):
        entry = image[i*6:i*6+6]
        if entry[4:] != b'\x02\x90' or (i != 5 and entry[0] != 0xef):
            raise ValueError(f"invalid entry {i}")
    print(len(image), hashlib.sha256(image).hexdigest())
    Path(sys.argv[2]).write_bytes(image)
