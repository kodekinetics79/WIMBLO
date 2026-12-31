import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {sourceApi,sourceCommand,verifySourceResult} from '../src/production/PaymentsSourcesApi.js';
import {declined,saysNotSent,saysStillUnconfirmed} from './declined-support.js';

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
test('malformed links fail closed, and neither an unavailable module nor a read-only user can add a link',async()=>{
 for(const patch of [{settlementId:randomUUID()},{version:2},{eligible:'yes'},{link:null},{link:{...linked.link,current:1}},
  {link:{...linked.link,version:2}},{link:{...linked.link,termVersion:0}}])await assert.rejects(api({...linked,...patch}).get());
 await assert.rejects(api({...linked,link:null}).get());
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
 assert.match(h.html(),/Record matches/);assert.doesNotMatch(h.html(),/Find gifts/);
});
test('changed source removal survives a lost reply and remount with only an exact request held in memory',async()=>{
 const recoveryRef={current:null},guard=[];
 const h=panel((p,o,n)=>n===1?stale:fail(503),{recoveryRef,onGuard:value=>guard.push(value)});
 await h.mount();assert.match(h.html(),/Record changed/);h.click('Remove comparison');await h.submit();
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
 assert.ok(!h.html().includes(sourceId));assert.match(h.html(),/changed/i);await h.click('Refresh comparison');assert.match(h.html(),/Record matches/);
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
 const h=panel(()=>empty,{sources:{gift:true,dues:false},recoveryRef});
 await h.mount();assert.doesNotMatch(h.html(),/Retry save|Find gifts|Remove comparison/);
 assert.ok(!h.html().includes(sourceId));assert.equal(h.calls.length,1);
});

test('a paused source module shows the stored reference and offers only its removal',async()=>{
 for(const sources of [{gift:true,dues:false},{gift:false,dues:false}]){
  const paused={...stale,eligible:false};
  const h=panel((path,options,n)=>{
   if(options.method==='POST')return {requestId:options.body.requestId,settlementId,version:2,linked:false,replayed:false};
   return n===1?paused:{...empty,eligible:false,version:2};
  },{sources});
  await h.mount();
  assert.match(h.html(),/Record not checked/);assert.match(h.html(),/details are unavailable while its module is off or paused\. You can still remove the comparison\./);
  assert.ok(h.html().includes(sourceId));
  assert.doesNotMatch(h.html(),/Restore source module access|Record changed|Find dues|Find gifts/);
  h.click('Remove comparison');await h.submit();await tick();
  assert.deepEqual({...h.calls[1].body,requestId:0},{...ref,requestId:0,expectedVersion:1,linked:false});
  assert.match(h.html(),/Comparison removed\./);
 }
 // An unconfirmed removal can be retried without the module.
 const command=sourceCommand(row,{gift:false,dues:false},stale,stale.link,false),recoveryRef={current:{kind:'source',command}};
 const retry=panel(()=>stale,{sources:{gift:false,dues:false},recoveryRef});
 await retry.mount();assert.match(retry.html(),/Retry save/);
 assert.throws(()=>sourceCommand(row,{gift:false,dues:false},empty,candidate,true));
});

