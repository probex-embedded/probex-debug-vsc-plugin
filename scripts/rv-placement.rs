// SPDX-License-Identifier: BSD-3-Clause
// Runs inside the bundled MCP worker. No target I/O: instructions are
// original ELF bytes, never a debugger-inserted EBREAK.
use super::*;
use probex_cortex::cortex_points::BreakpointHeat;
use std::collections::BTreeMap;

#[derive(serde::Deserialize)]
struct Site {
    pc: u32,
    code: Vec<u8>,
    base: u32,
    size: u32,
    flash: bool,
}

// Order new candidates and freed-slot promotions without touching the
// target or advancing the heat clock. Keep source order for equal costs.
pub(super) fn order(ctx: &mut McpContext, sid: u64, args: &Value) -> Result<Value, ToolError> {
    let misa = parse::req_u32(args, "misa")?;
    let mut sites: Vec<Site> = serde_json::from_value(args["sites"].clone())
        .map_err(|e| ToolError::invalid_params(e.to_string()))?;
    let heat = ctx.rv_heat.get(&sid);
    sites.retain(|s| matches!(s.code.len(), 2 | 4));
    sites.sort_by_cached_key(|s| std::cmp::Reverse((
        probex_core::Session::rv_point_rank(s.pc, &s.code, misa),
        heat.map_or(0, |h| h.score(s.pc)),
    )));
    Ok(json!({"order":sites.iter().map(|s| s.pc).collect::<Vec<_>>()}))
}

#[derive(Debug, PartialEq)]
pub(super) enum Placement {
    Exchange(u32),
    HardwareOnly,
    Flash,
}

pub(super) fn choose(ctx: &mut McpContext, sid: u64, args: &Value, hit: bool)
    -> Result<Placement, ToolError>
{
    let pc = parse::req_u32(args, "address")?;
    let misa = parse::req_u32(args, "misa")?;
    let sites: Vec<Site> = serde_json::from_value(args["sites"].clone())
        .map_err(|e| ToolError::invalid_params(e.to_string()))?;
    let heat: &mut BreakpointHeat = ctx.rv_heat.entry(sid).or_default();
    let mut ranks = BTreeMap::new();
    for s in &sites {
        if s.size == 0 || s.pc.wrapping_sub(s.base) >= s.size || !matches!(s.code.len(), 2|4) {
            return Err(ToolError::invalid_params("Invalid instruction or sector"));
        }
        heat.track(s.pc);
        ranks.insert(s.pc, probex_core::Session::rv_point_rank(s.pc, &s.code, misa));
    }
    let point = sites.iter().find(|s| s.pc == pc)
        .ok_or_else(|| ToolError::invalid_params("Missing breakpoint instruction"))?;
    let rank = ranks[&pc];
    // A register plan is cheap. Program-buffer execution is more expensive;
    // instructions outside the displacement policy must keep a trigger.
    let peers = sites.iter().filter(|s| s.base == point.base && s.pc != pc && !s.flash && ranks[&s.pc] < 3);
    if !hit {
        if let Some(cold) = peers.filter(|s| ranks[&s.pc] < rank)
            .min_by_key(|s| (ranks[&s.pc], heat.score(s.pc), s.pc))
        {
            return Ok(Placement::Exchange(cold.pc));
        }
        if rank == 3 {
            return Ok(Placement::HardwareOnly);
        }
        return Ok(Placement::Flash);
    }
    // Successful displaced steps never reprogram NOR, even for progbuf.
    // Use their heat on the next necessary edit, never initiate a rewrite.
    heat.hit(pc, false);
    Ok(Placement::Flash)
}

#[test]
fn rv_displacement_records_heat_without_flash_edits() {
    let client = probex_runtime::RuntimeClient::with_responder(|_, _| panic!("unexpected I/O"));
    let mut ctx = McpContext::new(client, "placement");
    let mut data = json!({"address":0x1022,"misa":4389,"sites":[
        {"pc":0x1022,"code":[0xf3,0x22,0,0x30],"base":4096,"size":4096,"flash":false},
        {"pc":0x1032,"code":[0x83,0xa2,7,0],"base":4096,"size":4096,"flash":false},
        {"pc":0x1068,"code":[0x9c,0x43],"base":4096,"size":4096,"flash":true}
    ]});
    assert_eq!(choose(&mut ctx, 1, &data, false).unwrap(), Placement::Exchange(0x1032));
    data["sites"][1]["flash"] = json!(true);
    assert_eq!(choose(&mut ctx, 1, &data, false).unwrap(), Placement::HardwareOnly);
    data["address"] = json!(0x1068);
    assert_eq!(choose(&mut ctx, 1, &data, true).unwrap(), Placement::Flash);
    assert_eq!(choose(&mut ctx, 1, &data, true).unwrap(), Placement::Flash);
}
