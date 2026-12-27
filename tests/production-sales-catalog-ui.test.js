import {wordingModules} from './wording-test-support.js';
import {SIGN_IN_AGAIN,SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';
import test from 'node:test';
import * as salesMoney from '../shared/salesMoney.js';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {loadFocusModule} from './load-focus-module.js';

const item={productId:randomUUID(),sku:'KIT-24',name:'Campaign kit',kind:'product',unitPriceCents:435,currency:'USD',version:3,status:'active'};
const failure=status=>Object.assign(new Error('Private server details'),{status});
const find=(node,predicate)=>{
 if(!node||typeof node!=='object')return null;
 if(predicate(node))return node;
 for(const child of React.Children.toArray(node.props?.children)){
  const match=find(child,predicate);if(match)return match;
 }
 return null;
};
function harness({readOnly=false,synthetic=false,respond,settings={defaultCurrency:'USD'}}={}){
 const code=transformSync(readFileSync(new URL('../src/production/SalesCatalog.jsx',import.meta.url),'utf8'),{loader:'jsx',format:'cjs'}).code;
 let index=0,rows=[item];
 const state=[],effects=[],calls=[],module={exports:{}};
 const react={...React,
  useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return [state[i],value=>state[i]=typeof value==='function'?value(state[i]):value];},
  useRef(value){const i=index++;return state[i]??={current:value};},
  useEffect(run,deps){const i=index++,prior=state[i];if(!prior||deps.some((dep,j)=>dep!==prior.deps[j]))effects.push(()=>{prior?.cleanup?.();state[i]={deps,cleanup:run()};});}
 };
 new Function('require','module','exports',code)(name=>name==='./loadFocus.js'?loadFocusModule(react):name==='react'?react:name==='./wording.jsx'?{useWording:()=>settings}:name.endsWith('salesMoney.js')?salesMoney:wordingModules[name]??{},module,module.exports);
 const client={synthetic,request:async(path,options={})=>{
  const {method='GET',body}=options;calls.push({path,...options,method});
  const result=await respond?.(path,options);
  if(result!==undefined)return result;
  if(method==='POST'){const product={...body,status:'active',version:1};rows.push(product);return {product};}
  if(method==='PATCH'){
   const {name,unitPriceCents,status,expectedVersion}=body;
   const product={...rows[0],name,unitPriceCents,status,version:expectedVersion+1};rows=[product];return {product};
  }
  const query=new URL(path,'https://local.test').searchParams;
  return {products:rows.filter(r=>query.get('status')===r.status),hasMore:false};
 }};
 const render=()=>{index=0;const tree=module.exports.default({client,readOnly});for(const effect of effects.splice(0))effect();return tree;};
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
 return {button,field,change,click,calls,writes:()=>calls.filter(c=>c.method!=='GET'),html:()=>renderToStaticMarkup(render()),
  deny(){readOnly=true;render();},unmount:()=>state.forEach(s=>s?.cleanup?.())};
}
async function createDraft(h){
 await h.click('Products and services');h.click('Add product or service');
 h.change('productSku','advice_4.5');h.change('productName',' Consultation ');h.change('productKind','service');
 h.change('productCurrency','cad');h.change('productPrice','4.35');
}

test('catalog fetches only on disclosure, viewers can search and page but have no write controls',async()=>{
 const h=harness({readOnly:true,respond:async path=>({products:[item],hasMore:!path.includes('offset=20')})});
 assert.equal(h.calls.length,0);assert.equal(h.button('Products and services').props['aria-expanded'],false);
 await h.click('Products and services');
 assert.equal(h.calls[0].path,'/crm/products?status=active&limit=20&offset=0');
 assert.match(h.html(),/Campaign kit/);assert.match(h.html(),/4\.35/);
 for(const label of ['Add product or service','Edit','Archive','Restore'])assert.equal(h.button(label),null);
 h.change('productSearch',' Kit & #2 ');await h.click('Search catalog');await h.click('Next page');
 const params=new URL(h.calls.at(-1).path,'https://local.test').searchParams;
 assert.equal(params.get('q'),'Kit & #2');assert.equal(params.get('offset'),'20');
 await h.click('Previous page');assert.match(h.calls.at(-1).path,/offset=0/);
 await h.click('Products and services');assert.equal(h.field('productSearch'),null);assert.equal(h.writes().length,0);
});

