import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {sourceApi,sourceCommand,verifySourceResult} from '../src/production/PaymentsSourcesApi.js';

function component(react=React,source='PaymentsSources'){
 const entry=fileURLToPath(new URL('../src/production/'+source+'.jsx',import.meta.url));
 const result=buildSync({entryPoints:[entry],write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']});
 const module={exports:{}};
 new Function('require','module','exports',result.outputFiles[0].text)(id=>{assert.equal(id,'react');return react;},module,module.exports);
 return module.exports;
}
const access={role:'owner',admin:true,writable:true};

const tick=()=>new Promise(done=>setImmediate(done));
const fail=status=>{throw Object.assign(new Error('private diagnostic'),{status});};

function find(node,predicate){
 if(!React.isValidElement(node))return;
 if(predicate(node))return node;
 for(const child of React.Children.toArray(node.props.children)){const hit=find(child,predicate);if(hit)return hit;}
}
function setup(name,reply,props={},source){
 const state=[],calls=[],effects=[];
 let i=0;
 const Component=component({...React,
  useContext:context=>context._currentValue,
  useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useEffect(fn){effects.push(fn);},useMemo(fn){return fn();}},source)[name];
 const client={request:async(path,options)=>{calls.push({path,...options});return reply(path,options,calls.length);}};
 const tree=()=>{i=0;effects.length=0;return Component({client,access,...props});};
 const click=label=>{
  const el=find(tree(),n=>n.type==='button'&&(n.props.children===label||n.props['aria-label']===label));
  assert.ok(el,label);assert.ok(!el.props.disabled);return el.props.onClick();
 };
 const mount=async()=>{tree();const cleanup=effects[0]();await tick();return cleanup;};
 return {calls,tree,click,mount,html:()=>renderToStaticMarkup(tree()),submit:()=>find(tree(),n=>n.type==='form').props.onSubmit({preventDefault(){}})};
}




const settlementId=randomUUID(),postingId=randomUUID(),sourceId=randomUUID();
const row={settlementId,postingId,status:'posted',currency:'USD',currencyScale:2,grossMinor:4567,netMinor:4500,feeMinor:67,refundMinor:0,lossMinor:0};
const sources={gift:true,dues:true};
const ref={kind:'dues',sourceId,termVersion:2,sourceVersion:3};
const candidate={...ref,currency:'USD',currencyScale:2,amountMinor:4567,label:'Membership dues · 2025-01-01 to 2026-03-31'};
const empty={settlementId,version:0,eligible:true,link:null};
const linked={...empty,version:1,link:{...ref,version:1,current:true}};
const options={candidates:[candidate],page:1,hasMore:false};
const stale={...linked,eligible:false,link:{...linked.link,current:false}};
const base='/payments/settlements/'+settlementId;
const api=result=>sourceApi({request:async()=>result},row,sources);
function panel(reply,overrides={}){
 const props={row,sources,provider:'test',partyName:'Ari',onGuard:()=>{},recoveryRef:{current:null},...overrides};
 return setup('default',reply,props);
}
test('source comparison checks gross, precision, label, candidate IDs and version without trusting notes',async()=>{
 const clean=await api({...options,candidates:[{...candidate,notes:'private'}]}).candidates('dues',1);
 assert.deepEqual(clean,options);
 for(const patch of [{kind:'gift'},{sourceVersion:0},{termVersion:null},{amountMinor:4500},{label:'private note'},{currency:'JPY'},{currencyScale:3}]){
  await assert.rejects(api({...options,candidates:[{...candidate,...patch}]}).candidates('dues',1));
 }
 for(const patch of [{hasMore:true},{page:2},{candidates:[candidate,candidate]}])await assert.rejects(api({...options,...patch}).candidates('dues',1));
 const gift={...candidate,kind:'gift',termVersion:null,label:'Gift · 2026-01-03'};
 assert.equal((await api({...options,candidates:[gift]}).candidates('gift',1)).candidates[0].sourceId,sourceId);
 const large={...row,currency:'KWD',currencyScale:3};
 await assert.rejects(sourceApi({request:async()=>options},large,sources).candidates('gift',1));
});
test('malformed links fail closed, disabled modules do not disclose source details or permit actions',async()=>{
 for(const patch of [{settlementId:randomUUID()},{version:2},{eligible:'yes'},{link:null},{link:{...linked.link,current:1}},
  {link:{...linked.link,version:2}},{link:{...linked.link,termVersion:0}}])await assert.rejects(api({...linked,...patch}).get());
 for(const data of [linked,{...linked,eligible:false,link:null}]){
  const h=panel(()=>data,{sources:{gift:true,dues:false}});await h.mount();
  assert.doesNotMatch(h.html(),/Find gifts|Find dues|Remove comparison/);assert.ok(!h.html().includes(sourceId));
 }
 for(const props of [{access:{...access,writable:false}},{provider:'disabled'},{access:{...access,role:'staff'}}]){
  const h=panel(()=>empty,props);await h.mount();assert.doesNotMatch(h.html(),/Find gifts|Find dues/);
 }
});
test('exact source request excludes display fields, rejects stale response, voided source still allows removal',async()=>{
 const command=sourceCommand(row,sources,empty,candidate,true);
 assert.deepEqual(command.body,{...ref,requestId:command.body.requestId,expectedVersion:0,linked:true});
 const correction=sourceCommand(row,sources,stale,stale.link,false);
 assert.deepEqual(correction.body,{...ref,requestId:correction.body.requestId,expectedVersion:1,linked:false});
 assert.throws(()=>sourceCommand(row,sources,linked,candidate,true));
 assert.throws(()=>sourceCommand(row,sources,linked,{...candidate,sourceVersion:1},false));
 assert.throws(()=>sourceCommand(row,sources,empty,{...candidate,amountMinor:4500},true));
 const saved={requestId:command.body.requestId,settlementId,version:1,linked:true,replayed:false};
 for(const patch of [{version:2},{linked:false},{requestId:randomUUID()},{settlementId:randomUUID()},{replayed:1}])
  await assert.rejects(api({...saved,...patch}).save(command));
 assert.throws(()=>verifySourceResult({...linked,link:{...linked.link,sourceId:randomUUID()}},command,saved));
 assert.match(verifySourceResult({...empty,version:2},command,saved),/newer/i);
});
test('review shows gross, posting ID and distinct term before one write, preventing double submit',async()=>{
 let release;
 const h=panel((p,o,n)=>n===1?empty:n===2?options:n===3?new Promise(resolve=>{release=resolve;}):linked);
 await h.mount();await h.click('Find dues');
 assert.equal(h.calls[1].path,base+'/candidates?kind=dues&page=1');h.click('Review comparison');
 assert.match(h.html(),/USD 45.67/);assert.ok(h.html().includes(postingId)&&h.html().includes(sourceId));
 assert.match(h.html(),/Term 2/);assert.match(h.html(),/does not confirm payment/i);
 const first=h.submit();await h.submit();assert.equal(h.calls.length,3);assert.equal(h.calls[2].path,base+'/source');
 release({settlementId,requestId:h.calls[2].body.requestId,version:1,linked:true,replayed:false});await first;await tick();
 assert.match(h.html(),/Source matches/);assert.doesNotMatch(h.html(),/Find gifts/);
});
test('changed source removal survives a lost reply and remount with only an exact request held in memory',async()=>{
 const recoveryRef={current:null},guard=[];
 const h=panel((p,o,n)=>n===1?stale:fail(503),{recoveryRef,onGuard:value=>guard.push(value)});
 await h.mount();assert.match(h.html(),/Source changed/);h.click('Remove comparison');await h.submit();
 assert.match(h.html(),/Save unconfirmed/);assert.equal(guard.at(-1),true);
 const original=h.calls[1].body;assert.equal(original.sourceVersion,3);
 assert.doesNotMatch(JSON.stringify(recoveryRef.current),/Ari|Membership dues|private/);
 const restored=panel((p,o,n)=>n===1?{...empty,version:2}:n===2?{requestId:original.requestId,settlementId,version:2,linked:false,replayed:true}:{...empty,version:2},{recoveryRef});
 await restored.mount();assert.match(restored.html(),/Retry save/);
 await restored.click('Retry save');await tick();assert.deepEqual(restored.calls[1].body,original);
 assert.equal(recoveryRef.current,null);assert.match(restored.html(),/No comparison/);
});
test('stale writes drop old candidate names, previous conflicts recover only from a fresh read',async()=>{
 const h=panel((p,o,n)=>n===1?empty:n===2?options:n===3?fail(409):linked);
 await h.mount();await h.click('Find dues');h.click('Review comparison');await h.submit();
 assert.ok(!h.html().includes(sourceId));assert.match(h.html(),/changed/i);await h.click('Refresh comparison');assert.match(h.html(),/Source matches/);
});

test('recovery allows only the original request after a test provider is disabled and clears the route lock on replay',async()=>{
 const command=sourceCommand(row,sources,empty,candidate,true);
 const recoveryRef={current:{kind:'source',command}},guards=[];
 const h=panel((p,o,n)=>n===1?linked:n===2?{settlementId,requestId:command.body.requestId,version:1,linked:true,replayed:true}:linked,
  {provider:'disabled',recoveryRef,onGuard:value=>guards.push(value)});
 await h.mount();assert.match(h.html(),/Retry save/);assert.doesNotMatch(h.html(),/Find dues|Remove comparison/);
 await h.click('Retry save');await tick();
 assert.equal(h.calls[1].body,command.body);assert.equal(guards.at(-1),false);
 assert.equal(recoveryRef.current,null);assert.doesNotMatch(h.html(),/Remove comparison|Find dues/);
});
test('an unavailable source module never retries or reveals a pending reference without module authorization',async()=>{
 const command=sourceCommand(row,sources,empty,candidate,true);
 const recoveryRef={current:{kind:'source',command}};
 const h=panel(()=>({...empty,eligible:false,version:1}),{sources:{gift:true,dues:false},recoveryRef});
 await h.mount();assert.doesNotMatch(h.html(),/Retry save|Find gifts|Remove comparison/);
 assert.ok(!h.html().includes(sourceId));assert.equal(h.calls.length,1);
});
