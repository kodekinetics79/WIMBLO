import {wordingModules} from './wording-test-support.js';
import {SIGN_IN_AGAIN,SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import * as salesMoney from '../shared/salesMoney.js';
import * as workspaceTime from '../src/production/workspaceTime.js';
import {loadFocusModule} from './load-focus-module.js';

const item={productId:randomUUID(),sku:'KIT-24',name:'Campaign kit',kind:'product',unitPriceCents:435,currency:'USD',version:3,status:'active'};
const opportunity={opportunityId:randomUUID(),name:'Spring appeal',currency:'USD',version:7,ownerVersion:3,status:'open'};
const path='/crm/opportunities/'+opportunity.opportunityId+'/quote-drafts';
const line=(product=item,quantity=2)=>({productId:product.productId,productVersion:product.version,sku:product.sku,name:product.name,kind:product.kind,unitPriceCents:product.unitPriceCents,quantity,lineTotalCents:product.unitPriceCents*quantity});
const draft=(version=1,lines=[line()],requestId=randomUUID())=>({opportunityId:opportunity.opportunityId,version,requestId,
 opportunityVersion:7,ownerVersion:3,lines,totalCents:lines.reduce((sum,row)=>sum+row.lineTotalCents,0),currency:'USD',createdAt:'2026-12-17T09:30:00.000Z'});
const failure=status=>Object.assign(new Error('Private server details'),{status});
const find=(node,predicate)=>{
 if(!node||typeof node!=='object')return null;
 if(predicate(node))return node;
 for(const child of React.Children.toArray(node.props?.children)){
  const match=find(child,predicate);if(match)return match;
 }
 return null;
};
function harness({readOnly=false,synthetic=false,respond,subject=opportunity,products=[item],drafts=[]}={}){
 const code=transformSync(readFileSync(new URL('../src/production/QuoteDrafts.jsx',import.meta.url),'utf8'),{loader:'jsx',format:'cjs'}).code;
 let index=0;
 const state=[],effects=[],calls=[],module={exports:{}};
 const react={...React,
  useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return [state[i],value=>state[i]=typeof value==='function'?value(state[i]):value];},
  useRef(value){const i=index++;return state[i]??={current:value};},
  useEffect(run,deps){const i=index++,prior=state[i];if(!prior||deps.some((dep,j)=>dep!==prior.deps[j]))effects.push(()=>{prior?.cleanup?.();state[i]={deps,cleanup:run()};});}
 };
 new Function('require','module','exports',code)(name=>name==='./loadFocus.js'?loadFocusModule(react):name==='react'?react:name.endsWith('salesMoney.js')?salesMoney:name.endsWith('workspaceTime.js')?workspaceTime:wordingModules[name]??{},module,module.exports);
 const client={synthetic,request:async(path,options={})=>{
  const {method='GET',body}=options;calls.push({path,...options,method});
  const result=await respond?.(path,options);
  if(result!==undefined)return result;
  if(path.startsWith('/crm/products?'))return {products,hasMore:false};
  if(method==='POST'){
   const lines=body.lines.map(row=>line(products.find(p=>p.productId===row.productId),row.quantity));
   const saved=draft(body.expectedVersion+1,lines,body.requestId);
   drafts=[saved,...drafts];return {draft:saved};
  }
  const before=Number(new URL(path,'https://local.test').searchParams.get('beforeVersion'))||Infinity;
  const filtered=drafts.filter(d=>d.version<before);
  return {drafts:filtered.slice(0,10),hasMore:filtered.length>10};
 }};
 const render=()=>{index=0;const tree=module.exports.default({client,readOnly,opportunity:subject});for(const effect of effects.splice(0))effect();return tree;};
 const field=name=>find(render(),n=>n.props?.name===name);
 const change=(name,value)=>{assert.ok(field(name),name);return field(name).props.onChange({target:{value}});};
 const locate=label=>node=>node.type==='button'&&React.Children.toArray(node.props.children).includes(label);
 const button=label=>find(render(),locate(label));
 const click=label=>{
  const tree=render(),control=find(tree,locate(label));assert.ok(control,label);
  if(control.props.type==='submit'){
   const form=find(tree,n=>n.type==='form'&&find(n,locate(label)));
   return form.props.onSubmit({preventDefault(){}});
  }
  return control.props.onClick();
 };
 render();
 return {button,field,change,click,calls,escape:()=>find(render(),n=>n.type==='dialog').props.onCancel({preventDefault(){}}),writes:()=>calls.filter(c=>c.method!=='GET'),html:()=>renderToStaticMarkup(render()),
  deny(){readOnly=true;render();},unmount:()=>state.forEach(s=>s?.cleanup?.())};
}
async function start(h){
 await h.click('Quote drafts');await h.click('Create draft');h.change('quoteProductSearch',' Kit & #2 ');
 await h.click('Search catalog');h.click('Add item');
}
test('quote history is lazy, internal only and paged by exclusive version, including for viewers and closed opportunities',async()=>{
 for(const config of [{readOnly:true},{subject:{...opportunity,status:'won'}},{subject:{...opportunity,status:'lost'}}]){
  const h=harness({...config,drafts:Array.from({length:11},(_,i)=>draft(11-i))});
  assert.equal(h.calls.length,0);await h.click('Quote drafts');
  assert.equal(h.calls[0].path,path);assert.match(h.html(),/Internal/);
  assert.equal(h.button('Create draft'),null);assert.equal(h.button('Revise latest draft'),null);
  assert.match(h.html(),/Campaign kit/);assert.match(h.html(),/USD 8\.70/);assert.match(h.html(),/version 3/i);
  assert.match(h.html(),/>Dec 17, 2026, 9:30 AM UTC<\/time>/,'a saved draft time is written plainly, with its zone');
  await h.click('Older drafts');assert.equal(h.calls[1].path,path+'?beforeVersion=2');
  assert.match(h.html(),/Draft 1/);await h.click('Newer drafts');assert.equal(h.calls[2].path,path);
  h.click('Close drafts');assert.equal(h.writes().length,0);assert.doesNotMatch(h.html(),/Campaign kit/);
 }
});

