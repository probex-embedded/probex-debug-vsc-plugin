const test=require("node:test");
const assert=require("node:assert/strict");
const {Instruments}=require("../native/instruments.cjs");

// SEGGER RTT on RV32: 16-byte ID, two int32 counts, then 24 bytes per channel.
const base=0x00200000, cb=base+0x100, ring=base+0x800;
function fixture(capacity=32) {
  const ram=Buffer.alloc(0x4000);
  const end=base+ram.length;
  const target={request:"attach",generation:3,rttAddress:cb,rttSize:72,
    plan:{ramRanges:[{name:"DLM",start:base,end,bus:base}]}};
  const word=(offset,value)=>ram.writeUInt32LE(value,cb-base+offset);
  ram.write("SEGGER RTT",cb-base);
  word(16,1); word(20,1);
  word(28,ring); word(32,capacity);
  function fill(offset,text) {
    const bytes=Buffer.from(text);
    assert(bytes.length<capacity);
    for(let i=0;i<bytes.length;i++) ram[ring-base+(offset+i)%capacity]=bytes[i];
    word(36,(offset+bytes.length)%capacity); // WrOff
    word(40,offset);                         // RdOff
  }
  const reads=[],forbidden=[];
  const reject=action=>()=>{forbidden.push(action);throw Error(action)};
  const board={target,protocol:{rttReads:0,rttWrites:0},
    client:{call:reject("RTT RPC")},write:reject("write"),control:reject("core control"),
    async read(address,length) {
      reads.push({address,length});
      assert.equal(address%4,0);
      assert.equal(length%4,0);
      assert(address>=base && length>0 && address+length<=end);
      return ram.subarray(address-base,address-base+length);
    }};
  const adapter={board,target,ready:true,session:{phase:"attached"},onChange(){}};
  const live=new Instruments(adapter);
  return {board,live,target,ram,fill,word,reads,forbidden,end};
}

test("仅附加时按需预览 RTT 上行 0，跨环 UTF-8 合并解码，不移动游标或重复追加",async()=>{
  const {live,ram,fill,reads,forbidden}=fixture();
  const text="波形 42\n";
  fill(31,text); // The first character straddles the end of the ring.
  const before=Buffer.from(ram);
  await live.poll();
  assert.deepEqual(reads,[]);
  for(let n=1;n<=2;n++){
    await live.peekRtt();
    const {rtt,protocol}=live.data;
    assert.equal(rtt.ready,true);
    assert.equal(rtt.peek,true);
    assert.equal(rtt.up,32);
    assert.equal(rtt.upChannel,0);
    assert.equal(rtt.rx,Buffer.byteLength(text));
    assert.equal(rtt.readOffset,31);
    assert.equal(rtt.writeOffset,(31+rtt.rx)%32);
    assert.equal(rtt.entries.length,1);
    assert.equal(rtt.entries[0].channel,0);
    assert.equal(rtt.entries[0].dir,"rx");
    assert.equal(rtt.entries[0].text,text);
    assert.equal(protocol.rttReads,n);
    assert.equal(protocol.rttWrites,0);
    assert.deepEqual(ram,before);
  }
  const count=reads.length;
  await live.poll();
  assert.equal(reads.length,count);
  fill(3,"new");
  await live.peekRtt();
  assert.equal(live.data.rtt.rx,3);
  assert.deepEqual(live.data.rtt.entries.map(e=>e.text),["new"]);
  fill(6,"");
  await live.peekRtt();
  assert.equal(live.data.rtt.rx,0);
  assert.deepEqual(live.data.rtt.entries,[]);
  assert.deepEqual(forbidden,[]);
});

test("RTT 大环每次只预览 4096 字节，SBA 不回读整块缓冲区",async()=>{
  const {live,fill,reads,forbidden}=fixture(8192);
  fill(7936,"x".repeat(4096)+"y".repeat(2048));
  await live.peekRtt();
  assert.equal(live.data.rtt.rx,4096);
  assert.equal(live.data.rtt.available,6144);
  assert.equal(live.data.rtt.entries[0].text,"x".repeat(4096));
  const fetched=reads.filter(r=>r.address>=ring).reduce((n,r)=>n+r.length,0);
  assert.equal(fetched,4096);
  assert.deepEqual(forbidden,[]);
});

