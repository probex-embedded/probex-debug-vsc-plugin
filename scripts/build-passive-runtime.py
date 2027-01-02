"""Build ProbeX MCP with optional passive, deferred JTAG attach in /tmp.

Usage: python3 scripts/build-passive-runtime.py [--test] [--platform linux-x64|linux-arm64|win32-x64|win32-arm64|darwin-arm64|darwin-x64] [../probex-host-tools]
A compatible patch base is probex-host-tools f586379 (probex-backend ec1c9c8).
The backend provides APv2 memory, point groups and FLM stack-limit handling.
Pass the printed workspace to scripts/bundle-runtime.py separately to install.
This script never edits the source checkout or opens a hardware session.
"""
import argparse
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import mkdtemp

ROOT = Path(__file__).resolve().parent.parent
PLATFORMS = {
    "linux-x64": "x86_64-unknown-linux-musl",
    "linux-arm64": "aarch64-unknown-linux-musl",
    "win32-x64": "x86_64-pc-windows-gnu",
    "win32-arm64": "aarch64-pc-windows-msvc",
    "darwin-arm64": "aarch64-apple-darwin",
    "darwin-x64": "x86_64-apple-darwin",
}


def patch(engine):
    source = engine.read_text()

    def replace(before, after):
        nonlocal source
        if source.count(before) != 1:
            raise RuntimeError("Review upstream SessionEngine change: " + before)
        source = source.replace(before, after)

    # Latch at spawn. Deferred sessions have no interface_info yet. An explicit
    # complete_attach fills that cache, but must not enable automatic recovery.
    replace("    fn run(&mut self) {", """    fn run(&mut self) {
        let passive_attach = self.mode == SessionMode::Riscv
            && self.core_session.interface_info().is_none()
            && std::env::var_os("PROBEX_PASSIVE_ATTACH").as_deref()
                == Some(std::ffi::OsStr::new("1"));""")
    replace("        self.poll_stop_state();\n\n        loop {", """        if !passive_attach {
            self.poll_stop_state();
        }

        loop {""")
    replace("            let command = match self.command_rx.recv_timeout(interval) {", """            let next = if passive_attach {
                self.command_rx.recv().map_err(|_| RecvTimeoutError::Disconnected)
            } else {
                self.command_rx.recv_timeout(interval)
            };
            let command = match next {""")
    replace("if !diagnostic && self.last_poll.elapsed() >= interval {",
            "if !passive_attach && !diagnostic && self.last_poll.elapsed() >= interval {")
    replace("let check_now = result.is_ok() && self.expedited_poll();",
            "let check_now = !passive_attach && result.is_ok() && self.expedited_poll();")
    if source.count("self.poll_stop_state();") != 4:
        raise RuntimeError("Review new SessionEngine polling sites")
    # DM wait normally returns a basic observation without trigger evidence.
    # Only pay for the backend's full attribution when a data trigger is armed.
    # Full and expedited events already do this once. Keep plain F10 fast.
    replace("StopEvidence::Basic(registers) => self.basic_stop_event(at, registers),",
            "StopEvidence::Basic(registers) => self.wait_stop_event(at, registers),")
    replace("let stop = self.basic_stop_event(at, Some(regs));",
            "let stop = self.wait_stop_event(at, Some(regs));")
    marker = "    fn expedited_stop_event("
    replace(marker, """    fn wait_stop_event(&mut self, at: u64, regs: Option<StopRegisters>) -> StopEvent {
        use probex_proto::BreakpointKind::{WatchAccess, WatchRead, WatchWrite};
        let mut event = self.basic_stop_event(at, regs);
        if event.reason == probex_proto::StopReason::TriggerHit
            && self.core_session.list_breakpoints_with_slots().iter()
                .any(|(_, kind, _)| matches!(kind, WatchAccess | WatchRead | WatchWrite))
        {
            event.attribution = self.attribution_for(event.reason, event.pc);
        }
        event
    }

""" + marker)
    engine.write_text(source)


