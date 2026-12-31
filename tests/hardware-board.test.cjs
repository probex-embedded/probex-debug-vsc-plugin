const test = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {Board,segments} = require("../native/hardware.cjs");
const {buildHardwareTarget,hardwareImage} = require("../native/targets.cjs");
const hardwareElf=require.resolve("../hpm5151-demo/hpm5151.elf");
const {ramPolicy,regionsFor} = require("../native/insight-plan.cjs");

const ILM = 0x30000, DLM = 0x210000;
const config = {profile:"hpm5151", probe:"PXOB-TEST", elfPath:hardwareElf, imageFingerprint:hardwareImage(hardwareElf,"hpm5100evk").fingerprint};
const bytes = readFileSync(hardwareElf);
const plan = segments(bytes,"hpm5100evk");

// Exercise the real Board against a stateful in-memory MCP endpoint. No stdio
// process is started. Memory reads return fresh copies, as they do over SBA.
class Client {
  probe = config.probe;
  hart = 0;
  idcode = "0x1000563D";
  state = "running";
  regs = {pc:0x80001000,x10:11,x11:12,x12:13,x13:14,x14:10,x15:20,mstatus:0x1888,mie:0x880};
  memory = new Map([[ILM,Buffer.alloc(360,0xaa)],[DLM,Buffer.alloc(832,0xbb)]]);
  rttAddress = "0x00210020";
  reads = [];
  points = new Set();
  actions = [];
  writes = [];
  async init() { this.actions.push("init"); }
  close() { this.actions.push("end"); }
  async call(name,args) {
    const address = Number(args.address);
    this.actions.push(args.action ?? name);
    switch(name) {
      case "session_open":
        assert.deepEqual(args,{probe:config.probe,mode:"riscv",transport:"jtag",hart:0,clock_hz:10000000,
          ...this.expectedConnection,...(this.passive && {defer_discovery:true})});
        return {interface:{idcode:this.idcode,riscv_capability_mask_hex:this.mask},opened:{default_hart:this.hart,probe:this.probe}};
      case "session_manage":
        if(this.passive && args.action==="complete_attach")return {attached:true};
        assert.equal(args.action,"close");
        return {};
      case "symbols_load": return {rtt_control_addr:this.rttAddress};
      case "memory_read": {
        assert.equal(args.path,this.state==="halted"?"progbuf":"sba");
        if(args.addresses){
          this.batch=args.addresses;
          const words=args.addresses.map(addr=>{
            const [base,block]=[...this.memory].find(([start,data])=>addr>=start && addr+4<=start+data.length);
            return {addr,dec:block.readUInt32LE(addr-base)};
          });
          if(this.reverse)words.reverse();
          return {words};
        }
        assert.equal(args.width,4);
        this.reads.push([address,args.length]);
        const [base,block]=[...this.memory].find(([start,data])=>address>=start && address+args.length<=start+data.length);
        const data=Buffer.from(block.subarray(address-base,address-base+args.length));
        assert.equal(data.length,args.length);
        if(this.badReadback === address && this.writes.includes(address)) {
          data[0] ^= 1;
          this.badReadback = undefined;
        }
        return {address:args.address,data:data.toString("base64")};
      }
      case "memory_write": {
        assert.equal(this.state,"halted");
        assert.equal(args.path,"progbuf");
        assert.ok(this.memory.has(address));
        this.writes.push(address);
        const block=Buffer.from(this.memory.get(address));
        Buffer.from(args.data_base64,"base64").copy(block);
        this.memory.set(address,block);
        return {address:args.address,written_bytes:Buffer.from(args.data_base64,"base64").length};
      }
      case "register_dump":
        return {registers:Object.fromEntries(args.names.map(n=>[n,{dec:this.regs[n] ?? 0}]))};
      case "register_batch": {
        assert.equal(this.state,"halted");
        const reads = {};
        const items = args.ops.map(op=>{
          const key = op.csr === 0x300 ? "mstatus" : op.name;
          if(op.op === "write") this.regs[key] = op.value;
          else reads[key] = {value:this.regs[key]};
          return {value:this.regs[key]};
        });
        return {items,reads};
      }
      case "breakpoints":
        assert.equal(args.kind,"hardware");
        if(args.action === "set_bp") this.points.add(address);
        else if(args.action === "clear_bp") this.points.delete(address);
        else assert.fail(args.action);
        return {};
      case "core_control":
        if(args.action === "reset"){
          this.state = args.halt_on_reset?"halted":"running";
          this.regs.mie=0;
        }
        if(args.action === "halt") this.state = "halted";
        if(args.action === "resume") this.state = "running";
        if(args.action === "step") {
          assert.equal(args.context,"debug");
          assert.equal(this.points.has(this.regs.pc),false);
          if(this.failStep) throw Error("step failed");
          this.regs.pc += 4;
          if(this.deferObservation) return {result:{state:this.state}};
        }
        return {result:{state:this.state,observation:{pc:this.regs.pc,stop_id:7}}};
      default: assert.fail(name);
    }
  }
}

