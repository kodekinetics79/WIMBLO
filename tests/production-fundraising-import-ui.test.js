import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {declined,saysNotSent,saysStillUnconfirmed} from './declined-support.js';

function component(name,react=React){
 const entry=fileURLToPath(new URL('../src/production/'+name+'.jsx',import.meta.url));
 const built=buildSync({entryPoints:[entry],bundle:true,write:false,platform:'node',format:'cjs',loader:{'.css':'empty'},external:['react']});
 const module={exports:{}};
 new Function('require','module','exports',built.outputFiles[0].text)(id=>{assert.equal(id,'react');return react;},module,module.exports);
 return module.exports.default;
}
const partyId=randomUUID(),designationId=randomUUID(),pledgeId=randomUUID(),campaignId=randomUUID();
const header='external_ref,party_id,gift_date,amount_cents,currency,payment_method,designation_id,pledge_id,receipt_status';
const source='\uFEFF'+header+'\r\n"REF-1",'+partyId+',2026-01-01,1234,USD,check,'+designationId+','+pledgeId+',none\r\n';
const preview={reviewToken:'a'.repeat(64),committed:false,count:1,totalCents:1234,currency:'USD',receiptCount:0,
 rows:[{externalRef:'REF-1',partyId,donorName:'Avery Lane',giftDate:'2026-01-01',amountCents:1234,paymentMethod:'check',designationId,designationName:'Housing',pledgeId}],
 designations:[{designationId,name:'Housing',amountCents:1234}],pledges:[{pledgeId,name:'Summer',beforeCents:2000,afterCents:766}]};
const saved={...preview,committed:true,batchId:randomUUID(),giftIds:[randomUUID()],replayed:true};
const find=(node,fn)=>{
 if(!React.isValidElement(node))return;
 if(fn(node))return node;
 for(const child of React.Children.toArray(node.props.children)){const hit=find(child,fn);if(hit)return hit;}
};
function setup(respond){
 let i=0;
 const state=[],calls=[];
 const Import=component('FundraisingImport',{...React,
  useContext:context=>context._currentValue,
  useState(v){const k=i++;if(!(k in state))state[k]=v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useEffect(){},useMemo(fn){return fn();}});
 const client={request:async(path,{method,body})=>{assert.equal(method,'POST');calls.push({path,body});return respond(calls.length);}};
 const render=()=>{i=0;return Import({client,currency:'USD',access:{canAdmin:true},reference:{campaigns:[{campaignId,name:'Winter drive',status:'completed'}],designations:[{designationId,name:'Housing',status:'active'},{designationId:randomUUID(),name:'Retired fund',status:'inactive'}]}});};
 const change=(name,target)=>find(render(),n=>n.props.name===name).props.onChange({target});
 const button=s=>find(render(),n=>n.type==='button'&&n.props.children===s);
 const review=()=>find(render(),n=>n.type==='form').props.onSubmit({preventDefault(){}});
 change('giftFile',{files:[new File([source],'history.csv')]});
 change('giftCount',{value:'1'});change('giftTotal',{value:'1234'});
 const approve=()=>change('approveImport',{checked:true});
 return {change,calls,button,review,approve,html:()=>renderToStaticMarkup(render())};
}

test('only live owner/admin with both write capabilities can import',()=>{
 const Workspace=component('FundraisingWorkspace');
 const modules=['core','fundraising'].map(code=>({code,state:'enabled',capabilities:{read:true,write:true}}));
 const seed={settings:{configured:true,baseCurrency:'USD'},reference:{campaigns:[],designations:[]}};
 for(const [role,synthetic,state,allowed] of [['admin',false,'enabled',true],['owner',false,'enabled',true],['viewer',false,'enabled',false],
  ['staff',false,'enabled',false],['owner',true,'enabled',false],['owner',false,'suspended',false]]){
  modules[1].state=state;
  const html=renderToStaticMarkup(React.createElement(Workspace,{client:{},modules,seed,role,synthetic,initialTab:'import'}));
  assert.equal(html.includes('Gift CSV file'),allowed);
  assert.equal(html.includes('>Import gifts</button>'),allowed);
 }
});
test('independent controls, exact UTF-8 bytes and explicit approval precede posting',async()=>{
 const h=setup(()=>preview);
 h.change('giftCount',{value:'101'});await h.review();assert.equal(h.calls.length,0);
 h.change('giftCount',{value:'1'});await h.review();
 assert.deepEqual(h.calls[0],{path:'/fundraising/gift-imports/preview',body:{source,expectedCount:1,expectedCents:1234}});
 assert.match(h.html(),/Avery Lane/);assert.match(h.html(),/Summer/);assert.match(h.html(),/7.66/);
 assert.ok(h.button('Post gifts').props.disabled);await h.button('Post gifts').props.onClick();assert.equal(h.calls.length,1);
 h.approve();assert.equal(h.button('Post gifts').props.disabled,false);
 h.change('giftTotal',{value:'999'});assert.equal(h.button('Post gifts'),undefined);
});
test('preview with wrong donor, totals, pledge balance, token or duplicate lines cannot be approved',async()=>{
 for(const patch of [{rows:[{...preview.rows[0],partyId:randomUUID()}]},{totalCents:99},{currency:'EUR'},{reviewToken:''},{receiptCount:1},
  {pledges:[{...preview.pledges[0],afterCents:0}]},{designations:[]},{rows:[...preview.rows,...preview.rows]}]){
  const h=setup(()=>({...preview,...patch}));await h.review();
  assert.match(h.html(),/role="alert"/);assert.equal(h.button('Post gifts'),undefined);
 }
});
test('unconfirmed commit locks input and reuses the exact review token, replay restores gift IDs',async()=>{
 const h=setup(n=>{if(n===2)throw new Error('network');return n===1?preview:saved;});
 await h.review();h.approve();await h.button('Post gifts').props.onClick();
 assert.equal(h.calls[1].path,'/fundraising/gift-imports/commit');
 assert.deepEqual(h.calls[1].body,{...h.calls[0].body,reviewToken:preview.reviewToken});
 await h.button('Retry posting').props.onClick();assert.deepEqual(h.calls[1],h.calls[2]);
 assert.ok(h.html().includes(saved.batchId));assert.ok(h.html().includes(saved.giftIds[0]));
 const reload=setup(()=>saved);await reload.review();
 assert.match(reload.html(),/Import already posted/);assert.equal(reload.button('Post gifts'),undefined);
});
test('stale review demands a fresh preview and malformed commit stays unconfirmed',async()=>{
 const h=setup(n=>{if(n===2)throw Object.assign(new Error('private'),{status:409});return n===1?preview:{...saved,giftIds:[]};});
 await h.review();h.approve();await h.button('Post gifts').props.onClick();
 assert.equal(h.button('Post gifts'),undefined);assert.doesNotMatch(h.html(),/private/);
 const bad=setup(n=>n===1?preview:{...saved,giftIds:[]});await bad.review();bad.approve();await bad.button('Post gifts').props.onClick();
 assert.ok(bad.button('Retry posting'));assert.doesNotMatch(bad.html(),/Gifts posted/);
});

test('CSV template and inline ID lookup expose active designations only',()=>{
 const h=setup(()=>preview);
 const link=/href="data:text\/csv[^,]*,([^"]+)"/.exec(h.html());
 assert.equal(decodeURIComponent(link[1]).trim(),header);
 h.button('Find record IDs').props.onClick();
 const html=h.html();
 assert.match(html,/Search donors/);
 assert.match(html,/Designation ID for Housing/);
 assert.ok(html.includes(designationId));
 assert.doesNotMatch(html,/Retired fund/);
 assert.equal(h.calls.length,0);
});

