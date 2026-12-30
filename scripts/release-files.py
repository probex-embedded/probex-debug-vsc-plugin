"""Copy reviewed VSIXs locally. Only explicit gallery mode reads public tag assets."""
import json
from pathlib import Path
import re
import shutil
import sys
from urllib.request import urlopen
from xml.etree import ElementTree
from zipfile import ZipFile

root = Path(__file__).resolve().parents[1]
pkg = json.loads((root / 'package.json').read_text(encoding='utf-8'))
platform, dest = sys.argv[1], Path(sys.argv[2])
platforms = ('linux-x64', 'win32-x64', 'darwin-arm64', 'darwin-x64')
checked_gallery = False
for target in platforms:
    output = dest / f"{pkg['name']}-{pkg['version']}-{target}.vsix"
    if platform == target:
        folder = root / 'outputs/dev'
        if target != 'linux-x64':
            folder /= target
        summary = json.loads((folder / 'latest.json').read_text())
        dest.mkdir(exist_ok=True, parents=True)
        shutil.copyfile(folder / summary['file'], output)
    elif platform != 'gallery':
        continue
    elif not output.is_file():
        raise SystemExit(f"Missing release package: {output}")
    with ZipFile(output) as archive:
        metadata = ElementTree.fromstring(archive.read('extension.vsixmanifest')).find('{*}Metadata')
        flags = (metadata.findtext('{*}GalleryFlags') or '').split()
        if 'Public' not in flags:
            raise SystemExit(f'Missing Public gallery flag in {output}')
        if metadata.find('{*}Identity').get('TargetPlatform') != target:
            raise SystemExit(f'Unexpected target platform in {output}')
        manifest = json.loads(archive.read('extension/package.json'))
        if any(manifest[key] != pkg[key] for key in ('publisher', 'name', 'version')):
            raise SystemExit(f'Unexpected extension identity in {output}')
        page = archive.read('extension/MARKETPLACE.md').decode()
    if platform == 'gallery' and not checked_gallery:
        checked_gallery = True
        for url in set(re.findall(r'\]\((https://[^)]+)\)', page)):
            with urlopen(url, timeout=20) as response:
                if url.endswith('.png') and not response.read(8).startswith(b'\x89PNG\r\n\x1a\n'):
                    raise SystemExit(f'No public image at {url}')
if platform not in (*platforms, 'gallery'):
    raise SystemExit('Unknown release target')
