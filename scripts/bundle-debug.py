"""Build the in-process VS Code bridge against Insight's locked WebAssembly engine."""
from pathlib import Path
from tempfile import TemporaryDirectory
import json
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
INSIGHT = (Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT.parent / "probex-insight").resolve()
WEB = INSIGHT / "web-debug"
SRC = INSIGHT / "src-tauri/src"
DEST = ROOT / "native/insight-debug.wasm"

with TemporaryDirectory(prefix="probex-dwarf-") as tmp:
    work = Path(tmp)
    src = work / "src"
    src.mkdir()
    shutil.copyfile(WEB / "Cargo.lock", work / "Cargo.lock")
    manifest = (WEB / "Cargo.toml").read_text().replace("../src-tauri/vendor", (SRC.parent / "vendor").as_posix())
    (work / "Cargo.toml").write_text(manifest)
    shutil.copytree(SRC / "debug_image", src / "debug_image")
    for name in ("debug_eval.rs", "arm_context.rs"):
        shutil.copyfile(SRC / name, src / name)
    # AAPCS register aliases in Watch expressions and the register view
    # must resolve to the same DWARF register number.
    register_groups = json.loads(subprocess.check_output(
        ["node", "-e", """const bank = require('./native/cpu-registers.js').forMachine(40);
console.log(JSON.stringify(bank.names.map(name => [name, ...bank.aliases(name)])))"""],
        cwd=ROOT, text=True))
    register_table = "const ARM_REGISTER_NAMES: &[&[&str]] = &[" + ", ".join(
        "&" + json.dumps(group) for group in register_groups) + "];\n"
    roots = json.loads(subprocess.check_output(
        ["node", "-e", "console.log(JSON.stringify(require('./native/rtos-kernels.cjs').directTaskRoots))"],
        cwd=ROOT, text=True))
    task_table = "const TASK_ROOTS: &[(&str, &[&str])] = &[" + ", ".join(
        f"({json.dumps(root)}, &{json.dumps(markers)})" for root, markers in roots) + "];\n"
    # Frame fields are private. Extend the module in the staging tree only.
    (src / "debug_image.rs").write_text((SRC / "debug_image.rs").read_text() + "\n" +
                                      (ROOT / "scripts/insight-frame.rs").read_text() + "\n" + register_table + task_table)
    # Keep the adapter's DWARF fixes reviewable without editing the sibling checkout.
    for patch in ("insight-task-roots.patch", "insight-dwarf.patch", "insight-frame-base.patch",
                  "insight-arm-frames.patch", "insight-declarations.patch", "insight-edit-locations.patch",
                  "insight-line-stops.patch"):
        subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "-i", str(ROOT / "scripts" / patch)],
                       cwd=src, check=True)
    shutil.copyfile(ROOT / "scripts/insight-debug.rs", src / "lib.rs")
    target = "wasm32-unknown-unknown"
    subprocess.run(["cargo", "build", "--release", "--locked", "--offline", "--target", target,
                    "--target-dir", str(work / "target"), "--manifest-path", str(work / "Cargo.toml")],
                   cwd=INSIGHT, check=True)
    shutil.copyfile(work / "target" / target / "release/probex_web_debug.wasm", DEST)
    shutil.copyfile(INSIGHT / "LICENSE", DEST.with_name("insight-license.txt"))
    print(DEST, DEST.stat().st_size)
