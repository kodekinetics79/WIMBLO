import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

const batchId='11111111-1111-4111-8111-111111111111';
const review={batchId,entityType:'organizations',reversedCount:2,reviewedToken:'actor-bound-review-token',expiresAt:'2099-01-01T00:00:00.000Z'};
const receipt={batchId,entityType:'organizations',reversedCount:2,reversedAt:'2026-12-17T12:00:00.000Z'};
const batch={batchId,entityType:'organizations',status:'previewed',sourceSha256:'a'.repeat(64),version:1,rowCount:2,validCount:2,invalidCount:0,insertedCount:2,updatedCount:0,unchangedCount:0,errors:[]};
const reason='Incorrect source file was imported.';
const error=status=>Object.assign(new Error('Private server response with sensitive details'),{status});

function harness({respond,permitted=true,synthetic=false}={}){
 let index=0,state=[];
 const mock={...React,useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return [state[i],value=>state[i]=typeof value==='function'?value(state[i]):value];},useRef(initial){const i=index++;return state[i]??=({current:initial});},useEffect(fn){index++;}};
 const module={exports:{}},source=readFileSync(new URL('../src/production/ConstituentImport.jsx',import.meta.url),'utf8'),code=transformSync(source,{loader:'jsx',format:'cjs'}).code;
 new Function('require','module','exports',code)(id=>id==='react'?mock:{__esModule:true,default:()=>null},module,module.exports);
 const calls=[],applied=[],closed=[];
 const props={permitted,client:{synthetic,request:async(path,options)=>{calls.push([path,options]);return respond?respond(path,options,calls):{review};}},onApplied:r=>applied.push(r),onClose(){closed.push(true);}};
 return {render(){index=0;return module.exports.default(props);},calls,applied,closed};
}
const find=(node,predicate)=>{if(!node||typeof node!=='object')return null;if(predicate(node))return node;for(const child of React.Children.toArray(node.props?.children)){const match=find(child,predicate);if(match)return match;}return null;};
const byName=(h,name)=>find(h.render(),n=>n.props?.name===name);
const button=(h,label)=>find(h.render(),n=>n.type==='button'&&React.Children.toArray(n.props.children).includes(label));
const form=(h,label)=>find(h.render(),n=>n.type==='form'&&n.props['aria-label']===label);
const markup=h=>renderToStaticMarkup(h.render());
const click=(h,label)=>button(h,label).props.onClick();
const input=(h,name,value)=>{const field=byName(h,name);assert.ok(field,'Expected '+name+' to be rendered');return field.props.onChange({target:{value}});};
const confirm=h=>byName(h,'confirmReversal').props.onChange({target:{checked:true}});
const inspect=async(h,id=batchId)=>{input(h,'reversalBatchId',id);await form(h,'Review previous import').props.onSubmit({preventDefault(){}});};
const apply=async(h)=>{input(h,'reversalReason',reason);confirm(h);await click(h,'Apply reviewed reversal');};

test('previous-batch reversal requires a valid batch ID, explicit review, reason and acknowledgement',async()=>{
 const h=harness({respond:async(path)=>path.endsWith('/review')?{review}:{reversal:receipt}});
 input(h,'reversalBatchId','not-an-id');assert.equal(button(h,'Review previous import').props.disabled,true);
 await form(h,'Review previous import').props.onSubmit({preventDefault(){}});assert.equal(h.calls.length,0);
 await inspect(h);
 assert.equal(h.calls.length,1);assert.equal(h.calls[0][0],'/crm/imports/'+batchId+'/reversal/review');
 assert.deepEqual(h.calls[0][1].body,{});assert.equal(h.calls[0][1].method,'POST');
 assert.match(markup(h),/Organizations/);assert.match(markup(h),/2 records/);
 assert.match(markup(h),/not deleted/i);assert.doesNotMatch(markup(h),/actor-bound-review-token/);
 assert.equal(button(h,'Apply reviewed reversal').props.disabled,true);
 input(h,'reversalReason','short');confirm(h);
 assert.equal(button(h,'Apply reviewed reversal').props.disabled,true);
 input(h,'reversalReason','x'.repeat(301));assert.equal(button(h,'Apply reviewed reversal').props.disabled,true);
 input(h,'reversalReason',reason);
 assert.equal(button(h,'Apply reviewed reversal').props.disabled,false);
 await click(h,'Apply reviewed reversal');
 assert.equal(h.calls[1][0],'/crm/imports/'+batchId+'/reversal/apply');
 assert.equal(h.calls[1][1].method,'POST');
 assert.match(h.calls[1][1].headers['Idempotency-Key'],/^[a-f0-9-]{36}$/);
 assert.deepEqual(h.calls[1][1].body,{reviewedToken:review.reviewedToken,reason});
 assert.match(markup(h),/Reversal confirmed/);assert.match(markup(h),/2 records/);assert.equal(h.applied.length,1);
});

