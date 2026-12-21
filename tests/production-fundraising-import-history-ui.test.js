import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

function component(name,react=React){
 const entry=fileURLToPath(new URL('../src/production/'+name+'.jsx',import.meta.url));
 const built=buildSync({entryPoints:[entry],bundle:true,write:false,platform:'node',format:'cjs',loader:{'.css':'empty'},external:['react']});
 const module={exports:{}};
 new Function('require','module','exports',built.outputFiles[0].text)(id=>{assert.equal(id,'react');return react;},module,module.exports);
 return module.exports.default;
}
const batchId=randomUUID(),partyId=randomUUID(),pledgeId=randomUUID(),giftId=randomUUID(),designationId=randomUUID();
const batch={batchId,createdAt:'2026-12-20T09:42:51.123Z',count:1,currency:'USD',totalCents:1234};
const page={batches:[batch],hasMore:false};
const facts={partyId,externalRef:'Reference-A',donorName:'Avery',amountCents:1234,giftDate:'2026-12-19',paymentMethod:'cash',pledgeId};
const allocation={designationId,name:'Housing',amountCents:1234};
const original={rows:[{...facts,designationId,designationName:'Housing'}],giftIds:[giftId],receiptCount:0,
 designations:[allocation],pledges:[{pledgeId,name:'June',beforeCents:1534,afterCents:300}]};
const row={...facts,giftType:'cash',giftKind:'pledge_payment',campaignId:null,campaignName:null,status:'refunded',changed:true,giftId,allocations:[allocation],receipts:[
 {kind:'individual',status:'voided',receiptNumber:'REC-459',receiptId:randomUUID(),issueDate:'2026-12-19'}]};
const current={postedCount:0,postedCents:0,rows:[row],designations:[],pledges:[{pledgeId,name:'June',outstandingCents:1534}]};
const detail={...batch,original,current};
function setup(respond){
 let i=0;
 const state=[],calls=[];
 const History=component('FundraisingImportHistory',{...React,
  useState(v){const k=i++;if(!(k in state))state[k]=v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useEffect(){},useMemo(fn){return fn();}});
 const client={request:async(path,options)=>{calls.push({path,options});return respond(calls.length);}};
 const render=()=>{i=0;return History({client,currency:'USD',access:{canAdmin:true}});};
 function find(node,fn){
  if(!React.isValidElement(node))return;
  if(fn(node))return node;
  for(const el of React.Children.toArray(node.props.children)){const hit=find(el,fn);if(hit)return hit;}
 }
 const click=label=>{
  const el=find(render(),node=>node.type==='button'&&React.Children.toArray(node.props.children).join('')===label);
  assert.ok(el,label);return el.props.onClick();
 };
 const type=value=>find(render(),node=>node.type==='input').props.onChange({target:{value}});
 return {calls,click,type,open:()=>click('Review earlier batches'),show:()=>click('Reconcile '+batchId),html:()=>renderToStaticMarkup(render()),
  search:value=>{type(value);return find(render(),node=>node.type==='form').props.onSubmit({preventDefault(){}});}};
}

test('batch lookup is read-only, explicit, bounded and supports an empty exact search',async()=>{
 const h=setup(n=>n===1?page:{batches:[],hasMore:false});
 assert.equal(h.calls.length,0);await h.open();assert.equal(h.calls[0].path,'/fundraising/gift-imports?limit=10&offset=0');
 await h.search('no');assert.equal(h.calls.length,1);assert.match(h.html(),/role="alert"/);
 await h.search(batchId);assert.match(h.calls[1].path,new RegExp('batchId='+batchId));assert.match(h.html(),/No matching batches/);
 for(const call of h.calls)assert.equal(call.options.method,undefined);
});
test('closing a delayed load prevents old rows from replacing a later response',async()=>{
 let resolve;
 const h=setup(n=>n===1?new Promise(done=>{resolve=done;}):{batches:[],hasMore:false});
 const delayed=h.open();await h.open();assert.equal(h.calls[0].options.signal.aborted,true);await h.open();resolve(page);await delayed;
 assert.doesNotMatch(h.html(),new RegExp(batchId));assert.match(h.html(),/No matching batches/);
});
test('current posted total excludes a refunded gift but retains the gift, original pledge and receipt trail',async()=>{
 const h=setup(n=>n===1?page:detail);
 await h.open();await h.show();assert.equal(h.calls[1].path,'/fundraising/gift-imports/'+batchId);
 const html=h.html();
 for(const text of ['USD 12.34','USD 0.00','USD 15.34','USD 3.00','Gift changed','REC-459',partyId,giftId,'Housing','Reference-A'])assert.ok(html.includes(text),text);
 await h.click('Refresh comparison');assert.equal(h.calls[2].path,h.calls[1].path);
});
test('wrong batch IDs, missing links and inconsistent balances never produce a comparison',async()=>{
 for(const patch of [{batchId:randomUUID()},{current:{...current,postedCents:1234}},{current:{...current,pledges:[]}},
  {current:{...current,rows:[{...row,giftId:randomUUID()}]}},{original:{...original,receiptCount:2}},
  {original:{...original,designations:[]}}]){
  const h=setup(n=>n===1?page:{...detail,...patch});await h.open();await h.show();
  assert.match(h.html(),/role="alert"/);assert.doesNotMatch(h.html(),/Avery|REC-459/);
 }
});
test('a refused refresh clears the prior detail without exposing arbitrary failure text',async()=>{
 const h=setup(n=>{if(n===3)throw Object.assign(new Error('private'),{status:403});return n===1?page:detail;});
 await h.open();await h.show();await h.click('Refresh comparison');
 assert.match(h.html(),/role="alert"/);assert.doesNotMatch(h.html(),/private|Avery|REC-459/);
});

test('editing a search during an in-flight lookup cancels it and hides unrelated results',async()=>{
 let resolve;
 const h=setup(n=>n===1?page:new Promise(done=>{resolve=done;}));
 await h.open();
 const pending=h.search(batchId);h.type('other');
 resolve(page);await pending;
 assert.equal(h.calls[1].options.signal.aborted,true);
 assert.doesNotMatch(h.html(),new RegExp(batchId));
});

test('campaign-only changes, gift category and gift kind remain visible beside the original terms',async()=>{
 const campaignId=randomUUID();
 for(const patch of [{campaignId,campaignName:'Winter drive'},{giftType:'grant',giftKind:'planned'}]){
  const changed={...row,status:'posted',...patch};
  const h=setup(n=>n===1?page:{...detail,current:{...current,postedCount:1,postedCents:1234,rows:[changed],designations:[allocation]}});
  await h.open();await h.show();const html=h.html();
  for(const text of ['Cash','Pledge payment','No campaign',...(patch.campaignId?['Winter drive',campaignId]:['Grant','Planned giving'])])assert.ok(html.includes(text),text);
 }
});
test('invalid campaign pairs and unknown types hide the comparison',async()=>{
 for(const patch of [{campaignId:randomUUID()},{campaignName:'Winter drive'},{giftType:'unknown'},{giftKind:'unknown'}]){
  const h=setup(n=>n===1?page:{...detail,current:{...current,rows:[{...row,...patch}]}});
  await h.open();await h.show();assert.match(h.html(),/role="alert"/);
 }
});
