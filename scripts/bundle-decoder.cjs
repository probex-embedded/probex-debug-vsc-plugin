// Regenerate the offline decoder from a local ProbeX Insight checkout.
// Reference revision 226b988f23e52e2848f1848fe2547725da4e7674 (BSD-3-Clause).
const { execFileSync } = require("node:child_process");
const { readFileSync, writeFileSync, copyFileSync } = require("node:fs");
const { join, resolve, basename } = require("node:path");
const { mkdtempSync, mkdirSync, rmSync } = require("node:fs");
const root = resolve(__dirname, "..");
const insight = resolve(process.argv[2] || join(root, "../probex-insight"));
const esbuild = require(require.resolve("esbuild", { paths: [insight] }));

// Apply small, reviewable patches to scratch copies. The Insight workspace
// remains read-only, including when building from the pinned revision.
function sources(){
  const temp=mkdtempSync(join(require("node:os").tmpdir(),"probex-decoder-"));
  const files=["disassembler.ts","elfParser.ts"];
  const engine=join(temp,"src/engine");
  const apply=name=>execFileSync("patch",["--silent","--batch","--forward","--fuzz=0","-p1",
    "--input",join(__dirname,name)],{cwd:temp});
  try{
    mkdirSync(engine,{recursive:true});
    for(const name of files)copyFileSync(join(insight,"src/engine",name),join(engine,name));
    if(readFileSync(join(engine,"disassembler.ts"),"utf8").includes("gp !== 'addigp'"))apply("insight-andes-gp.patch");
    apply("insight-thumb.patch");
    apply("insight-code-spans.patch");
    return new Map(files.map(name=>[name,readFileSync(join(engine,name),"utf8")]));
  }finally{rmSync(temp,{recursive:true,force:true})}
}
const preview = {
  name: "offline-disassembly",
  setup(build) {
    build.onResolve({filter:/^probex-code-ranges$/},()=>({path:join(__dirname,"elf-code-ranges.cjs")}));
    build.onResolve({filter:/^probex-thumb$/},()=>({path:join(__dirname,"arm-thumb.cjs")}));
    const patched=sources();
    build.onLoad({filter:/\/(disassembler|elfParser)\.ts$/},({path})=>({
      contents:patched.get(basename(path)),loader:"ts"
    }));
    // This view only needs the ISA string helper, not the full device database.
    build.onResolve({ filter: /^\.\/chipDatabase$/ }, args => ({
      path: join(args.resolveDir, "chipDatabase.ts"), sideEffects: false
    }));
    // Keep CU paths and DWARF line numbers. Skip unrelated live-watch type decoding.
    build.onResolve({ filter: /^\.\/dwarfInfoParser$/ }, () => ({
      namespace: "preview", path: "skip-live-watch"
    }));
    build.onLoad({ filter: /.*/, namespace: "preview" }, () => ({
      contents: "export function parseDwarfInfoSection(){return {types:{},variables:[]}}"
    }));
    // Bound v5 table counts before handing them to the synchronous line reader.
    build.onLoad({ filter: /dwarfLineParser\.ts$/ }, args => {
      let contents = readFileSync(args.path, "utf8");
      for (const name of ["dirCount", "fileCount"]) {
        const read = `const ${name} = r.uleb();`;
        if (!contents.includes(read)) throw new Error("Inspect the updated DWARF table reader.");
        contents = contents.replace(read, read +
          `if (${name}>65536 || ${name}>programStart-r.offset) throw Error("DWARF 文件表超出原型上限");`);
      }
      return { contents, loader: "ts" };
    });
  }
};

async function bundle() {
  const { outputFiles } = await esbuild.build({
    entryPoints: [join(insight, "src/engine/elfParser.ts")],
    bundle: true, write: false, minify: true, format: "iife", globalName: "InsightElf",
    target: "es2021", plugins: [preview],
    footer: { js: 'if (typeof module !== "undefined") module.exports = InsightElf;' },
    banner: { js: "// ProbeX Insight ELF decoder · BSD-3-Clause · assets/Insight-LICENSE.txt · scripts/bundle-decoder.cjs" }
  });
  writeFileSync(join(root, "prototype/decoder.js"), outputFiles[0].contents);
  copyFileSync(join(insight, "LICENSE"), join(root, "prototype/assets/Insight-LICENSE.txt"));
}
bundle().catch(error => { console.error(error); process.exitCode = 1; });
