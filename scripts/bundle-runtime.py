"""Package the Linux, Windows, or macOS ProbeX MCP with its offline HPM loaders.

First run python3 scripts/build-passive-runtime.py --test, then pass its
printed workspace to python3 scripts/bundle-runtime.py <workspace>.
Requires platform binutils (GNU binutils on Linux/Windows, Xcode CLT on macOS)
and the build's local Cargo cache. No USB sessions are opened. Run with --check
to test the already bundled runtime without Cargo.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform as py_platform
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parent.parent
PLATFORMS = {
    "linux-x64": "x86_64-unknown-linux-musl",
    "linux-arm64": "aarch64-unknown-linux-musl",
    "win32-x64": "x86_64-pc-windows-gnu",
    "win32-arm64": "aarch64-pc-windows-msvc",
    "darwin-arm64": "aarch64-apple-darwin",
    "darwin-x64": "x86_64-apple-darwin",
}
MACHO_MAGICS = (
    b"\xcf\xfa\xed\xfe", b"\xfe\xed\xfa\xcf",
    b"\xce\xfa\xed\xfe", b"\xfe\xed\xfa\xce",
    b"\xca\xfe\xba\xbe", b"\xbe\xba\xfe\xca",
)
EXE = "probex-mcp"
ASSETS = [
    "crates/probex-targets/boards.json",
    "crates/probex-targets/xpi_manifest.json",
    "crates/probex-targets/xpi-secondary.json",
    "flashloader/unified/manifests/hpm5151.json",
    "flashloader/unified/hpm_xpi_flash.bin",
    "flashloader/runtime/manifest.json",
    "flashloader/runtime/hpm_tiny_flash.bin",
]


def sha(data):
    return hashlib.sha256(data).hexdigest()


def inspect(exe):
    binary = exe.read_bytes()
    windows = exe.suffix == ".exe"
    darwin = not windows and binary[:4] in MACHO_MAGICS
    arch = None
    elf_arch = None
    if windows:
        if binary[:2] != b"MZ" or len(binary) < 0x40:
            raise RuntimeError("Expected Windows PE executable")
        pe_offset = int.from_bytes(binary[0x3c:0x40], "little")
        if binary[pe_offset:pe_offset + 4] != b"PE\0\0":
            raise RuntimeError("Expected Windows PE header")
        machine = int.from_bytes(binary[pe_offset + 4:pe_offset + 6], "little")
        arch = {0x8664: "x86_64", 0xaa64: "arm64"}.get(machine)
        if not arch:
            raise RuntimeError(f"Expected Windows x86_64 or ARM64 PE, got machine {hex(machine)}")
        if arch == "x86_64" and shutil.which("x86_64-w64-mingw32-objdump"):
            pe = subprocess.check_output(["x86_64-w64-mingw32-objdump", "-p", exe],
                                         text=True, env={**os.environ, "LC_ALL": "C"})
            libraries = sorted({dll.lower() for dll in re.findall(r"DLL Name: (\S+)", pe)})
        elif shutil.which("dumpbin"):
            pe = subprocess.check_output(["dumpbin", "/nologo", "/dependents", str(exe)],
                                         text=True, env={**os.environ, "LC_ALL": "C"})
            libraries = sorted({dll.lower() for dll in re.findall(r"^\s+([A-Za-z0-9._-]+\.dll)\s*$", pe, re.M)})
        elif shutil.which("llvm-objdump"):
            pe = subprocess.check_output(["llvm-objdump", "-p", str(exe)],
                                         text=True, env={**os.environ, "LC_ALL": "C"})
            libraries = sorted({dll.lower() for dll in re.findall(r"DLL Name: (\S+)", pe)})
        else:
            raise RuntimeError("Need objdump, dumpbin, or llvm-objdump to inspect Windows PE imports")
        system = {"kernel32", "msvcrt", "ntdll", "userenv", "ws2_32", "bcrypt", "bcryptprimitives",
                  "advapi32", "cfgmgr32", "ole32", "winusb", "api-ms-win-core-synch-l1-2-0"}
        extra = set(libraries) - {key + ".dll" for key in system}
        if extra:
            raise RuntimeError(f"Unexpected DLLs. Check whether they ship with Windows: {extra}")
    elif darwin:
        if sys.platform != "darwin":
            raise RuntimeError("macOS Mach-O binaries must be inspected on macOS")
        archs = subprocess.check_output(["lipo", "-archs", exe], text=True,
                                        env={**os.environ, "LC_ALL": "C"}).split()
        if len(archs) != 1 or archs[0] not in ("arm64", "x86_64"):
            raise RuntimeError(f"Expected single-arch macOS arm64 or x86_64 binary, got: {archs}")
        arch = archs[0]
        otool = subprocess.check_output(["otool", "-L", exe], text=True,
                                        env={**os.environ, "LC_ALL": "C"})
        libraries = sorted({
            line.strip().split(" (", 1)[0]
            for line in otool.splitlines()[1:]
            if line.strip()
        })
        extra = [lib for lib in libraries if not lib.startswith(("/usr/lib/", "/System/Library/Frameworks/"))]
        if extra:
            raise RuntimeError(f"Unexpected macOS dylibs. Check whether they ship with macOS: {extra}")
    else:
        elf = subprocess.check_output(["readelf", "-hldV", exe], env={**os.environ, "LC_ALL": "C"}, text=True)
        if "ELF64" not in elf:
            raise RuntimeError("Expected 64-bit Linux ELF")
        if "X86-64" in elf:
            elf_arch = "x86_64"
        elif "AArch64" in elf:
            elf_arch = "arm64"
        else:
            raise RuntimeError("Expected Linux x86_64 or AArch64 ELF")
        libraries = sorted(re.findall(r"Shared library: \[(.+?)\]", elf))
        if libraries or "Requesting program interpreter" in elf:
            raise RuntimeError(f"Expected static Linux executable, got dependencies: {libraries}")
    # The attach option is a compiled string that survives stripping. Reject
    # stock binaries before running them or replacing any bundled files.
    if b"PROBEX_PASSIVE_ATTACH" not in binary:
        raise RuntimeError(
            "probex-mcp 未编入 PROBEX_PASSIVE_ATTACH。请运行 python3 scripts/build-passive-runtime.py --test，"
            "再执行其输出的 python3 scripts/bundle-runtime.py 打包命令。"
        )
    if b"PROBEX_RV32_XANDES" not in binary:
        raise RuntimeError("请重新构建支持 Andes 访存指令的内置调试组件")
    if b"queued responses before HELLO" not in binary:
        raise RuntimeError("请重新构建支持 USB 断线后清理响应队列的内置调试组件")
    host_arm64 = py_platform.machine().lower() in ("arm64", "aarch64")
    if windows and arch == "arm64" and not host_arm64:
        print("Windows ARM64 PE verified offline (skipping execution on non-ARM64 host)")
        return {"sha256": sha(binary), "needed": libraries, "arch": "arm64"}
    if darwin and arch == "arm64" and not host_arm64:
        print("macOS ARM64 Mach-O verified offline (skipping execution on x86_64 host)")
        return {"sha256": sha(binary), "needed": libraries, "arch": "arm64"}
    # The only requests are a handshake and a tool inventory. Do not call
    # discovery, open a device or use a daemon, even when one is available.
    init = {"protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": {"name": "probex-vscode-offline-check", "version": "1"}}
    requests = [{"id": 1, "method": "initialize", "params": init},
                {"method": "notifications/initialized"},
                {"id": 2, "method": "tools/list", "params": {}}]
    payload = "".join(json.dumps(dict(jsonrpc="2.0", **msg)) + "\n" for msg in requests)
    with TemporaryDirectory() as work:
        local = shutil.copy2(exe, work)
        env = {"HOME": work, "PATH": "/usr/bin:/bin", "LC_ALL": "C"}
        if os.name == "nt":
            env = {**os.environ, "USERPROFILE": work, "HOME": work}
        command = [local]
        if windows and os.name != "nt":
            # Wine is a build-time check only. The extension launches the PE directly.
            env.update({k: v for k, v in os.environ.items() if k.startswith("WINE") or
                        k in ("DISPLAY", "XAUTHORITY", "LD_LIBRARY_PATH", "XDG_RUNTIME_DIR")})
            command.insert(0, os.environ.get("WINELOADER", "wine64"))
        elif elf_arch == "arm64" and not host_arm64:
            qemu = shutil.which("qemu-aarch64-static") or shutil.which("qemu-aarch64")
            if not qemu:
                raise RuntimeError("Install qemu-user-static to run offline handshake for linux-arm64 on x86_64")
            command.insert(0, qemu)
        args = [*command, "--transport", "stdio", "--daemon", "off",
                "--toolset", "debug", "--allow-flash-range", "none"]
        reply = subprocess.check_output(args, cwd=work, env=env, input=payload, text=True, timeout=90 if windows else 30)
        results = {r["id"]: r["result"] for r in map(json.loads, reply.splitlines()) if "id" in r}
        tools = {t["name"] for t in results[2]["tools"]}
        required = {"probe_discover", "session_open", "session_manage", "core_control",
                    "register_dump", "register_batch", "memory_read", "memory_write",
                    "breakpoints", "flash", "rtt", "periodic_dump", "symbols_load"}
        missing = {"probex_" + key for key in required} - tools
        if missing:
            raise RuntimeError(f"Runtime lacks tools: {sorted(missing)}")
        print(results[1]["serverInfo"], len(tools), "debug tools, offline handshake OK")
        version = subprocess.check_output([*command, "--version"], cwd=work, env=env, text=True, timeout=45).strip()
    if windows:
        info = {"version": version, "sha256": sha(binary), "needed": libraries}
        if arch == "arm64":
            info["arch"] = "arm64"
        return info
    if darwin:
        return {"version": version, "sha256": sha(binary), "needed": libraries, "arch": arch}
    return {"version": version, "sha256": sha(binary), "needed": libraries, "static": True}


def notices(host, backend, platform):
    # Keep upstream license texts, deduplicating byte-identical crate notices.
    files = [host / "docs/dfp-flash-NOTICE.txt",
             backend / "crates/rv32-breakpoint-step/vendor/softfloat-3e/COPYING.txt"]
    for pattern in ("*NOTICE*", "*LICENSE*"):
        files.extend(sorted((backend / "assets").glob(pattern)))
    texts = {f.read_text(encoding="utf-8"): [f.relative_to(host).as_posix()] for f in files}
    tree = subprocess.check_output(["cargo", "tree", "--offline", "--locked", "-p", EXE,
                                    "--features", "cortex-m-bundled,http", "--edges", "normal",
                                    "--target", PLATFORMS[platform],
                                    "--prefix", "none", "--format", "{p}|{l}"], cwd=host, text=True)
    cache = Path(os.getenv("CARGO_HOME", Path.home() / ".cargo")) / "registry/src"
    for row in sorted({line.removesuffix(" (*)") for line in tree.splitlines()}):
        package, terms = row.split("|", 1)
        if " (/" in package:  # Local BSD-3-Clause workspace crates share LICENSE.txt.
            continue
        name, version, *_ = package.split()
        crate = next(cache.glob(f"*/{name}-{version[1:]}"))
        licenses = sorted(f for f in crate.iterdir() if f.is_file() and
                          f.name.upper().startswith(("LICENSE", "COPYING", "NOTICE", "UNLICENSE")))
        if not licenses:
            if not terms:
                raise RuntimeError(f"Inspect licensing for {package}")
            texts.setdefault(f"License declared in Cargo.toml: {terms}\n", []).append(f"{package} ({terms})")
            continue
        for file in licenses:
            texts.setdefault(file.read_text(encoding="utf-8", errors="replace"), []).append(f"{package} ({terms}) / {file.name}")
    third_party = ["rust-mit.txt"]
    if platform == "win32-x64":
        third_party.append("mingw-w64.txt")
    elif platform in ("linux-x64", "linux-arm64"):
        third_party.append("musl-1.2.3.txt")
    for file in third_party:
        texts.setdefault((ROOT / "scripts/licenses" / file).read_text(encoding="utf-8"), []).append(file)
    return "\n\n".join("\n".join(labels) + "\n\n" + text for text, labels in texts.items())


def bundle(host, dest, platform, filename):
    backend = host / "third_party/probex-backend"
    windows = platform.startswith("win32-")
    darwin = platform.startswith("darwin-")
    original = host / "target" / PLATFORMS[platform] / "release" / filename
    dest.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=dest.parent) as temp:
        work = Path(temp)
        exe = work / filename
        if darwin:
            subprocess.run(["strip", "-x", "-o", exe, original], check=True)
            exe.chmod(0o755)
            # Stripping invalidates Mach-O signatures; Apple Silicon requires at least ad-hoc signing.
            subprocess.run(["codesign", "-s", "-", "--force", exe], check=True)
        elif platform in ("win32-arm64", "linux-arm64"):
            shutil.copy2(original, exe)
            exe.chmod(0o755)
        else:
            strip = "x86_64-w64-mingw32-strip" if windows else "strip"
            subprocess.run([strip, "--strip-unneeded", "-o", exe, original], check=True)
            exe.chmod(0o755)
        report = inspect(exe)
        if darwin:
            expected_arch = "arm64" if platform == "darwin-arm64" else "x86_64"
            if report.get("arch") != expected_arch:
                raise RuntimeError(f"Expected macOS {expected_arch} binary, got {report.get('arch')}")
        report.update(sourceSha256=sha(original.read_bytes()), target=PLATFORMS[platform], profile="release")
        report["embedded"] = {}
        binary = exe.read_bytes()
        for name in ASSETS:
            payload = (backend / name).read_bytes()
            if not payload or payload not in binary:
                raise RuntimeError(f"Embedded asset differs from the checkout: {name}")
            report["embedded"][name] = sha(payload)
        rust = Path(subprocess.check_output(["rustc", "--print", "sysroot"], cwd=host, text=True).strip())
        shutil.copyfile(rust / "share/doc/rust/COPYRIGHT-library.html", work / "RUST-LIBRARY.html")
        shutil.copyfile(host / "LICENSE", work / "LICENSE.txt")
        shutil.copyfile(host / "THIRD_PARTY.md", work / "THIRD_PARTY.md")
        (work / "NOTICES.txt").write_text(notices(host, backend, platform), encoding="utf-8")
        (work / "manifest.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        for file in work.iterdir():
            file.replace(dest / file.name)
        print(dest / filename, report["sha256"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host", type=Path, nargs="?", default=ROOT.parent / "probex-host-tools")
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--platform", choices=PLATFORMS, default="linux-x64")
    opts = parser.parse_args()
    dest = ROOT / "native/runtime" / opts.platform
    filename = EXE + (".exe" if opts.platform.startswith("win32-") else "")
    if opts.check:
        manifest = json.loads((dest / "manifest.json").read_text())
        if not inspect(dest / filename).items() <= manifest.items():
            raise RuntimeError("Installed runtime differs from its manifest")
    else:
        bundle(opts.host.resolve(), dest, opts.platform, filename)
