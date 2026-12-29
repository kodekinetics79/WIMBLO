// Automation over HTTP (the real application, a stand-in service), the webhook hook and the settings screen.
import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createProductionApp} from '../server/production/app.js';

const origin='https://crm.example.test';
const config={processRole:'web',appOrigin:origin,cookieName:'wimblo_session',mfaEncryptionKey:'11'.repeat(32),sessionSecret:'s'.repeat(40),
 network:{trustedProxyCidrs:['127.0.0.1/32']},limits:{dbPoolMax:4,jobConcurrency:2,jobLeaseMs:30_000},publicMetadata:()=>({})};
const pool=()=>({healthy:async()=>true,withAdminSession:async()=>assert.fail('no database'),withTransaction:async()=>assert.fail('no database'),end:async()=>{}});
const tenantId=randomUUID();

async function setup(t,{role='owner'}={}){
 const calls=[];
 const automationService={
  settings:async()=>{calls.push(['settings']);return {rules:[],members:[],unmatchedPayments:0};},
  saveRule:async(auth,rule,body)=>{calls.push(['save',rule,body]);return {rule};},
  nudge:(id,options)=>{calls.push(['nudge',id,options?.force===true]);}};
 const session={tenantId,identityId:randomUUID(),tenant:{status:'active'},membership:{status:'active',role},recentAuthenticatedAt:new Date().toISOString()};
 const app=createProductionApp({config,controlPool:pool(),tenantPool:pool(),log:()=>{},services:{identityService:{},mfaService:{},
  sessionService:{cookieName:'wimblo_session',authenticate:async()=>session,verifyCsrf:()=>true,isRecent:()=>true},
  moduleService:{authorize:async()=>({allowed:true})},automationService}});
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
 const send=async(path,method='GET',body)=>{
  const response=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method,body:body?JSON.stringify(body):undefined,
   headers:{'X-Forwarded-Proto':'https',Origin:origin,Cookie:'wimblo_session=x','X-CSRF-Token':'x',...body?{'Content-Type':'application/json'}:{}}});
  await response.text();
  await new Promise(resolve=>setImmediate(resolve));
  return response.status;
 };
 return {send,calls};
}

test('owners read and save rules, and a signed-in request lets due work run',async t=>{
 const {send,calls}=await setup(t);
 assert.equal(await send('/api/automation'),200);
 assert.deepEqual(calls,[['settings'],['nudge',tenantId,false]]);
 calls.length=0;
 assert.equal(await send('/api/automation/gift_thank_you','PUT',{enabled:true}),200);
 assert.deepEqual(calls,[['save','gift_thank_you',{enabled:true}],['nudge',tenantId,true]]);
});

test('staff cannot read or change the rules',async t=>{
 const {send,calls}=await setup(t,{role:'staff'});
 assert.equal(await send('/api/automation'),403);
 assert.equal(await send('/api/automation/gift_thank_you','PUT',{enabled:true}),403);
 assert.ok(!calls.some(call=>call[0]!=='nudge'));
});

test('a provider event lets automation run for its organization',()=>{
 const app=readFileSync(new URL('../server/production/app.js',import.meta.url),'utf8');
 assert.match(app,/onEvent:\s*tenantId=>automationService\.nudge\(tenantId,\{force:true\}\)/);
});

const screen=new URL('../src/production/AutomationSettings.jsx',import.meta.url);
test('the settings screen offers the three rules and nothing else',async t=>{
 assert.ok(existsSync(screen));
 const code=buildSync({entryPoints:[fileURLToPath(screen)],write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']}).outputFiles[0].text;
 const settings={unmatchedPayments:2,members:[{identityId:'m1',displayName:'Sam Staff',role:'staff'}],rules:[
  {rule:'gift_thank_you',enabled:false,assigneeIdentityId:null,minimumCents:0,version:0,problem:null},
  {rule:'payment_failed',enabled:true,assigneeIdentityId:'m1',version:1,problem:null},
  {rule:'membership_lapsing',enabled:true,assigneeIdentityId:'gone',daysBefore:30,version:2,problem:'assignee_inactive'}]};
 const state=[];let i=0;
 const react={...React,useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},useEffect:fn=>{fn();}};
 const module={exports:{}};
 new Function('require','module','exports',code)(()=>react,module,module.exports);
 const client={request:async()=>settings};
 module.exports.default({client,canWrite:true});
 await new Promise(resolve=>setImmediate(resolve));
 i=0;
 const html=renderToStaticMarkup(module.exports.default({client,canWrite:true}));
 for(const words of ['Automation','Thank-you','payment fails','about to lapse','Sam Staff','Minimum gift','Days before','Paused','2 failing'])assert.match(html,new RegExp(words,'i'));
 assert.equal((html.match(/type="checkbox"/g)??[]).length,3);
});

test('saving a rule says that it was saved, beside that rule only',async()=>{
 const code=buildSync({entryPoints:[fileURLToPath(screen)],write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']}).outputFiles[0].text;
 const settings={unmatchedPayments:0,members:[{identityId:'m1',displayName:'Sam Staff'}],rules:['gift_thank_you','payment_failed'].map(rule=>({rule,enabled:true,assigneeIdentityId:'m1',minimumCents:0,version:1,problem:null}))};
 const state=[];let i=0;
 const react={...React,useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},useEffect:fn=>{fn();}};
 const module={exports:{}};
 new Function('require','module','exports',code)(()=>react,module,module.exports);
 const client={request:async()=>settings},tree=()=>{i=0;return module.exports.default({client,canWrite:true});};
 const forms=node=>!React.isValidElement(node)?[]:node.type==='form'?[node]:React.Children.toArray(node.props.children).flatMap(forms);
 tree();await new Promise(resolve=>setImmediate(resolve));
 await forms(tree())[1].props.onSubmit({preventDefault(){}});
 assert.deepEqual(forms(tree()).map(form=>renderToStaticMarkup(form).includes('<p role="status">Saved.</p>')),[false,true]);
});
