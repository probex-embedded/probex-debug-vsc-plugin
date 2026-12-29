// SPDX-License-Identifier: BSD-3-Clause
// Controller-backed journals have no generic FLM view. As in Insight's
// plan_thumb_step, use Stop's register and memory planner in this case.
impl Arm<'_> {
    pub fn displace_controller(
        &mut self,
        j: &crate::cortex_flash::Journal,
        pc: u32,
        ram: &[[u32; 2]],
    ) -> Result<Option<u32>, String> {
        use crate::cortex_flash as flash;
        use probex_step::thumb_step::{needs_suffix, Core, Stop};
        let (start, end) = flash::bounds(j.identity);
        if self.ap != 0
            || !matches!(self.link, ArmLink::Swd)
            || self.dfp_ports.apv2.is_some()
            || !(start..end).contains(&pc)
            || pc & 1 != 0
            || !j.addresses.contains(&pc)
        {
            return Ok(None);
        }
        let original = |a: u32| -> Option<u16> {
            let base = flash::sector_base(j.identity[0], a);
            let offset = (a - base) as usize;
            let bytes = j.original.get(&base)?.get(offset..offset + 2)?;
            Some(u16::from_le_bytes([bytes[0], bytes[1]]))
        };
        let Some(instruction) = original(pc) else {
            return Ok(None);
        };
        let dhcsr = self.word(DHCSR)?;
        let dfsr = self.word(DFSR)?;
        let core = Core {
            cpuid: self.word(0xe000_ed00)?,
            pfr1: None,
        };
        let ccr = self.word(0xe000_ed14)?;
        if dfsr != 2 || core.fetch_barrier(dhcsr, ccr).is_some() {
            return Ok(None);
        }
        let half = |arm: &mut Self, a: u32| -> Result<u16, String> {
            Ok((arm.word(a & !3)? >> ((a & 2) * 8)) as u16)
        };
        if half(self, pc)? != 0xbe00 {
            return Err("Missing live Flash breakpoint".into());
        }
        let wide = if needs_suffix(instruction) {
            let Some(suffix) = original(pc + 2) else {
                return Ok(None);
            };
            if half(self, pc + 2)? != suffix {
                return Ok(None);
            }
            Some(suffix)
        } else {
            None
        };
        let reads: Vec<_> = (0..17).map(Reg::Read).collect();
        let regs = self
            .regs(&reads)?
            .try_into()
            .map_err(|_| "Incomplete Thumb snapshot")?;
        let stop = Stop {
            pc,
            instruction,
            wide,
            regs,
            core,
            ccr,
            dhcsr,
            dfsr,
            icsr: self.word(0xe000_ed04)?,
        };
        // Only the selected device's ordinary SRAM is eligible for stack
        // operations. Exclude bit-band aliases and unaligned transfers.
        let stack_word = |a: u32| {
            a & 3 == 0 && (0x2000_0000..0x2200_0000).contains(&a)
                && ram.iter().any(|&[base, size]| a >= base && a + 4 <= base.saturating_add(size))
        };
        let mut read_error = None;
        let plan = stop.plan_with_memory(|a| {
            if (0x4800..=0x4fff).contains(&instruction) {
                if !(start..end).contains(&a) { return None; }
                return Some(u32::from(original(a)?) | (u32::from(original(a + 2)?) << 16));
            }
            if !stack_word(a) || read_error.is_some() { return None; }
            self.word(a).map_err(|e| read_error = Some(e)).ok()
        });
        if let Some(e) = read_error { return Err(e); }
        let Some(plan) = plan else { return Ok(None); };
        if plan.mem_writes.iter().any(|w| !stack_word(w.address)) {
            return Ok(None);
        }
        // Insight commits memory before registers, PC last. Never fall
        // back to executing the original instruction after a partial write.
        for w in &plan.mem_writes {
            self.write_word(w.address, w.value)?;
        }
        let writes: Vec<_> = plan
            .reg_writes
            .iter()
            .map(|&(i, v)| Reg::Write(i, v))
            .collect();
        self.regs(&writes)?;
        self.write_word(DFSR, 2)?;
        if self.regs(&reads)?.as_slice() != plan.after || self.word(DFSR)? & 31 != 0 {
            return Err("Unconfirmed displaced Thumb step".into());
        }
        Ok(Some(plan.after[15]))
    }
}