test("peekRtt 消息忽略旧会话，按 RAM 总线别名读取，预览不启用发送",async()=>{
  const {live,target,board,fill,reads,forbidden}=fixture();
  fill(5,"preview");
  const bank=target.plan.ramRanges[0];
  bank.bus=0x400000;
  const read=board.read;
  board.read=(address,length)=>read(address-bank.bus+bank.start,length);
  await live.handle({type:"peekRtt",generation:target.generation-1});
  assert.deepEqual(reads,[]);
  await live.handle({type:"peekRtt",generation:target.generation});
  assert.equal(live.data.rtt.entries[0].text,"preview");
  assert.equal(live.data.rtt.down,0);
  assert.equal(live.data.rtt.maxWrite,0);
  await assert.rejects(live.writeRtt("test"));
  assert.deepEqual(forbidden,[]);
});

test("RTT 预览拒绝缺失、截断或损坏的控制块，以及越界缓冲区和游标",async()=>{
  for(const [name,corrupt] of [
    ["缺少符号",f=>{f.target.rttAddress=undefined}],
    ["缺少通道描述符",f=>{f.target.rttSize=24}],
    ["控制块跨越 RAM 末端",f=>{f.target.rttAddress=f.end-8}],
    ["错误签名",f=>f.word(0,0)],
    ["高位伪装签名",f=>{f.ram[cb-base]|=0x80}],
    ["没有上行通道",f=>f.word(16,0)],
    ["负通道数",f=>f.word(16,0xffffffff)],
    ["多余通道数",f=>f.word(20,17)],
    ["描述符超出 ELF 符号",f=>f.word(20,2)],
    ["容量过小",f=>f.word(32,1)],
    ["缓冲区覆盖控制块",f=>f.word(28,cb+40)],
    ["空指针即使映射到 ILM 也无效",f=>{f.target.plan.ramRanges.push({start:0,end:512}); f.word(28,0)}],
    ["缓冲区不在 RAM",f=>f.word(28,0x80000000)],
    ["缓冲区尾部越界",f=>f.word(28,f.end-8)],
    ["写游标越界",f=>f.word(36,32)],
    ["读游标越界",f=>f.word(40,32)]
  ]){
    const f=fixture();
    f.fill(1,"test");
    corrupt(f);
    await assert.rejects(f.live.peekRtt(),name);
    assert(!f.reads.some(r=>r.address<base || r.address+r.length>f.end),name);
    assert(!f.reads.some(r=>r.address>=ring),name);
    assert.deepEqual(f.forbidden,[],name);
  }
});

test("HPM6750 共享 RAM 控制块和本地 DLM 环分别映射，显式读取不写游标、自动轮询不访问目标",async()=>{
  const {board,target,ram,word,fill,forbidden}=fixture();
  const shared=0x117c000,local=0x80000,physical=0x11c0000;
  target.request="launch";
  target.connection={hart:1};
  target.plan.ramRanges=[{start:shared,end:shared+0x4000,bus:shared},{start:local,end:local+0x40000,bus:physical}];
  target.rttAddress=shared+0x100;
  word(28,local+0x800);
  fill(31,"映射\n");
  const addresses=[];
  board.read=async(address,length)=>{
    addresses.push(address);
    const offset=address-(address>=physical?physical:shared);
    return ram.subarray(offset,offset+length);
  };
  const live=new Instruments({target,board,ready:true,session:{phase:"running"}});
  assert.equal(await live.bind(),false);
  assert.equal(await live.poll(),false);
  assert.deepEqual(addresses,[]);
  await live.readRtt();
  assert.deepEqual(addresses,[shared+0x100,physical+0x81c,physical+0x800]);
  assert.equal(live.data.rtt.entries[0].text,"映射\n");
  assert.equal(live.data.rtt.peek,true);
  await assert.rejects(live.writeRtt("x"));
  assert.deepEqual(forbidden,[]);
});