function fixture(request="launch") {
  const target = buildHardwareTarget({...config,request},null,1);
  const client = new Client();
  if(request === "attach") {
    client.passive=true;
    for(const {address,data} of plan) client.memory.set(address,Buffer.from(data));
    client.memory.get(DLM).writeUInt32LE(42);
    client.memory.get(DLM).writeUInt32LE(127,4);
    client.memory.get(DLM).writeUInt32LE(1023,8);
    client.memory.get(DLM).writeUInt32LE(4095,12);
    client.regs.pc = ILM+4;
  }
  return {client,target,board:new Board(target,client)};
}

test("载入前校验 ELF 入口、物理地址和大小，允许有效的不同装载布局", async () => {
  const {board,target,client} = fixture();
  target.image.fingerprint = "stale";
  await board.open();
  await board.disconnect();
  assert.ok(client.actions.includes("end"));
  const ph = bytes.readUInt32LE(28);
  const code = ph+32, data = code+32;
  for(const [field,value] of [[24,0x80000000],[28,bytes.length],[code+4,bytes.length],
    [code+8,0x80000000],[data+12,0x90000000],[data+20,12],[code+24,6]]) {
    const invalid = Buffer.from(bytes);
    invalid.writeUInt32LE(value,field);
    assert.throws(()=>segments(invalid,"hpm5100evk"),/ELF|ILM|装载地址|file range|运行地址|PT_LOAD/);
  }
  const duplicate = Buffer.from(bytes);
  bytes.copy(duplicate,data,code,code+32);
  assert.throws(()=>segments(duplicate,"hpm5100evk"),/重叠/);
  const single=Buffer.from(bytes);
  single.writeUInt32LE(0,data);
  assert.equal(segments(single,"hpm5100evk").length,1);
});

function mappedTarget(hart) {
  const board="hpm6750evk";
  const ramRanges=regionsFor(board).map(({start,end})=>ramPolicy(board,start,end-start,hart));
  return {board,probe:{address:config.probe},clock:20,request:hart?"attach":"launch",
    connection:{mode:"riscv",transport:"jtag",hart},plan:{hart,harts:[0,1],ramRanges},entry:0,
    ram:0x80000,variables:[{address:0x80000,size:4,name:"counter"}],sampleVariables:[]};
}

test("HPM6750 Hart 1 延迟附加保留本地视图，显式访问只使用 SLV1 物理别名，分离幂等",async()=>{
  const target=mappedTarget(1);
  const client=new Client();
  client.passive=true;
  client.hart=1;
  client.expectedConnection={hart:1,harts:target.plan.harts,clock_hz:20000000};
  client.memory=new Map([[0x11c0000,Buffer.alloc(128,0x12)]]);
  const board=new Board(target,client);
  await board.open();
  assert.deepEqual(client.actions,["init","session_open"]);
  await board.completeAttach();
  assert.equal((await board.read(0x80000,4)).readUInt32LE(),0x12121212);
  assert.equal((await board.read(0x11c0000,4)).readUInt32LE(),0x12121212);
  await assert.rejects(board.read(0x7fffc,8),/本地 RAM 边界/);
  await Promise.all([board.disconnect(),board.disconnect()]);
  assert.deepEqual(client.reads,[[0x11c0000,4],[0x11c0000,4]]);
  assert.deepEqual(client.actions,["init","session_open","complete_attach","memory_read","memory_read","close","end"]);
});

test("HPM6750 RAM 下载、停机变量、回滚均使用 Hart 0 本地地址",async()=>{
  const target=mappedTarget(0);
  target.plan.ranges=[{type:"ram",start:0,end:4},{type:"ram",start:0x80000,end:0x80004}];
  const client=new Client();
  client.state="halted";
  client.memory=new Map([[0,Buffer.alloc(4,0xaa)],[0x80000,Buffer.alloc(128,0xbb)]]);
  const board=new Board(target,client);
  client.expectedConnection={harts:[0,1],clock_hz:20000000};
  await board.client.call("session_open",{probe:config.probe,mode:"riscv",transport:"jtag",hart:0,clock_hz:20000000});
  board.originalState=client.state;
  await board.loadRam([{address:0,data:Buffer.from([3,2,1,0])},{address:0x80000,data:Buffer.from([4,0,0,0])}]);
  assert.deepEqual(client.writes,[0,0x80000]);
  const snapshot=await board.capture();
  assert.equal(snapshot.pc,0);
  assert.equal(snapshot.variables.counter,4);
  assert.deepEqual(client.reads.at(-1),[0x80000,128]);
  const verified=new Map(client.memory);
  client.badReadback=0x80000;
  client.writes=[];
  await assert.rejects(board.loadRam([{address:0,data:Buffer.alloc(4)},{address:0x80000,data:Buffer.alloc(4)}]),/回读校验失败/);
  assert.deepEqual(client.writes,[0,0x80000,0x80000,0]);
  assert.deepEqual(client.memory,verified);
  await board.disconnect();
  assert.deepEqual(client.actions.slice(-2),["close","end"]);
});

