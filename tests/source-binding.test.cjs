const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const os=require("node:os");
const path=require("node:path");
const {bindWorkspace}=require("../native/targets.cjs");

function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"probex-source-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const folder=path.join(root,"workspace");
  fs.mkdirSync(folder);
  const uri=fsPath=>({scheme:"file",fsPath});
  const uris=[];
  const workspace={
    workspaceFolders:[{uri:uri(folder)}],
    findFiles:async()=>uris,
    asRelativePath:u=>path.relative(folder,u.fsPath)
  };
  function file(relative,contents) {
    const name=path.join(root,relative);
    fs.mkdirSync(path.dirname(name),{recursive:true});
    fs.writeFileSync(name,contents);
    return name;
  }
  function local(relative) {
    const name=file("workspace/"+relative,"// workspace "+relative+"\n");
    uris.push(uri(name));
    return name;
  }
  const target={hardware:true,elfPath:file("build/firmware.elf",""),lines:new Map(),
    paths:{},files:new Map(),sources:new Map()};
  async function bind(...keys) {
    for(const key of keys) target.lines.set(key,new Map([[1,0x3000]]));
    await bindWorkspace(target,workspace);
  }
  function linked(key,expected) {
    assert.equal(target.files.get(key),expected,key);
    assert.equal(target.paths[key],expected,key);
    assert.equal(target.sources.get(key),fs.readFileSync(expected,"utf8"),key);
  }
  function unlinked(key) {
    assert.equal(target.files.has(key),false,key);
    assert.equal(Object.hasOwn(target.paths,key),false,key);
    assert.equal(target.sources.has(key),false,key);
  }
  return {root,workspace,uris,file,local,bind,linked,unlinked};
}

test("源码绑定优先工作区相对路径、最长匹配后缀和唯一副本",async t=>{
  const f=fixture(t);
  const main=f.local("app/main.c");
  f.local("tests/main.c");
  const original=f.file("sdk/drivers/uart.c","// SDK original\n");
  const driver=f.local("port/drivers/uart.c");
  f.local("mocks/uart.c");
  const moved=f.file("old/source/platform.c","// old copy\n");
  const copy=f.local("board/platform.c");
  await f.bind("app/main.c",original,moved);
  f.linked("app/main.c",main);
  f.linked(original,driver);
  f.linked(moved,copy);
});

test("工作区无匹配时可同时绑定本地 DWARF 绝对路径的 C 与汇编源码",async t=>{
  const f=fixture(t);
  const app=f.local("main.c");
  const source=f.file("external SDK/src/clock.c","void clock_init(void) {}\n");
  const asm=f.file("external SDK/startup.S","_start:\n  nop\n");
  await f.bind("main.c",source,asm);
  f.linked("main.c",app);
  f.linked(source,source);
  f.linked(asm,asm);
});

test("单独打开 ELF 且没有工作区时仍使用 DWARF 中可读的绝对源码路径",async t=>{
  const f=fixture(t);
  f.workspace.workspaceFolders=[];
  const src=f.file("standalone/src/main.c","int main(void) { return 0; }\n");
  await f.bind(src);
  f.linked(src,src);
});

test("大工作区能找到靠后的源码，同名副本有歧义时使用明确的绝对路径",async t=>{
  const f=fixture(t);
  const original=f.file("sdk/real/main.c","// actual source\n");
  f.local("other/main.c");
  f.local("second/main.c");
  while(f.uris.length<12001) {
    const fsPath=path.join(f.root,"workspace","generated","extra"+f.uris.length+".c");
    f.uris.push({scheme:"file",fsPath});
  }
  const relative=f.local("other/relative.c");
  await f.bind(original,"relative.c");
  f.linked(original,original);
  f.linked("relative.c",relative);
});

test("工作区同名候选或 DWARF 文件名有歧义时，不按先后顺序随意关联",async t=>{
  const f=fixture(t);
  f.local("a/main.c");
  f.local("b/main.c");
  f.local("startup.S");
  await f.bind("main.c","alpha/startup.S","beta/startup.S");
  for(const key of ["main.c","alpha/startup.S","beta/startup.S"]) f.unlinked(key);
});

test("绝对路径回退跳过非源码、目录和不存在的文件，不影响其余文件",async t=>{
  const f=fixture(t);
  const config=f.file("external/.env","EXAMPLE=fixture\n");
  const directory=path.join(f.root,"external/folder.c");
  fs.mkdirSync(directory);
  const missing=path.join(f.root,"external/missing.c");
  const valid=f.file("external/board.h","#define BOARD_ID 1\n");
  await f.bind(config,directory,missing,valid);
  for(const key of [config,directory,missing]) f.unlinked(key);
  f.linked(valid,valid);
});

test("未受信任的工作区不会按 DWARF 绝对路径读取外部源码",async t=>{
  const f=fixture(t);
  f.workspace.isTrusted=false;
  const source=f.file("external/sdk/driver.c","void driver(void) {}\n");
  await f.bind(source);
  f.unlinked(source);
});

test("远程构建可映射 Linux 与 Windows 目录，明确指定的子目录和 launch.json 优先",async t=>{
  const f=fixture(t);
  f.local("wrong/main.c");
  const main=f.local("app files/main.c");
  const sdk=f.file("local sdk/src/io.c","void mapped_driver() {}\n");
  const cxx=f.local("firmware/control.cpp");
  f.workspace.getConfiguration=()=>({get:name=>name==="sourceFileMap"?{
    "/remote/build":"wrong","/remote/build/sdk":path.dirname(path.dirname(sdk)),
    "C:/ci/BUILD":"${workspaceFolder}/firmware"}:undefined});
  const keys=["/remote/build/main.c","/remote/build/sdk/src/io.c","c:\\CI\\build\\control.cpp"];
  const target={hardware:true,paths:{},sources:new Map(),files:new Map([[keys[0],"/old/main.c"]]),
    lines:new Map(keys.map(k=>[k,new Map()]))};
  const config={sourceFileMap:{"/remote/build":"app files"}};
  await bindWorkspace(target,f.workspace,config);
  assert.deepEqual([...target.files.values()],[main,sdk,cxx]);
  for(const [key,file] of target.files){
    assert.equal(target.paths[key],file);
    assert.equal(target.sources.get(key),fs.readFileSync(file,"utf8"));
  }
  assert.deepEqual(target.sourceFileMap,config.sourceFileMap);
});

test("失效的显式映射不会跳到同名副本，前缀遵循目录边界，受限工作区忽略映射",async t=>{
  const f=fixture(t);
  f.local("accidental/startup.S");
  const other=f.local("b/util.c");
  f.workspace.getConfiguration=()=>({get:()=>({"/builder":"missing"})});
  await f.bind("/builder/startup.S","/builder-other/util.c");
  f.unlinked("/builder/startup.S");
  f.linked("/builder-other/util.c",other);
  f.workspace.isTrusted=false;
  f.workspace.getConfiguration=()=>assert.fail("restricted settings");
  f.file("workaround/notInWorkspace.c","// should not open");
  await f.bind("/builder/notInWorkspace.c");
  f.unlinked("/builder/notInWorkspace.c");
});

test("相对源码映射按当前文件夹解析，不会在所有显式指定时扫描工作区",async t=>{
  const f=fixture(t);
  const file=f.local("local/src/app.c");
  f.workspace.getConfiguration=()=>({get:()=>({".":"local"})});
  f.workspace.findFiles=()=>assert.fail("unnecessary search");
  await f.bind("./src/app.c");
  f.linked("./src/app.c",file);
});