test('fresh draft uses only selected product versions and quantities, total remains exact and request carries opportunity revisions',async()=>{
 const h=harness({products:[item,{...item,productId:randomUUID(),currency:'CAD',name:'Foreign currency'}]});
 await start(h);assert.doesNotMatch(h.html(),/Foreign currency/);
 const search=h.calls.find(c=>c.path.startsWith('/crm/products?'));
 assert.match(search.path,/status=active/);assert.equal(new URL(search.path,'https://local.test').searchParams.get('q'),'Kit & #2');
 h.change('quoteQuantity','3');assert.match(h.html(),/USD 13\.05/);
 await h.click('Save draft');const [write]=h.writes();
 assert.equal(write.path,path);assert.match(write.body.requestId,/^[a-f0-9-]{36}$/);
 assert.deepEqual(write.body,{requestId:write.body.requestId,expectedVersion:0,expectedOpportunityVersion:7,expectedOwnerVersion:3,
  lines:[{productId:item.productId,productVersion:item.version,quantity:3}]});
 assert.match(h.html(),/Draft 1/);assert.ok(h.button('Revise latest draft'));
});

test('new revision starts from latest quantities without changing historical prices',async()=>{
 const h=harness({drafts:[draft(3),draft(2),draft(1)]});
 await h.click('Quote drafts');await h.click('Revise latest draft');assert.equal(h.field('quoteQuantity').props.value,'2');
 h.change('quoteQuantity','5');await h.click('Save draft');
 assert.equal(h.writes()[0].body.expectedVersion,3);assert.match(h.html(),/Draft 4/);
 assert.match(h.html(),/USD 21\.75/);assert.match(h.html(),/USD 8\.70/);
});

test('quantity boundaries, empty drafts, duplicate items and overflowing totals block invalid requests',async()=>{
 const h=harness();await start(h);
 for(const value of ['','0','-1','1.5','1e2','10001']){
  h.change('quoteQuantity',value);await h.click('Save draft');assert.equal(h.writes().length,0);
 }
 h.change('quoteQuantity','10000');assert.equal((h.html().match(/name="quoteQuantity"/g)||[]).length,1);
 if(h.button('Add item'))await h.click('Add item');
 assert.equal((h.html().match(/name="quoteQuantity"/g)||[]).length,1);
 await h.click('Remove');await h.click('Save draft');assert.equal(h.writes().length,0);
 const large=harness({products:[{...item,unitPriceCents:Number.MAX_SAFE_INTEGER}]});
 await start(large);assert.match(large.html(),/90071992547409\.91/);
 large.change('quoteQuantity','2');await large.click('Save draft');assert.equal(large.writes().length,0);
});

test('lost response and wrong line snapshots freeze the draft until identical receipt is confirmed',async()=>{
 let count=0;
 const h=harness({respond:async(url,{method,body})=>{
  if(method!=='POST')return;
  if(++count===1)throw failure(0);
  if(count===2)return {draft:draft(1,[{...line(item,1),productVersion:9}],body.requestId)};
  if(count===3)return {draft:draft(1,[line(item,1)],randomUUID())};
 }});
 await start(h);await h.click('Save draft');assert.equal(h.field('quoteQuantity').props.disabled,true);
 h.change('quoteQuantity','99');await h.click('Save draft');assert.equal(h.writes().length,1);
 assert.equal(h.button('Close drafts').props.disabled,false);
 await h.click('Retry save');await h.click('Retry save');assert.ok(h.button('Retry save'));await h.click('Retry save');
 assert.deepEqual(h.writes().map(w=>w.body),Array(4).fill(h.writes()[0].body));
 assert.ok(h.button('Revise latest draft'));
});