test("兼容旧连接与 cJTAG，非启动核下载和错误的 Hart 内存布局均在连接前失败",async()=>{
  for(const transport of [undefined,"cjtag"]){
    const {client,target}=fixture("attach");
    if(transport){
      client.expectedConnection={transport};
      target.connection={mode:"riscv",transport,hart:0};
    }else delete target.connection;
    const board=new Board(target,client);
    await board.open();await board.disconnect();
    assert.deepEqual(client.actions,["init","session_open","close","end"]);
  }
  for(const request of ["launch","attach"]){
    const target=mappedTarget(1),client=new Client();
    target.request=request;
    if(request==="attach")target.plan.hart=0;
    const board=new Board(target,client);
    await assert.rejects(board.open(),/Hart/);
    await board.disconnect();
    assert.deepEqual(client.actions,["end"]);
  }
});

test("未对齐 4 KiB 内存窗按 ProbeX 显式读上限切分，保持地址顺序和计数",async()=>{
  const {client,board}=fixture("attach");
  client.memory.set(DLM,Buffer.from(Array.from({length:4100},(_,i)=>i%173)));
  await board.open();
  await board.completeAttach();
  assert.deepEqual(await board.read(DLM,4100),client.memory.get(DLM));
  assert.deepEqual(client.reads,[[DLM,4096],[DLM+4096,4]]);
  assert.equal(board.protocol.memoryReads,2);
  assert.equal(board.protocol.readBytes,4100);
  await board.disconnect();
});

test("RAM 首段回读失败不回写未尝试下载的段",async()=>{
  const {client,board}=fixture();
  const previous=client.memory.get(ILM);
  client.badReadback=ILM;
  await assert.rejects(board.open(),/回读校验失败/);
  await board.disconnect();
  assert.deepEqual(client.writes,[ILM,ILM]);
  assert.deepEqual(client.memory.get(ILM),previous);
});

test("停核变量使用 Progbuf，总线批读单独校验地址顺序",async()=>{
  const {target,client,board}=fixture();
  client.mask="0x00000000000000000100000020000000";
  const extra=[DLM+1024,DLM+2048];
  extra.forEach((address,i)=>{
    client.memory.set(address,Buffer.alloc(4,0x80+i));
    target.variables.push({name:"extra"+i,address,size:4});
  });
  const snapshot=await board.open();
  assert.equal(client.batch,undefined);
  assert.equal(snapshot.variables.extra0,0x80808080);
  assert.equal(snapshot.variables.extra1,0x81818181);
  const {memoryReads,readBytes}=board.protocol;
  await board.capture();
  assert.equal(board.protocol.memoryReads,memoryReads+4);
  assert.equal(board.protocol.readBytes,readBytes+140);
  await board.control("resume");
  const ranges=extra.map(start=>({start,end:start+4}));
  await board.captureWindows(ranges);
  assert.deepEqual(client.batch,extra);
  client.reverse=true;
  await assert.rejects(board.captureWindows(ranges),/批读结果/);
  await board.disconnect();
});

test("探针、Hart、JTAG 或 RTT 符号不一致时关闭会话，不额外读取 ROM、停核或下载", async () => {
  for(const mismatch of [{probe:"PXOB-B"},{hart:1},{idcode:"0x00000000"},{rttAddress:"0x00210040"}]) {
    const {board,client} = fixture();
    Object.assign(client,mismatch);
    await assert.rejects(board.open(),/调试配置不符|RTT 控制块地址/);
    assert.equal(client.actions.includes("memory_read"),false);
    await board.disconnect();
    assert.deepEqual(client.actions.slice(-2),["close","end"]);
    assert.ok(!client.actions.includes("halt") && !client.actions.includes("register_batch"));
    assert.deepEqual(client.writes,[]);
  }
});

