"""Verify a VSIX in a fresh directory. Only uses the packaged stdio tool inventory.
For a Windows cross-build set WINELOADER and put MinGW binutils on PATH.
"""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import re
import runpy
import tempfile
from xml.etree import ElementTree
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parent.parent
runtime = runpy.run_path(str(ROOT / "scripts/bundle-runtime.py"))


def check(platform, backend=None):
    dest = ROOT / "outputs/dev"
    if platform != "linux-x64":
        dest /= platform
    summary = json.loads((dest / "latest.json").read_text())
    assert summary["platform"] == platform
    vsix = dest / summary["file"]
    digest = sha256(vsix.read_bytes()).hexdigest()
    assert digest == summary["sha256"] and summary["build"] == "dev-" + digest[:10]
    print(platform, vsix.name, vsix.stat().st_size, "bytes", digest)
    with ZipFile(vsix) as z:
        assert not z.testzip()
        assert len(z.namelist()) == len(set(z.namelist()))
        identity = ElementTree.fromstring(z.read("extension.vsixmanifest")).find(".//{*}Identity")
        package = json.loads(z.read("extension/package.json"))
        assert identity.attrib["TargetPlatform"] == platform
        assert identity.attrib["Version"] == summary["version"] == package["version"]
        assert identity.attrib["Id"] == package["name"] and identity.attrib["Publisher"] == package["publisher"]
        manifest_xml = ElementTree.fromstring(z.read("extension.vsixmanifest"))
        assets = {a.attrib["Type"]: a.attrib["Path"] for a in manifest_xml.findall(".//{*}Asset")}
        for kind in ("License", "Details", "Changelog"):
            assert z.getinfo(assets["Microsoft.VisualStudio.Services.Content." + kind]).file_size
        assert manifest_xml.find(".//{*}License").text == assets["Microsoft.VisualStudio.Services.Content.License"]
        assert z.read("extension/LICENSE") == (ROOT / "LICENSE").read_bytes()
        if package.get("icon"):
            icon_el = manifest_xml.find(".//{*}Icon")
            assert icon_el is not None and icon_el.text == "extension/" + package["icon"]
            assert z.getinfo("extension/" + package["icon"]).file_size > 0
        assert not package.get("extensionDependencies") and not package.get("dependencies")
        entries = {k.removeprefix("extension/") for k in z.namelist() if k.startswith("extension/")}
        release_file = runpy.run_path(str(ROOT / "scripts/package-preview.py"))["release_file"]
        assert not any(c["command"].split(".")[1] in {"quick", "example", "hardwareExample", "standalone"}
                       for c in package["contributes"]["commands"])
        for name in entries:
            assert name and not name.startswith(("/", "tests/", "scripts/", "outputs/", "fixtures/", "motor-control/", "hpm5151-"))
            assert ".." not in Path(name).parts
            assert z.read("extension/" + name) == release_file(ROOT / name, package), name
        expected = {p.relative_to(ROOT).as_posix() for p in (ROOT / "native").rglob("*") if p.is_file() and
                    not p.is_symlink() and (not p.is_relative_to(ROOT / "native/runtime")
                                            or p.is_relative_to(ROOT / "native/runtime" / platform))}
        expected.discard("native/standalone.cjs")
        assert "prototype/demo-peripherals.js" not in entries
        assert expected == {f for f in entries if f.startswith("native/")}
        # Only relative links are rewritten to versioned repository assets.
        external = set(re.findall(r"\]\((https://[^)]+)\)", (ROOT / "MARKETPLACE.md").read_text(encoding="utf-8")))
        for page in ("extension/README.md", assets["Microsoft.VisualStudio.Services.Content.Details"]):
            for link in re.findall(r"\]\(([^)]+)\)", z.read(page).decode()):
                if page != "extension/README.md":
                    if link in external:
                        continue
                    assert link.startswith("https://")
                    link = link.split("/v" + package["version"] + "/", 1)[1]
                assert link in entries or any(name.startswith(link + "/") for name in entries), link
        prefix = "extension/native/runtime/" + platform + "/"
        report = json.loads(z.read(prefix + "manifest.json"))
        filename = "probex-mcp" + (".exe" if platform.startswith("win32-") else "")
        exe = prefix + filename
        for license_file in ("LICENSE.txt", "THIRD_PARTY.md", "NOTICES.txt", "RUST-LIBRARY.html"):
            assert z.getinfo(prefix + license_file).file_size > 0, license_file
        assert z.getinfo("extension/prototype/assets/Insight-LICENSE.txt").file_size > 0
        assert set(report["embedded"]) == set(runtime["ASSETS"])
        assert report["profile"] == "release" and report["target"] == runtime["PLATFORMS"][platform]
        if not platform.startswith("win32-"):
            assert z.getinfo(exe).external_attr >> 16 & 0o111
            assert z.getinfo(prefix + "probex-swo").external_attr >> 16 & 0o111
        if platform.startswith("linux-"):
            assert report["static"] and not report["needed"]
        elif platform.startswith("darwin-"):
            expected_arch = "arm64" if platform == "darwin-arm64" else "x86_64"
            assert report.get("arch") == expected_arch
        elif platform == "win32-arm64":
            assert report.get("arch") == "arm64"
        with tempfile.TemporaryDirectory(prefix="probex-check-") as tmp:
            directory = Path(tmp) / "项目 校验"
            directory.mkdir()
            binary = directory / filename
            contents = z.read(exe)
            if backend:
                for relative, checksum in report["embedded"].items():
                    data = (backend / relative).read_bytes()
                    assert data and data in contents and sha256(data).hexdigest() == checksum, relative
                print("All firmware and catalog payloads match the backend byte for byte.")
            binary.write_bytes(contents)
            binary.chmod(0o755)
            assert runtime["inspect"](binary).items() <= report.items()
        print(len(entries), "files verified,", len(report["embedded"]), "embedded assets,", report["target"])
        print("System libraries", report["needed"])
        return {name: z.getinfo("extension/" + name).CRC for name in entries
                if not name.startswith("native/runtime/")}, report["embedded"]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--platform", choices=(*runtime["PLATFORMS"], "both", "all"), default="linux-x64")
    parser.add_argument("--backend", type=Path, help="ProbeX backend sources to compare with the embedded blobs")
    args = parser.parse_args()
    if not __debug__:
        raise SystemExit("Run without -O to enable verification")
    if args.platform == "both":
        linux = check("linux-x64", args.backend)
        windows = check("win32-x64", args.backend)
        assert linux == windows
        print("Common extension code and embedded firmware catalogs match on both platforms.")
    elif args.platform == "all":
        results = {p: check(p, args.backend) for p in runtime["PLATFORMS"]}
        first = next(iter(results.values()))
        for p, res in results.items():
            assert res == first, p
        print("Common extension code and embedded firmware catalogs match on all platforms.")
    else:
        check(args.platform, args.backend)

