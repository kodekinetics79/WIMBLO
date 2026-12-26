#!/usr/bin/env node
// Accessibility regression audit: runs axe-core (WCAG 2.0/2.1/2.2 A and AA plus best practice) in a real
// browser against every screen of the workspace, the public pages, the production shell, and a 320px
// viewport (the reflow check, WCAG 1.4.10). Exits 1 on any violation, so it can gate CI.
//
//   npm run audit:a11y
//
// It starts its own API server (throwaway database) and Vite dev server, so nothing else needs to be
// running. It drives the Chrome already installed on the machine through playwright-core, so there is no
// browser download. Set CHROME_PATH to use a different Chrome or Chromium binary.
//
// Automated rules find only part of the WCAG criteria. This does not replace testing with a screen
// reader, and it does not cover documents such as PDFs or exports.
import {spawn} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import net from 'node:net';
import {chromium} from 'playwright-core';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const require=createRequire(import.meta.url);
const axeSource=readFileSync(require.resolve('axe-core/axe.min.js'),'utf8');
const API=4311; // the Vite proxy in vite.config.js targets this port
let WEB=0;     // chosen per run: another project's dev server may already hold 5174
const TAGS=['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa','best-practice'];

function chromePath(){
 const candidates=[process.env.CHROME_PATH,'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/usr/bin/google-chrome','/usr/bin/google-chrome-stable','/usr/bin/chromium','/usr/bin/chromium-browser'].filter(Boolean);
 const found=candidates.find(p=>existsSync(p));
 if(!found)throw new Error('No Chrome found. Install Google Chrome or set CHROME_PATH to a Chrome or Chromium binary.');
 return found;
}
const portOpen=port=>new Promise(r=>{const s=net.connect(port,'127.0.0.1');s.once('connect',()=>{s.destroy();r(true);});s.once('error',()=>r(false));});
const freePort=()=>new Promise((ok,fail)=>{const s=net.createServer();s.once('error',fail);s.listen(0,'0.0.0.0',()=>{const {port}=s.address();s.close(()=>ok(port));});});
async function waitFor(port,label){for(let i=0;i<80;i++){if(await portOpen(port))return;await new Promise(r=>setTimeout(r,250));}throw new Error(`${label} did not start on port ${port}`);}

const children=[];
// Each child gets its own process group, so stopping it also stops anything it started itself.
function start(cmd,args,env){const c=spawn(cmd,args,{cwd:root,env:{...process.env,...env},stdio:'ignore',detached:true});children.push(c);return c;}
function stopAll(){for(const c of children.splice(0)){try{process.kill(-c.pid,'SIGTERM');}catch{try{c.kill('SIGTERM');}catch{}}}}
const vite=(env={})=>start(process.execPath,[join(root,'node_modules/vite/bin/vite.js'),'--host','127.0.0.1','--port',String(WEB),'--strictPort'],env);
process.on('exit',stopAll);for(const s of ['SIGINT','SIGTERM'])process.on(s,()=>{stopAll();process.exit(130);});

