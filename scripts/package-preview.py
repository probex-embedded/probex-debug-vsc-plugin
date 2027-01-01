"""Build the local VS Code preview without npm downloads or marketplace access."""

import argparse
import hashlib
import io
import json
import re
from pathlib import Path
from xml.etree.ElementTree import Element, SubElement, tostring
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parent.parent


def manifest(pkg, platform):
    root = Element("PackageManifest", Version="2.0.0",
                   xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011")
    meta = SubElement(root, "Metadata")
    SubElement(meta, "Identity", Language="en-US", Id=pkg["name"],
               Version=pkg["version"], Publisher=pkg["publisher"], TargetPlatform=platform)
    messages = json.loads((ROOT / "package.nls.json").read_text(encoding="utf-8"))
    SubElement(meta, "DisplayName").text = messages["extension.name"]
    SubElement(meta, "Description").text = messages["extension.description"]
    SubElement(meta, "License").text = "extension/LICENSE"
    SubElement(meta, "Tags").text = ",".join(pkg["keywords"])
    SubElement(meta, "Categories").text = ",".join(pkg["categories"])
    SubElement(meta, "GalleryFlags").text = "Public Preview" if pkg.get("preview") else "Public"
    if pkg.get("icon"):
        SubElement(meta, "Icon").text = "extension/" + pkg["icon"]
    props = SubElement(meta, "Properties")
    for key, value in {
        "Engine": pkg["engines"]["vscode"],
        "Source": pkg["repository"]["url"].removesuffix(".git"),
        "ExecutesCode": "true",
        "ExtensionKind": "workspace",
    }.items():
        SubElement(props, "Property", Id="Microsoft.VisualStudio.Code." + key, Value=value)
    SubElement(SubElement(root, "Installation"), "InstallationTarget", Id="Microsoft.VisualStudio.Code")
    SubElement(root, "Dependencies")
    assets = SubElement(root, "Assets")
    asset_list = [("Code.Manifest", "package.json"), ("Services.Content.Details", "MARKETPLACE.md"),
                  ("Services.Content.License", "LICENSE"),
                  ("Services.Content.Changelog", "CHANGELOG.md")]
    if pkg.get("icon"):
        asset_list.append(("Services.Icons.Default", pkg["icon"]))
    for kind, filename in asset_list:
        SubElement(assets, "Asset", Type="Microsoft.VisualStudio." + kind,
                   Path="extension/" + filename, Addressable="true")
    return tostring(root, encoding="utf-8", xml_declaration=True)


def content_types(files):
    root = Element("Types", xmlns="http://schemas.openxmlformats.org/package/2006/content-types")
    types = {"vsixmanifest": "text/xml", "json": "application/json", "md": "text/markdown",
             "svg": "image/svg+xml", "png": "image/png", "js": "text/javascript",
             "cjs": "text/javascript", "css": "text/css", "html": "text/html", "woff2": "font/woff2",
             "c": "text/plain", "h": "text/plain", "txt": "text/plain",
             "sh": "text/plain", "ld": "text/plain", "map": "text/plain",
             "wasm": "application/wasm", "csv": "text/csv", "jsonl": "application/x-ndjson"}
    SubElement(root, "Override", PartName="/extension/LICENSE", ContentType="text/plain")
    for ext in sorted({p.suffix[1:] for p in files if p.suffix} | {"vsixmanifest"}):
        SubElement(root, "Default", Extension=ext, ContentType=types.get(ext, "application/octet-stream"))
    return tostring(root, encoding="utf-8", xml_declaration=True)


def gallery_page(pkg):
    # Keep source Markdown usable offline. The gallery renders outside the VSIX.
    repo = pkg["repository"]["url"].removesuffix(".git")
    tag = "v" + pkg["version"]
    images = repo.replace("https://github.com/", "https://raw.githubusercontent.com/") + "/" + tag
    page = (ROOT / "MARKETPLACE.md").read_text(encoding="utf-8")
    def absolute(match):
        target = match[1]
        if not (ROOT / target).is_file():
            raise ValueError("Missing gallery file: " + target)
        prefix = images if target.endswith(".png") else f"{repo}/blob/{tag}"
        return f"]({prefix}/{target})"
    return re.sub(r"\]\((?!https://)([^)]+)\)", absolute, page).encode()


def release_file(source, pkg):
    if source == ROOT / "MARKETPLACE.md":
        return gallery_page(pkg)
    if source == ROOT / "README.md":
        # The guide is also installed at the extension root, one level above docs.
        return (ROOT / "docs/USER_GUIDE.md").read_bytes().replace(b"](acp.md)", b"](docs/acp.md)")
    if source.name not in ("package.json", "package.nls.json", "package.nls.zh.json"):
        return source.read_bytes()
    data = json.loads(source.read_text(encoding="utf-8"))
    dev = {"quick", "example", "hardwareExample", "standalone"}
    if source.name == "package.json":
        data.pop("scripts", None)
        data.pop("devDependencies", None)
        data["activationEvents"].remove("workspaceContains:.probex-demo")
        contributes = data["contributes"]
        for items in [contributes["commands"], *contributes["menus"].values()]:
            items[:] = [item for item in items if item.get("command", "").partition(".")[2].split(".")[0] not in dev]
        for debugger in contributes["debuggers"]:
            for schema in debugger["configurationAttributes"].values():
                schema["properties"].pop("profile", None)
    else:
        for key in ["debugger.profile", *("cmd." + name for name in dev)]:
            data.pop(key, None)
    return json.dumps(data, ensure_ascii=False, indent=2).encode()


def build(platform="linux-x64"):
    pkg = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    runtime_dir = ROOT / "native/runtime" / platform
    suffix = ".exe" if platform.startswith("win32-") else ""
    runtime = runtime_dir / ("probex-mcp" + suffix)
    if not (runtime_dir / ("probex-swo" + suffix)).is_file():
        raise SystemExit("Missing passive SWO receiver: run scripts/build-swo.py " + platform)
    if not runtime.is_file():
        raise SystemExit("Missing built-in ProbeX runtime: run scripts/bundle-runtime.py")
    if hashlib.sha256(runtime.read_bytes()).hexdigest() != json.loads((runtime_dir / "manifest.json").read_text())["sha256"]:
        raise SystemExit("Bundled runtime differs from its checked manifest")
    if not (ROOT / "native/insight-debug.wasm").is_file():
        raise SystemExit("Missing built-in Insight engine: run scripts/bundle-debug.py")
    entries = ["package.json", "package.nls.json", "package.nls.zh.json", pkg["main"],
               "LICENSE", "MARKETPLACE.md", "README.md", "CHANGELOG.md", "THIRD_PARTY.md",
               "docs/USER_GUIDE.md", "docs/portability/README.md", "docs/acp.md"]
    files = {ROOT / name for name in entries}
    for pattern in ["native/**/*", "docs/marketplace/*.png", "prototype/assets/*"]:
        files.update(p for p in ROOT.glob(pattern) if p.is_file() and not p.is_symlink())
    # Shared libraries and styles used by native views, without the alternate workbench.
    for name in ("decoder.js", "elf.js", "i18n.js", "icons.js",
                 "inspect.css", "inspect.js", "messages.en.js", "scope.js", "session.js",
                 "style.css", "targets.js"):
        files.add(ROOT / "prototype" / name)

    files.discard(ROOT / "native/standalone.cjs")
    files = {p for p in files if not p.is_relative_to(ROOT / "native/runtime") or p.is_relative_to(runtime_dir)}

    # The extension stays at the current development version. A separate
    # content ID distinguishes review packages without inventing releases.
    dest = ROOT / "outputs" / "dev"
    if platform != "linux-x64":
        dest /= platform
    dest.mkdir(parents=True, exist_ok=True)
    buf = io.BytesIO()
    with ZipFile(buf, "w") as archive:
        # Fixed timestamps make rebuilds of the same sources byte-identical.
        def add(name, data):
            item = ZipInfo(name)
            item.external_attr = (0o100755 if name.endswith(("/probex-mcp", "/probex-swo", "/build.sh")) else 0o100644) << 16
            archive.writestr(item, data, compress_type=ZIP_DEFLATED)

        add("[Content_Types].xml", content_types(files))
        add("extension.vsixmanifest", manifest(pkg, platform))
        for source in sorted(files):
            data = release_file(source, pkg)
            add("extension/" + source.relative_to(ROOT).as_posix(), data)
    payload = buf.getvalue()
    sha = hashlib.sha256(payload).hexdigest()
    build = "dev-" + sha[:10]
    out = dest / f"{pkg['name']}-{pkg['version']}-{build}.vsix"
    out.write_bytes(payload)
    manifest_path = dest / "latest.json"
    tmp = manifest_path.with_suffix(".tmp")
    tmp.write_text(json.dumps({"version": pkg["version"], "platform": platform, "build": build, "file": out.name,
                              "sha256": sha}, indent=2) + "\n")
    tmp.replace(manifest_path)
    print(out)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--platform", choices=("linux-x64", "linux-arm64", "win32-x64", "win32-arm64", "darwin-arm64", "darwin-x64"), default="linux-x64")
    build(parser.parse_args().platform)