test('lost reversal response freezes all other actions and retries exact reviewed request',async()=>{
 let attempts=0;
 const h=harness({respond:async(path)=>{if(path.endsWith('/review'))return {review};if(++attempts===1)throw error(0);return {reversal:receipt};}});
 await inspect(h);await apply(h);
 assert.match(markup(h),/Could not confirm the reversal outcome/);
 for(const name of ['reversalBatchId','reversalReason','confirmReversal','entityType','sourceSystem','csvFile'])assert.equal(byName(h,name).props.disabled,true,name);
 assert.equal(button(h,'Review previous import').props.disabled,true);
 assert.equal(button(h,'Close import').props.disabled,true);
 const initial=h.calls[1][1];
 input(h,'reversalBatchId','22222222-2222-4222-8222-222222222222');input(h,'reversalReason','A different reason.');
 await click(h,'Retry reversal');
 assert.equal(h.calls.length,3);assert.equal(h.calls[2][0],h.calls[1][0]);
 assert.deepEqual(h.calls[2][1].body,initial.body);
 assert.equal(h.calls[2][1].headers['Idempotency-Key'],initial.headers['Idempotency-Key']);
 assert.match(markup(h),/Reversal confirmed/);assert.equal(h.applied.length,1);
});

test('unknown outcome can be checked against existing receipt without another apply',async()=>{
 let reviews=0;
 const h=harness({respond:async(path)=>{if(path.endsWith('/apply'))throw error(500);return {review:++reviews===1?review:{...review,reviewedToken:undefined,expiresAt:undefined,reversal:receipt}};}});
 await inspect(h);await apply(h);await click(h,'Check reversal status');
 assert.equal(h.calls.filter(([path])=>path.endsWith('/apply')).length,1);
 assert.match(markup(h),/Reversal confirmed/);assert.equal(h.applied.length,1);
 assert.equal(button(h,'Close import').props.disabled,false);
});

test('checking uncertain status without a receipt does not replace the exact request or unlock other work',async()=>{
 let reviews=0,applies=0;
 const h=harness({respond:async(path)=>path.endsWith('/review')?{review:++reviews===1?review:{...review,reviewedToken:'new-opaque-token'}}:++applies===1?Promise.reject(error(0)):{reversal:receipt}});
 await inspect(h);await apply(h);await click(h,'Check reversal status');
 assert.match(markup(h),/No confirmed reversal receipt/);
 assert.equal(byName(h,'sourceSystem').props.disabled,true);
 await click(h,'Retry reversal');
 assert.deepEqual(h.calls[1][1].body,h.calls[3][1].body);
 assert.equal(h.calls[1][1].headers['Idempotency-Key'],h.calls[3][1].headers['Idempotency-Key']);
});

test('stale or expired review and malformed response cannot enable a new apply',async()=>{
 const h=harness({respond:async(path)=>{if(path.endsWith('/review'))return {review};throw error(409);}});
 await inspect(h);await apply(h);
 assert.match(markup(h),/Review the batch again/);
 assert.equal(button(h,'Apply reviewed reversal'),null);
 assert.doesNotMatch(markup(h),/Private server response/);
 for(const bad of [{...review,expiresAt:'2000-01-01T00:00:00Z'},{...review,reversedCount:-1},{...review,batchId:'22222222-2222-4222-8222-222222222222'},{...review,entityType:'other'},{...review,reviewedToken:null}]){
  const malformed=harness({respond:async()=>({review:bad})});await inspect(malformed);
  assert.equal(button(malformed,'Apply reviewed reversal'),null);
  assert.match(markup(malformed),/Could not confirm the reversal review/);
 }
});