test('recovered confirmation distinguishes original balances from current records',async()=>{
 const h=setup(()=>saved);await h.review();
 assert.match(h.html(),/figures from when this file was first posted/);
});

test('server 400 gives local correction guidance for header, count and cents mismatches only after checking with the server',async()=>{
 for(const [field,entry,message] of [
  ['giftCount',{value:'2'},/CSV contains 1 gift.*expected 2/],
  ['giftTotal',{value:'999'},/CSV totals 1234 cents.*expected 999/],
  ['giftFile',{files:[new File([source.replace('external_ref','reference')],'gifts.csv')]},/CSV header/]
 ]){
  const h=setup(()=>{throw Object.assign(new Error('private'),{status:400});});
  h.change(field,entry);await h.review();
  assert.equal(h.calls.length,1);assert.match(h.html(),message);
  assert.doesNotMatch(h.html(),/private/);assert.equal(h.button('Post gifts'),undefined);
 }
});

const campaignSource=source.replace(header,header+',campaign_id').replace(',none\r\n',',none,'+campaignId+'\r\n');
const attributed={...preview,rows:[{...preview.rows[0],campaignId,campaignName:'Winter drive'}]};
const attributedSaved={...saved,rows:attributed.rows};
const setSource=(h,contents)=>h.change('giftFile',{files:[new File([contents],'campaign-gifts.csv')]});

