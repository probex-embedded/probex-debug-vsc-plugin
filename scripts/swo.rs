// SPDX-License-Identifier: BSD-3-Clause
// Standalone passive lease. EOF (including extension host shutdown) drains
// pending capture bytes and releases the transport through ProbeX Runtime.
use probex_proto::DaemonPolicy;
use probex_runtime::RuntimeClient;
use std::{io::Read, sync::atomic::{AtomicBool, Ordering}};
static DONE: AtomicBool = AtomicBool::new(false);
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args_os().skip(1);
    let serial = args.next().ok_or("probe")?;
    let baud: u32 = args.next().ok_or("baud")?.to_string_lossy().parse()?;
    let output = args.next().ok_or("file")?;
    std::thread::spawn(|| {
        let _ = std::io::stdin().read(&mut [0]);
        DONE.store(true, Ordering::Release);
    });
    let client = RuntimeClient::open_with_policy(DaemonPolicy::Disabled)?;
    let report = client.record_swo(&serial.to_string_lossy(), baud, 0, std::path::Path::new(&output),
        |_| !DONE.load(Ordering::Acquire))?.ok_or("SWO unavailable on probe")?;
    println!("{}", report.bytes);
    Ok(())
}