def patch_probe_queue(work):
    # Same sequence as ProbeX's session_sampler_hil. A new owner can inherit
    # replies from a dead sampler, including a HELLO already queued behind
    # those replies. Never resend the last command or reset the MCU.
    runtime = work / "crates/probex-runtime/src/runtime.rs"
    source = runtime.read_text()
    anchor = "const USB_TIMEOUT: Duration = Duration::from_secs(5);"
    opening = """        core_session.set_flash_recovery_store(&flash_recovery_dir(), &probe.recovery_identity())?;
        core_session.init().map_err(SessionError::from)?;"""
    if source.count(anchor) != 1 or source.count(opening) != 1:
        raise RuntimeError("Review upstream session initialization")
    runtime.write_text(source.replace(anchor, anchor + """

pub(crate) fn init_probe_session(session: &mut probex_core::Session) -> Result<(), SessionError> {
    let dropped = session.drain_queued().map_err(SessionError::from)?;
    if dropped != 0 {
        eprintln!("ProbeX: discarded {dropped} queued responses before HELLO");
    }
    session.init().map_err(SessionError::from)?;
    Ok(())
}
""").replace(opening, opening.splitlines()[0] + "\n        init_probe_session(&mut core_session)?;"))

    # Keep the upstream frame parser. The normal USB timeout is five seconds.
    # Limit the idle interval only during this pre-HELLO read, and restore it
    # on every return path. Proxies already have their own short deadline.
    transport = work / "third_party/probex-backend/crates/probex-transport-native/src/usb.rs"
    source = transport.read_text()
    before = """        let is_proxy = self.reader.is_stream_proxy();
        if is_proxy {
            self.reader.set_read_timeout(Duration::from_millis(5));
        }"""
    after = """        if is_proxy {
            self.reader.set_read_timeout(self.read_timeout);
        }"""
    if source.count(before) != 1 or source.count(after) != 1:
        raise RuntimeError("Review upstream native queue drain")
    transport.write_text(source.replace(before, """        let quiet_ms = if self.reader.is_stream_proxy() { 5 } else { 30 };
        self.reader.set_read_timeout(Duration::from_millis(quiet_ms));""").replace(
        after, "        self.reader.set_read_timeout(self.read_timeout);"))


def verify_polling(work, env, platform):
    # Exercise the actual session worker with the upstream in-memory transport.
    # After explicit discovery a cached query, even after two poll periods,
    # must not have caused an implicit GET_HART_STATUS (0x07).
    scripted = work / "crates/probex-runtime/src/engine/scripted.rs"
    marker = "impl TunnelTransport for Scripted {"
    source = scripted.read_text()
    if source.count(marker) != 1:
        raise RuntimeError("Review scripted session transport")
    scripted.write_text(source.replace(marker, marker + """
    fn drain_queued(&mut self) -> Result<usize, TransportError> {
        if let Some(sent) = &self.sent { let _ = sent.send(Vec::new()); }
        Ok(2)
    }
"""))
    with scripted.open("a") as tests:
        tests.write(r"""
#[test]
fn vscode_passive_defer_and_normal_baselines() {
    use super::EngineCommand;
    use std::sync::mpsc::sync_channel;
    use std::time::Duration;
    for deferred in [true, false] {
        let passive = deferred && std::env::var("PROBEX_PASSIVE_ATTACH").as_deref() == Ok("1");
        let (transport, log) = Scripted::recording(vec![
            hello(),
            configure(),
            interface_info(),
            dm_info(),
            hart(7, false),
            hart(7, false),
            hart(7, false),
            hart(7, false),
        ]);
        let mut session = Session::new(Box::new(transport));
        crate::runtime::init_probe_session(&mut session).unwrap();
        assert!(log.try_recv().unwrap().is_empty(), "drain before HELLO");
        if deferred {
            session.configure_transport_pins(1, 10_000_000).unwrap();
        } else {
            session.configure_transport(1, 10_000_000).unwrap();
        }
        let (mut engine, _events) = engine(session);
        let (tx, rx) = sync_channel(1);
        engine.command_rx = rx;
        let join = std::thread::spawn(move || engine.run());
        if deferred {
            let (respond_to, res) = sync_channel(1);
            tx.send(EngineCommand::CompleteAttach { respond_to })
                .unwrap();
            res.recv_timeout(Duration::from_secs(1)).unwrap().unwrap();
        }
        let (respond_to, res) = sync_channel(1);
        tx.send(EngineCommand::InterfaceCapabilities { respond_to }).unwrap();
        assert!(res.recv_timeout(Duration::from_secs(1)).unwrap().unwrap().is_some());
        std::thread::sleep(Duration::from_millis(250));
        let (respond_to, res) = sync_channel(1);
        tx.send(EngineCommand::GetStopSnapshot { respond_to })
            .unwrap();
        res.recv_timeout(Duration::from_secs(1)).unwrap().unwrap();
        let trace: Vec<_> = log.try_iter().map(|p| p[0]).collect();
        println!(
            "defer={deferred} passive={passive} baseline + 250ms + cached command: {trace:x?}"
        );
        if passive {
            assert_eq!(trace, vec![1, 0x21, 1, 5]);
            let (respond_to, res) = sync_channel(1);
            tx.send(EngineCommand::ObserveStop {
                respond_to,
                deadline: Instant::now() + Duration::from_secs(1),
            })
            .unwrap();
            res.recv_timeout(Duration::from_secs(1)).unwrap().unwrap();
            let explicit: Vec<_> = log.try_iter().map(|p| p[0]).collect();
            println!("foreground observe: {explicit:x?}");
            assert_eq!(explicit, vec![7]);
        } else {
            assert!(trace.iter().filter(|&&x| x == 7).count() >= 1);
        }
        drop(tx);
        join.join().unwrap();
    }
}
""")
    test_env = dict(env)
    if platform in ("win32-x64", "linux-arm64"):
        # Host proc-macros cannot be built with static-CRT or cross-linker RUSTFLAGS.
        test_env["RUSTFLAGS"] = f"--remap-path-prefix={work}=probex-host-tools"
    for value in ("1", "0"):
        subprocess.run(["cargo", "test", "--offline", "--locked", "-p", "probex-runtime",
                        *(["--target", PLATFORMS[platform]] if platform in ("linux-x64", "darwin-arm64", "darwin-x64") else []),
                        "--lib", "vscode_passive_defer_and_normal_baselines", "--", "--nocapture"],
                       cwd=work, env=dict(test_env, PROBEX_PASSIVE_ATTACH=value), check=True)


