"""Build the passive receiver against the same local ProbeX runtime, without touching its checkout."""
from pathlib import Path
import shutil, subprocess, os, tempfile, sys
root=Path(__file__).resolve().parent.parent
host=root.parent/'probex-host-tools'
TARGETS={
    'linux-x64':'x86_64-unknown-linux-gnu',
    'linux-arm64':'aarch64-unknown-linux-musl',
    'win32-x64':'x86_64-pc-windows-gnu',
    'win32-arm64':'aarch64-pc-windows-msvc',
    'darwin-arm64':'aarch64-apple-darwin',
    'darwin-x64':'x86_64-apple-darwin',
}
platform=sys.argv[1]
target=TARGETS[platform]
darwin=platform.startswith('darwin-')
windows=platform.startswith('win32-')
with tempfile.TemporaryDirectory(prefix='pxswo-') as d:
    work=Path(d)
    for item in ['crates','third_party/probex-backend','cli']:
        shutil.copytree(host/item,work/item,ignore=shutil.ignore_patterns('target','.git'))
    for item in ['Cargo.toml','Cargo.lock','rust-toolchain.toml','LICENSE','THIRD_PARTY.md','docs/dfp-flash-NOTICE.txt']:
        (work/item).parent.mkdir(exist_ok=True)
        shutil.copyfile(host/item,work/item)
    shutil.copyfile(root/'scripts/swo.rs',work/'crates/probex-runtime/src/bin/probex-swo.rs')
    rustflags=f'--remap-path-prefix={d}=probex-host-tools'
    if not darwin:
        rustflags+=' -C target-feature=+crt-static'
    if platform=='linux-arm64':
        rustflags+=' -C linker=rust-lld'
    env=dict(os.environ,RUSTFLAGS=rustflags,CARGO_PROFILE_RELEASE_STRIP='symbols')
    if darwin:
        env.setdefault('MACOSX_DEPLOYMENT_TARGET','11.0')
    subprocess.run(['rustup','run','1.87.0','cargo','build','--release','--locked','--offline','-p','probex-runtime','--bin','probex-swo','--target',target],env=env,cwd=d,check=True)
    name='probex-swo'+('.exe' if windows else '')
    dest_dir=root/'native/runtime'/platform
    dest_dir.mkdir(parents=True,exist_ok=True)
    dest=dest_dir/name
    shutil.copy2(work/'target'/target/'release'/name,dest)
    if darwin and sys.platform=='darwin':
        subprocess.run(['codesign','-s','-','--force',str(dest)],check=True)
