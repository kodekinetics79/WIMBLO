import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {createHash} from 'node:crypto';
import {cp,mkdir,mkdtemp,rm} from 'node:fs/promises';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createProductionApp} from '../server/production/app.js';
import {installHint} from '../src/production/installHint.js';
import {newerRelease} from '../src/production/appRelease.js';

const root=fileURLToPath(new URL('..',import.meta.url));
const file=path=>readFileSync(join(root,path));
const manifest=()=>JSON.parse(file('public/manifest.webmanifest'));
const png=path=>{const bytes=file(path);assert.equal(bytes.subarray(1,4).toString(),'PNG',path);return {width:bytes.readUInt32BE(16),height:bytes.readUInt32BE(20),opaque:bytes[25]===2};};

test('the manifest lets a phone add Wimblo to its home screen as its own window',()=>{
 const app=manifest();
 assert.equal(app.name,'Wimblo');assert.equal(app.short_name,'Wimblo');
 assert.equal(app.start_url,'/');assert.equal(app.scope,'/');assert.equal(app.display,'standalone');
 assert.match(app.theme_color,/^#[0-9a-f]{6}$/);assert.match(app.background_color,/^#[0-9a-f]{6}$/);
 for(const [size,purpose] of [[192,'any'],[512,'any'],[512,'maskable']]){
  const icon=app.icons.find(item=>item.sizes===`${size}x${size}`&&item.purpose===purpose);
  assert.ok(icon,`no ${size}px ${purpose} icon`);
  const image=png('public'+icon.src);
  assert.deepEqual([image.width,image.height],[size,size]);
  // Phones cut their own shape out of a maskable icon, so it has no see-through corners.
  if(purpose==='maskable')assert.equal(image.opaque,true);
 }
});

test('the page carries the tags iPhone and Android read',()=>{
 const html=file('index.html').toString();
 assert.match(html,/<link rel="manifest" href="\/manifest\.webmanifest"\/>/);
 assert.match(html,/<link rel="apple-touch-icon" href="\/icons\/apple-touch-icon\.png"\/>/);
 assert.match(html,/<meta name="apple-mobile-web-app-capable" content="yes"\/>/);
 assert.match(html,/<meta name="mobile-web-app-capable" content="yes"\/>/);
 assert.match(html,/<meta name="apple-mobile-web-app-title" content="Wimblo"\/>/);
 assert.equal(html.match(/name="theme-color" content="([^"]+)"/)[1],manifest().theme_color);
 // iOS paints see-through pixels black.
 assert.deepEqual(png('public/icons/apple-touch-icon.png'),{width:180,height:180,opaque:true});
});

// Customer records must never sit on a phone, and an old screen must never outlive a database upgrade.
// The service worker therefore keeps the offline page's own files and nothing else.
const KEPT=['/offline.html','/offline.css','/icons/icon-192.png'];
const CACHE_NAME=file('public/sw.js').toString().match(/const CACHE='([^']+)'/)[1];
function worker({online}){
 const listeners={},stores=new Map(),fetched=[];
 const store=name=>stores.get(name)??stores.set(name,new Map()).get(name);
 const key=request=>new URL(request.url??request,'https://crm.example.test').pathname;
 const caches={open:async name=>({addAll:async requests=>{for(const request of requests)store(name).set(key(request),`kept ${key(request)}`);}}),
  match:async request=>[...stores.values()].map(entries=>entries.get(key(request))).find(Boolean),
  keys:async()=>[...stores.keys()],delete:async name=>stores.delete(name)};
 const self={location:{origin:'https://crm.example.test'},addEventListener:(type,listener)=>listeners[type]=listener,skipWaiting:async()=>{},clients:{claim:async()=>{}}};
 const context={self,caches,URL,Request:class{constructor(url,options){Object.assign(this,options,{url:new URL(url,self.location.origin).href});}},
  fetch:async request=>{fetched.push(key(request));if(!online)throw new TypeError('offline');return `network ${key(request)}`;}};
 vm.runInNewContext(file('public/sw.js').toString(),context);
 const lifecycle=async type=>{let done;listeners[type]({waitUntil:promise=>done=promise});await done;};
 const request=async(path,{method='GET',mode='cors',origin='https://crm.example.test'}={})=>{
  let answer;listeners.fetch({request:{url:origin+path,method,mode},respondWith:promise=>answer=promise});
  return answer===undefined?'browser':await answer;
 };
 return {stores,fetched,lifecycle,request};
}

