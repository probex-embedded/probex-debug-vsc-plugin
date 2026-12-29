// Regenerate the extension's offline planner from the local ProbeX Insight checkout.
// Reference revision 86f9acf30c71e1b2e87c782446bd7ec6489efa9a (BSD-3-Clause).
const { join, resolve } = require("node:path");
const { readFileSync } = require("node:fs");
const root = resolve(__dirname, "..");
const insight = resolve(process.argv[2] || join(root, "../probex-insight"));
const esbuild = require(require.resolve("esbuild", { paths: [insight] }));

esbuild.build({
  stdin: {
    resolveDir: join(insight, "src/engine"), loader: "ts",
    contents: `
      export { extractElfFlashSegments } from "./flashProgrammer";
      export { CHIP_DATABASE } from "./chipDatabase";
      export { default as catalog } from "../../src-tauri/src/hpm-catalog.json";
      export { targetProfile } from "./targetProfile";
      export { regionsFor } from "./targetRegions";
      export { ramPolicy } from "./targetMemory";
      export { defaultXpiWindows, bankStaticLimit, SECTOR_SIZE } from "./hpmXpiLoader";
    `
  },
  // Share Insight's exact bank-size rule with the memory viewer. The upstream
  // helper is private, so expose it at build time without changing its source.
  plugins: [{
    name: "offline-targets",
    setup(build) {
      // The VS Code catalog is local. Pass the actual ELF machine to Insight's
      // physical PT_LOAD reader without registering a fictitious pack or
      // opening a flash session in Insight's global registry.
      build.onLoad({ filter: /flashProgrammer\.ts$/ }, ({path}) => {
        const src=readFileSync(path,"utf8");
        const start=src.indexOf("export function extractElfFlashSegments(");
        const end=src.indexOf("  if (physical &&",start);
        if(start<0 || end<0 || !src.slice(start,end).includes("const expectedMachine = profile.cortexM"))
          throw Error("Review Insight's ELF machine and PT_LOAD rules");
        const method=src.slice(start,end)
          .replace("chipId?: string","chipId?: string, machine?: number")
          .replace("const physical = ","const physical = machine !== undefined || ")
          .replace(/const expectedMachine = (.*);/,"const expectedMachine = machine ?? ($1);");
        return {contents:src.slice(0,start)+method+src.slice(end),loader:"ts"};
      });
      build.onLoad({ filter: /hpmXpiLoader\.ts$/ }, ({ path }) => ({
        contents: readFileSync(path, "utf8") + "\nexport { bankStaticLimit };", loader: "ts"
      }));
    }
  }],
  // Browser-only workers use import.meta but are tree-shaken out of the CJS planner.
  logOverride: { "empty-import-meta": "silent" },
  bundle: true, minify: true, platform: "node", format: "cjs", target: "node18",
  outfile: join(root, "native/insight-plan.cjs"),
  banner: { js: "// ProbeX Insight ELF and target planner · BSD-3-Clause · ../prototype/assets/Insight-LICENSE.txt · scripts/bundle-plan.cjs" }
}).catch(error => { console.error(error); process.exitCode = 1; });