def patch_andes_access(source):
    # Reuse the backend's own instruction planner for both stop attribution
    # and executing past a watchpoint. Leave custom opcodes alone unless
    # the selected ELF advertises the Andes extension.
    text = source.read_text()
    marker = "    let opcode = word & 0x7f;"
    if text.count(marker) != 1:
        raise RuntimeError("Review upstream memory_access::decode")
    text = text.replace(marker, marker + """
    if xlen == 32 && matches!(opcode, 0x0b | 0x2b)
        && std::env::var_os("PROBEX_RV32_XANDES").as_deref() == Some(std::ffi::OsStr::new("1"))
    {
        use rv32_breakpoint_step::{plan, Effect};
        // gp=0 gives the signed displacement. The session reads the real x3.
        let (access, read) = match plan(0, &word.to_le_bytes(), &[0; 32], Default::default()).ok()? {
            Effect::Load(load) => (load.access(), true),
            Effect::Store(store) => (store.access(), false),
            Effect::Registers(_) => return None,
        };
        return Some(Access {
            base: 3,
            offset: i64::from(access.address as i32),
            size: access.width,
            read,
            write: !read,
        });
    }""")
    source.write_text(text)


def patch_monitor_api(tools):
    # The in-process runtime packs ReadRamWordsSba as little-endian Data.
    # Retain support for a Values response. Reject mismatched lengths here,
    # before zip can truncate the result. No retries or duplicate reads.
    memory = tools / "core_mem/memory.rs"
    src = memory.read_text()
    marker = "            IpcResponse::Values { values } => values,"
    if src.count(marker) != 1:
        raise RuntimeError("Review upstream ReadRamWordsSba result decoding")
    memory.write_text(src.replace(marker, """            IpcResponse::Data { data } if data.len() == addresses.len() * 4 =>
                data.chunks_exact(4).map(|b| u32::from_le_bytes([b[0],b[1],b[2],b[3]])).collect(),
            IpcResponse::Values { values } if values.len() == addresses.len() => values,
            IpcResponse::Values { .. } | IpcResponse::Data { .. } =>
                return Err(ToolError::runtime("memory_size", "SBA batch size mismatch", None)),"""))

    # Return the already cached DTMCS and interface flags with the response
    # for the FIRST explicit observation. No new discovery on passive open.
    session = tools / "probe_session/session.rs"
    src = session.read_text()
    # CompleteAttach already calls discover_target, just like configure_transport.
    # DmiDiscover is for explicit board scripts: it forces raw JTAG scans and
    # latches script_dmi_settings, bypassing the firmware's native DMI path.
    raw_discovery = """            let _ = ctx.client.request(&IpcRequest::TargetSetup {
                session: session_id,
                action: TargetSetup::DmiDiscover,
            });
"""
    if src.count(raw_discovery) != 1:
        raise RuntimeError("Review upstream deferred discovery")
    src = src.replace(raw_discovery, "").replace("SessionId, TargetSetup, TransportType,",
                                                   "SessionId, TransportType,")
    marker = '                Ok(IpcResponse::Ok) => Ok(json!({ "session_id": sid, "attached": true })),'
    if src.count(marker) != 1:
        raise RuntimeError("Review upstream complete_attach response")
    session.write_text(src.replace(marker, """                Ok(IpcResponse::Ok) => {
                    let iface = ctx.client.interface_info(session_id).ok().flatten();
                    Ok(json!({ "session_id": sid, "attached": true,
                        "interface": iface.as_ref().map(decode_interface_info) }))
                },"""))


