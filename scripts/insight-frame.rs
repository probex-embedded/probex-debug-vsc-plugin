// SPDX-License-Identifier: BSD-3-Clause
// DAP selects a physical frame. Reuse Insight's local lookup and C evaluator,
// including the actual DIE of a stack object rather than guessing by name.
impl Stop {
    pub(crate) fn resolve_objects(&mut self, meta: &Metadata) {
        for frame in &mut self.frames {
            for obj in frame.objects.drain(..) {
                let Some(index) = obj["index"].as_u64() else { continue };
                let Some(var) = meta.variables.get(index as usize) else { continue };
                let mut item = var.clone();
                item["address"] = obj["address"].clone();
                item["raw"] = obj["address"].clone();
                frame.locals.push(item);
            }
        }
    }

    pub(crate) fn selected(&self, level: usize) -> Option<Self> {
        let frame = self.frames.get(level)?.clone();
        Some(Self {
            id: self.id,
            pc: frame.address,
            frames: vec![frame],
            plan: self.plan.clone(),
        })
    }
}

// Share the same index used by frames and expressions. Avoid sending line
// tables and function-local definitions to the monitor a second time.
impl Metadata {
    pub(crate) fn monitor_data(&self, task_pointer: Option<u32>) -> Vec<u8> {
        #[derive(serde::Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Monitor<'a> {
            task_pointer: Option<u32>,
            dwarf_variables: Vec<&'a serde_json::Value>,
            dwarf_types: &'a std::collections::HashMap<String, serde_json::Value>,
            noncacheable: &'a [(u32, u32)],
            statements: &'a [u32],
            source_versions: &'a std::collections::HashMap<String, serde_json::Value>,
        }
        serde_json::to_vec(&Monitor {
            task_pointer,
            dwarf_variables: self.variables.iter()
                .filter(|v| v["scope"] == "global" && v["address"].is_u64()).collect(),
            dwarf_types: &self.types,
            noncacheable: &self.noncacheable,
            statements: &self.statements,
            source_versions: &self.source_versions,
        }).unwrap_or_default()
    }
}

// Unwinding a saved task must never replace the selected hart's variables.
impl Stop {
    pub(crate) fn task_frames(&self) -> Vec<serde_json::Value> {
        self.frames.iter().map(|f| serde_json::json!({
            "address":f.address, "sp":f.sp, "functionName":f.function_name, "level":f.level,
            "sourceFile":f.source_file, "sourceLine":f.source_line
        })).collect()
    }
}

// Host snapshots keep the architecture's natural register order. Cortex-M
// passes R0..R15. Do not treat xPSR or an exception return as RISC-V CSRs.
impl Image {
    pub(crate) fn snapshot_stop(
        &self, regs: &[u32], stack: &[u8], arm: ArmUnwindContext,
    ) -> Option<Stop> {
        if !self.arm {
            return self.hart_stop(regs, stack);
        }
        let pc = *regs.get(15)? & !1;
        let core = std::array::from_fn(|i| regs[..16].get(i).copied());
        Some(self.stop_with_context(pc, core, stack, arm))
    }

    pub(crate) fn snapshot_sp(&self, regs: &[u32]) -> Option<u32> {
        regs.get(if self.arm { 13 } else { 2 }).copied()
    }

    pub(crate) fn expression_register(
        &self, name: &str, rv: fn(&str) -> Option<usize>,
    ) -> Option<usize> {
        if !self.arm {
            return rv(name);
        }
        let key = name.trim_start_matches('$').to_ascii_lowercase();
        // Generated from the very same register table used by the views.
        ARM_REGISTER_NAMES.iter().position(|group| group.contains(&key.as_str()))
    }
}


// DW_AT_frame_base and CFA are separate DWARF concepts. A producer can
// select a new base after each push and after establishing a frame pointer.
// Index the description once per subprogram; resolve it in the selected
// physical frame, with only the registers available at that PC.
#[derive(Clone, Copy, Default)]
enum BaseRule {
    #[default]
    Cfa,
    Register(u16, i64),
    Absolute(u32),
    Unknown,
}
impl BaseRule {
    fn from_expr(expr: g::Expression<R>, unit: &g::Unit<R>) -> Self {
        let mut ops = expr.operations(unit.encoding());
        let (Ok(Some(op)), Ok(None)) = (ops.next(), ops.next()) else { return Self::Unknown };
        match op {
            g::Operation::CallFrameCFA => Self::Cfa,
            g::Operation::Register { register } => Self::Register(register.0, 0),
            g::Operation::RegisterOffset { register, offset, base_type: g::UnitOffset(0) } =>
                Self::Register(register.0, offset),
            g::Operation::Address { address } if address <= u32::MAX as u64 => Self::Absolute(address as u32),
            _ => Self::Unknown,
        }
    }

    fn resolve(self, stop: &Snapshot) -> Option<u32> {
        match self {
            Self::Cfa => stop.cfa,
            Self::Register(index, offset) => {
                let reg = stop.regs.get(usize::from(index))?.as_ref()?;
                u32::try_from(i64::from(*reg).checked_add(offset)?).ok()
            }
            Self::Absolute(addr) => Some(addr),
            Self::Unknown => None,
        }
    }
}

#[derive(Default)]
struct FrameBases {
    fixed: BaseRule,
    locations: Vec<(g::Range, BaseRule)>,
}
impl FrameBases {
    fn read(dwarf: &g::Dwarf<R>, unit: &g::Unit<R>, attr: Option<g::AttributeValue<R>>) -> g::Result<Self> {
        let mut out = Self { fixed: BaseRule::Unknown, locations: vec![] };
        match attr {
            Some(g::AttributeValue::Exprloc(expr)) => out.fixed = BaseRule::from_expr(expr, unit),
            Some(attr) => {
                if let Some(mut list) = dwarf.attr_locations(unit, attr)? {
                    while let Some(entry) = list.next()? {
                        out.locations.push((entry.range, BaseRule::from_expr(entry.data, unit)));
                    }
                }
            }
            None => {}
        }
        Ok(out)
    }
    fn at(&self, pc: u32) -> BaseRule {
        let pc = u64::from(pc);
        let mut matches = self.locations.iter().filter(|(range, _)| range.begin <= pc && pc < range.end);
        match (matches.next(), matches.next()) {
            (Some((_, rule)), None) => *rule,
            (None, _) => self.fixed,
            _ => BaseRule::Unknown,
        }
    }
}

// Only merge adjacent DWARF rows when the decoded expression crosses the
// boundary. Preserve raw line ranges, call sites and inline scope changes.
impl Image {
    pub(crate) fn source_stops(&mut self, meta: &mut Metadata, packed: &[u8]) {
        let rows = packed.as_chunks::<8>().0;
        self.instruction_starts = rows.iter()
            .map(|v| u32::from_le_bytes(v[..4].try_into().unwrap())).collect();
        let mut folds = std::collections::HashMap::new();
        for (row, &pc) in rows.iter().zip(&self.instruction_starts) {
            let first = u32::from_le_bytes(row[4..].try_into().unwrap());
            if first < pc { folds.insert(pc, first); }
        }
        self.instruction_starts.sort_unstable();
        for (start, addr) in std::mem::take(&mut self.continuations) {
            if !folds.get(&addr).is_some_and(|&first| first <= start) { continue; }
            let site = |pc| self.inline_site(pc).map(std::ptr::from_ref);
            if site(start) == site(addr) { self.statements.remove(&addr); }
        }
        meta.statements = self.statements.iter().copied().collect();
    }
}
