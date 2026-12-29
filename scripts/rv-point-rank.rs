// SPDX-License-Identifier: BSD-3-Clause
impl Session {
    pub fn rv_point_rank(pc: u32, original: &[u8], misa: u32) -> u8 {
        use rv32_breakpoint_step::{plan, plan_progbuf, Effect, ProgbufClass::*};
        let caps = flash_capabilities(misa);
        // The Flash backend has its own opt-in for custom execution.
        if is_andes_perf_opcode(original) { return 3; }
        if matches!(plan(pc, original, &[0; 32], caps), Ok(Effect::Registers(_))) {
            return 0;
        }
        let Ok(p) = plan_progbuf(original, 2, caps, false) else { return 3 };
        if check_progbuf_policy(original, p.class, misa).is_err() { return 3; }
        match p.class {
            Integer | Memory | FloatMemory | FloatMove | Float => 1,
            Atomic | Csr | Fence | FenceI => 2,
        }
    }
}