// Every routed view, read from the app's own navigation table so new screens are audited automatically.
function legacyViews(){
 const src=readFileSync(join(root,'src/App.jsx'),'utf8');
 const views=new Set([...src.matchAll(/\['([a-z][a-z-]+)','[^']+'/g)].map(m=>m[1]));
 return [...views].filter(v=>!['true','false'].includes(v));
}

async function scan(page){
 await page.evaluate(src=>{if(!window.axe)(0,eval)(src);},axeSource);
 const result=await page.evaluate(tags=>window.axe.run(document,{runOnly:{type:'tag',values:tags}}),TAGS);
 return result.violations.map(v=>({id:v.id,impact:v.impact,help:v.help,wcag:v.tags.filter(t=>/^wcag\d/.test(t)).join(' '),nodes:v.nodes.slice(0,3).map(n=>n.target.join(' '))}));
}

// Known, tracked issues. Each entry is reported on every run but does not fail it. Delete the entry when
// the issue is fixed; an entry that no longer matches anything is reported as stale.
const KNOWN=[];
const failures=[],known=[],matchedKnown=new Set();let pagesScanned=0;
// Wait for the screen to finish loading, so a transient loading state is not audited as the page.
async function settle(page){
 await page.waitForLoadState('networkidle',{timeout:8000}).catch(()=>{});
 await page.waitForSelector('main h1, #workspace-main h1, [role=main] h1, .login-form, form h1',{timeout:4000}).catch(()=>{});
 await page.waitForTimeout(250);
}
async function check(page,name){
 pagesScanned++;
 await settle(page);
 const violations=await scan(page);
 let bad=0;
 for(const v of violations){
  const entry=KNOWN.find(k=>k.page===name&&k.id===v.id);
  if(entry){known.push({page:name,...v,reason:entry.reason});matchedKnown.add(entry);}else{failures.push({page:name,...v});bad++;}
 }
 process.stdout.write(bad?`  FAIL ${name} (${bad})\n`:violations.length?`  known ${name}\n`:`  ok   ${name}\n`);
}

async function legacy(browser){
 console.log('\nWorkspace (legacy evaluator UI)');
 const data=mkdtempSync(join(tmpdir(),'wimblo-a11y-'));
 if(await portOpen(API))throw new Error(`Port ${API} is already in use. Stop whatever is listening there; this audit needs it for its own API server.`);
 WEB=await freePort();
 start(process.execPath,['server/index.js'],{PORT:String(API),DB_PATH:join(data,'a11y.sqlite'),PLATFORM_DATA_DIR:join(data,'platform'),APP_ORIGIN:`http://127.0.0.1:${WEB}`});
 vite({VITE_WIMBLO_APP_MODE:'legacy'});
 try{
  await waitFor(API,'API server');await waitFor(WEB,'Vite');
  const context=await browser.newContext({viewport:{width:1440,height:900}});
  const page=await context.newPage();
  const base=`http://127.0.0.1:${WEB}`;
  await page.goto(base+'/');await page.waitForSelector('.login-submit',{timeout:15000});await check(page,'sign in');
  await page.locator('.login-submit').click();
  await page.waitForSelector('.sidebar',{timeout:20000});
  for(const view of legacyViews()){await page.goto(`${base}/?view=${view}`);await page.waitForSelector('#workspace-main',{timeout:15000});await page.waitForTimeout(700);await check(page,`view ${view}`);}
  for(const path of ['/give','/volunteer']){await page.goto(base+path);await page.waitForTimeout(900);await check(page,`public ${path}`);}
  // Reflow (1.4.10): the same screens at 320 CSS px, which is what 400% zoom on a 1280px display produces.
  await page.setViewportSize({width:320,height:568});
  for(const view of ['dashboard','gifts','constituents','operations','tasks','settings']){await page.goto(`${base}/?view=${view}`);await page.waitForSelector('#workspace-main',{timeout:15000});await page.waitForTimeout(600);await check(page,`320px ${view}`);
   const overflow=await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth);
   if(overflow>0)failures.push({page:`320px ${view}`,id:'reflow',impact:'serious',help:`Page scrolls sideways by ${overflow}px`,wcag:'wcag1410',nodes:[]});}
  await context.close();
 }finally{stopAll();rmSync(data,{recursive:true,force:true});await new Promise(r=>setTimeout(r,800));}
}

async function production(browser){
 console.log('\nProduction shell (synthetic evaluation data)');
 WEB=await freePort();
 vite({VITE_WIMBLO_APP_MODE:'synthetic-evaluation'});
 try{
  await waitFor(WEB,'Vite (production shell)');
  const context=await browser.newContext({viewport:{width:1440,height:900}});
  const page=await context.newPage();
  await page.goto(`http://127.0.0.1:${WEB}/`);await page.waitForSelector('aside',{timeout:20000});
  for(const name of ['Operating brief','People & organizations','Sales','Fundraising','Work timeline','Reports & data']){
   await page.locator('aside').getByRole('button',{name:new RegExp('^'+name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'))}).first().click();await page.waitForTimeout(900);await check(page,`production ${name}`);}
  await page.setViewportSize({width:320,height:568});await page.goto(`http://127.0.0.1:${WEB}/`);await page.waitForSelector('main',{timeout:15000});await check(page,'production 320px home');
  await context.close();
 }finally{stopAll();await new Promise(r=>setTimeout(r,500));}
}

const only=process.argv.find(a=>a.startsWith('--only='))?.slice(7);
const browser=await chromium.launch({executablePath:chromePath(),headless:true});
try{
 if(!only||only==='workspace')await legacy(browser);
 if(!only||only==='production')await production(browser);
}finally{await browser.close();stopAll();}

console.log(`\n${pagesScanned} screens scanned, ${failures.length} violation${failures.length===1?'':'s'}, ${known.length} known.`);
for(const k of known)console.log(`\nknown issue [${k.impact}] ${k.id} on ${k.page}\n  ${k.reason}`);
if(!only)for(const k of KNOWN)if(!matchedKnown.has(k))console.log(`\nstale known-issue entry (fixed? remove it): ${k.page} / ${k.id}`);
for(const f of failures)console.log(`\n[${f.impact}] ${f.id} on ${f.page}\n  ${f.help} (${f.wcag})\n  ${f.nodes.join('\n  ')}`);
process.exit(failures.length?1:0);