test('409 requires reload, fresh catalog review and the latest draft revision',async()=>{
 let version=0;
 const h=harness({respond:async(url,{method})=>{
  if(method==='POST'&&version===0){version=1;throw failure(409);}
  if(url===path&&version===1&&method!=='POST')return {drafts:[draft(1)],hasMore:false};
 }});
 await start(h);await h.click('Save draft');assert.match(h.html(),/changed/i);
 if(h.button('Save draft'))await h.click('Save draft');assert.equal(h.writes().length,1);
 await h.click('Reload drafts');assert.ok(h.button('Revise latest draft'));
 await h.click('Revise latest draft');h.change('quoteQuantity','3');await h.click('Save draft');
 assert.equal(h.writes()[1].body.expectedVersion,1);
 assert.notEqual(h.writes()[0].body.requestId,h.writes()[1].body.requestId);
});

test('unverified history, conflicting currency and permission denial cannot expose or save a draft',async()=>{
 for(const result of [{...draft(),opportunityId:randomUUID()},{...draft(),totalCents:1},{...draft(),currency:'CAD'},{...draft(),lines:[line(),line()],totalCents:1740},null]){
  const h=harness({respond:async()=>{if(!result)throw failure(403);return {drafts:[result],hasMore:false};}});
  await h.click('Quote drafts');assert.match(h.html(),/role="alert"/);
  assert.doesNotMatch(h.html(),/Private server details|Campaign kit/);
  assert.equal(h.button('Create draft'),null);assert.equal(h.button('Revise latest draft'),null);
 }
});

test('synthetic mode stays inactive, and late saves after unmount do not cause additional requests',async()=>{
 const mock=harness({synthetic:true});assert.equal(mock.button('Quote drafts'),null);assert.equal(mock.calls.length,0);
 let finish;
 const h=harness({respond:async(url,{method,body})=>{if(method==='POST')return new Promise(resolve=>{finish=()=>resolve({draft:draft(1,[line(item,1)],body.requestId)});});}});
 await start(h);const save=h.click('Save draft');await h.click('Save draft');assert.equal(h.writes().length,1);
 const calls=h.calls.length;h.unmount();finish();await save;assert.equal(h.calls.length,calls);
});

test('unsupported historical currencies hide values and do not allow a new draft',async()=>{
 for(const currency of ['JPY','KWD','ZZZ']){
  const h=harness({subject:{...opportunity,currency},drafts:[{...draft(),currency}]});
  await h.click('Quote drafts');
  assert.match(h.html(),/requires review/i);assert.doesNotMatch(h.html(),/8\.70|4\.35/);
  assert.equal(h.button('Revise latest draft'),null);assert.equal(h.writes().length,0);
 }
});

test('reviewing a new catalog version requires an explicit choice and keeps the previous quantity',async()=>{
 const product={...item,version:4,unitPriceCents:600};
 const h=harness({drafts:[draft()],products:[product]});
 await h.click('Quote drafts');await h.click('Revise latest draft');await h.click('Search catalog');
 assert.match(h.html(),/USD 8\.70/);await h.click('Use current version');
 assert.match(h.html(),/USD 12\.00/);assert.match(h.html(),/USD 8\.70/);
 await h.click('Save draft');
 assert.deepEqual(h.writes()[0].body.lines,[{productId:item.productId,productVersion:4,quantity:2}]);
});

test('catalog paging preserves the query and no more than 25 items can be selected',async()=>{
 const products=Array.from({length:26},(_,i)=>({...item,sku:'KIT-'+i,productId:randomUUID()}));
 const h=harness({drafts:[draft(1,products.slice(0,25).map(p=>line(p)))],respond:async path=>{
  if(!path.startsWith('/crm/products?'))return;
  if(path.includes('offset=20'))return {products:products.slice(25),hasMore:false};
  return {products:products.slice(0,20),hasMore:true};
 }});
 await h.click('Quote drafts');await h.click('Revise latest draft');h.change('quoteProductSearch','KIT');await h.click('Search catalog');
 await h.click('Next items');assert.match(h.calls.at(-1).path,/offset=20&q=KIT/);
 assert.equal(h.button('Add item').props.disabled,true);await h.click('Add item');
 assert.equal((h.html().match(/name="quoteQuantity"/g)||[]).length,25);
 await h.click('Previous items');assert.match(h.calls.at(-1).path,/offset=0&q=KIT/);
});

