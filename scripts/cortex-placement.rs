// SPDX-License-Identifier: BSD-3-Clause
// Included in the packaged probex-cortex-points crate. The runtime owns
// both the FPB tokens and sector journals throughout an automatic run.
use super::*;
use probex_cortex::cortex_points::{free_fpb, hardware_sensitive, original_halfword};

impl FlashPoints {
    // Re-plan only after edits, before flush, with the stop guard already
    // checked. Never classify the BKPT opcode inserted by the debugger.
    pub(super) fn place(&mut self, wire: &mut dyn CortexWire) -> Result<bool, String> {
        if !self.dirty || self.uncertain {
            return Ok(false);
        }
        let mut waiting = Vec::new();
        for &pc in &self.auto {
            if self.tokens.contains_key(&pc) {
                continue;
            }
            let base = sector_base(self.g.part, pc);
            // Only change a sector already staged for programming.
            let Some(staged) = self.pending.get(&base) else { continue };
            let saved = original_halfword(&staged.journal, pc)
                .ok_or("Missing original breakpoint instruction")?;
            waiting.push((pc, hardware_sensitive(saved)));
        }
        if waiting.is_empty() {
            self.dirty = false;
            return Ok(false);
        }
        waiting.sort_by_key(|&(pc, sensitive)| (!sensitive, std::cmp::Reverse(self.heat.score(pc))));
        let mut changed = false;
        for (pc, sensitive) in waiting {
            if !self.pending.contains_key(&sector_base(self.g.part, pc)) { continue; }
            let victim = {
                let mut arm = Arm::from_wire(Box::new(&mut *wire), self.clock, ArmLink::Swd, 0, None);
                in_view(&mut arm, self.g.part, |arm| -> Result<_, String> {
                    if free_fpb(|a| arm.word(a))? > 0 {
                        return Ok(Some(None));
                    }
                    if sensitive {
                        let mut peers: Vec<_> = self.tokens.keys().copied().rev()
                            .filter(|&p| sector_base(self.g.part, p) == sector_base(self.g.part, pc)).collect();
                        peers.sort_by_key(|&p| self.heat.score(p));
                        for other in peers {
                            let word = arm.word(other & !3)?;
                            if !hardware_sensitive((word >> ((other & 2) * 8)) as u16) {
                                return Ok(Some(Some(other)));
                            }
                        }
                    }
                    Ok(None)
                })?
            };
            let Some(victim) = victim else { continue };
            // Stage the replacement first so edits to one sector coalesce.
            if let Some(cold) = victim {
                self.stage(wire, cold, true)?;
                self.release(wire, cold)?;
            }
            self.claim(wire, pc)?;
            // Keep recovery mandatory if updating the journal fails after
            // the comparator changed. Do not discard either hit history.
            self.stage(wire, pc, false)?;
            self.uncertain = false;
            changed = true;
        }
        self.dirty = false;
        Ok(changed)
    }
}