for(const state of ["running","halted"]) {
  test("第二段回读失败后恢复 ILM、DLM，复位并恢复运行状态 "+state, async () => {
    const {client,board,target} = fixture();
    client.state = state;
    client.badReadback = DLM;
    const memory = new Map(client.memory), regs = {...client.regs};
    await assert.rejects(board.open(),/RAM 回读校验失败/);
    assert.deepEqual(client.writes,[ILM,DLM,DLM,ILM]);
    assert.equal(target.download,undefined);
    await board.disconnect();
    assert.deepEqual(client.memory,memory);
    assert.deepEqual(client.regs,{...regs,mie:0});
    assert.equal(client.state,state);
    assert.equal(client.actions.filter(a=>a==="reset").length,2);
    assert.equal(client.actions.includes("resume"),false);
    assert.deepEqual(client.actions.slice(-2),["close","end"]);
  });
}

test("仅附加与直接分离只建立和关闭延迟发现会话，不触碰运行或暂停的目标", async () => {
  for(const state of ["running","halted"]) {
    const {board,client}=fixture("attach");
    client.state=state;
    client.memory.clear();
    client.regs.pc=0x80000000;
    await board.open();
    await board.disconnect();
    assert.equal(client.state,state);
    assert.deepEqual(client.actions,["init","session_open","close","end"]);
    assert.deepEqual(client.writes,[]);
    assert.deepEqual(client.reads,[]);
  }
});

test("RAM 启动先复位再下载，单步恢复硬件断点，断开时清理断点并复位", async () => {
  const {board,client,target} = fixture();
  const regs = {...client.regs};
  const first = await board.open();
  assert.equal(first.pc,ILM);
  assert.equal(first.registers.mstatus,regs.mstatus & ~8);
  assert.equal(first.registers.mie,0);
  const reset=client.actions.indexOf("reset");
  assert.ok(reset>=0 && reset<client.actions.indexOf("memory_write"));
  assert.equal(client.actions.lastIndexOf("reset"),reset);
  assert.ok(client.actions.lastIndexOf("memory_write")<client.actions.indexOf("register_batch"));
  assert.deepEqual(first.variables,{counter:41,checksum:0,triangle:0,square:0,previous_tick:0xffffffff});
  assert.equal(target.rttAddress,DLM+32);
  assert.deepEqual(target.download.map(d=>[Number(d.address),d.bytes,d.verified]),[[ILM,360,true],[DLM,832,true]]);
  await board.point(ILM,true);
  await board.point(ILM,true);
  await board.point(ILM+4,true);
  assert.equal(client.actions.filter(a=>a==="set_bp").length,2);
  await assert.rejects(board.point(ILM+1,true),/无效断点/);
  client.deferObservation = true;
  const observation = await board.step(ILM);
  assert.equal(observation.stop_id,7);
  assert.deepEqual(client.points,new Set([ILM,ILM+4]));
  const reads = client.reads.length;
  const {registerReads,memoryReads,readBytes} = board.protocol;
  const stopped = await board.capture(observation);
  assert.deepEqual(client.reads.slice(reads),[[DLM,128],[DLM+768,4]]);
  assert.deepEqual(stopped.ramBytes,[...client.memory.get(DLM).subarray(0,128)]);
  assert.equal(board.protocol.registerReads,registerReads+1);
  assert.equal(board.protocol.memoryReads,memoryReads+2);
  assert.equal(board.protocol.readBytes,readBytes+132);
  assert.equal(stopped.pc,ILM+4);
  assert.equal(stopped.deviceStop,7);
  await assert.rejects(board.capture({...observation,pc:ILM}),/PC 与寄存器/);
  client.failStep = true;
  await assert.rejects(board.step(ILM+4),/step failed/);
  assert.deepEqual(client.points,new Set([ILM,ILM+4]));
  Object.assign(client.regs,{x10:15,x11:16,x12:17,x13:18,x14:42,x15:DLM});
  client.state = "running";
  await board.disconnect();
  assert.equal(client.points.size,0);
  assert.deepEqual(client.writes,[ILM,DLM]);
  assert.equal(client.actions.filter(a=>a==="reset").length,2);
  assert.equal(client.state,"running");
});

test("单步复用本次停机返回的 ABI 寄存器，下一次停机不复用旧 SP",async()=>{
  const calls=[];
  let stop=8;
  const board=new Board({plan:{hart:1}},{
    call:async(name,args)=>{
      calls.push(name);
      if(name==="register_dump")return {registers:{x2:{dec:0x3000}}};
      return {result:{observation:{pc:0x100,state:"halted",stop_id:stop},
        context:{hart:1,stop_id:8,registers:{pc:"0x100",ra:"0x108",sp:"0x2000"}}}};
    }
  });
  await board.step(0xfe);
  assert.deepEqual(await board.registers(["x1","x2"]),{x1:0x108,x2:0x2000});
  stop++;
  await board.step(0x100);
  assert.deepEqual(await board.registers(["x2"]),{x2:0x3000});
  assert.deepEqual(calls,["core_control","core_control","register_dump"]);
});