test('catalog creates a service with normalized SKU, currency, exact cents and generated ID',async()=>{
 const h=harness();await createDraft(h);await h.click('Create item');
 const [{path,body}]=h.writes();assert.equal(path,'/crm/products');assert.match(body.productId,/^[0-9a-f-]{36}$/);
 assert.deepEqual(body,{productId:body.productId,sku:'ADVICE_4.5',name:'Consultation',kind:'service',unitPriceCents:435,currency:'CAD'});
 assert.equal(h.field('productName'),null);assert.match(h.html(),/Consultation/);
});

test('invalid SKU, kind, money, currency and name are blocked, zero and max safe cents are accepted',async()=>{
 const h=harness();await createDraft(h);
 for(const [name,values] of Object.entries({
  productSku:['','.BAD','no slash','A'.repeat(65)],productName:[' ','N'.repeat(161)],productKind:['other'],
  productPrice:['','-1','1e2','0.001','1,000','90071992547409.92'],productCurrency:['ZZZ','US','123']
 })){
  const original=h.field(name).props.value;
  for(const value of values){h.change(name,value);await h.click('Create item');assert.equal(h.writes().length,0,name+' '+value);}
  h.change(name,original);
 }
 h.change('productPrice','90071992547409.91');await h.click('Create item');
 assert.equal(h.writes()[0].body.unitPriceCents,Number.MAX_SAFE_INTEGER);
 const zero=harness();await createDraft(zero);zero.change('productPrice','0');await zero.click('Create item');assert.equal(zero.writes()[0].body.unitPriceCents,0);
});

test('unknown creation and mismatched receipt freeze the exact draft and replay ID until a verified response',async()=>{
 let n=0;
 const h=harness({respond:async(path,{method,body})=>{
  if(method!=='POST')return;
  if(++n===1)throw failure(0);
  if(n===2)return {product:{...body,productId:randomUUID(),status:'active',version:1}};
 }});
 await createDraft(h);await h.click('Create item');
 assert.equal(h.field('productPrice').props.disabled,true);assert.equal(h.button('Cancel').props.disabled,true);
 assert.equal(h.button('Products and services').props.disabled,true);
 h.change('productPrice','15');await h.click('Create item');assert.equal(h.writes().length,1);
 await h.click('Retry create');assert.ok(h.button('Retry create'));await h.click('Retry create');
 assert.deepEqual(h.writes().map(c=>c.body),Array(3).fill(h.writes()[0].body));assert.equal(h.button('Retry create'),null);
});

test('partial edits keep immutable identity and status, archive and restore each require review',async()=>{
 const h=harness();await h.click('Products and services');h.click('Edit');
 for(const key of ['productSku','productCurrency','productKind'])assert.ok(!h.field(key)||h.field(key).props.disabled);
 await h.click('Save changes');assert.equal(h.writes().length,0);
 h.change('productName','Kit 2027');h.change('productPrice','0.07');await h.click('Save changes');
 assert.equal(h.writes()[0].path,'/crm/products/'+item.productId);
 assert.deepEqual(h.writes()[0].body,{expectedVersion:3,name:'Kit 2027',unitPriceCents:7,status:'active'});
 h.click('Archive');assert.equal(h.writes().length,1);await h.click('Confirm archive');
 assert.deepEqual(h.writes()[1].body,{expectedVersion:4,name:'Kit 2027',unitPriceCents:7,status:'archived'});
 await h.change('productStatus','archived');h.click('Restore');assert.equal(h.writes().length,2);await h.click('Confirm restore');
 assert.deepEqual(h.writes()[2].body,{expectedVersion:5,name:'Kit 2027',unitPriceCents:7,status:'active'});
 assert.ok(h.writes().every(c=>c.method==='PATCH'));
});