test('prior receipt is displayed on review without exposing a review or apply control',async()=>{
 const h=harness({respond:async()=>({review:{batchId,entityType:review.entityType,reversedCount:2,reversal:receipt}})});
 await inspect(h);assert.match(markup(h),/Reversal confirmed/);assert.match(markup(h),/2 records/);
 assert.equal(button(h,'Apply reviewed reversal'),null);assert.equal(h.calls.length,1);
});

test('committed import shows its batch ID and quick reversal review; already-reversed replay is historical',async()=>{
 async function importFile(h){
  input(h,'entityType','organizations');input(h,'sourceSystem','legacy');
  const bytes=new TextEncoder().encode('example csv');
  await byName(h,'csvFile').props.onChange({target:{files:[{name:'file.csv',size:bytes.byteLength,arrayBuffer:async()=>bytes.buffer}],value:'file.csv'}});
  await form(h,'Prepare constituent import').props.onSubmit({preventDefault(){}});
  byName(h,'confirmImport').props.onChange({target:{checked:true}});await click(h,'Apply reviewed import');
 }
 const h=harness({respond:async(path)=>path.endsWith('/preview')?{batch}:path.endsWith('/commit')?{batch:{...batch,status:'committed',version:2}}:{review}});
 await importFile(h);assert.match(markup(h),new RegExp(batchId));
 await click(h,'Review this batch for reversal');
 assert.equal(h.calls[2][0],'/crm/imports/'+batchId+'/reversal/review');assert.match(markup(h),/2 records/);
 const replay=harness({respond:async(path)=>path.endsWith('/preview')?{batch}:{batch:{...batch,status:'committed',version:2,reversal:receipt}}});
 await importFile(replay);assert.match(markup(replay),/Historical import/);assert.match(markup(replay),/Reversal confirmed/);
 assert.doesNotMatch(markup(replay),/Import complete/);assert.equal(button(replay,'Review this batch for reversal'),null);
});

test('reversal controls never render or make requests for denied or synthetic clients',()=>{
 for(const props of [{permitted:false},{synthetic:true}]){
  const h=harness(props);assert.match(markup(h),/Import unavailable/);assert.equal(byName(h,'reversalBatchId'),null);assert.equal(h.calls.length,0);
 }
});

test('changing the batch invalidates a previously captured reversal action',async()=>{
 const h=harness({respond:async(path)=>path.endsWith('/review')?{review}:{reversal:receipt}});
 await inspect(h);input(h,'reversalReason',reason);confirm(h);
 const oldApply=button(h,'Apply reviewed reversal').props.onClick;
 input(h,'reversalBatchId','22222222-2222-4222-8222-222222222222');
 assert.equal(button(h,'Apply reviewed reversal'),null);
 await oldApply();assert.equal(h.calls.length,1,'stale event must not send a reversal for the former batch');
});

test('wrong apply receipt leaves outcome uncertain and same exact request retryable',async()=>{
 let applies=0;
 const h=harness({respond:async(path)=>path.endsWith('/review')?{review}:{reversal:++applies===1?{...receipt,reversedCount:1}:receipt}});
 await inspect(h);await apply(h);
 assert.match(markup(h),/Could not confirm the reversal outcome/);
 assert.doesNotMatch(markup(h),/Reversal confirmed/);
 await click(h,'Retry reversal');assert.match(markup(h),/Reversal confirmed/);
 assert.deepEqual(h.calls[1][1].body,h.calls[2][1].body);
 assert.equal(h.calls[1][1].headers['Idempotency-Key'],h.calls[2][1].headers['Idempotency-Key']);
});

test('reversal errors are announced where batch review happens rather than above the import form',async()=>{
 const h=harness({respond:async()=>{throw error(409);}});
 await inspect(h);
 const region=find(h.render(),n=>n.type==='section'&&n.props['aria-labelledby']==='constituent-reversal-heading');
 const alert=find(region,n=>n.props?.role==='alert');
 assert.ok(alert,'the reversal panel needs its own visible alert');
 assert.match(renderToStaticMarkup(alert),/This batch cannot be reversed now/);
 assert.doesNotMatch(renderToStaticMarkup(alert),/Private server response/);
});
