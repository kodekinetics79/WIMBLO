import {wordingModules} from './wording-test-support.js';
import {SIGN_IN_AGAIN,SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import * as peopleCsv from '../shared/peopleCsvMapping.js';
import * as workspaceTime from '../src/production/workspaceTime.js';
import {renderToStaticMarkup} from 'react-dom/server';
import {loadFocusModule} from './load-focus-module.js';

const batchId='11111111-1111-4111-8111-111111111111';
const review={batchId,entityType:'organizations',reversedCount:2,reviewedToken:'actor-bound-review-token',expiresAt:'2099-01-01T00:00:00.000Z'};
const receipt={batchId,entityType:'organizations',reversedCount:2,reversedAt:'2026-12-17T12:00:00.000Z'};
const batch={batchId,entityType:'organizations',status:'previewed',sourceSha256:'a'.repeat(64),version:1,rowCount:2,validCount:2,invalidCount:0,insertedCount:2,updatedCount:0,unchangedCount:0,errors:[]};
const reason='Incorrect source file was imported.';
const error=status=>Object.assign(new Error('Private server response with sensitive details'),{status});

function harness({respond,permitted=true,synthetic=false}={}){
 let index=0,state=[],cleanups=[];
 const mock={...React,useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return [state[i],value=>state[i]=typeof value==='function'?value(state[i]):value];},useRef(initial){const i=index++;return state[i]??=({current:initial});},useEffect(fn){const i=index++;if(!(i in cleanups))cleanups[i]=fn();}};
 const module={exports:{}},source=readFileSync(new URL('../src/production/ConstituentImport.jsx',import.meta.url),'utf8'),code=transformSync(source,{loader:'jsx',format:'cjs'}).code;
 new Function('require','module','exports',code)(id=>id==='./loadFocus.js'?loadFocusModule(mock):id==='react'?mock:id==='../../shared/peopleCsvMapping.js'?peopleCsv:id==='./workspaceTime.js'?workspaceTime:wordingModules[id]??{__esModule:true,default:()=>null},module,module.exports);
 const calls=[],applied=[],closed=[];
 const props={permitted,client:{synthetic,request:async(path,options)=>{calls.push([path,options]);return respond?respond(path,options,calls):{review};}},onApplied:r=>applied.push(r),onClose(){closed.push(true);}};
 return {unmount(){for(const cleanup of cleanups)cleanup?.();},render(){index=0;return module.exports.default(props);},calls,applied,closed};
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
 assert.equal(button(h,'Browse imports').props.disabled,true);await click(h,'Browse imports');assert.equal(h.calls.length,2);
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
  const h=harness(props);assert.match(markup(h),/Import unavailable/);assert.equal(byName(h,'reversalBatchId'),null);assert.equal(button(h,'Browse imports'),null);assert.equal(h.calls.length,0);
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

const historyPath='/crm/imports/history';
const recent={batchId,entityType:'organizations',createdAt:'2026-12-12T09:10:00.000Z',committedAt:'2026-12-12T09:45:00.000Z',insertedCount:2,updatedCount:0,unchangedCount:0,reversedAt:null};
const older={...recent,batchId:'22222222-2222-4222-8222-222222222222',createdAt:'2026-12-11T08:00:00.000Z',entityType:'people',updatedCount:3,unchangedCount:4};
const page={batches:[recent],nextBefore:batchId};

test('history loads only on request, pages by batch ID, and opens a fresh review without applying',async()=>{
 const h=harness({respond:async path=>path===historyPath?page:path.includes('?')?{batches:[older],nextBefore:null}:{review}});
 input(h,'sourceSystem','unsaved source');assert.equal(h.calls.length,0);
 await click(h,'Browse imports');
 assert.equal(h.calls[0][0],historyPath);assert.equal(h.calls[0][1].method,'GET');assert.equal(h.calls[0][1].body,undefined);
 const region=find(h.render(),n=>n.props?.['aria-label']==='Import history');
 const html=renderToStaticMarkup(region);
 for(const fact of [batchId,'Organizations',recent.createdAt,recent.committedAt,'2 new','Review batch'])assert.ok(html.includes(fact),fact);
 assert.equal(button(h,'Newer imports').props.disabled,true);
 await click(h,'Older imports');
 assert.equal(h.calls[1][0],historyPath+'?before='+batchId);assert.equal(button(h,'Older imports').props.disabled,true);
 assert.match(markup(h),/3 updated/);assert.match(markup(h),/4 unchanged/);assert.doesNotMatch(markup(h),new RegExp(batchId));
 await click(h,'Newer imports');assert.equal(h.calls[2][0],historyPath);
 await click(h,'Review batch');assert.equal(h.calls[3][0],'/crm/imports/'+batchId+'/reversal/review');
 assert.equal(byName(h,'reversalBatchId').props.value,batchId);assert.equal(byName(h,'sourceSystem').props.value,'unsaved source');
 assert.equal(button(h,'Apply reviewed reversal').props.disabled,true);assert.equal(h.calls.length,4);
 assert.doesNotMatch(markup(h),/actor-bound-review-token|Close history/);
});

test('history shows saved reversal time and requests a receipt through review',async()=>{
 const h=harness({respond:async path=>path===historyPath?{batches:[{...recent,reversedAt:receipt.reversedAt}],nextBefore:null}:{review:{...review,reversal:receipt}}});
 await click(h,'Browse imports');assert.match(markup(h),/Reversed/);assert.ok(markup(h).includes(receipt.reversedAt));
 await click(h,'View receipt');assert.equal(h.calls[1][0],'/crm/imports/'+batchId+'/reversal/review');
 assert.match(markup(h),/Reversal confirmed/);assert.equal(button(h,'Apply reviewed reversal'),null);
});

test('empty history, close and manual lookup remain available after a safe retry',async()=>{
 const h=harness({respond:async (path,options,calls)=>{if(calls.length===1)throw error(403);return path===historyPath?{batches:[],nextBefore:null}:{review};}});
 await click(h,'Browse imports');assert.match(markup(h),/role="alert"/);assert.doesNotMatch(markup(h),/Private server response/);
 await click(h,'Retry history');assert.match(markup(h),/No committed imports/);
 await click(h,'Close history');assert.doesNotMatch(markup(h),/No committed imports/);
 await inspect(h);assert.equal(h.calls.length,3);assert.match(markup(h),/eligible for retirement/);
});

test('malformed history cannot supply a batch, cursor or sensitive fields',async()=>{
 const badRows=[{batchId:'bad'},{entityType:'sensitive'},{insertedCount:-1},{updatedCount:10000},{unchangedCount:0.5},
  {reversedAt:'bad'},{committedAt:null},{createdAt:'2026-02-30T01:00:00Z'},{sourceSystem:'sensitive'}];
 for(const response of [null,{...page,nextBefore:'sensitive'}, {...page,nextBefore:older.batchId}, {...page,batches:[recent,recent]},
  {...page,batches:[older,recent]}, {...page,batches:Array(11).fill(recent)}, ...badRows.map(fields=>({...page,batches:[{...recent,...fields}]}))]){
  const h=harness({respond:async()=>response});await click(h,'Browse imports');
  assert.match(markup(h),/role="alert"/);assert.doesNotMatch(markup(h),/sensitive|Review batch|View receipt|Older imports/);
 }
});

test('pending history locks writes, aborts on cancel or unmount, and ignores late responses',async()=>{
 for(const unmount of [false,true]){
  const request=Promise.withResolvers();
  const h=harness({respond:()=>request.promise});
  const loading=click(h,'Browse imports');
  assert.equal(byName(h,'reversalBatchId').props.disabled,true);assert.equal(byName(h,'sourceSystem').props.disabled,true);
  if(unmount)h.unmount();else await click(h,'Cancel loading');
  assert.equal(h.calls[0][1].signal.aborted,true);request.resolve(page);await loading;
  assert.equal(button(h,'Review batch'),null);
  if(!unmount)assert.equal(byName(h,'sourceSystem').props.disabled,false);
 }
});

test('an unconfirmed import keeps history locked even when a previous browse action is invoked',async()=>{
 const h=harness({respond:async path=>{if(path.endsWith('/preview'))return {batch};throw error(0);}});
 const browse=button(h,'Browse imports').props.onClick;
 input(h,'entityType','organizations');input(h,'sourceSystem','legacy');
 const bytes=new TextEncoder().encode('example csv');
 await byName(h,'csvFile').props.onChange({target:{files:[{name:'file.csv',size:bytes.byteLength,arrayBuffer:async()=>bytes.buffer}]}});
 await form(h,'Prepare constituent import').props.onSubmit({preventDefault(){}});
 byName(h,'confirmImport').props.onChange({target:{checked:true}});await click(h,'Apply reviewed import');
 assert.equal(button(h,'Browse imports').props.disabled,true);await browse();assert.equal(h.calls.length,2);
 assert.equal(button(h,'Retry apply').props.disabled,false);
});

test('a receipt lookup or mismatched history summary cannot become an actionable review',async()=>{
 for(const row of [{...recent,reversedAt:receipt.reversedAt},{...recent,insertedCount:7},{...recent,entityType:'contacts'}]){
  const h=harness({respond:async path=>path===historyPath?{batches:[row],nextBefore:null}:{review}});
  await click(h,'Browse imports');await click(h,row.reversedAt?'View receipt':'Review batch');
  assert.equal(button(h,'Apply reviewed reversal'),null);
  assert.match(markup(h),/Could not confirm the reversal review/);
 }
});

test('rejected exact retry after loss permits a new review only after a confirmed status check',async()=>{
 let attempts=0;
 const h=harness({respond:async path=>{
  if(path.endsWith('/apply'))throw error(++attempts===1?0:409);
  return {review:attempts?{...review,reviewedToken:'renewed'}:review};
 }});
 await inspect(h);await apply(h);await click(h,'Retry reversal');
 assert.equal(byName(h,'sourceSystem').props.disabled,true);
 await click(h,'Check reversal status');
 assert.equal(button(h,'Retry reversal'),null);
 assert.equal(button(h,'Apply reviewed reversal').props.disabled,true);
 assert.equal(byName(h,'reversalReason').props.value,'');
 assert.equal(byName(h,'confirmReversal').props.checked,false);
 assert.equal(h.calls.filter(([path])=>path.endsWith('/apply')).length,2);
});

test('import history searches the current page locally by date, record type or partial batch ID',async()=>{
 const h=harness({respond:async()=>({batches:[recent,older],nextBefore:null})});
 await click(h,'Browse imports');
 for(const query of ['2026-12-11','PEOPLE','22222222']){
  input(h,'importHistorySearch',query);
  assert.match(markup(h),/3 updated/);
  assert.doesNotMatch(markup(h),new RegExp(batchId));
 }
 input(h,'importHistorySearch','no match');
 assert.match(markup(h),/No matches on this page/);
 input(h,'importHistorySearch','');
 assert.match(markup(h),new RegExp(batchId));
 assert.equal(h.calls.length,1);
});

const staleSignIn=()=>Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:403,code:SIGN_IN_AGAIN});
test('a stale sign-in on import history and reversal is not reported as a role problem',async()=>{
 const h=harness({respond:async()=>{throw staleSignIn();}});
 await click(h,'Browse imports');assert.ok(markup(h).includes(SIGN_IN_AGAIN_MESSAGE));assert.doesNotMatch(markup(h),/your role/);
 await click(h,'Close history');await inspect(h);
 assert.ok(markup(h).includes(SIGN_IN_AGAIN_MESSAGE));assert.doesNotMatch(markup(h),/your role/);
});

test('an unconfirmed reversal that then meets an old sign-in says to check for it before trying again',async()=>{
 let applies=0,reviews=0;
 const h=harness({respond:async path=>{if(path.endsWith('/review')){if(++reviews>1)throw staleSignIn();return {review};}if(++applies===1)throw error(0);throw staleSignIn();}});
 await inspect(h);await apply(h);
 for(const action of ['Retry reversal','Check reversal status']){
  await click(h,action);
  const text=markup(h);
  assert.match(text,/Could not confirm (the )?reversal (outcome|status)\./,action);assert.ok(text.includes(SIGN_IN_AGAIN_MESSAGE),action);
  assert.match(text,/After signing in, check the import history to see whether it was saved before trying again\./,action);
 }
});