def patch_cortex_points(work):
    # download_binding deliberately excludes banks with a dedicated debug
    # algorithm. Use the same part and geometry as cortex_patch::execute.
    patch_rs = work / "third_party/probex-backend/crates/probex-cortex/src/cortex_patch.rs"
    points = work / "crates/probex-cortex-points/src/lib.rs"
    src = patch_rs.read_text()
    begin = src.index("    let l = target.loader();", src.index("pub fn download_binding("))
    end = src.index("    if !p.valid()", begin)
    layout = src[begin:end]
    src = src[:begin] + """    let p = point_layout(d, b, part, &target);
""" + src[end:]
    src += """
fn point_layout(d: &Device, b: &Bank, part: u32, target: &DebugTarget) -> flash::Generic {
""" + layout + """    p
}

pub fn breakpoint_binding(c: &Catalog, d: &Device, b: &Bank) -> Result<flash::Generic, String> {
    let Some(target) = DebugTarget::resolve(c, d, b) else {
        return download_binding(c, d, b);
    };
    let (part, pages) = binding(&d.name)?;
    let p = point_layout(d, b, part, &target);
    if part != u32::from(target.part()) || pages != p.pages() {
        return Err("Debug loader bank mismatch".into());
    }
    Ok(p)
}
"""
    patch_rs.write_text(src)
    displace = patch_rs.with_name("displace.rs")
    code = displace.read_text()
    displace.write_text(code + "\n" + (ROOT / "scripts/cortex-controller-step.rs").read_text())
    src = points.read_text()
    if src.count("cortex_patch::download_binding(") != 1:
        raise RuntimeError("Review upstream Cortex breakpoint resolution")
    src = src.replace("cortex_patch::download_binding(", "cortex_patch::breakpoint_binding(")
    src = src.replace("(g.start()..g.base", "(probex_cortex::cortex_flash::code_start(g.part)..g.base")
    # Keep upstream displacement, journal planning, recovery and adaptive
    # heat exchange. Separate sector edits from logical breakpoint removal.
    def change(old, new):
        nonlocal src
        if src.count(old) != 1:
            raise RuntimeError("Review upstream Cortex point lifecycle: " + old)
        src = src.replace(old, new)

    change("arm.displace_flash_cached(&point.journal, pc, &mut self.cache)", """
            if probex_cortex::cortex_flash::generic(self.g.part).is_none() {
                arm.displace_controller(&point.journal, pc, &self.g.ram)
            } else {
                arm.displace_flash_cached(&point.journal, pc, &mut self.cache)
            }""")
    change("mod adaptive;", "mod adaptive;\nmod placement;")
    change("    stepping: Option<u32>,", """    stepping: Option<u32>,
    auto: std::collections::BTreeSet<u32>,
    dirty: bool,""")
    change("        stepping: None,", """        stepping: None,
        auto: Default::default(),
        dirty: false,""")
    change("use_fpb(pc, |a| arm.word(a))", "probex_cortex::cortex_points::free_fpb(|a| arm.word(a)).map(|n| n != 0)")
    change("        self.heat.track(pc);", """        self.auto.insert(pc);
        self.dirty = true;
        self.heat.track(pc);""")
    change("            self.heat.forget(address);\n            self.uncertain", """            self.heat.forget(address);
            self.auto.remove(&address);
            self.dirty = true;
            self.uncertain""")
    start = src.index("        let base = sector_base(self.g.part, address);", src.index("    fn edit("))
    end = src.index("    fn flush(", start)
    stage = src[start:end]
    forget = """        if !set {
            self.heat.forget(address);
        }
"""
    change(stage, """        self.stage(wire, address, set)?;
        if !set {
            self.heat.forget(address);
            self.auto.remove(&address);
        }
        Ok(())
    }
""")
    src += """
impl FlashPoints {
    fn stage(&mut self, wire: &mut dyn CortexWire, address: u32, set: bool) -> Result<(), String> {
""" + stage.replace(forget, "") + "}\n"
    change("""        if self.pending.is_empty() {
            return Ok(false);""", """        let moved = self.place(wire)?;
        if self.pending.is_empty() {
            return Ok(moved);""")
    change("        let mut changed = false;", "        let mut changed = moved;")
    change("        self.stage(wire, address, set)?;", "        self.stage(wire, address, set)?;\n        self.dirty = true;")
    # Only the fallback sector already needs reinsertion. Retain Insight's
    # native heat scorer and prohibit allocating another erase sector.
    adaptive = points.with_name("adaptive.rs")
    original = adaptive.read_text()
    peers = "self.tokens.keys().copied(), |b|"
    if original.count(peers) != 1:
        raise RuntimeError("Review Cortex fallback candidates")
    adaptive.write_text(original.replace(peers,
        "self.tokens.keys().copied().filter(|&p| sector_base(self.g.part, p) == base), |b|"))
    points.write_text(src)
    shutil.copyfile(ROOT / "scripts/cortex-placement.rs", points.with_name("placement.rs"))

    # An unavailable bank must never make ordinary hardware points unavailable.
    tools = work / "crates/probex-mcp/src/tools/core_mem/breakpoints.rs"
    text = tools.read_text()
    marker = ".map_err(ToolError::invalid_params)?;\n        let (base, size)"
    if text.count(marker) != 1:
        raise RuntimeError("Review upstream Flash loader selection")
    tools.write_text(text.replace(marker, """.map_err(|e| ToolError::runtime("flash_binding", e, None))?;
        let (base, size)"""))