test("仅附加时待 RTT 控制块范围有效才执行发现，读取中切换会话后不再跟随环指针",async()=>{
  const {live,target,board,reads,fill,forbidden}=fixture();
  fill(31,"test");
  let attached=0;
  board.completeAttach=async()=>{attached++};
  target.rttAddress=0x80000000;
  await assert.rejects(live.peekRtt(),/控制块/);
  assert.equal(attached,0);
  target.rttAddress=cb;
  const read=board.read;
  board.read=async(...args)=>{
    const bytes=await read(...args);
    target.generation++;
    return bytes;
  };
  await assert.rejects(live.peekRtt(),/会话/);
  assert.equal(attached,1);
  assert.deepEqual(reads,[{address:cb,length:48}]);
  assert.equal(live.data.rtt.ready,false);
  assert.deepEqual(forbidden,[]);
});

test("SBA 读取失败时拒绝本次 RTT 预览，不退回会消耗数据的读命令",async()=>{
  const {live,board,fill,forbidden}=fixture();
  fill(2,"test");
  const read=board.read;
  board.read=async(address,length)=>{
    if(address>=ring)throw Error("SBA unavailable");
    return read(address,length);
  };
  await assert.rejects(live.peekRtt(),/SBA unavailable/);
  assert.deepEqual(live.data.rtt.entries,[]);
  assert.deepEqual(forbidden,[]);
});

test("多路 RTT 只读预览按真实描述符选择通道，跳过二进制流并保留所有板端指针",async()=>{
  const {live,target,word,ram,fill,reads,forbidden}=fixture();
  target.rttSize=24+24*4;
  word(16,3);fill(0,"first");
  for(const [ch,name,text] of [[1,"SysView","binary"],[2,"Shell","RX 测试"]]){
    const p=24+ch*24,label=base+512+ch*64,buffer=ring+ch*128;
    word(p,label);word(p+4,buffer);word(p+8,128);
    word(p+12,Buffer.byteLength(text));word(p+16,0);
    ram.write(name,label-base);ram.write(text,buffer-base);
  }
  const before=Buffer.from(ram);
  await live.peekRtt();
  assert.equal(live.data.rtt.entries[0].text,"first");
  assert.equal(live.data.rtt.binary,1);
  assert.deepEqual(live.data.rtt.channels.up.map(c=>c.index),[0,2]);
  assert.throws(()=>live.selectRtt("up",1),/通道/);
  const count=reads.length;
  live.selectRtt("up",2);
  assert.equal(reads.length,count);
  assert.equal(live.data.rtt.entries.length,0);
  await live.peekRtt();
  assert.equal(live.data.rtt.entries[0].text,"RX 测试");
  assert.equal(live.data.rtt.entries[0].channel,2);
  assert.equal(live.data.rtt.name,"Shell");
  assert.equal(live.data.rtt.readOffset,0);
  assert(!reads.some(({address})=>address===ring+128));
  assert.deepEqual(ram,before);
  assert.deepEqual(forbidden,[]);
});

test("只读预览发现选中通道已关闭，先更新列表，不擅自读取其他通道",async()=>{
  const {live,fill,reads,forbidden}=fixture();
  fill(0,"fresh");
  await live.peekRtt(3);
  assert.equal(live.data.rtt.ready,false);
  assert.equal(live.data.rtt.upChannel,0);
  assert.equal(live.data.rtt.entries.length,0);
  assert(!reads.some(r=>r.address===ring));
  await live.peekRtt();
  assert.equal(live.data.rtt.entries[0].text,"fresh");
  assert.deepEqual(forbidden,[]);
});

test("Chat RTT preview preserves the active terminal and target cursor",async()=>{
  const {live,target,fill,ram,forbidden}=fixture();
  const adapter=live.adapter;
  Object.assign(target,{hardware:true,image:{bindingInfo:{}}});
  Object.assign(adapter,{live,enqueue:fn=>fn()});
  const terminal=live.data.rtt;
  terminal.streaming=true;
  fill(31,"live 42");
  const before=Buffer.from(ram);
  const tools=require("../native/chat-capture.cjs").bindCapture(()=>adapter);
  const result=await tools.run({channel:0},{},"probex_rtt");
  assert.equal(result.text,"live 42");
  assert.equal(live.data.rtt,terminal);
  assert(terminal.streaming);
  assert.deepEqual(ram,before);
  assert.deepEqual(forbidden,[]);
});
