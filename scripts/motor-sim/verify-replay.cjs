// Browser-level check of replay navigation, screenshots and raw row export.
"use strict";
const {chromium}=require("playwright"),assert=require("node:assert/strict");
const path=require("node:path"),fs=require("node:fs"),{pathToFileURL}=require("node:url");
async function verify(browser,directory){
  const dir=path.resolve(directory),errors=[];
  const {order}=JSON.parse(fs.readFileSync(path.join(dir,"run.json")));
  const page=await browser.newPage({acceptDownloads:true});
  page.on("pageerror",e=>errors.push(e.message));
  const url=pathToFileURL(path.join(dir,"demo.html")).href;
  await page.goto(url+"#"+order.at(-1));
  page.setDefaultTimeout(5000);
  const buttons=page.locator("nav button:not(#play)");
  assert.equal(await buttons.count(),order.length);
  assert.equal(await buttons.last().getAttribute("aria-pressed"),"true");
  const files=new Set();
  for(const [i,mode] of order.entries()){
    await buttons.nth(i).click();
    assert(await page.locator("#decisions article").count()>0);
    const src=await page.locator("img").evaluate(async el=>{await el.decode();return el.src});
    assert.ok(src==="data:image/png;base64,"+fs.readFileSync(path.join(dir,"mode-"+mode+".png")).toString("base64"));
    const summary=page.locator("#review summary");
    await summary.click();
    assert((await page.textContent("#claims")).includes("次 · 可用窗口"));
    await summary.click();
    const trail=page.locator("#trail");
    if(await trail.isVisible()){
      await trail.screenshot({path:path.join(dir,"trail-"+(i+1)+".png")});
      assert(await trail.locator("table tr").count()>1);
    }
    await page.click("#verify summary");
    assert((await page.textContent("#checks")).length>0);
    if(!await page.locator("#waves").isVisible())continue;
    await page.click("#waves summary");
    for(let j=0;j<await page.locator("#win option").count();j++){
      await page.selectOption("#win",String(j));
      await page.selectOption("#signal","1");
      const pending=page.waitForEvent("download");
      await page.click("#csv");
      const file=await pending;
      assert.match(file.suggestedFilename(),/^window-\d+\.csv$/);
      const name=file.suggestedFilename().replace("window","capture").replace(".csv",".json");
      const {frame}=JSON.parse(fs.readFileSync(path.join(dir,name)));
      assert.equal(fs.readFileSync(await file.path(),"utf8"),[frame.columns,...frame.rows].map(r=>r.join(",")).join("\n"));
      files.add(name);
    }
  }
  assert.deepEqual(errors,[]);
  assert.deepEqual([...files].sort(),fs.readdirSync(dir).filter(f=>/^capture-\d+\.json$/.test(f)).sort());
  console.log(directory,order.length,"screenshots",files.size,"CSVs");
  await page.close();
}
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME,headless:true});
  try{for(const dir of process.argv.slice(2))await verify(browser,dir)}
  finally{await browser.close()}
})();