def patch_rv_guard(work):
    engine = work / "crates/probex-runtime/src/engine"
    path = engine / "handlers.rs"
    src = path.read_text()
    start = src.index("    pub(super) fn handle_set_breakpoint(")
    end = src.index("    pub(super) fn handle_set_watchpoint(", start)
    part = src[start:end]
    if part.count("if result.is_err() {") != 1:
        raise RuntimeError("Review upstream breakpoint stop invalidation")
    # A full inventory returns before a trigger is written. Failed cleanup
    # carries a separate Protocol error and must still invalidate the stop.
    part = part.replace("if result.is_err() {", """if result.is_err() && !matches!(&result,
            Err(SessionError::Core(ProberError::BreakpointSlotExhausted))) {""")
    path.write_text(src[:start] + part + src[end:])
    tests = engine / "scripted.rs"
    rv_test = ROOT / "scripts/rv-placement-test.rs"
    if rv_test.is_file():
        tests.write_text(tests.read_text() + rv_test.read_text())


def patch_rv_points(work):
    patch_rv_guard(work)
    crates = work / "third_party/probex-backend/crates"
    mcp = work / "crates/probex-mcp/src"
    def replace(path, old, new):
        text = path.read_text()
        if text.count(old) != 1:
            raise RuntimeError("Review upstream RV placement: " + old)
        path.write_text(text.replace(old, new))

    flash = crates / "probex-core/src/session/flash_breakpoints.rs"
    flash.write_text(flash.read_text() + "\n" + (ROOT / "scripts/rv-point-rank.rs").read_text())
    heat = crates / "probex-cortex/src/cortex_points/heat.rs"
    replace(heat, "    fn remote(", """    pub fn score(&self, pc: u32) -> u16 {
        self.entries.get(&pc).map_or(0, |v| v.0)
    }
    pub fn remote(""")
    state = mcp / "state.rs"
    replace(state, "    pub(crate) flash_manifests:", """    pub(crate) rv_heat: BTreeMap<u64, probex_cortex::cortex_points::BreakpointHeat>,
    pub(crate) flash_manifests:""")
    for line, extra in [("flash_manifests: BTreeMap::new(),", "rv_heat: BTreeMap::new(),"),
                        ("self.flash_manifests.remove(&session);", "self.rv_heat.remove(&session);"),
                        ("self.flash_manifests.clear();", "self.rv_heat.clear();")]:
        replace(state, line, line + "\n        " + extra)

    directory = mcp / "tools/core_mem"
    bp = directory / "breakpoints.rs"
    shutil.copyfile(ROOT / "scripts/rv-placement.rs", directory / "rv-placement.rs")
    replace(bp, "fn software_breakpoint(", """#[path = "rv-placement.rs"]
mod rv_placement;
fn software_breakpoint(""")
    replace(bp, "    let point = match action {", """    if !arm && action == "rv_order" {
        return rv_placement::order(ctx, sid, args);
    }
    if !arm && action == "rv_hit" {
        rv_placement::choose(ctx, sid, args, true)?;
        return Ok(json!({"exchange":null}));
    }
    if !arm && action == "clear_bp" && bp_kind == "auto" {
        if let Some(heat) = ctx.rv_heat.get_mut(&sid) {
            heat.forget(parse::req_u32(args, "address")?);
        }
    }
    let point = match action {""")
    replace(bp, "                        return software_breakpoint(ctx, session_id, address);", """                        if args.get("sites").is_some() {
                            use rv_placement::Placement;
                            match rv_placement::choose(ctx, sid, args, false)? {
                                Placement::Exchange(cold) => return Ok(json!({"exchange":cold})),
                                Placement::HardwareOnly => return Ok(json!({"waiting_hardware":address})),
                                Placement::Flash => {}
                            }
                        }
                        if args["defer_flash"] == true {
                            return Ok(json!({"deferred":address}));
                        }
                        return software_breakpoint(ctx, session_id, address);""")
    replace(bp, '            Ok(json!({ "added": add.len(), "removed": remove.len() }))', """
            if bp_kind == "auto" {
                if let Some(heat) = ctx.rv_heat.get_mut(&sid) {
                    for pc in &remove { heat.forget(*pc); }
                }
            }
            Ok(json!({ "added": add.len(), "removed": remove.len() }))""")
    schema = directory / "schemas.rs"
    replace(schema, '"disable_bp", "edit_flash_bp",', '"disable_bp", "rv_hit", "rv_order", "edit_flash_bp",')
    replace(schema, '                    "add_addrs":', '''                    "sites": {"type":"array","items":{"type":"object"}},
                    "misa": {"type":"integer"},
                    "defer_flash": {"type":"boolean"},
                    "add_addrs":''')