test('stale edits, lost updates and invalid receipts require a fresh read before any further change',async()=>{
 for(const mode of [409,503,'wrong']){
  let version=3;
  const h=harness({respond:async(path,{method,body})=>{
   if(method!=='PATCH')return {products:[{...item,version}],hasMore:false};
   if(version++===3){if(mode==='wrong')return {product:{...item,version:4,unitPriceCents:300}};throw failure(mode);}
   return {product:{...item,version,name:body.name}};
  }});
  await h.click('Products and services');h.click('Edit');h.change('productName','Updated');await h.click('Save changes');
  assert.match(h.html(),/Refresh catalog/);assert.doesNotMatch(h.html(),/Private server details/);
  if(h.button('Save changes'))await h.click('Save changes');assert.equal(h.writes().length,1);
  await h.click('Refresh catalog');h.click('Edit');h.change('productName','Reviewed');await h.click('Save changes');
  assert.equal(h.writes()[1].body.expectedVersion,4);
 }
});

test('duplicate SKU can be corrected and access denial hides write actions',async()=>{
 const h=harness({respond:async(path,{method})=>{if(method==='POST')throw failure(409);}});
 await createDraft(h);await h.click('Create item');
 assert.match(h.html(),/SKU/);assert.equal(h.field('productName').props.value,' Consultation ');
 const staleButton=h.button('Add product or service');
 h.deny();assert.equal(h.button('Create item'),null);assert.equal(h.button('Edit'),null);
 if(staleButton)staleButton.props.onClick();assert.equal(h.writes().length,1);
});

test('failed and malformed pages reveal no private details and can be retried',async()=>{
 let n=0;
 const h=harness({respond:async()=>{if(++n===1)throw failure(503);if(n===2)return {products:[{...item,version:0,name:'Private server details'}],hasMore:false};}});
 await h.click('Products and services');
 for(let i=0;i<2;i++){
  assert.match(h.html(),/role="alert"/);assert.doesNotMatch(h.html(),/Private server details/);
  await h.click('Refresh catalog');
 }
 assert.match(h.html(),/Campaign kit/);
});

test('synthetic clients never participate and duplicate submits cannot outlive an unmount',async()=>{
 const preview=harness({synthetic:true});assert.equal(preview.button('Products and services'),null);assert.equal(preview.calls.length,0);
 let finish;
 const h=harness({respond:async(path,{method,body})=>{if(method==='POST')return new Promise(resolve=>{finish=()=>resolve({product:{...body,version:1,status:'active'}});});}});
 await createDraft(h);const save=h.click('Create item');await h.click('Create item');assert.equal(h.writes().length,1);
 h.unmount();finish();await save;assert.equal(h.calls.length,2);
});

test('a refused create retry keeps its ID until a catalog refresh and never posts a new item',async()=>{
 let writes=0;
 const h=harness({respond:async(path,{method})=>{
  if(method==='POST')throw failure(++writes===1?503:409);
 }});
 await createDraft(h);await h.click('Create item');await h.click('Retry create');
 assert.ok(h.button('Refresh catalog'));assert.equal(h.button('Retry create'),null);
 assert.deepEqual(h.writes()[0].body,h.writes()[1].body);
 await h.click('Create item');assert.equal(h.writes().length,2);
 await h.click('Refresh catalog');assert.equal(h.field('productName'),null);
 assert.match(h.calls.at(-1).path,/q=ADVICE_4.5/);assert.equal(h.writes().length,2);
});

test('silent status changes cannot discard a draft and cancel keeps the catalog open',async()=>{
 const h=harness();await createDraft(h);
 await h.change('productStatus','archived');
 assert.equal(h.calls.length,1);assert.equal(h.field('productName').props.value,' Consultation ');
 h.click('Cancel');assert.equal(h.field('productName'),null);
 assert.equal(h.button('Products and services').props['aria-expanded'],true);
 assert.equal(h.writes().length,0);
});
test('unsupported minor units keep catalog rows visible without guessed prices or editing actions',async()=>{
 for(const currency of ['JPY','kwd','ZZZ']){
  const prior=harness({respond:async()=>({products:[{...item,currency:currency.toUpperCase()}],hasMore:false})});
  await prior.click('Products and services');
  assert.match(prior.html(),/Campaign kit/);
  assert.match(prior.html(),new RegExp(currency.toUpperCase()+' requires review'));
  assert.doesNotMatch(prior.html(),/4\.35/);
  assert.equal(prior.button('Edit'),null);assert.equal(prior.button('Archive'),null);
 }
});

