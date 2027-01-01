"use strict";
const fs=require("node:fs"),path=require("node:path");
const dir=process.argv[2],blind=process.argv.includes("--blind");
const out=path.resolve(blind?"outputs/motor-blind":"outputs/motor-sim");
fs.mkdirSync(out,{recursive:true});
const read=file=>fs.readFileSync(path.join(dir,file));
const results=blind?read("cases.jsonl").toString().trim().split("\n").map(line=>JSON.parse(line)):
  read("results.txt").toString().trim().split("规则诊断 · ").slice(1).map((r,i)=>{
    const [expected,...lines]=r.trim().split("\n");
    return {expected,reply:lines.join("　"),mode:i};
  });
if(results.length!==6 || new Set(results.map(r=>r.expected)).size!==6)throw Error("Expected six distinct cases");
const labels=["正常","负载阶跃","B 相缺相","转速振荡","堵转","A 相传感器偏置"];
const shot=file=>{
  const image=read(file);
  fs.writeFileSync(path.join(out,file),image);
  return "data:image/png;base64,"+image.toString("base64");
};
const audit=fs.existsSync(path.join(dir,"audit.json"))?JSON.parse(read("audit.json")):{};
const slides=results.map(({expected,reply,measures,mode,displayed})=>({
  audit:audit[expected]??(displayed?{displayed,expected:displayed}:null),
  title:expected,lines:[reply],measures,src:shot("mode-"+(mode??labels.indexOf(expected))+".png")
}));
for(const f of ["setup.png","launch.png","running.png","results.txt","lifecycle.jsonl","dap-events.jsonl","details.png","recall.png","cases.jsonl"])
  if(fs.existsSync(path.join(dir,f)))fs.copyFileSync(path.join(dir,f),path.join(out,f));
const note=blind?"按钮按完成顺序标注注入工况。下方为模型原始回复，可能含有误判。盲测桥接程序限定五个可观测变量，并提供搜索词、采样参数示例。窗口号在每个会话重新计数。":"Chat 使用本地 ACP 规则程序，先采 512 点，再按结果复测 1024 点。";
fs.writeFileSync(path.join(out,"demo.html"),`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>ProbeX Debug · 电机仿真实机演示</title>
<style>
*{box-sizing:border-box}body{background:#11151b;color:#e6edf5;margin:0;font:15px/1.6 system-ui,sans-serif}main{max-width:1550px;margin:auto;padding:18px 3vw}header,nav{display:flex;gap:10px;align-items:center;flex-wrap:wrap}small{color:#8ea4bd;letter-spacing:.05em}h1{margin:0;font-size:21px}button{background:#1e2733;color:#e1ebf5;border:1px solid #364458;padding:6px 13px;font:inherit;cursor:pointer;border-radius:7px}button[aria-pressed=true]{color:#0b2425;background:#60e1d0;border-color:#60e1d0}nav{margin:12px 0}#play{margin-left:auto}details{margin-bottom:12px}summary{cursor:pointer;color:#60e1d0}pre{max-height:38vh;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;background:#1e2733;padding:14px}p{white-space:pre-wrap;margin:4px 0 12px;color:#d0deee;font-variant-numeric:tabular-nums}img{width:100%;display:block;cursor:zoom-in;border:1px solid #344153;border-radius:8px}img:fullscreen{object-fit:contain;cursor:zoom-out}footer{margin:8px 0;color:#9bb0c5;font-size:13px}
#audit{padding:8px 0;color:#60e1d0}#audit.warn{color:#ffbd78;font-weight:600}svg{width:100%;display:block;max-height:260px;background:#181f28;margin-top:10px}
</style><main><header><h1>ProbeX Debug · 电机仿真</h1><small>HPM6E80　/　ProbeX Lite　/　${blind?"随机盲测":"10 kHz"}　/　VS Code 实机截图</small></header><nav></nav><small>${note}</small><div id="audit"></div><p></p><details hidden><summary>查看工具参数与实测结果</summary><pre></pre></details><img alt="ProbeX 示波器和 Chat 实测结果"><footer>通过 RTT 切换板上仿真工况。点击截图全屏查看，使用左右方向键切换。此回放不连接硬件。</footer></main>
<script>
const slides=${JSON.stringify(slides).replaceAll("<","\\u003c")};
const nav=document.querySelector("nav"),pic=document.querySelector("img");
let i=0,timer;
const buttons=slides.map((s,k)=>{const b=document.createElement("button");b.textContent=k+"  "+s.title;b.onclick=()=>{stop();show(k)};nav.append(b);return b});
function evidence(a){
  const el=document.querySelector("#audit");
  el.className="";
  el.textContent="";
  if(!a)return;
  const prefix=a.session?"会话 "+a.session+" · ":"";
  el.textContent=prefix+"示波器 #"+a.displayed+" · Chat 复测 #"+a.expected+(a.hz?" · "+a.hz+" Hz × "+a.count+" 点":"");
  if(a.displayed===a.expected)return;
  el.className="warn";
  el.textContent+="。原截图冻结在前一工况，不能作为本轮波形证据。下图按本轮复测原始点重绘。";
  if(!a.series)return;
  const points=a.series.map(([us,rpm])=>[80+us/256000*960,116-(rpm-1500)/5].join(",")).join(" ");
  el.insertAdjacentHTML("beforeend",'<svg viewBox="0 0 1080 224" role="img" aria-label="复测转速曲线"><g fill="#bdccda" font-size="15"><text x="10" y="20">rpm</text><text x="12" y="48">1866</text><text x="12" y="121">1500</text><text x="12" y="194">1134</text><text x="80" y="215">0 ms</text><text x="535" y="215">128 ms</text><text x="983" y="215">256 ms</text><text x="80" y="21">窗口 #4 · 512 点 · 峰峰值 732 rpm</text></g><path d="M80 43H1040 M80 116H1040 M80 189H1040" stroke="#526174" stroke-dasharray="5 4"/><polyline fill="none" stroke="#60e1d0" stroke-width="2" points="'+points+'"/></svg>');
}
function show(n){i=(n+slides.length)%slides.length;buttons.forEach((b,k)=>b.setAttribute("aria-pressed",i===k));pic.src=slides[i].src;evidence(slides[i].audit);const detail=document.querySelector("details");detail.open=false;detail.hidden=!slides[i].measures;document.querySelector("pre").textContent=(slides[i].measures||[]).join("\\n\\n");document.querySelector("p").textContent=slides[i].lines.join("　")}
const play=document.createElement("button");play.id="play";nav.append(play);
function stop(){clearInterval(timer);timer=null;play.textContent="自动播放"}
play.onclick=()=>{if(timer)return stop();timer=setInterval(()=>show(i+1),5500);play.textContent="暂停播放"};
pic.onclick=()=>document.fullscreenElement?document.exitFullscreen():pic.requestFullscreen();
onkeydown=e=>{if(["ArrowRight","ArrowLeft"].includes(e.key)){stop();show(i+(e.key==="ArrowRight"?1:-1))}};
stop();show(0);
</script></html>`);