def build(host, test, platform="linux-x64"):
    work = Path(mkdtemp(prefix="probex-vscode-passive-", dir="/tmp" if os.name != "nt" else None))
    print("Isolated workspace", work, flush=True)
    for name in ["Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "LICENSE", "THIRD_PARTY.md"]:
        shutil.copyfile(host / name, work / name)
    for name in ["crates", "cli", "third_party/probex-backend"]:
        shutil.copytree(host / name, work / name, ignore=shutil.ignore_patterns("target", ".git"))
    (work / "docs").mkdir()
    shutil.copyfile(host / "docs/dfp-flash-NOTICE.txt", work / "docs/dfp-flash-NOTICE.txt")
    patch(work / "crates/probex-runtime/src/engine/mod.rs")
    patch_probe_queue(work)
    for patch_name in ("arm-memory-width.patch", "rv-memory-width.patch", "apv2-rtt.patch"):
        subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                        str(ROOT / "scripts" / patch_name)], cwd=work, check=True)
    patch_cortex_points(work)
    patch_rv_points(work)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/apv2-flash.patch")], cwd=work, check=True)
    patch_monitor_api(work / "crates/probex-mcp/src/tools")
    patch_andes_access(work / "third_party/probex-backend/crates/probex-core/src/session/memory_access.rs")
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/apv2-session.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/apv2-workspace.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/apv2-flm-batch.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/apv2-probe.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/apv2-transaction.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/dfp-debug.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/flash-context.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/flash-image.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/owned-points.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/rv-triggers.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/dwt-receipt.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/arm-jtag-dfp.patch")], cwd=work, check=True)
    # The pinned backend predates APv2 STRICT_DUMP. A newer checkout can
    # already provide the same API.
    arm = work / "third_party/probex-backend/crates/probex-core/src/session/arm.rs"
    if "pub fn arm_apv2_periodic_dump_strict(" not in arm.read_text():
        subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                        str(ROOT / "scripts/apv2-strict-backend.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/apv2-periodic.patch")], cwd=work, check=True)
    # ProbeX backend 5c9d5bc APv2 routes and negotiated Arm monitoring.
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/arm-apv2-block.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/apv2-paced.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/flash-session.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/flash-progress.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/scope-stream.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/shared-capture.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/region-rtt.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/frame-service.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/rv-frame-service.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/bus-service.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/apv2-rtt-gaps.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/rv-shared.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/hpm-xpi-flash.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/scope-tail.patch")], cwd=work, check=True)
    subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "--forward", "-i",
                    str(ROOT / "scripts/rv-slots.patch")], cwd=work, check=True)
    profiles = work / "third_party/probex-backend/crates/probex-targets/vscode-xpi.json"
    profiles.write_bytes(subprocess.check_output(["node", ROOT / "scripts/hpm-xpi-profiles.cjs"]))
    shutil.copyfile(ROOT / "scripts/xpi-patch-loader.bin",
                    work / "third_party/probex-backend/flashloader/unified/xpi-patch-loader.bin")
    env = dict(os.environ, CARGO_TARGET_DIR=str(work / "target"), CARGO_PROFILE_DEV_DEBUG="0",
               CARGO_INCREMENTAL="0", RUSTFLAGS=f"--remap-path-prefix={work}=probex-host-tools")
    env.pop("PROBEX_BUNDLE_VERSION", None)
    env["CARGO_PROFILE_RELEASE_STRIP"]="none"
    cmd = ["cargo", "build", "--release", "--locked", "--offline", "-p", "probex-mcp",
           "--features", "cortex-m-bundled,http", "--target", PLATFORMS[platform]]
    if platform == "win32-x64":
        env["RUSTFLAGS"] += " -C target-feature=+crt-static"
        env.setdefault("CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER", "x86_64-w64-mingw32-gcc")
    elif platform == "win32-arm64":
        env["RUSTFLAGS"] += " -C target-feature=+crt-static"
        env["CARGO_PROFILE_RELEASE_STRIP"] = "symbols"
    elif platform == "linux-x64":
        if env.get("PROBEX_MUSL_SYSROOT"):
            env["RUSTFLAGS"] += " --sysroot=" + env["PROBEX_MUSL_SYSROOT"]
    elif platform == "linux-arm64":
        env["RUSTFLAGS"] += " -C linker=rust-lld -C target-feature=+crt-static"
        env["CARGO_PROFILE_RELEASE_STRIP"] = "symbols"
    elif platform.startswith("darwin-"):
        env.setdefault("MACOSX_DEPLOYMENT_TARGET", "11.0")
    subprocess.run(cmd, cwd=work, env=env, check=True)
    if test:
        shutil.copytree(host / "flashloader", work / "flashloader")
        verify_polling(work, env, platform)
    print("For packaging: python3 scripts/bundle-runtime.py --platform", platform, work)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host", type=Path, nargs="?", default=ROOT.parent / "probex-host-tools")
    parser.add_argument("--test", action="store_true", help="verify passive and normal sessions with scripted transport")
    parser.add_argument("--platform", choices=tuple(PLATFORMS), default="linux-x64")
    args = parser.parse_args()
    build(args.host.resolve(), args.test, args.platform)
