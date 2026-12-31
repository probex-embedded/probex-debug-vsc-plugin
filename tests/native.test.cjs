const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildTarget, bundledProject, bindWorkspace } = require("../native/targets.cjs");
const { trace, sources } = require("../prototype/session.js");

test("原生 C 代码与离线样本在 45 个停机点和全部源码行一致", () => {
  for (const profile of ["cm4","cm0plus","hpm5151"]) {
    const target = buildTarget({profile},bundledProject,1);
    trace.forEach(([name,line],i)=>{
      const row = target.byAddress.get(target.addresses[i]);
      assert.equal(row.line,line);
      assert.equal(path.basename(row.file),name);
      assert.equal(target.lines.get(row.file).get(line),row.address);
    });
    for (const [file,text] of target.sources) {
      const src = sources[path.basename(file)];
      assert.deepEqual(text.split(/\r?\n/).slice(src.start-1,src.start-1+src.lines.length),src.lines);
    }
  }
});
test("OB、目标核、接口及用户镜像互相校验", () => {
  const hpm = buildTarget({profile:"hpm5151",probe:"ob"},bundledProject,1);
  assert.throws(()=>buildTarget({profile:"cm4",probe:"ob"},bundledProject,1),/探针/);
  assert.throws(()=>buildTarget({profile:"hpm5151",clockMHz:30},bundledProject,1),/时钟/);
  assert.throws(()=>buildTarget({profile:"cm4"},null,1,hpm.image),/Cortex-M/);
  assert.equal(hpm.coreId,"hart0");
  assert.equal(hpm.link,"JTAG");
});
test("离线 ELF 仅关联工作区中唯一的匹配路径，未关联时不读取构建机文件",async ()=>{
  const config={profile:"cm4"};
  const t=buildTarget(config,null,2,buildTarget(config,bundledProject,1).image);
  assert.equal(t.offline,true);
  assert.equal(t.files.size,0);
  await bindWorkspace(t,{workspaceFolders:[{}],asRelativePath:u=>u.fsPath,
    findFiles:async()=>["/app/src/app/main.c","/app/other/main.c","/app/lib/pwm.c","/app/archive/pwm.c"].map(fsPath=>({scheme:"file",fsPath}))});
  assert.deepEqual([...t.files],[["src/app/main.c","/app/src/app/main.c"]]);
  assert.equal(t.sources.size,0);
});