test('catalog preserves exact JPY and KWD prices on creation, edit and archive',async()=>{
 for(const [currency,currencyScale,price,invalid] of [['JPY',0,'435','435.0'],['KWD',3,'0.435','0.4351']]){
  const h=harness();await createDraft(h);h.change('productCurrency',currency.toLowerCase());
  h.change('productPrice',invalid);await h.click('Create item');
  assert.equal(h.writes().length,0);
  h.change('productPrice',price);await h.click('Create item');
  assert.equal(h.writes()[0].body.unitPriceCents,435);
  assert.equal(h.writes()[0].body.currencyScale,currencyScale);
  assert.ok(h.html().includes(currency+' '+price));
  let product={...item,currency,currencyScale};
  const edit=harness({respond:async(path,{method,body})=>{
   if(method==='PATCH'){
    product={...product,...body,version:product.version+1};
    return {product};
   }
   return {products:product.status==='active'?[product]:[],hasMore:false};
  }});
  await edit.click('Products and services');edit.click('Edit');
  assert.equal(edit.field('productPrice').props.value,price);
  edit.change('productName','Revised item');await edit.click('Save changes');
  edit.click('Archive');await edit.click('Confirm archive');
  assert.deepEqual(edit.writes().map(write=>[write.body.unitPriceCents,write.body.currencyScale]),[[435,currencyScale],[435,currencyScale]]);
 }
});
test('a receipt missing its required catalog scale cannot confirm a create',async()=>{
 const h=harness({respond:async(path,{method,body})=>method==='POST'?{product:{...body,currencyScale:undefined,status:'active',version:1}}:undefined});
 await createDraft(h);h.change('productCurrency','KWD');h.change('productPrice','0.005');await h.click('Create item');
 assert.ok(h.button('Retry create'));assert.equal(h.writes()[0].body.unitPriceCents,5);
});

const staleSignIn=()=>Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:403,code:SIGN_IN_AGAIN});
test('a stale sign-in on the catalog, loading or saving, asks for a new sign-in and keeps the draft',async()=>{
 const load=harness({respond:async()=>{throw staleSignIn();}});await load.click('Products and services');
 assert.ok(load.html().includes(SIGN_IN_AGAIN_MESSAGE));assert.doesNotMatch(load.html(),/do not have access/);
 const save=harness({respond:async(path,{method})=>{if(method==='PATCH'||method==='POST')throw staleSignIn();}});
 await createDraft(save);await save.click('Create item');
 assert.ok(save.html().includes(SIGN_IN_AGAIN_MESSAGE),save.html());assert.equal(save.field('productPrice').props.value,'4.35');
});

test('a new product starts in the workspace default currency and never assumes one',async()=>{
 for(const [defaultCurrency,expected] of [['GBP','GBP'],[undefined,'']]){
  const h=harness({settings:{defaultCurrency}});
  await h.click('Products and services');h.click('Add product or service');
  assert.equal(h.field('productCurrency').props.value,expected);
 }
});

test('an unconfirmed catalog item met by an old sign-in says to check before trying again',async()=>{
 let posts=0;
 const h=harness({respond:async(path,{method})=>{if(method!=='POST')return;if(++posts===1)throw Object.assign(new Error('Offline'),{status:503});throw staleSignIn();}});
 await createDraft(h);await h.click('Create item');await h.click('Retry create');
 assert.match(h.html(),/Creation is still unconfirmed\./);assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE),h.html());
 assert.match(h.html(),/After signing in, check whether it was saved before trying again\./);
});