test('timeout then denied retry allows close and Escape, retaining one exact request on reopen',async()=>{
 for(const dismiss of ['button','escape']){
  let attempts=0;
  const h=harness({respond:async(url,{method})=>{
   if(method!=='POST')return;
   if(++attempts===1)throw failure(408);
   if(attempts===2)throw failure(403);
  }});
  await start(h);h.change('quoteQuantity','17');await h.click('Save draft');await h.click('Retry save');
  assert.equal(h.button('Close drafts').props.disabled,false);
  if(dismiss==='button')h.click('Close drafts');else h.escape();
  assert.equal(h.button('Retry save'),null);assert.equal(h.field('quoteQuantity'),null);
  assert.match(h.html(),/Reopen Quote drafts to retry before switching pipelines/);
  const previous=h.calls.length;
  await h.click('Quote drafts');assert.equal(h.calls.length,previous);
  assert.equal(h.field('quoteQuantity').props.value,'17');
  assert.equal(h.field('quoteQuantity').props.disabled,true);
  assert.equal(h.button('Save draft').props.disabled,true);
  await h.click('Retry save');assert.ok(h.button('Revise latest draft'));
  assert.deepEqual(h.writes().map(write=>write.body),Array(3).fill(h.writes()[0].body));
  await h.click('Close drafts');assert.doesNotMatch(h.html(),/before switching pipelines/);
 }
});

test('close and Escape remain blocked while a save is in flight',async()=>{
 let finish;
 const h=harness({respond:async(url,{method})=>{
  if(method==='POST')return new Promise((resolve,reject)=>{finish=()=>reject(failure(0));});
 }});
 await start(h);const saving=h.click('Save draft');
 assert.equal(h.button('Close drafts').props.disabled,true);h.escape();h.click('Close drafts');
 assert.ok(h.field('quoteQuantity'));finish();await saving;
 assert.equal(h.button('Close drafts').props.disabled,false);
});

test('JPY and KWD quote history and prices use the verified scale, ignoring unmarked products',async()=>{
 for(const [currency,currencyScale,total] of [['JPY',0,'1305'],['KWD',3,'1.305']]){
  const subject={...opportunity,currency,currencyScale},product={...item,currency,currencyScale};
  const h=harness({subject,products:[{...item,currency,name:'Unverified',productId:randomUUID()},product],
   respond:async(url,{method,body})=>method==='POST'?{draft:{...draft(1,[line(product,3)],body.requestId),currency,currencyScale}}:undefined});
  await start(h);assert.doesNotMatch(h.html(),/Unverified/);
  h.change('quoteQuantity','3');assert.ok(h.html().includes(currency+' '+total));
  await h.click('Save draft');
  assert.equal(h.writes()[0].body.currencyScale,currencyScale);
  assert.deepEqual(h.writes()[0].body.lines,[{productId:product.productId,productVersion:3,quantity:3}]);
  assert.ok(h.html().includes('Draft 1 · '+currency+' '+total));
  assert.ok(h.button('Revise latest draft'));
 }
});
test('a draft with missing or contradictory scale cannot be displayed or revised on a verified deal',async()=>{
 for(const currencyScale of [undefined,0,2]){
  const h=harness({subject:{...opportunity,currency:'KWD',currencyScale:3},drafts:[{...draft(),currency:'KWD',currencyScale}]});
  await h.click('Quote drafts');
  assert.match(h.html(),/Could not verify/);assert.doesNotMatch(h.html(),/Campaign kit|0[.]870|8[.]70/);
  assert.equal(h.button('Revise latest draft'),null);
 }
});

const staleSignIn=()=>Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:403,code:SIGN_IN_AGAIN});
test('a stale sign-in on quote drafts is not reported as missing access and keeps the typed quantity',async()=>{
 const load=harness({respond:async()=>{throw staleSignIn();}});await load.click('Quote drafts');
 assert.ok(load.html().includes(SIGN_IN_AGAIN_MESSAGE));assert.doesNotMatch(load.html(),/current access/);
 for(const lost of [false,true]){
  let attempts=0;
  const h=harness({respond:async(url,{method})=>{if(method!=='POST')return;if(lost&&++attempts===1)throw failure(408);throw staleSignIn();}});
  await start(h);h.change('quoteQuantity','17');await h.click('Save draft');if(lost)await h.click('Retry save');
  assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE));assert.doesNotMatch(h.html(),/Check your access/);
  assert.equal(h.field('quoteQuantity').props.value,'17');
 }
});

test('an unconfirmed quote save met by an old sign-in says to check before trying again',async()=>{
 let attempts=0;
 const h=harness({respond:async(url,{method})=>{if(method!=='POST')return;if(++attempts===1)throw failure(503);throw staleSignIn();}});
 await start(h);h.change('quoteQuantity','17');await h.click('Save draft');await h.click('Retry save');
 assert.match(h.html(),/The save is still unconfirmed\./);assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE));
 assert.match(h.html(),/After confirming, check whether it was saved before trying again\./);
});