test('the service worker keeps the offline page and nothing else, and drops older copies',async()=>{
 const sw=worker({online:true});
 sw.stores.set('wimblo-offline-v0',new Map([['/api/crm/parties','old']]));
 await sw.lifecycle('install');await sw.lifecycle('activate');
 assert.deepEqual([...sw.stores.keys()],[CACHE_NAME]);
 for(const path of ['/','/?view=people'])assert.match(await sw.request(path,{mode:'navigate'}),/^network/);
 assert.deepEqual([...sw.stores.get(CACHE_NAME).keys()],KEPT,'using the app adds nothing');
});

test('the service worker leaves data, scripts, saves and other sites to the browser',async()=>{
 const sw=worker({online:true});await sw.lifecycle('install');
 for(const path of ['/api/crm/parties','/api/auth/me','/assets/index-abc.js','/health'])assert.equal(await sw.request(path),'browser',path);
 assert.equal(await sw.request('/api/fundraising/export.csv',{mode:'navigate'}),'browser');
 assert.equal(await sw.request('/',{method:'POST',mode:'navigate'}),'browser');
 assert.equal(await sw.request('/offline.css',{origin:'https://elsewhere.example'}),'browser');
});

test('with no connection the app shows the offline page, never an old screen',async()=>{
 const sw=worker({online:false});await sw.lifecycle('install');
 for(const path of ['/','/?view=people','/platform'])assert.equal(await sw.request(path,{mode:'navigate'}),'kept /offline.html');
 assert.equal(await sw.request('/offline.css'),'kept /offline.css');
});

test('the offline page needs no script or inline style, so it works under the security policy',()=>{
 const html=file('public/offline.html').toString();
 assert.match(html,/You.re offline/);
 assert.match(html,/<a [^>]*href="\/"/);
 assert.doesNotMatch(html,/<script|<style| style=| on[a-z]+=/);
});

test('an app left open notices a newer release by its script name',()=>{
 const page=name=>`<head><script type="module" crossorigin src="/assets/${name}"></script></head>`;
 assert.equal(newerRelease('/assets/index-aaa.js',page('index-bbb.js')),true);
 assert.equal(newerRelease('/assets/index-aaa.js',page('index-aaa.js')),false);
 // Nothing to compare against: say nothing rather than nag.
 assert.equal(newerRelease('',page('index-bbb.js')),false);
 assert.equal(newerRelease('/assets/index-aaa.js','<h1>Bad gateway</h1>'),false);
});

test('icons cover every size a phone or browser asks for, with shortcuts and launch screens',()=>{
 const app=manifest();
 for(const size of [48,72,96,128,144,152,192,256,384,512]){
  const icon=app.icons.find(item=>item.sizes===`${size}x${size}`&&item.purpose==='any');
  assert.ok(icon,`no ${size}px icon`);assert.equal(png('public'+icon.src).width,size);
 }
 assert.ok(app.shortcuts.length>=3);
 const screens=[...readFileSync(join(root,'src/production/CrmWorkspace.jsx')).toString().matchAll(/key:'([a-z-]+)',label:/g)].map(match=>match[1]);
 for(const shortcut of app.shortcuts){
  const view=new URL(shortcut.url,'https://crm.example.test').searchParams.get('view');
  assert.ok(screens.includes(view),`shortcut opens a screen that does not exist: ${view}`);
  assert.equal(png('public'+shortcut.icons[0].src).width,96);
 }
 const launches=[...file('index.html').toString().matchAll(/<link rel="apple-touch-startup-image" media="\(device-width: (\d+)px\) and \(device-height: (\d+)px\) and \(-webkit-device-pixel-ratio: (\d)\) and \(orientation: portrait\)" href="([^"]+)"\/>/g)];
 assert.ok(launches.length>=10,'iPhones show a blank launch without these');
 for(const [,width,height,ratio,href] of launches){
  const image=png('public'+href);
  assert.deepEqual([image.width,image.height],[width*ratio,height*ratio],href);
 }
 assert.match(file('index.html').toString(),/viewport-fit=cover/);
});

