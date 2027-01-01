// Offline scoring only. No access to the agent, firmware, or active target.
"use strict";
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");
const root=path.resolve(process.argv[2]);
const ids=new Set(),turns=[],batches=[];
let build,elf;
const motion="零速且测速计数不变",loss="支持电流通路缺相",stuck="优先怀疑反馈卡零";
const frozen="疑似角度遥测冻结",badSpeed="疑似转速遥测异常";
const labels=["正常","两级负载阶跃","B 相缺相","转速振荡","停转","A 相偏置","停转对照","停转与 B 相开路","停转与 B 相反馈卡零","速度与角度遥测冻结"];
function score(c,frames){
  const has=s=>c.reply.includes(s);
  const phase=frames.some(w=>["a","b","c"].every(p=>w.columns.includes("motor_i"+p+"_ma")));
  const missing=c.reply.includes("证据不完整");
  const expected=[
    (has("上报转速稳定")||has("本窗转速与目标一致"))&&phase,
    has("两级负载阶跃 90 / 270 mNm")&&has("支持负载扰动"),
    has("B 相指令变化")&&has(loss),
    /转速周期波动，峰峰值 \d+ rpm，约 12\.\d+ Hz/.test(c.reply)&&has("支持负载扰动"),
    has(motion),
    /A 相实测相对反推均值偏差 (?:59\d|60\d)(?:\.\d+)? mA，疑似偏置/.test(c.reply),
    has(motion)&&has(loss)&&has("B 相指令变化"),
    has(motion)&&has(stuck)&&has("B 相反推值"),
    has(frozen)&&has(badSpeed)
  ];
  const unexpected=[[motion,[4,6,7]],[loss,[2,6]],[stuck,[7]],[frozen,[8]],[badSpeed,[8]],["疑似偏置",[5]],["两级负载阶跃",[1]]]
    .some(([s,modes])=>has(s)&&!modes.includes(c.mode));
  return unexpected?"冲突":!expected[c.mode]?"未命中":missing?"仍有缺口":"命中";
}
for(let n=1;n<=6;n++){
  const dir="run-"+n,read=name=>fs.readFileSync(path.join(root,dir,name),"utf8");
  const lines=name=>read(name+".jsonl").trim().split("\n").map(JSON.parse);
  const meta=JSON.parse(read("run.json")),cases=lines("cases"),calls=lines("provider");
  const compound=n%2===0;
  build??=meta.build;elf??=meta.elf;
  assert.equal(meta.build,build);assert.equal(meta.elf,elf);
  assert.equal(meta.effort,"adaptive");assert(!ids.has(meta.sessionId));ids.add(meta.sessionId);
  assert.equal(meta.suite==="compound",compound);
  assert.deepEqual(cases.map(c=>c.mode),meta.order);
  assert.equal(cases.length,compound?4:6);
  const batch=[];
  for(const c of cases){
    const requests=calls.filter(p=>p.time>=c.start&&p.time<=c.end);
    const reports=c.measures.map(m=>JSON.parse(m.split("返回结果\n")[1].replace(/窗口 #\d+$/,"")));
    const waves=reports.filter(w=>w.source==="periodic_dump");
    const item={batch:n,round:c.round+1,mode:c.mode,row:compound?c.round+6:c.mode,score:score(c,waves),
      ms:c.end-c.start,submissions:c.attempts,requests:requests.length,high:requests.filter(p=>p.effort==="high").length,
      retries:requests.filter(p=>p.error).length,tools:reports.length,errors:reports.filter(p=>p.error).length,
      adjusted:waves.filter(w=>w.adjustment).length,windows:waves.length,early:Number(waves.some(w=>w.conclusion))};
    turns.push(item);batch.push(item);
  }
  batches.push(batch);
}
const fields=Object.keys(turns[0]);
fs.writeFileSync(path.join(root,"scores.csv"),[fields,...turns.map(t=>Object.values(t))].map(a=>a.join(",")).join("\n")+"\n");
const sum=(k,rows=turns)=>rows.reduce((s,t)=>s+t[k],0);
const hits=rows=>rows.filter(t=>t.score==="命中").length;
const totals=Object.fromEntries(fields.slice(5).map(k=>[k,sum(k)]));
console.log({hits:hits(turns),...totals},turns.filter(t=>t.score!=="命中"));
const fmt=t=>(t/1000).toFixed(1)+" s";
const replay=t=>"run-"+t.batch+"/demo.html#"+t.mode;
const matrix=labels.map((name,i)=>'<tr><th>'+name+'</th>'+turns.filter(t=>t.row===i).map(t=>
  '<td><a class="'+(t.score==="命中"?"ok":"warn")+'" href="'+replay(t)+'">'+t.score+' · '+fmt(t.ms)+'</a><small>'+t.windows+' 窗　'+(t.early?'提前收敛':'常规结束')+'　'+t.requests+' 次请求'+'</small></td>').join("")+'</tr>').join("");
const list=batches.map((b,i)=>'<tr><th><a href="run-'+(i+1)+'/demo.html">第 '+Math.ceil((i+1)/2)+' 轮 · '+(i%2?"专项":"盲测")+' ↗</a></th><td>'+hits(b)+' / '+b.length+'</td><td>'+fmt(sum("ms",b))+'</td><td>'+sum("requests",b)+' / '+sum("retries",b)+'</td><td>'+sum("tools",b)+' / '+sum("errors",b)+'</td></tr>').join("");
function comparison(previous){
  if(!previous)return "";
  const baseline=fs.readFileSync(path.join(previous,"scores.csv"),"utf8").trim().split("\n").slice(1);
  const [header,...records]=fs.readFileSync(path.join(root,"metrics.csv"),"utf8").trim().split("\n").map(l=>l.split(","));
  assert.equal(baseline.length,30);
  assert.equal(records.length,60);
  const old=records.slice(0,30),now=records.slice(30);
  for(const series of [old,now]){
    assert.equal(new Set(series.map(r=>r[1])).size,1);
    assert.equal(new Set(series.map(r=>r[0])).size,6);
    assert.deepEqual(series.map(r=>r[2]+r[4]).sort(),old.map(r=>r[2]+r[4]).sort());
  }
  assert.equal(now[0][1],build);
  const values=(rows,key)=>rows.map(r=>Number(r[header.indexOf(key)]));
  const total=key=>rows=>values(rows,key).reduce((s,n)=>s+n,0);
  const median=arr=>{const a=arr.slice().sort((a,b)=>a-b);return (a[14]+a[15])/2};
  const metrics=[
    ["主症状命中",rows=>rows===old?baseline.filter(s=>s.split(",")[4]==="命中").length:hits(turns)],
    ["单题中位耗时",rows=>median(values(rows,"turn_ms")),fmt],
    ["单题平均耗时",rows=>total("turn_ms")(rows)/30,fmt],
    ["单题 P90 耗时",rows=>values(rows,"turn_ms").sort((a,b)=>a-b)[26],fmt],
    ["30 题累计耗时",total("turn_ms"),fmt],
    ["模型请求累计耗时",total("provider_ms"),fmt],
    ["平均每次模型请求",rows=>total("provider_ms")(rows)/total("provider_requests")(rows),fmt],
    ["模型请求次数",total("provider_requests")],
    ["模型失败请求（含超时）",total("provider_errors")],
    ["其中超时",total("timeouts")],
    ["最终候选提交次数",total("drafts")],
    ["请求 high 次数",total("high_requests")],
    ["变量查找次数",total("searches")],
    ["工具调用次数",total("tools")],
    ["工具失败次数",total("tool_errors")],
    ["有效波形数",total("windows")],
    ["提前收敛题数",rows=>values(rows,"early_window").filter(Boolean).length]
  ];
  const lines=metrics.map(([label,fn,format=String])=>{
    const a=fn(old),b=fn(now);
    return "<tr><th>"+label+"</th><td>"+format(a)+"</td><td>"+format(b)+"</td><td>"+(a===b?"持平":a?((b-a)*100/a).toFixed(1)+"%":"新增")+"</td></tr>";
  });
  return '<h2>同一仿真固件 · 两版各 30 题</h2><section><table><thead><tr><th>指标</th><th>上版 '+old[0][1]+'</th><th>本版 '+build+'</th><th>变化</th></tr></thead>'+lines.join("")+'</table></section>'+
    '<p>上版采用已归档的三轮记录。每版各六个会话，调用同一在线模型，均含超时与重试。P90 取耗时从小到大的第 27 题。模型耗时含进程、网络与推理。两次运行的在线服务负载、工况顺序与模型输出可能不同。</p>';
}
fs.writeFileSync(path.join(root,"index.html"),`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>ProbeX Debug · 电机盲测回放</title>
<style>
body{background:#0a131f;color:#e8f1fe;margin:4vw auto;padding:0 3vw;max-width:1120px;font:16px/1.6 system-ui,sans-serif}
h1{font-size:clamp(26px,4vw,43px);line-height:1.2;margin:14px 0}p,small{color:#a5bdd2}small{display:block;font-size:13px}
a{color:#92caff;text-decoration:none}a:hover{text-decoration:underline}.ok,b{color:#6ce5ca}.warn{color:#ffc178}
section{overflow:auto;border-radius:12px;background:#121f30;margin:14px 0 28px}table{width:100%;text-align:left;white-space:nowrap;border-collapse:collapse}
td,th{padding:10px 18px;border-bottom:1px solid #27364b}thead,tr:nth-child(7){background:#1b3048}tr:hover{background:#20354b}
</style>
<b>PROBEX DEBUG　/　HPM6E80　+　PROBEX LITE　/　${build}</b>
<h1>在线电机诊断 · 三轮实机回放</h1>
<p>每题只问「这台电机现在有什么异常？」。开发板 RAM 运行电机仿真，无外接电机。六批分别启动调试，每批内连续切换，单独清空模型对话。点击结果查看该题的插件截图、模型请求、校验和原始采样。</p>
<h2>主症状命中 ${hits(turns)} / 30　·　${sum("windows")} 个窗口</h2>
<section><table><thead><tr><th>注入场景</th><th>第一轮</th><th>第二轮</th><th>第三轮</th></tr></thead>${matrix}</table></section>
${comparison(process.argv[3])}
<h2>按调试会话查看</h2><section><table><thead><tr><th>回放入口</th><th>命中</th><th>题目总耗时</th><th>模型请求 / 失败</th><th>工具调用 / 失败</th></tr></thead>${list}</table></section>
<p>调频指按通道能力修正的采样请求数。升档指客户端发出的 high 请求数。用时从提问开始到界面核对结束，包含重试。点击每批回放中的自动播放可按实际顺序浏览。</p>
<p>评分按最终回答中的主症状与注入条件比对。出现冲突、未命中或标记证据不完整均不计入命中。正常要求窗内转速稳定且覆盖三相，堵转仅评估停转表现。专项首题为停转对照。没有验证机械根因或实际电机安全性。</p>
<a href="scores.csv">逐题结果 CSV</a>　<a href="metrics.csv">含上版的请求与耗时 CSV</a></html>`);
