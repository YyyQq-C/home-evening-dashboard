import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile, mkdir, mkdtemp} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {extname, join, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

const require=createRequire(import.meta.url);
const {chromium,webkit}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const root=fileURLToPath(new URL('../www/home-evening/',import.meta.url));
const entry='/local/home-evening/index.html';
const sandbox='allow-forms allow-popups allow-pointer-lock allow-same-origin allow-scripts allow-modals allow-downloads';
const mime={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.webp':'image/webp','.png':'image/png','.svg':'image/svg+xml','.json':'application/json'};
const fixtures=`<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box}body{margin:0;background:#f4f4f4;font:16px sans-serif}header{height:84px;background:#233944;color:white;padding:24px 16px}aside{position:absolute;top:84px;bottom:0;width:220px;background:#ddd;padding:20px}#panel{position:absolute;top:84px;left:220px;right:0;bottom:0;overflow:hidden}#panel[hidden]{display:none}hui-iframe-card{display:block;height:100%}
</style></head><body><header>Home Assistant · 户型展示</header><aside>仪表盘</aside><main id="panel"><hui-iframe-card></hui-iframe-card></main><script>
const panel=document.querySelector('#panel');
if(location.search.includes('hidden'))panel.hidden=true;
const card=document.querySelector('hui-iframe-card').attachShadow({mode:'open'});
card.innerHTML=\`<style>ha-card{display:flex;flex-direction:column;overflow:hidden;width:100%;height:100%}#root{position:relative;width:100%;height:100%}iframe{position:absolute;border:none;width:100%;height:100%;top:0;left:0}</style><ha-card><div id="root"><iframe src="${entry}" sandbox="${sandbox}" allow="fullscreen"></iframe></div></ha-card>\`;
</script></body></html>`;
const haDemo=`<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%}ha-embed-dashboard{display:block;height:100vh}
</style><script type="module" src="https://demo.home-assistant.io/embed.js"></script></head><body>
<ha-embed-provider><script type="application/json">[]</script><ha-embed-dashboard><script type="application/json">${JSON.stringify({title:'暮色居家示例',views:[{title:'户型展示',path:'home',type:'panel',cards:[{type:'iframe',url:entry}]},{title:'真实控制',path:'control',type:'panel',cards:[{type:'iframe',url:'/local/home-evening/control.html'}]}]})}</script></ha-embed-dashboard></ha-embed-provider>
</body></html>`;

/** 在随机本地端口提供公开前端和复现 HA 面板结构的测试页面。 */
async function startServer(){
  const server=createServer(async(req,res)=>{
    const pathname=new URL(req.url,'http://localhost').pathname;
    if(pathname==='/panel'){res.writeHead(200,{'Content-Type':mime['.html']});res.end(fixtures);return;}
    if(pathname==='/ha-demo'){res.writeHead(200,{'Content-Type':mime['.html']});res.end(haDemo);return;}
    const prefix='/local/home-evening/';
    if(!pathname.startsWith(prefix)){res.writeHead(404).end();return;}
    const path=resolve(root,decodeURIComponent(pathname.slice(prefix.length)));
    if(!path.startsWith(resolve(root)+sep)){res.writeHead(403).end();return;}
    try{const data=await readFile(path);res.writeHead(200,{'Content-Type':mime[extname(path)]||'application/octet-stream','X-Frame-Options':'SAMEORIGIN'});res.end(data);}
    catch(error){console.error('Browser fixture resource failed',path,error.message);res.writeHead(404).end();}
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  return server;
}

/** 等待二维首屏真实加载，确认完整画布和图片位于当前页面视口内。 */
async function verifyFloorplan(app,width,height){
  await app.waitForFunction(()=>window.eveningDemo&&document.querySelector('.floorplan-image')?.naturalWidth>0);
  await app.waitForFunction(({width,height})=>{
    const box=document.querySelector('#screen').getBoundingClientRect();
    const scale=Math.min(width/2000,height/1200);
    return Math.abs(box.width-2000*scale)<1.5&&Math.abs(box.height-1200*scale)<1.5;
  },{width,height},{timeout:4000});
  const info=await app.evaluate(()=>{
    const box=document.querySelector('#screen').getBoundingClientRect();
    const plan=document.querySelector('.floorplan-image');
    const rect=plan.getBoundingClientRect();
    return {box:[box.left,box.top,box.right,box.bottom],plan:[rect.left,rect.top,rect.right,rect.bottom],naturalWidth:plan.naturalWidth,clock:document.querySelector('#clock').textContent,markers:document.querySelectorAll('.floorplan-marker:not([hidden])').length};
  });
  assert.ok(info.naturalWidth>0&&info.clock!=='--:--'&&info.markers===11,JSON.stringify(info));
  for(const [left,top,right,bottom] of [info.box,info.plan]){
    assert.ok(left>=-1.5&&top>=-1.5&&right<=width+1.5&&bottom<=height+1.5,JSON.stringify(info));
  }
}

/** 验证 HA 卡片保留自己的定位以及布局宽高，包括不改变外层窗口的面板尺寸变化。 */
async function verifyPanel(page,app){
  const outer=await page.locator('hui-iframe-card iframe').evaluate(frame=>{
    const rect=frame.getBoundingClientRect(),container=frame.parentElement.getBoundingClientRect();
    return {position:getComputedStyle(frame).position,inlineStyle:frame.getAttribute('style'),rect:[rect.x,rect.y,rect.width,rect.height],container:[container.x,container.y,container.width,container.height]};
  });
  assert.equal(outer.position,'absolute',JSON.stringify(outer));
  assert.equal(outer.inlineStyle,null,JSON.stringify(outer));
  assert.deepEqual(outer.rect,outer.container);
  await verifyFloorplan(app,outer.rect[2],outer.rect[3]);
}

/** 使用界面切换至三维模型，确认嵌套 iframe 的模型加载与交互。 */
async function verifyModel(page,app,name,output){
  const marker=app.locator('.floorplan-marker:not([hidden])').first();
  const initial=await marker.getAttribute('aria-pressed');
  await marker.click();
  assert.notEqual(await marker.getAttribute('aria-pressed'),initial);
  await marker.click();
  assert.equal(await marker.getAttribute('aria-pressed'),initial);
  await app.locator('#nav-handle').click();
  await app.getByRole('button',{name:'显示设置'}).click();
  await app.getByRole('button',{name:'3D 模型'}).click();
  await app.getByRole('button',{name:'收起显示设置'}).click();
  await app.waitForFunction(()=>document.querySelector('#model-loading').hidden||document.querySelector('#model-loading').classList.contains('failed'),null,{timeout:30000});
  assert.equal(await app.locator('#model-loading').isHidden(),true,'The 3D model failed to load');
  const model=await app.locator('#model').elementHandle().then(handle=>handle.contentFrame());
  const info=await model.evaluate(()=>({groups:Object.keys(window.modelPreview.groups).length,canvas:document.querySelector('canvas').getBoundingClientRect().width}));
  assert.equal(info.groups,11);
  assert.ok(info.canvas>0);
  await app.waitForFunction(()=>!document.querySelector('#home-page').classList.contains('room-moving'));
  await page.screenshot({path:join(output,`${name}-3d-panel.png`)});
  if(!await app.locator('#navigation').isVisible())await app.locator('#nav-handle').click();
  await app.getByRole('button',{name:'显示设置'}).click();
  await app.getByRole('button',{name:'2D 平面图'}).click();
  await app.getByRole('button',{name:'收起显示设置'}).click();
  await verifyPanel(page,app);
}

/** 可选联网验证官方 HA 前端中的原生 iframe 卡片，后端由官方演示组件模拟。 */
async function verifyHaDemo(page,base,name,output){
  await page.setViewportSize({width:1280,height:800});
  await page.goto(base+'/ha-demo');
  const iframe=page.locator(`hui-iframe-card iframe[src="${entry}"]`);
  await iframe.waitFor({state:'attached',timeout:60000});
  const app=await iframe.elementHandle().then(handle=>handle.contentFrame());
  await app.waitForFunction(()=>window.eveningDemo);
  await verifyPanel(page,app);
  await page.screenshot({path:join(output,`${name}-ha-demo.png`)});
  await verifyModel(page,app,`${name}-ha-demo`,output);
  await page.getByText('真实控制',{exact:true}).click();
  const controlFrame=page.frameLocator('hui-iframe-card iframe[src="/local/home-evening/control.html"]');
  await controlFrame.locator('#connection').waitFor();
  await page.getByText('户型展示',{exact:true}).click();
  await iframe.waitFor({state:'attached'});
  const restored=await iframe.elementHandle().then(handle=>handle.contentFrame());
  await restored.waitForFunction(()=>window.eveningDemo);
  await verifyPanel(page,restored);
  console.log(`${name} official HA frontend check passed`);
}

/** 检查独立打开、同源沙箱面板、初次隐藏后恢复及窗口和卡片尺寸变化。 */
async function testBrowser(browserType,name,launch,base,output){
  const browser=await browserType.launch(launch);
  console.log(`${name} ${browser.version()}`);
  try{
    const page=await browser.newPage({viewport:{width:1280,height:800},deviceScaleFactor:1});
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.goto(base+entry);await verifyFloorplan(page,1280,800);
    await page.screenshot({path:join(output,`${name}-standalone.png`)});
    await page.goto(base+'/panel');
    const app=await page.locator('hui-iframe-card iframe').elementHandle().then(handle=>handle.contentFrame());
    await app.waitForFunction(()=>window.eveningDemo);
    await verifyPanel(page,app);
    await page.screenshot({path:join(output,`${name}-panel.png`)});
    await verifyModel(page,app,name,output);
    await page.evaluate(()=>{document.querySelector('#panel').style.left='70px';});
    await verifyPanel(page,app);
    await page.setViewportSize({width:900,height:650});
    await verifyPanel(page,app);
    await page.goto(base+'/panel?hidden');
    const hidden=await page.locator('hui-iframe-card iframe').elementHandle().then(handle=>handle.contentFrame());
    await hidden.waitForFunction(()=>window.eveningDemo);
    await page.evaluate(()=>{document.querySelector('#panel').hidden=false;});
    await verifyPanel(page,hidden);
    await page.setViewportSize({width:390,height:844});
    await page.evaluate(()=>{document.querySelector('#panel').style.left='0';});
    await verifyPanel(page,hidden);
    await page.screenshot({path:join(output,`${name}-mobile-panel.png`)});
    assert.deepEqual(errors,[]);
    console.log(`${name} browser checks passed`);
    if(process.env.IFRAME_TEST_HA_DEMO==='1')await verifyHaDemo(page,base,name,output);
  }finally{await browser.close();}
}

/** 依次运行两个浏览器，截图默认写入系统临时目录。 */
async function main(){
  const server=await startServer();
  const output=process.env.IFRAME_BROWSER_OUTPUT||await mkdtemp(join(tmpdir(),'home-evening-iframe-'));
  await mkdir(output,{recursive:true});
  const base=`http://127.0.0.1:${server.address().port}`;
  const result=[];
  try{
    for(const [type,name,launch] of [[chromium,'chrome',{channel:'chrome'}],[webkit,'webkit',{}]]){
      try{await testBrowser(type,name,launch,base,output);}
      catch(error){result.push(name);console.error(`${name} browser checks failed`,error);}
    }
    console.log('Browser screenshots:',output);
    assert.deepEqual(result,[]);
  }finally{await new Promise(resolve=>server.close(resolve));}
}

await main();