test('after a partial refund only the amount still held can be compared, and the screen says what was taken back',async()=>{
 const after={refundedMinor:1000,lostMinor:67,disputedMinor:0},held={...candidate,amountMinor:3500};
 const client=result=>({request:async()=>result});
 const api=(data,taken=after)=>sourceApi(client(data),row,sources,taken);
 assert.equal((await api({...options,candidates:[held]}).candidates('dues',1)).candidates[0].amountMinor,3500);
 for(const amountMinor of [4567,3501,3499])await assert.rejects(api({...options,candidates:[{...held,amountMinor}]}).candidates('dues',1));
 await assert.rejects(api({...options,candidates:[held]},{...after,disputedMinor:1}).candidates('dues',1));
 await assert.rejects(api({...options,candidates:[]},{refundedMinor:4567,lostMinor:0,disputedMinor:0}).candidates('dues',1));
 assert.equal(sourceCommand(row,sources,empty,held,true,after).body.linked,true);
 assert.throws(()=>sourceCommand(row,sources,empty,candidate,true,after));
 const h=panel((p,o,n)=>n===1?empty:{...options,candidates:[held]},{after});
 await h.mount();assert.match(h.html(),/Refunded after it was final<\/span><strong>USD 10\.00/);
 assert.match(h.html(),/Lost after it was final<\/span><strong>USD 0\.67/);assert.match(h.html(),/Still held<\/span><strong>USD 35\.00/);
 assert.doesNotMatch(h.html(),/without refunds or losses|open dispute/);
 await h.click('Find dues');h.click('Review comparison');assert.match(h.html(),/USD 35\.00/);
 // A linked record stays visible and removable after a refund, a dispute or a full refund.
 for(const taken of [after,{refundedMinor:4567,lostMinor:0,disputedMinor:0},{refundedMinor:0,lostMinor:0,disputedMinor:500}]){
  const kept=panel(()=>stale,{after:taken});await kept.mount();
  assert.match(kept.html(),/Record changed/);assert.match(kept.html(),/Remove comparison/);
 }
 for(const [taken,text] of [[{refundedMinor:0,lostMinor:0,disputedMinor:500},/In an open dispute<\/span><strong>USD 5\.00[\s\S]*A dispute is open/],
  [{refundedMinor:4567,lostMinor:0,disputedMinor:0},/Nothing is still held/]]){
  const none=panel(()=>({...empty,eligible:false}),{after:taken});await none.mount();
  assert.match(none.html(),text);assert.doesNotMatch(none.html(),/Find dues/);
 }
 const merged=panel(()=>({...empty,eligible:false}));await merged.mount();
 assert.match(merged.html(),/not been merged or removed/);assert.doesNotMatch(merged.html(),/payer is active|after posting/);
});

test('a posted settlement says what was refunded or lost afterwards is not reconciled to a bank batch',async()=>{
 const intentId=randomUUID(),partyId=randomUUID(),at='2026-12-13T00:00:00.000Z';
 const posted={settlementId,postingId,status:'posted',version:3,intentId,intentVersion:2,currency:'USD',currencyScale:2,
  grossMinor:4567,feeMinor:67,refundMinor:0,lossMinor:0,netMinor:4500,createdAt:at,updatedAt:at};
 const event=(type,amountMinor)=>({eventId:randomUUID(),type,at,amountMinor,currency:'USD',currencyScale:2});
 const reply=after=>path=>{
  if(path.startsWith('/payments/intents/'))return {provider:'test',page:1,hasMore:false,settlement:{settlementId,status:'posted',version:3},
   intent:{intentId,partyId,partyName:'Ari',partyActive:true,partyVersionCurrent:true,version:after.refundedMinor?3:2,amountMinor:4567,currency:'USD',currencyScale:2,status:'simulated',createdAt:at,updatedAt:at},
   balances:{capturedMinor:4567,refundedMinor:after.refundedMinor,disputedMinor:0,lostMinor:0,availableMinor:4567-after.refundedMinor},
   events:[...(after.refundedMinor?[event('refund',after.refundedMinor)]:[]),event('capture',4567)]};
  return {settlement:posted,page:1,hasMore:false,afterPosting:after,
   events:['post','match','create'].map((action,i)=>({action,version:3-i,actorIdentityId:randomUUID(),at,intentId:i<2?intentId:null,intentVersion:i<2?2:null}))};
 };
 const open=async after=>{
  const h=setup('default',reply(after),{provider:'test',sources:{},initialId:settlementId,onGuard(){},recoveryRef:{current:null}},'PaymentsSettlements');
  await h.mount();await tick();return h.html();
 };
 const refunded=await open({refundedMinor:1000,lostMinor:0,disputedMinor:0});
 assert.match(refunded,/Refunds and disputes can still be recorded/);
 assert.match(refunded,/Refunded after the payout was final, not checked against a bank statement: USD 10\.00/);
 assert.doesNotMatch(refunded,/Lost after the payout was final, not checked/);
 assert.doesNotMatch(await open({refundedMinor:0,lostMinor:0,disputedMinor:0}),/not reconciled/);
});
test('a comparison change not sent because confirmation was cancelled keeps the review open and keeps nothing to recover',async()=>{
 const recoveryRef={current:null};
 const h=panel((p,o,n)=>n===1?stale:declined(),{recoveryRef});
 await h.mount();h.click('Remove comparison');await h.submit();
 saysNotSent(h.html());assert.match(h.html(),/Remove comparison<\/h2>/);assert.equal(recoveryRef.current,null);
 const lost=panel((p,o,n)=>n===1?stale:n===2?fail(503):declined(),{recoveryRef});
 await lost.mount();lost.click('Remove comparison');await lost.submit();await lost.click('Retry save');await tick();
 saysStillUnconfirmed(lost.html());assert.match(lost.html(),/Retry save/);assert.ok(recoveryRef.current);
});
