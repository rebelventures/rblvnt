// Optional: npm install --no-save playwright && npx playwright install chromium
// Then: node games/street-mob/browser-test.cjs
const {chromium}=require('playwright'),assert=require('node:assert/strict'),path=require('node:path'),{pathToFileURL}=require('node:url'),fs=require('node:fs');
(async()=>{const browser=await chromium.launch({headless:true,args:['--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader']});try{
 for(const [width,height] of [[390,844],[375,667],[570,480]]){
 const page=await browser.newPage({viewport:{width,height},deviceScaleFactor:1,isMobile:true,hasTouch:true});
 const errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error')errors.push(m.text())});
 await page.goto(pathToFileURL(path.join(__dirname,'index.html')).href);await page.getByRole('button',{name:'PLAY',exact:true}).click();
 await page.waitForTimeout(1500);assert.equal(await page.locator('#overlay').isVisible(),false);assert.equal(await page.locator('#scene').evaluate(c=>!!c.getContext('webgl2')),true);
 await page.mouse.move(width/2,height*.8);await page.mouse.down();await page.mouse.move(width*.7,height*.8,{steps:8});await page.mouse.up();
 await page.waitForTimeout(1300);assert(Number.parseInt(await page.locator('#mob').textContent())>0);
 await page.getByRole('button',{name:'Pause game'}).click();await page.getByRole('button',{name:'RESUME'}).click();
 fs.mkdirSync('street-mob-test-artifacts',{recursive:true});await page.screenshot({path:'street-mob-test-artifacts/'+width+'x'+height+'.png'});
 assert.deepEqual(errors,[]);await page.close();console.log('Browser smoke passed',width,height)
 }
 }finally{await browser.close()}})().catch(e=>{console.error(e);process.exitCode=1});
