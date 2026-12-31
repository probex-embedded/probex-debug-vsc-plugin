// SPDX-License-Identifier: BSD-3-Clause
// Build-time only. Join the resolved memory descriptions to the backend's
// actual board policy. Display names, loader names and part numbers are not
// interchangeable, especially on boards with several programmable banks.
use probex_cortex::{catalog::Catalog, catalog_export::export_bundled, development_boards};
use serde_json::json;
use std::collections::BTreeMap;

fn main() {
    let catalog = Catalog::bundled_shared();
    let doc = export_bundled().doc;
    let mut parts = BTreeMap::new();
    for d in &catalog.devices {
        let key = (&d.vendor, &d.name, &d.core, &d.processor, d.ap);
        assert!(parts.insert(key, d).is_none(), "Ambiguous profile {key:?}");
    }
    let mut devices = Vec::new();
    for d in &doc.devices {
        let key = (&d.vendor, &d.part, &d.core, &d.processor, d.ap);
        let Some(original) = parts.get(&key) else { continue };
        // Catalog export appends sequence-defined DFP ranges after FLM banks.
        // They describe memory even when there is no loadable algorithm.
        assert_eq!(d.flash_banks.len(), original.banks.len() + original.dfp_flash.len(), "{}", d.id);
        let first_sequence = original.banks.len();
        for (bank, seq) in d.flash_banks[first_sequence..].iter().zip(&original.dfp_flash) {
            assert_eq!(bank.name, seq.name);
        }
        for (bank, live) in d.flash_banks.iter().zip(&original.banks) {
            assert_eq!(bank.name, live.name, "{}", d.id);
            assert!(bank.windows.iter().all(|w| w.start == live.start));
        }
        let mut boards = BTreeMap::new();
        for board in development_boards::supported().iter().filter(|b| b.matches(original)) {
            let indices: Vec<_> = original.banks.iter().enumerate()
                .filter_map(|(index, bank)| board.allows(bank).then_some(index))
                .collect();
            boards.insert(board.name, json!({"banks":indices, "program":board.programs_on(original)}));
        }
        // The bundled worker resolves the same profile at launch. Keep the
        // scripts out of the JS catalog and out of passive attach.
        let script = original.default_script();
        let scripted_swd = !matches!(original.apv2.as_ref(), Some(probex_cortex::apv2::Mapping::Board)) && matches!(&script, Ok(Some(s))
            if ["DfpConfigureLink", "InitEMU", "ConfigTargetSettings", "InitTarget",
                "DfpDebugPortSetup", "DfpDebugPortStart", "SetupTarget", "AfterHalt",
                "ResetTarget", "OnDisconnectTarget"].iter().any(|name| s.has(name)));
        let direct_swd = original.apv2.is_none() && script.is_ok() && !scripted_swd;
        // Resolve the same logical port as the MCP worker, without mapping
        // an ADIv6 MEM-AP base to an ADIv5 APSEL number.
        let routed_swd = original.apv2.as_ref().and_then(|_| {
            let route = probex_cortex::apv2::lookup(&d.part, d.ap).ok()??;
            let route = route.validate(true, true).ok()?;
            Some(json!({"base":route.base,"secure":route.debug_state().is_some(),
                "requiresSwdDpidr":matches!(original.apv2.as_ref(),Some(probex_cortex::apv2::Mapping::Board))}))
        });
        let loaders: Vec<_> = d.flash_banks[..first_sequence].iter().zip(&original.banks).map(|(bank, live)| {
            doc.loaders.get(&bank.loader_id).map(|l| json!({
                "port":live.bus_session().map(|b| b.security_port),
                // A shared FLM id can have density-specific erase boundaries.
                "sectors":catalog.loader(live).map(|loader| loader.regions.into_iter()
                    .map(|(offset, sector_size)| json!({ "offset":offset, "sector_size":sector_size }))
                    .collect::<Vec<_>>()).map(|regions| json!(regions))
                    .unwrap_or_else(|_| json!(l.sector_regions)),"external":l.external_flash,
                "page":l.page_size,"erased":l.erased_byte
            }))
        }).collect();
        devices.push(json!({
            "id":d.id, "vendor":d.vendor, "part":d.part, "core":d.core,
            "processor":d.processor, "ap":d.ap, "family":d.family, "arch":d.arch,
            "jtag":original.jtag_capability(), "bypass":original.default_bypass_ir_bits(), "memory_regions":d.memory_regions, "direct_swd":direct_swd, "scripted_swd":scripted_swd, "routed_swd":routed_swd, "loaders":loaders,
            "flash_banks":&d.flash_banks[..first_sequence],
            "sequence_regions":&d.flash_banks[first_sequence..], "boards":boards
        }));
    }
    serde_json::to_writer(std::io::stdout().lock(), &json!({
        "schema_version":doc.schema_version, "devices":devices, "boards":doc.boards
    })).unwrap();
}
