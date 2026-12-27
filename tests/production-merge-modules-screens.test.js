// Membership, service, payments and marketing screens after a merge (migration 85).
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createMembershipApi} from '../src/production/MembershipApi.js';
import {createServiceApi} from '../src/production/ServiceApi.js';
import {createPaymentsApi} from '../src/production/PaymentsApi.js';
import {createMarketingApi,decisionsFor} from '../src/production/MarketingApi.js';

function component(name,react){
 const entry=fileURLToPath(new URL('../src/production/'+name+'.jsx',import.meta.url));
 const result=buildSync({entryPoints:[entry],write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']});
 const module={exports:{}};
 new Function('require','module','exports',result.outputFiles[0].text)(()=>({...react,useContext:context=>context._currentValue}),module,module.exports);
 return module.exports;
}
function find(node,predicate){
 if(!React.isValidElement(node))return;
 if(predicate(node))return node;
 for(const child of React.Children.toArray(node.props.children)){const result=find(child,predicate);if(result)return result;}
}
function harness(name,exportName,props){
 const state=[];
 let i=0;
 const Component=component(name,{...React,
  useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useEffect(){},useMemo(fn){return fn();}})[exportName];
 const render=()=>{i=0;return Component(props);};
 return {find:predicate=>find(render(),predicate),html:()=>renderToStaticMarkup(render()),submit:()=>find(render(),n=>n.type==='form').props.onSubmit({preventDefault(){}})};
}

const [survivor,earlier,planId,enrollmentId,queueId,caseId,intentId,contactId]=Array.from({length:8},()=>randomUUID());
const recorded={recordedName:'Old Name',personPartyId:survivor},bad={recordedName:'',personPartyId:'x'};
const BOTH=/Current Name[\s\S]*Recorded under Old Name/;
const at='2026-10-10T12:00:00.000Z';
const owner={membership:{role:'owner'},tenant:{status:'active'},read:true,write:true,admin:true,writable:true,role:'owner'};
const term={enrollmentId,planId,partyId:earlier,planName:'Annual',partyName:'Current Name',version:1,planVersion:1,partyVersion:1,
 renewalRequested:false,partyActive:true,startsOn:'2026-10-01',endsOn:'2026-12-31',cancelledOn:null,status:'active',access:true,graceDays:0,dueOn:null,...recorded};
const serviceCase={caseId,version:1,subject:'Card lost',updatedAt:at,queueId,queueVersion:1,queueName:'General',queueActive:true,
 partyId:earlier,partyName:'Current Name',partyActive:true,status:'open',ownerIdentityId:null,ownerActive:false,
 dueAt:null,escalated:false,overdue:false,...recorded};
const intent={intentId,partyId:earlier,partyName:'Current Name',partyActive:true,partyVersionCurrent:false,version:1,amountMinor:500,
 currency:'USD',currencyScale:2,status:'prepared',createdAt:at,updatedAt:at,...recorded};
const contact={contactId,partyId:earlier,partyName:'Current Name',email:'old@example.invalid',contactVersion:1,partyVersion:2,primary:true,
 active:false,version:1,consent:'granted',suppressed:false,eligible:false,...recorded};
const answer=value=>({request:async()=>value});

test('person pickers leave merged records out',async()=>{
 const paths=[],client={request:async path=>{paths.push(path);return {parties:[]};}};
 await createMembershipApi(client).search('a',0);
 await createServiceApi(client).search('a',0);
 await createPaymentsApi(client).search('a',0);
 assert.equal(paths.length,3);
 for(const path of paths)assert.match(path,/[?&]excludeMerged=true/);
});

test('rows from an earlier record pass the response checks, and a damaged one does not',async()=>{
 const enrollments=row=>createMembershipApi(answer({enrollments:[row],asOf:'2026-10-10',page:1,hasMore:false})).list('',1);
 assert.equal((await enrollments(term)).enrollments[0].recordedName,'Old Name');
 await assert.rejects(()=>enrollments({...term,...bad}));
 const intents=row=>createPaymentsApi(answer({provider:'test',page:1,hasMore:false,intents:[row]})).list('',1);
 assert.equal((await intents(intent)).intents[0].recordedName,'Old Name');
 await assert.rejects(()=>intents({...intent,...bad}));
 const contacts=row=>createMarketingApi(answer({contacts:[row],page:1,hasMore:false})).list('',1);
 assert.equal((await contacts(contact)).contacts[0].recordedName,'Old Name');
 await assert.rejects(()=>contacts({...contact,...bad}));
});

test('a survivor with an earlier withdrawal is read as not eligible, and a retained address can only lose permission',async()=>{
 const {recordedName,personPartyId,...own}={...contact,active:true,partyId:survivor};
 const contacts=row=>createMarketingApi(answer({contacts:[row],page:1,hasMore:false})).list('',1);
 await contacts({...own,earlierWithdrawal:true,eligible:false});
 await assert.rejects(()=>contacts({...own,earlierWithdrawal:true,eligible:true}));
 const access={admin:true,writable:true,role:'owner'};
 assert.deepEqual(decisionsFor(contact,access),['withdraw','suppress']);
 assert.deepEqual(decisionsFor({...contact,consent:'withdrawn',suppressed:true},access),[]);
 assert.deepEqual(decisionsFor({...contact,active:true,consent:'unknown'},access),['withdraw','suppress']);
});

test('dialogs show the record the row was made on',()=>{
 assert.match(harness('MembershipDialog','MembershipDialog',{client:{},access:owner,action:'cancel',row:term}).html(),BOTH);
 assert.match(harness('ServiceDialog','ServiceDialog',{client:{},access:owner,action:'close',row:serviceCase}).html(),BOTH);
 assert.match(harness('PaymentsDialog','PaymentsDialog',{client:{},access:owner,provider:'test',action:'cancel',row:intent}).html(),BOTH);
 assert.match(harness('MarketingWorkspace','DecisionDialog',{client:{},access:owner,action:'withdraw',contact}).html(),BOTH);
});

test('a refusal for a merged record shows the sentence and keeps what was typed',async()=>{
 const sentence='This record was merged into another one. Use the current record.';
 const client={request:async()=>{throw Object.assign(new Error(sentence),{status:409,code:'PARTY_MERGED'});}},refused=[];
 const onRefused=status=>refused.push(status);
 const typed=(name,value)=>n=>n.type==='input'||n.type==='select'?n.props.name===name&&{value}:false;
 const type=(dialog,name,value)=>dialog.find(n=>Boolean(typed(name,value)(n))).props.onChange({target:{value}});
 const check=async(dialog,...kept)=>{
  await dialog.submit();
  const html=dialog.html();
  assert.ok(html.includes(sentence),html);
  for(const pattern of kept)assert.match(html,pattern);
  assert.doesNotMatch(html,/Retry save|Retry this/);
 };
 const cancel=harness('MembershipDialog','MembershipDialog',{client,access:owner,action:'cancel',row:{...term,asOf:'2026-10-10'},onRefused});
 type(cancel,'reason','Asked to leave');
 await check(cancel,/value="Asked to leave"/);
 const close=harness('ServiceDialog','ServiceDialog',{client,access:owner,action:'close',row:serviceCase,onRefused});
 type(close,'reason','Answered by phone');
 await check(close,/value="Answered by phone"/);
 const prepare=harness('PaymentsDialog','PaymentsDialog',{client,access:owner,provider:'test',action:'prepare',onRefused});
 prepare.find(n=>typeof n.type==='function'&&Boolean(n.props.onChange&&n.props.client)).props.onChange(
  {partyId:earlier,partyType:'person',status:'active',version:1,displayName:'Chosen Person'});
 type(prepare,'currency','USD');type(prepare,'amount','5.00');
 await prepare.submit();
 await check(prepare,/Chosen Person/,/value="5\.00"/);
 const grant=harness('MarketingWorkspace','DecisionDialog',{client,access:owner,action:'grant',onRefused,
  contact:{...contact,active:true,consent:'unknown',recordedName:undefined}});
 type(grant,'reason','Signed form 12');
 await check(grant,/value="Signed form 12"/);
 assert.deepEqual(refused,[]);
});