test('optional campaign template and lookup expose historical campaign IDs while retaining the legacy template',()=>{
 const h=setup(()=>preview);
 const links=[...h.html().matchAll(/href="data:text\/csv[^,]*,([^"]+)"/g)].map(m=>decodeURIComponent(m[1]).trim());
 assert.ok(links.includes(header));assert.ok(links.includes(header+',campaign_id'));
 h.button('Find record IDs').props.onClick();assert.match(h.html(),/Campaign ID for Winter drive/);
 assert.ok(h.html().includes(campaignId));assert.equal(h.calls.length,0);
});
test('campaign-attributed preview, approval and committed response preserve the exact campaign pair and source',async()=>{
 const h=setup(n=>n===1?attributed:attributedSaved);
 setSource(h,campaignSource);await h.review();
 assert.equal(h.calls[0].body.source,campaignSource);
 assert.match(h.html(),/Winter drive/);assert.ok(h.html().includes(campaignId));
 h.approve();await h.button('Post gifts').props.onClick();
 assert.deepEqual(h.calls[1].body,{...h.calls[0].body,reviewToken:preview.reviewToken});
 assert.match(h.html(),/Winter drive/);assert.ok(h.html().includes(saved.giftIds[0]));
 const blank=setup(()=>preview);setSource(blank,campaignSource.replace(campaignId,''));
 await blank.review();assert.ok(blank.button('Post gifts'));
});
test('missing, unexpected, malformed or changed campaign facts never authorize or falsely confirm posting',async()=>{
 for(const [contents,rows] of [
  [campaignSource,preview.rows],
  [campaignSource,[{...attributed.rows[0],campaignId:randomUUID()}]],
  [campaignSource,[{...attributed.rows[0],campaignName:''}]],
  [campaignSource,[{...preview.rows[0],campaignName:'Winter drive'}]],
  [source,attributed.rows],
  [campaignSource.replace(campaignId,''),attributed.rows],
  [campaignSource.replace(campaignId,campaignId.toUpperCase()),attributed.rows],
  [campaignSource.replace('campaign_id','campaign'),attributed.rows]
 ]){
  const h=setup(()=>({...preview,rows}));setSource(h,contents);await h.review();
  assert.match(h.html(),/role="alert"/);assert.equal(h.button('Post gifts'),undefined);
 }
 const changed=setup(n=>n===1?attributed:{...attributedSaved,rows:[{...attributed.rows[0],campaignName:'Changed campaign'}]});
 setSource(changed,campaignSource);await changed.review();changed.approve();await changed.button('Post gifts').props.onClick();
 assert.ok(changed.button('Retry posting'));assert.doesNotMatch(changed.html(),/Gifts posted|Import already posted/);
});
test('server refusal diagnoses invalid campaign IDs and accepts the alternate header for amount reconciliation',async()=>{
 for(const [contents,total,expected] of [
  [campaignSource.replace(campaignId,'winter drive'),'1234',/campaign ID.*row 2/i],
  [campaignSource,'1233',/CSV totals 1234 cents.*expected 1233/]
 ]){
  const h=setup(()=>{throw Object.assign(new Error('private'),{status:400});});
  setSource(h,contents);h.change('giftTotal',{value:total});await h.review();
  assert.equal(h.calls.length,1);assert.match(h.html(),expected);
 }
});

const otherDesignation=randomUUID();
const splitHeader=header+',campaign_id,split_allocations';
const splitAllocations=[{designationId,name:'Housing',amountCents:700},{designationId:otherDesignation,name:'Food relief',amountCents:534}].sort((a,b)=>a.designationId.localeCompare(b.designationId));
const splitField=splitAllocations.map(a=>a.designationId+':'+a.amountCents).reverse().join(';');
const splitSource=splitHeader+'\r\nREF-1,'+partyId+',2026-01-01,1234,USD,check,,,none,'+campaignId+','+splitField+'\r\n';
const {designationId:oldDesignation,designationName:oldDesignationName,...originalRow}=attributed.rows[0];
const splitRow={...originalRow,pledgeId:null,allocations:splitAllocations};
const splitPreview={...attributed,rows:[splitRow],designations:splitAllocations,pledges:[]};
const splitSaved={...splitPreview,committed:true,batchId:saved.batchId,giftIds:saved.giftIds,replayed:false};

