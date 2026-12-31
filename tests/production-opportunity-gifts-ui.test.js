import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createRequire} from 'node:module';
import {declined,saysNotSent,saysStillUnconfirmed} from './declined-support.js';

let bundle;
function load(react){
 bundle??=buildSync({entryPoints:[fileURLToPath(new URL('../src/production/OpportunityGifts.jsx',import.meta.url))],
  write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']}).outputFiles[0].text;
 const module={exports:{}};
 new Function('require','module','exports',bundle)(id=>{assert.equal(id,'react');return react;},module,module.exports);
 return module.exports;
}
const tick=()=>new Promise(done=>setImmediate(done));
function find(node,predicate){
 if(!React.isValidElement(node))return;
 if(predicate(node))return node;
 for(const child of React.Children.toArray(node.props.children)){const hit=find(child,predicate);if(hit)return hit;}
}
const text=node=>typeof node==='string'||typeof node==='number'?String(node):Array.isArray(node)?node.map(text).join(''):
 React.isValidElement(node)?text(node.props.children):'';
function screen(props,reply){
 const state=[],effects=[],calls=[];
 let i=0,queued=[];
 const react={...React,
  useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useContext:context=>context._currentValue,
  useEffect(fn,deps){queued.push({fn,deps});}};
 const {GiftsPanel}=load(react);
 const client={request:async(path,options={})=>{calls.push({path,...options});return reply(path,options,calls);}};
 const tree=()=>{i=0;queued=[];return GiftsPanel({client,opportunity,admin:true,readOnly:false,...props});};
 function effectsRun(){
  tree();
  queued.forEach(({fn,deps},n)=>{
   const last=effects[n];
   if(last&&deps&&last.length===deps.length&&deps.every((value,at)=>Object.is(value,last[at])))return;
   effects[n]=deps;fn();
  });
 }
 async function settle(){for(let n=0;n<4;n++){await tick();effectsRun();}}
 const element=(predicate,what)=>{const node=find(tree(),predicate);assert.ok(node,what);return node;};
 return {calls,
  async mount(){effectsRun();await settle();},
  html:()=>renderToStaticMarkup(tree()),
  // A stand-in for the form on screen, counting how often it takes focus.
  watchFocus(){const form=element(n=>n.type==='form','a form'),ref=form.props.ref??form.ref,seen={count:0};ref.current={focus(){seen.count++;}};return seen;},
  async click(label){const node=element(n=>n.type==='button'&&text(n)===label,'button "'+label+'"');assert.ok(!node.props.disabled,label);
   node.props.onClick({preventDefault(){}});await settle();},
  async type(field,value){element(n=>n.props.name===field,'field '+field).props.onChange({target:{name:field,value}});await settle();},
  async choose(value){element(n=>n.props.type==='radio'&&n.props.value===value,'radio').props.onChange({target:{value}});await settle();},
  async submit(){await element(n=>n.type==='form','a form').props.onSubmit({preventDefault(){}});await settle();}};
}
const fail=(status,code='REQUEST_REFUSED',message='private diagnostic')=>{throw Object.assign(new Error(message),{status,code});};

const opportunity={opportunityId:randomUUID(),version:1,name:'Lead gift'};
const gift=(changes={})=>({recordId:randomUUID(),linkVersion:1,giftType:'cash',giftDate:'2025-07-01',amountCents:10000,currency:'USD',status:'posted',counted:true,...changes});
const pledge=(changes={})=>({recordId:randomUUID(),linkVersion:1,name:'Five year pledge',amountCents:50000,currency:'USD',status:'active',counted:true,
 receivedCents:20000,toComeCents:30000,elsewhereCents:0,...changes});
const cash=gift(),refunded=gift({status:'refunded',counted:false}),promised=pledge();
const listed={currency:'USD',currencyScale:2,linkable:true,askedCents:100000,receivedCents:30000,pledgedCents:30000,gifts:[cash,refunded],pledges:[promised]};
const offer={giftId:randomUUID(),version:3,giftType:'cash',giftDate:'2025-08-01',amountCents:4200,currency:'USD'};
const offered={gifts:[offer],pledges:[],nextOffset:null};
const reads=(path)=>path.includes('/eligible')?offered:listed;

test('the card says asked, received and pledged and why something is not counted',async()=>{
 const h=screen({admin:false},reads);
 assert.match(h.html(),/role="status">Loading gifts and pledges/);
 await h.mount();
 const shown=h.html();
 // Each amount stays whole, so a narrow card never starts a line with a dot.
 assert.match(shown,/<span>Asked \$1,000\.00 ·<\/span> <span>Received \$300\.00 ·<\/span> <span>Pledged \$300\.00<\/span>/);
 assert.match(shown,/Not counted: refunded/);assert.match(shown,/Five year pledge/);
 assert.match(shown,/\$200\.00 paid, \$300\.00 still to come/);
 assert.doesNotMatch(shown,/>(Link a gift or pledge|Unlink)</);
});

test('an unusable currency is explained and a failed read is announced',async()=>{
 const yen=screen({},()=>({currency:'JPY',currencyScale:0,linkable:false,askedCents:5000,receivedCents:0,pledgedCents:0,gifts:[],pledges:[]}));
 await yen.mount();
 assert.match(yen.html(),/Gifts and pledges can’t be linked to an opportunity in JPY yet\./);assert.doesNotMatch(yen.html(),/>Link a gift or pledge</);
 const broken=screen({},()=>fail(500));
 await broken.mount();
 assert.match(broken.html(),/role="alert"/);assert.match(broken.html(),/>Try again</);assert.doesNotMatch(broken.html(),/private/);
 const off=screen({readOnly:true},reads);await off.mount();
 assert.doesNotMatch(off.html(),/>(Link a gift or pledge|Unlink)</);
});

test('linking sends the chosen record with its version, and an unconfirmed save is retried as the same request',async()=>{
 let posts=0;
 const h=screen({},(path,options)=>{
  if(options.method!=='POST')return reads(path);
  if(!posts++)fail(500);
  return {requestId:options.body.requestId,opportunityId:opportunity.opportunityId,kind:'gift',recordId:offer.giftId,version:1,linked:true,replayed:true};
 });
 await h.mount();await h.click('Link a gift or pledge');
 assert.match(h.html(),/<fieldset[^>]*><legend/);assert.match(h.html(),/<form tabindex="-1"/);
 await h.click('Cancel');assert.match(h.html(),/role="status"[^>]*>Nothing was changed\./);
 await h.click('Link a gift or pledge');
 await h.choose(offer.giftId);await h.submit();
 assert.match(h.html(),/Save unconfirmed/);
 await h.click('Retry save');
 const sent=h.calls.filter(c=>c.method==='POST');
 assert.equal(sent.length,2);
 assert.equal(sent[0].path,'/crm/opportunities/'+opportunity.opportunityId+'/gifts');
 assert.deepEqual(sent[1].body,sent[0].body);
 assert.deepEqual({...sent[0].body,requestId:'x'},{requestId:'x',kind:'gift',recordId:offer.giftId,recordVersion:3});
 assert.match(h.html(),/role="status"[^>]*>Linked\./);
});

test('unlinking needs a reason, and a refusal is shown in the server’s words',async()=>{
 const h=screen({},(path,options)=>options.method==='POST'?fail(409,'CONFLICT_REFUSED','This record changed. Refresh and check it before trying again.'):reads(path));
 await h.mount();await h.click('Unlink');await h.submit();
 assert.match(h.html(),/role="alert"[^>]*>Enter 3 to 500 characters/);
 await h.type('reason','Linked by mistake');await h.submit();
 const sent=h.calls.find(c=>c.method==='POST');
 assert.match(sent.path,/\/gifts\/[0-9a-f-]{36}\/unlink$/);
 assert.deepEqual({...sent.body,requestId:'x'},{requestId:'x',expectedVersion:1,reason:'Linked by mistake'});
 assert.match(h.html(),/This record changed/);assert.doesNotMatch(h.html(),/>Retry save</);
});

test('only the confirm button is filled, and an open unlink form replaces the Unlink buttons',async()=>{
 const h=screen({},reads);await h.mount();
 assert.match(h.html(),/<button type="button" class="prod-secondary"[^>]*>Unlink</);
 assert.match(h.html(),/<button type="button" class="prod-primary"[^>]*>Link a gift or pledge</);
 await h.click('Unlink');
 assert.doesNotMatch(h.html(),/>Unlink</);
 assert.match(h.html(),/<button type="submit" class="prod-primary"[^>]*>Confirm unlink</);
 assert.match(h.html(),/<button type="button" class="prod-secondary"[^>]*>Cancel</);
});

test('turning the page of choices keeps keyboard focus in the form',async()=>{
 const h=screen({},path=>path.includes('/eligible')?{...offered,nextOffset:path.endsWith('=0')?50:null}:listed);
 await h.mount();await h.click('Link a gift or pledge');
 const focus=h.watchFocus();
 await h.click('Next page');
 assert.equal(focus.count,1);
 await h.click('Previous page');
 assert.equal(focus.count,2);
});

test('a pledge payment counted on another opportunity is named',async()=>{
 const h=screen({},()=>({...listed,pledges:[pledge({amountCents:8000,receivedCents:0,toComeCents:5000,elsewhereCents:3000})]}));
 await h.mount();
 assert.match(h.html(),/\$0\.00 paid, \$50\.00 still to come, \$30\.00 counted on another opportunity</);
});

test('the section appears only with Sales and Fundraising both on and a role that may read',()=>{
 const code=buildSync({entryPoints:[fileURLToPath(new URL('../src/production/CrmWorkspace.jsx',import.meta.url))],
  write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react','react-dom']}).outputFiles[0].text;
 const module={exports:{}};
 new Function('require','module','exports',code)(createRequire(import.meta.url),module,module.exports);
 const on=code=>({code,state:'enabled',capabilities:['read','write']});
 const gifts=(role,...modules)=>module.exports.navigationForModules([on('core'),...modules],role).find(item=>item.key==='sales').gifts;
 assert.deepEqual(gifts('owner',on('sales'),on('fundraising')),{admin:true});
 assert.deepEqual(gifts('staff',on('sales'),on('fundraising')),{admin:false});
 assert.equal(gifts('viewer',on('sales'),on('fundraising')),undefined);
 assert.equal(gifts('owner',on('sales'),{...on('fundraising'),state:'suspended'}),undefined);
 assert.equal(gifts('owner',on('sales')),undefined);
});

test('a switched-off or read-only function says so, not that the member lacks access',async()=>{
 const off=screen({},()=>fail(403,'FUNCTION_OFF','This has been turned off for your workspace.'));
 await off.mount();
 assert.match(off.html(),/turned off for your workspace/);
 assert.doesNotMatch(off.html(),/Check your sign-in/);
 const row=gift(),data={currency:'USD',currencyScale:2,linkable:true,askedCents:50000,receivedCents:10000,pledgedCents:0,gifts:[row],pledges:[]};
 const locked=screen({},(path,options)=>options.method==='POST'||path.includes('/eligible')
  ?fail(403,'FUNCTION_READ_ONLY','This is read-only for your workspace, so nothing can be changed.'):data);
 await locked.mount();
 await locked.click('Unlink');
 await locked.type('reason','Wrong one');
 await locked.submit();
 assert.match(locked.html(),/read-only for your workspace/);
});

test('a link not sent because confirmation was cancelled is not called unconfirmed until it is a retry',async()=>{
 const link=async save=>{const h=screen({},(path,options)=>options.method==='POST'?save():reads(path));
  await h.mount();await h.click('Link a gift or pledge');await h.choose(offer.giftId);await h.submit();return h;};
 saysNotSent((await link(declined)).html());
 let tries=0;
 const lost=await link(()=>++tries===1?fail(500):declined());await lost.click('Retry save');
 saysStillUnconfirmed(lost.html());assert.match(lost.html(),/Retry save/);
});
