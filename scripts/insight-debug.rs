// SPDX-License-Identifier: BSD-3-Clause
// One instance per adapter. No host imports and no target I/O in the parser.
#![allow(dead_code, unused_imports)]
mod arm_context;
mod debug_eval;
mod debug_image;
use probex_step::thumb_step;
use debug_image::{Image, Metadata, Stop};
use serde_json::json;
use std::cell::RefCell;

#[derive(Default)]
struct Session {
    input: Vec<u8>,
    output: Vec<u8>,
    index: Option<(Image, Metadata)>,
    stop: Option<Stop>,
    tasks: std::collections::BTreeMap<u32, (Stop, u32, Vec<u8>)>,
    regs: Vec<u32>,
    stack: Vec<u8>,
}
thread_local! { static SESSION: RefCell<Session> = RefCell::default(); }

#[no_mangle]
pub extern "C" fn reserve_input(size: usize) -> *mut u8 {
    SESSION.with_borrow_mut(|s| {
        s.input.resize(size, 0);
        s.input.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn output() -> *const u8 {
    SESSION.with_borrow(|s| s.output.as_ptr())
}

#[no_mangle]
pub extern "C" fn index() -> usize {
    SESSION.with_borrow_mut(|s| {
        let Ok(pair) = debug_image::parse(&std::mem::take(&mut s.input), 0) else { return 0 };
        s.index = Some(pair);
        1
    })
}

// Supply instruction boundaries once, from the same decoded ELF as the
// disassembly editor. The caller must also decode as a real link instruction.
#[no_mangle]
pub extern "C" fn instructions() -> usize {
    SESSION.with_borrow_mut(|s| {
        let Some((image, meta)) = &mut s.index else { return 0 };
        let packed = std::mem::take(&mut s.input);
        image.source_stops(meta, &packed);
        1
    })
}

#[derive(serde::Deserialize)]
struct Snapshot {
    regs: Vec<u32>,
    stack: Vec<u8>,
    #[serde(default)]
    arm: arm_context::ArmUnwindContext,
}

#[no_mangle]
pub extern "C" fn unwind() -> usize {
    SESSION.with_borrow_mut(|s| {
        let Some((image, meta)) = &s.index else { return 0 };
        let Ok(snapshot) = serde_json::from_slice::<Snapshot>(&s.input) else { return 0 };
        let Some(mut stop) = image.snapshot_stop(&snapshot.regs, &snapshot.stack, snapshot.arm) else { return 0 };
        stop.resolve_objects(meta);
        s.regs = snapshot.regs;
        s.stack = snapshot.stack;
        let tail_register = stop.plan.tail.and_then(|pc| image.indirect_jump(pc)).map(|(r, _)| r);
        s.output = serde_json::to_vec(&json!({"stop":stop, "callerSp":stop.caller_sp(),
            "tailRegister":tail_register})).unwrap_or_default();
        s.tasks.clear();
        s.stop = Some(stop);
        s.output.len()
    })
}

// Resolve the register at the jump, not at the start of its source line.
// Keep the same function-entry and caller checks as Insight debug_executor.
#[no_mangle]
pub extern "C" fn tail_return() -> usize {
    SESSION.with_borrow_mut(|s| {
        let Some((image, _)) = &s.index else { return 0 };
        let Ok((pc, ra, base)) = serde_json::from_slice::<(u32,u32,Option<u32>)>(&s.input) else { return 0 };
        let tail = match image.indirect_jump(pc) {
            Some((_, off)) => base.is_some_and(|v| image.tail_entry(pc, v.wrapping_add_signed(off) & !1)),
            None => image.plan(pc, None).tail == Some(pc),
        };
        let target = (tail && image.valid_return(ra)).then_some(ra);
        s.output = serde_json::to_vec(&target).unwrap_or_default();
        s.output.len()
    })
}

#[derive(serde::Deserialize)]
struct Expression {
    task: Option<u32>,
    expr: String,
    level: usize,
    memory: Vec<(u32, Vec<u8>)>,
}

#[no_mangle]
pub extern "C" fn evaluate() -> usize {
    SESSION.with_borrow_mut(|s| {
        let Some((image, _)) = &s.index else { return 0 };
        let Ok(req) = serde_json::from_slice::<Expression>(&s.input) else { return 0 };
        let (owner, sp, stack) = if let Some(task) = req.task {
            let Some((stop, sp, bytes)) = s.tasks.get(&task) else { return 0 };
            (stop, *sp, bytes)
        } else {
            let Some(stop) = s.stop.as_ref() else { return 0 };
            let Some(sp) = image.snapshot_sp(&s.regs) else { return 0 };
            (stop, sp, &s.stack)
        };
        let Some(stop) = owner.selected(req.level) else { return 0 };
        let mut memory = vec![(sp, stack.as_slice())];
        memory.extend(req.memory.iter().map(|(addr, data)| (*addr, data.as_slice())));
        let ctx = debug_eval::Context {
            image: Some(image),
            stop: Some(&stop),
            regs: if req.task.is_none() && req.level == 0 { &s.regs } else { &[] },
            hits: 0,
            missing: Default::default(),
            memory,
        };
        let value = match ctx.eval(&req.expr) {
            Ok(v) => v,
            Err(e) => json!({"error":e,"missing":ctx.missing.get()}),
        };
        s.output = serde_json::to_vec(&value).unwrap_or_default();
        s.output.len()
    })
}

#[no_mangle]
pub extern "C" fn monitor() -> usize {
    SESSION.with_borrow_mut(|s| {
        let Some((image, meta)) = &s.index else { return 0 };
        s.output = meta.monitor_data(image.task_pointer());
        s.output.len()
    })
}

// Resolve locals lazily when DAP expands a saved thread. Missing registers
// stay unavailable to DWARF. Never substitute the running core's registers.
#[derive(serde::Deserialize)]
struct SavedTask {
    task: u32,
    pc: u32,
    sp: u32,
    regs: [Option<u32>; 32],
    stack: Vec<u8>,
    #[serde(default)]
    arm: arm_context::ArmUnwindContext,
}

#[no_mangle]
pub extern "C" fn task_stop() -> usize {
    SESSION.with_borrow_mut(|s| {
        let Some((image, meta)) = &s.index else { return 0 };
        let Ok(req) = serde_json::from_slice::<SavedTask>(&s.input) else { return 0 };
        let mut stop = image.stop_with_context(req.pc, req.regs, &req.stack, req.arm);
        stop.resolve_objects(meta);
        s.output = serde_json::to_vec(&stop).unwrap_or_default();
        s.tasks.insert(req.task, (stop, req.sp, req.stack));
        s.output.len()
    })
}

// Saved contexts only have the registers needed for unwinding. Do not
// evaluate locals and do not modify s.stop, s.regs, or s.stack here.
#[no_mangle]
pub extern "C" fn task_frames() -> usize {
    SESSION.with_borrow_mut(|s| {
        let Some((image, _)) = &s.index else { return 0 };
        let Ok(tasks) = serde_json::from_slice::<Vec<Snapshot>>(&s.input) else { return 0 };
        let frames: Vec<_> = tasks.iter().map(|snap|
            image.snapshot_stop(&snap.regs, &snap.stack, snap.arm)
                .map(|stop| stop.task_frames()).unwrap_or_default()
        ).collect();
        s.output = serde_json::to_vec(&frames).unwrap_or_default();
        s.output.len()
    })
}