test('guided import exposes all three exact templates and verifies a split gift from preview to commit',async()=>{
 const h=setup(n=>n===1?splitPreview:structuredClone(splitSaved));
 setSource(h,splitSource);
 assert.match(h.html(),/aria-current="step"[^>]*>/);
 const links=[...h.html().matchAll(/href="data:text\/csv[^,]*,([^"]+)"/g)].map(m=>decodeURIComponent(m[1]).trim());
 assert.ok(links.includes(splitHeader));
 await h.review();assert.deepEqual(h.calls[0].body.source,splitSource);
 assert.match(h.html(),/Food relief/);assert.match(h.html(),/USD 5.34/);assert.match(h.html(),/Housing/);
 assert.match(h.html(),/role="group" aria-label="Reconciled totals"/);
 assert.equal(h.button('Post gifts').props.disabled,true);
 h.approve();await h.button('Post gifts').props.onClick();
 assert.deepEqual(h.calls[1].body,{...h.calls[0].body,reviewToken:preview.reviewToken});
 assert.match(h.html(),/Gifts posted/);assert.ok(h.html().includes(saved.giftIds[0]));
 const old=setup(()=>attributed);setSource(old,campaignSource.replace(header+',campaign_id',splitHeader).replace(campaignId+'\r\n',campaignId+',\r\n'));
 await old.review();assert.ok(old.button('Post gifts'));
});

test('split verification rejects forged sums, names, duplicate IDs, ambiguous source and pledge credit',async()=>{
 for(const [contents,response] of [
  [splitSource,{...splitPreview,rows:[{...splitRow,designationId}]}],
  [splitSource,{...splitPreview,rows:[{...splitRow,allocations:splitAllocations.map(a=>({...a,amountCents:1}))}]}],
  [splitSource,{...splitPreview,rows:[{...splitRow,allocations:[...splitAllocations].reverse()}]}],
  [splitSource,{...splitPreview,rows:[{...splitRow,allocations:[splitAllocations[0],splitAllocations[0]]}]}],
  [splitSource,{...splitPreview,designations:splitAllocations.map(a=>({...a,name:'Wrong fund'}))}],
  [splitSource.replace('check,,,','check,'+designationId+',,'),splitPreview],
  [splitSource.replace('check,,,','check,,'+pledgeId+','),splitPreview],
  [splitSource.replace(splitField,designationId+':1234'),splitPreview]
 ]){
  const h=setup(()=>response);setSource(h,contents);await h.review();
  assert.match(h.html(),/role="alert"/);assert.equal(h.button('Post gifts'),undefined);
 }
 const altered=setup(n=>n===1?splitPreview:{...splitSaved,rows:[{...splitRow,allocations:splitAllocations.map(a=>({...a,name:'Changed fund'}))}],designations:splitAllocations.map(a=>({...a,name:'Changed fund'}))});
 setSource(altered,splitSource);await altered.review();altered.approve();await altered.button('Post gifts').props.onClick();
 assert.ok(altered.button('Retry posting'));assert.doesNotMatch(altered.html(),/Gifts posted/);
});

test('review warns about likely duplicate gifts without blocking approval',async()=>{
 const existingGiftId=randomUUID();
 const h=setup(()=>({...preview,duplicates:{total:101,matches:303,items:[{row:2,externalRef:'REF-1',existingGiftId},{row:2,externalRef:'REF-1',existingGiftId:null}]}}));
 await h.review();
 const html=h.html();
 assert.match(html,/role="note" aria-label="Possible duplicate gifts"/);
 assert.ok(html.includes('Row 2 (REF-1): same donor, date and amount as posted gift '+existingGiftId));
 assert.match(html,/Row 2 \(REF-1\): same donor, date and amount as another row in this file/);
 assert.match(html,/101 rows may duplicate another gift/);assert.match(html,/first 2 of 303 matches shown/);
 h.approve();assert.equal(h.button('Post gifts').props.disabled,false);
 const clean=setup(()=>({...preview,duplicates:{total:0,matches:0,items:[]}}));await clean.review();
 assert.doesNotMatch(clean.html(),/duplicate gifts/);assert.ok(clean.button('Post gifts'));
});
test('a marked business refusal shows its reason instead of the generic stale-review text',async()=>{
 const reason='The gifts exceed the remaining pledge balance.';
 const h=setup(()=>{throw Object.assign(new Error(reason),{status:409,code:'CONFLICT_REFUSED'});});
 await h.review();
 assert.match(h.html(),/The gifts exceed the remaining pledge balance\./);assert.doesNotMatch(h.html(),/records or review changed/);
});
test('a cancelled confirmation leaves a gift import unposted, or keeps an earlier unconfirmed posting',async()=>{
 const h=setup(n=>n===1?preview:declined());
 await h.review();h.approve();await h.button('Post gifts').props.onClick();
 saysNotSent(h.html());assert.ok(h.button('Post gifts'));assert.equal(h.button('Retry posting'),undefined);
 const again=setup(n=>{if(n===2)throw new Error('network');return n===1?preview:declined();});
 await again.review();again.approve();await again.button('Post gifts').props.onClick();
 await again.button('Retry posting').props.onClick();
 saysStillUnconfirmed(again.html());assert.ok(again.button('Retry posting'));
});
