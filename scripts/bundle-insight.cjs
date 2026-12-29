// SPDX-License-Identifier: BSD-3-Clause
// ProbeX Insight 9b6ca7e. No dependency on its checkout or npm at install time.
// The RTOS parser receives the session memory map, including board RAM.
"use strict";
const {join,resolve}=require("node:path");
const fs=require("node:fs");
const root=resolve(__dirname,"..");
const insight=resolve(process.argv[2]||join(root,"../probex-insight"));
const esbuild=require(require.resolve("esbuild",{paths:[insight]}));

async function bundle(){
  const result=await esbuild.build({
    stdin:{resolveDir:join(insight,"src/engine"),loader:"ts",contents:
      'export {StepQueue} from "./stepQueue";\n'+
      'export {TraceArchive} from "./traceArchive";\n'+
      'export {SwoItmStreamDecoder} from "./swoCapture";\n'+
      'export {statementLocations} from "./sourceBreakpoints";\n'+
      'export {sourceVersion} from "./sourceIndex";\n'+
      'export {demangleCppSymbol} from "./demangler";\n'+
      'export {memberPath} from "./sourceInspection";\n'+
      'export {decodeRiscvFault,decodeArmFault,decodeExcReturn} from "./faultEngine";\n'+
      'export {findArmStoreWriter} from "./armStoreEvidence";\n'+
      'export {decompressElfDebugSections} from "./elfDecompress";\n'+
      'export {widthOf, scalarType, watchPath, readScalar, watchSpan, scopeLayout, scopeChannelTypes, stoppedWatches} from "./watchTypes";\n'+
      'export {scopeRatesFor,scopePeriodsUs,formatScopeRate,scopeFrameSamples} from "./scopeRates";\n'+
      'export {ProbeXDebugTransportKind as Link,PROBEX_BOARD_PROFILES as probeProfiles,PROBEX_OB_PROFILE_ID as OB,PROBEX_ETHERNET_PROFILE_ID as ETH} from "./protocol/frame";\n'+
      'export {inspectTaskStacks} from "./stopDiagnostics";\n'+
      'export {readHardwareRtosSnapshot,readPausedContexts} from "./hardwareRtosParser";\n'+
      'export {parseArmRtosTaskFrame,armExceptionFrameLayout,classifyArmExceptionReturn} from "./stackUnwinder";\n'+
      'export {freeRtosAbi,savedFrameAbi,ucosAbi,sdkThreads} from "./rtosAbi";\n'+
      'export {parseCmsisSvdXml,parseDescriptionEnums,canReadSvdRegister,extractFieldValue,formatFieldEnumLabel,formatFieldAccessBadge} from "./svdParser";'
    },
    plugins:[{name:"use-bundled-memory-plan",setup(build){
      build.onResolve({filter:/^\.\/(targetMemory|targetProfile)$/},()=>({path:"./insight-plan.cjs",external:true}));
      // statementLocations uses the index only. Do not bundle Insight's
      // desktop/browser file backends or its unrelated text-digest helper.
      build.onResolve({filter:/^(js-md5|\.\/(workspaceFiles|browserSourceFs|sourceText))$/},args=>({
        path:args.path.startsWith(".")?join(args.resolveDir,args.path+".ts"):require.resolve(args.path,{paths:[args.resolveDir]}),sideEffects:false
      }));
      build.onLoad({filter:/\/svdParser\.ts$/},({path})=>({
        contents:require("./insight-svd.cjs")(fs.readFileSync(path,"utf8")),loader:"ts"
      }));
      // The core and board have already resolved their memory map. Reusing
      // the chip-only table here would reject RAM attached by the board.
      build.onLoad({filter:/\/(hardwareRtosParser|stackUnwinder)\.ts$/},({path})=>{
        let source=fs.readFileSync(path,"utf8");
        function adapt(from,to,count=1){
          if(source.split(from).length!==count+1)throw Error("Review Insight RTOS adapter near "+from);
          source=source.replaceAll(from,to);
        }
        if(path.endsWith("stackUnwinder.ts")){
          // The ThreadX port pushes EXC_RETURN last, followed in memory by
          // optional high FP registers, then r4-r11. Keep the exact same
          // exception decoder, hardware frame bounds and alignment handling.
          adapt("  isExecutable?: (address: number) => boolean,",
            "  isExecutable?: (address: number) => boolean, excReturnFirst = false,");
          adapt("const build = (exceptionBase: number, fpSaved: boolean)",
            "const build = (exceptionBase: number, fpSaved: boolean, software = 0)");
          adapt("word((index - 4) * 4)","word(software + (index - 4) * 4)");
          adapt("const savedReturn = word(0x20);","const savedReturn = word(excReturnFirst ? 0 : 0x20);");
          adapt("  const primaryBase =",`  if (excReturnFirst) {
    if (!hasSavedLr || (savedReturn & 12) !== 12) return null;
    const software = 4 + (fpSaved ? 0x40 : 0);
    const layout = build(software + 0x20, fpSaved, software);
    if (layout && (!isExecutable || isExecutable((layout.pc & ~1) >>> 0))) return layout;
    return null;
  }
  const primaryBase =`);
          return {contents:source,loader:"ts"};
        }
        adapt("ramPolicy(client.chip, addr, size, client.hart)","client.taskRam(addr, size)");
        // Keep Insight's walks and consistency checks. Supply per-image
        // thread layouts where the ELF describes the actual kernel build.
        adapt("const symRtThreadCur = findSym('rt_current_thread');",
          "const symRtThreadCur = findSym('rt_current_thread') ?? elf.currentMember;");
        adapt("const root = findSym(kernelSymbol)!.value;",
          "const root = elf.currentMember?.address ?? findSym(kernelSymbol)!.value;");
        adapt(" : sdkThreads[kernel];"," : (elf.threadAbi ?? sdkThreads[kernel]);");
        adapt("if (rt) label = readAsciiString(bytes, 0, 16);",
          "if (rt) label = readAsciiString(bytes, abi.name ?? 0, abi.nameBytes ?? 16);");
        adapt("    if (tx && inRam(word(40), 32))\n      label = readAsciiString(await client.readMemory(word(40), 32), 0, 32);",
          "    if (tx) label = await client.taskName(word(abi.name ?? 40));");
        adapt("    if (!container || !inRam(container.value, 16)) return [];",
          `    const header = abi.container ?? {size:16, objectSize:12, list:4};
    if (!container || !inRam(container.value, header.size)) return [];`);
        adapt("client.readMemory(container.value, 16)","client.readMemory(container.value, header.size)");
        adapt("readU32LE(info, 12) !== size","readU32LE(info, header.objectSize) !== size");
        adapt("let link = readU32LE(info, 4);","let link = readU32LE(info, header.list);");
        adapt("container.value + 4","container.value + header.list",2);
        adapt("if (!head || sym('_tx_timer_thread')?.size !== size) return [];",
          `const timer = sym('_tx_timer_thread');
    if (!head || (timer || abi.name == null) && timer?.size !== size) return [];`);
        // A thread can legitimately return from its initial exception
        // frame with an empty stack. Symbolize the PC with zero stack bytes.
        adapt("task.sp >= task.stackBase + task.stackSize","task.sp > task.stackBase + task.stackSize");
        // A PendSV vector alone cannot identify the software-saved frame.
        // The kernel port also has to use the Cortex-M frame reader.
        adapt("  if (hasPort) {","  if (hasPort && elf.armSavedFrames) {");
        adapt("parseArmRtosTaskFrame(frame, trustZone, inCode)",
          "parseArmRtosTaskFrame(frame, trustZone, inCode, elf.armSavedFrames === 'excReturnFirst')");
        // Use the selected ELF's object reader on either architecture.
        // Only known RV32 SDK layouts can use Insight's fixed offsets.
        adapt("    await readArmCortexMContexts(client, elf, snapshot, regs, pc);",
          `    await readArmCortexMContexts(client, elf, snapshot, regs, pc);
    if (elf.objectReader) await readKernelObjects(client, elf, snapshot);`);
        adapt("  await readKernelObjects(client, elf, snapshot);",
          `  if (elf.objectReader || !elf.threadAbi || elf.sdkObjects) await readKernelObjects(client, elf, snapshot);`);
        adapt("  if (rtos.kernel === 'threadx') {",
          `  if (elf.objectReader) return elf.objectReader({client,elf,rtos,add,waiters,valid,label,task});
  if (rtos.kernel === 'threadx') {`);
        // A task name is not unique. Keep TCB identities throughout object
        // traversal, including the loop detector and ownership relation.
        adapt("const names: string[] = [];","const names: number[] = [];");
        adapt("names.includes(t.name)","names.includes(t.tcbAddr)");
        adapt("names.push(t.name);","names.push(t.tcbAddr);");
        adapt("waitingTasks: string[],","waitingTcbs: number[],");
        adapt("ownerTask?: string,","ownerTcb?: number,");
        adapt("?.name : undefined,","?.tcbAddr : undefined,",3);
        adapt("      ownerTask,\n      waitingTasks,",`      ownerTcb, waitingTcbs,
      ownerTask: ownerTcb && task(ownerTcb)?.name,
      waitingTasks: waitingTcbs.map(addr=>task(addr).name),`);
        adapt("waitingTasks.includes(t.name)","waitingTcbs.includes(t.tcbAddr)");
        // Preserve scheduler counts. No universal tick-to-ms conversion
        // exists, even on two applications for the same board.
        adapt("rtos.timers.push({","rtos.timers.push({address:a,",3);
        adapt("periodMs: w(12) * 10,","periodTicks: w(12),");
        adapt("remainingMs: w(8) * 10,","remainingTicks: w(8),");
        adapt("periodMs: w(44) * 10,","periodTicks: w(44),");
        adapt("remainingMs: active ? Math.max(0, (w(48) - rtos.tickCount) | 0) * 10 : 0,",
          "remainingTicks: active ? Math.max(0, (w(48) - rtos.tickCount) | 0) : 0,");
        adapt("periodMs: (w(28) || w(24)) * 100,","periodTicks: w(28) || w(24),");
        adapt("remainingMs: w(20) * 100,","remainingTicks: w(20),");
        for(const offset of [16,36,4]){
          const word="w("+offset+")";
          adapt("callbackName: label("+word+"),","callbackAddress:"+word+",callbackName:label("+word+"),");
        }
        return {contents:source,loader:"ts"};
      });
      // Insight's desktop bridge is provided by our already loaded WASM
      // image. Return a per-session callback, not a global service.
      build.onLoad({filter:/\/nativeDebug\.ts$/},()=>({
        contents:"export const hardwareFrameBatch=(elf,contexts)=>elf.unwindTasks(contexts)",loader:"ts"
      }));
      // Native/WASM call frame evaluation lives in debug-info.cjs. The
      // desktop stack unwinder and browser host are never imported here.
      build.onResolve({filter:/^\.\/(stackUnwinder|nativeDebug)$/},args=>({
        path:join(args.resolveDir,args.path+".ts"),sideEffects:false
      }));
    }}],
    logOverride:{"empty-import-meta":"silent"},write:false,metafile:true,
    minify:true,platform:"node",format:"cjs",bundle:true,target:"node18",
    banner:{js:"// ProbeX Insight monitoring · BSD-3-Clause · ../prototype/assets/Insight-LICENSE.txt · scripts/bundle-insight.cjs"}
  });
  const output=Object.values(result.metafile.outputs)[0];
  if(output.imports.some(i=>i.path!=="./insight-plan.cjs"))throw Error("Unexpected runtime dependency "+JSON.stringify(output.imports));
  if(Object.keys(output.inputs).some(s=>s.includes("node_modules")))throw Error("Review new third party inputs");
  for(const name of Object.keys(output.inputs))console.log(name);
  fs.writeFileSync(join(root,"native/insight-live.cjs"),result.outputFiles[0].contents);
  // Use the same CSR numbers for reads and edits without bundling the session client.
  const csr=fs.readFileSync(join(insight,"src/engine/registers.ts"),"utf8").match(/^const csr = \{[^}]+\};/m)?.[0];
  if(!csr)throw Error("Review Insight register map");
  await esbuild.build({
    stdin:{resolveDir:join(insight,"src/engine"),loader:"ts",
      contents:'export '+csr+'\nexport {coreAliases,decodeMstatus,decodeMisa} from "./registers";'},
    minify:true,platform:"browser",format:"iife",globalName:"InsightRegisters",bundle:true,target:"es2022",
    outfile:join(root,"native/insight-registers.js"),
    banner:{js:"// ProbeX Insight registers · BSD-3-Clause · ../prototype/assets/Insight-LICENSE.txt · scripts/bundle-insight.cjs"},
    footer:{js:'if(typeof module!=="undefined")module.exports=InsightRegisters;'}
  });
  // Extract the pure formatters in Insight's React components without
  // bringing a second UI framework into VS Code.
  function formatter(component,name){
    const source=fs.readFileSync(join(insight,"src/components",component+".tsx"),"utf8");
    const fn=source.match(new RegExp("^function "+name+"\\([^)]*\\): string \\{[\\s\\S]*?^\\}","m"))?.[0];
    if(!fn)throw Error("Review Insight "+component+"."+name);
    return "\nexport "+fn;
  }
  await esbuild.build({
    stdin:{resolveDir:join(insight,"src/panels"),loader:"ts",
      contents:'export {scopeRange} from "../engine/scopeDisplay";'+
        'export {formatU16,formatWord32,parseMemoryAddressInput} from "./MemoryFormatters";'+
        formatter("OscilloscopeCanvas","formatAxisTick")+formatter("SvdRegisterDetail","formatFieldRawValue")},
    minify:true,platform:"browser",format:"iife",globalName:"InsightMemory",bundle:true,target:"es2022",
    outfile:join(root,"native/insight-memory.js"),
    banner:{js:"// ProbeX Insight scopeRange + MemoryFormatters + OscilloscopeCanvas.formatAxisTick + SvdRegisterDetail.formatFieldRawValue · BSD-3-Clause · ../prototype/assets/Insight-LICENSE.txt · scripts/bundle-insight.cjs"},
    footer:{js:'if(typeof module!=="undefined")module.exports=InsightMemory;'}
  });
  fs.copyFileSync(join(insight,"LICENSE"),join(root,"prototype/assets/Insight-LICENSE.txt"));
}
bundle().catch(e=>{console.error(e);process.exitCode=1});