test('the production server serves the manifest and icons under its security policy',async t=>{
 const built=await mkdtemp(join(tmpdir(),'wimblo-phone-app-'));t.after(()=>rm(built,{recursive:true,force:true}));
 await mkdir(join(built,'dist'));await cp(join(root,'public'),join(built,'dist'),{recursive:true});
 const pool={healthy:async()=>true};
 const app=createProductionApp({config:{processRole:'web',runtimeMode:'saas',version:'test',appOrigin:'https://crm.example.test',limits:{jsonBytes:65536},http:{hsts:true},network:{trustedProxyCidrs:['127.0.0.1/32']},root:built},controlPool:pool,tenantPool:pool,clock:()=>new Date('2026-12-30T12:00:00Z'),services:{sessionService:{resolve:async()=>null},authService:{}}});
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
 const get=path=>fetch(`http://127.0.0.1:${server.address().port}${path}`,{headers:{'X-Forwarded-Proto':'https'}});
 const response=await get('/manifest.webmanifest');
 assert.equal(response.status,200);
 assert.match(response.headers.get('content-type'),/^application\/manifest\+json/);
 assert.equal(response.headers.get('cache-control'),'no-store');
 // Manifest and icons fall under default-src and img-src, both this origin only.
 assert.match(response.headers.get('content-security-policy'),/default-src 'self'/);
 for(const icon of (await response.json()).icons){
  const image=await get(icon.src);
  assert.equal(image.status,200);assert.match(image.headers.get('content-type'),/^image\/png/);
 }
});

const phone={userAgent:'Mozilla/5.0 (Linux; Android 15; Pixel 9) Mobile',touch:true,narrow:true,installed:false,dismissed:false,canPrompt:false};
const iphone={...phone,userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Mobile/15E148'};

test('the hint tells each phone how, in plain words',()=>{
 assert.match(installHint(iphone).text,/Share.*Add to Home Screen/);
 assert.equal(installHint(iphone).button,false);
 assert.match(installHint(phone).text,/menu.*Add to Home screen/);
 assert.equal(installHint({...phone,canPrompt:true}).button,true);
});

test('an iPad, which calls itself a Mac, gets the Share button instructions',()=>{
 assert.match(installHint({...phone,userAgent:'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/19.0 Safari/605.1.15'}).text,/Share.*Add to Home Screen/);
});

test('changing a kept file renames the cache, or phones would keep the old one',()=>{
 const digest=createHash('sha256');for(const path of KEPT)digest.update(file('public'+path));
 assert.match(file('public/sw.js').toString(),new RegExp(`const CACHE='wimblo-offline-v1-${digest.digest('hex').slice(0,8)}'`));
});

test('no hint on a computer, once added, or once dismissed',()=>{
 assert.equal(installHint({...phone,touch:false}),null);
 assert.equal(installHint({...phone,narrow:false}),null);
 assert.equal(installHint({...phone,installed:true}),null);
 assert.equal(installHint({...phone,dismissed:true}),null);
 assert.equal(installHint({...iphone,installed:true}),null);
});

test('phone table cards: every cell is named after its column, spanning cells are not', async () => {
  const { labelCells } = await import('../src/production/phoneTables.js');
  const cell = (cellIndex, colSpan = 1) => ({ cellIndex, colSpan, set: {}, setAttribute(k, v) { this.set[k] = v; } });
  const heads = ['Campaign', 'Goal', ''].map(textContent => ({ textContent }));
  const rows = [{ cells: [cell(0), cell(1), cell(2)] }, { cells: [cell(0, 3)] }];
  labelCells({ querySelectorAll: selector => selector.includes('thead') ? heads : rows });
  assert.deepEqual(rows[0].cells.map(item => item.set['data-label']), ['Campaign', 'Goal', '']);
  assert.equal(rows[1].cells[0].set['data-label'], '');
});
