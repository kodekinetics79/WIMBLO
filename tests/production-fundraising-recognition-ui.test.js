import {SIGN_IN_AGAIN,SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';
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
 return module.exports;
}
const giftId=randomUUID(),partyId=randomUUID(),recognitionId=randomUUID(),displayName='Rowan Lee';
const gift={giftId,partyId:randomUUID(),version:2,giftType:'cash',status:'posted'};
const blank={giftId,giftVersion:2,revision:0,entries:[]};
const row={recognitionId,partyId,displayName,kind:'soft_credit',status:'active',createdAt:'2026-01-02T00:00:00.000Z',withdrawnAt:null,reason:null};
const ledger={...blank,revision:1,entries:[row]};
const withdrawn={...row,status:'withdrawn',reason:'Duplicate record',withdrawnAt:'2026-01-03T03:00:00.000Z'};
const pageRow={...withdrawn,giftId,giftDate:'2026-01-01',externalRef:'Gift-1'};
const reply=(body,replayed=false)=>({recognitionId,requestId:body.requestId,revision:body.expectedRevision+1,replayed});
const fail=status=>{throw Object.assign(new Error('sensitive server error'),{status});};
function find(node,fn){
 if(!React.isValidElement(node))return;
 if(fn(node))return node;
 for(const child of React.Children.toArray(node.props.children)){const hit=find(child,fn);if(hit)return hit;}
}
function setup(respond,{directory=false,extra={},renderGift}={}){
 let i=0;
 const state=[],calls=[];
 const components=component('FundraisingRecognition',{...React,
  useContext:context=>context._currentValue,
  useState(v){const k=i++;if(!(k in state))state[k]=v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useEffect(){},useMemo(fn){return fn();}});
 const Screen=directory?components.RecognitionDirectory:components.GiftRecognition;
 const client={request:async(path,options)=>{calls.push({path,...options});return respond(calls.length,options.body);}};
 const render=()=>{i=0;return Screen({client,renderGift,access:{canWrite:true},gift:{...gift,...extra},onReload(){}});};
 const click=label=>{
  const el=find(render(),node=>node.type==='button'&&node.props.children===label);
  assert.ok(el,label);assert.ok(!el.props.disabled,label);return el.props.onClick();
 };
 const select=(person={partyId,displayName})=>find(render(),node=>node.props.inputId).props.onChange(person);
 const change=(type,value)=>find(render(),node=>node.type===type).props.onChange({target:{value}});
 const submit=()=>find(render(),node=>node.type==='form').props.onSubmit({preventDefault(){}});
 return {calls,click,select,change,submit,picker:()=>find(render(),node=>node.props.inputId),open:()=>click('Manage recognition'),html:()=>renderToStaticMarkup(render())};
}
test('only live staff or administrators can open the recognition tab',()=>{
 const Workspace=component('FundraisingWorkspace').default;
 const seed={settings:{configured:true,baseCurrency:'USD'},reference:{campaigns:[],designations:[]}};
 for(const [role,synthetic,state,allowed] of [['staff',false,'enabled',true],['owner',false,'enabled',true],['admin',false,'enabled',true],
  ['viewer',false,'enabled',false],['owner',true,'enabled',false],['admin',false,'suspended',false]]){
  const modules=['core','fundraising'].map(code=>({code,state,capabilities:{read:true,write:true}}));
  const html=renderToStaticMarkup(React.createElement(Workspace,{client:{},modules,role,synthetic,seed,initialTab:'recognition'}));
  assert.equal(html.includes('>Recognition</button>'),allowed);
  assert.equal(html.includes('Find recognition for'),allowed);
 }
});
test('gift panel is hidden on synthetic and read-only clients and opens without eager requests',async()=>{
 const {GiftRecognition}=component('FundraisingRecognition');
 for(const [canWrite,synthetic] of [[false,false],[true,true]])assert.equal(renderToStaticMarkup(React.createElement(GiftRecognition,{gift,client:{synthetic},access:{canWrite}})),'');
 const h=setup(()=>blank);assert.equal(h.calls.length,0);await h.open();
 assert.equal(h.calls[0].path,'/fundraising/gifts/'+giftId+'/recognition');assert.match(h.html(),/No recognition/);
});
test('grant uses only the selected party, kind and versions, then refreshes from the ledger',async()=>{
 for(const kind of ['soft_credit','in_honor','in_memory']){
  const h=setup((n,body)=>n===1?blank:n===2?reply(body):{...ledger,entries:[{...row,kind}]});
  await h.open();h.select();h.change('select',kind);await h.submit();
  assert.equal(h.calls.length,3);const {method,body}=h.calls[1];assert.equal(method,'POST');
  assert.deepEqual(body,{requestId:body.requestId,action:'grant',expectedGiftVersion:2,expectedRevision:0,kind,partyId});
  assert.match(body.requestId,/^[0-9a-f-]{36}$/);assert.match(h.html(),/Rowan Lee/);assert.match(h.html(),/Active/);
 }
});
test('soft credit to the gift donor and duplicate active recognition are blocked before posting',async()=>{
 const h=setup(()=>ledger);await h.open();h.select({partyId:gift.partyId,displayName:'Gift donor'});await h.submit();assert.match(h.html(),/donor/);
 h.select();await h.submit();assert.match(h.html(),/already/);assert.equal(h.calls.length,1);
});
test('ineligible history allows a reasoned withdrawal even after a refund or fee correction',async()=>{
 for(const extra of [{status:'refunded'},{giftType:'fee_payment'}]){
  const h=setup((n,body)=>n===1?{...ledger,entries:[{...row,status:'ineligible'}]}:n===2?reply(body):{...blank,revision:2,entries:[withdrawn]},{extra});
  await h.open();assert.doesNotMatch(h.html(),/Add recognition/);assert.match(h.html(),/Ineligible/);
  h.click('Withdraw');h.change('textarea','   ');await h.submit();assert.equal(h.calls.length,1);
  h.change('textarea',' Duplicate record ');await h.submit();
  assert.deepEqual(h.calls[1].body,{requestId:h.calls[1].body.requestId,expectedRevision:1,expectedGiftVersion:2,action:'withdraw',recognitionId,reason:'Duplicate record'});
  assert.match(h.html(),/Withdrawn/);assert.match(h.html(),/Duplicate record/);assert.doesNotMatch(h.html(),/>Withdraw</);
 }
});
test('lost response and malformed success both require an exact retry and verified refresh',async()=>{
 for(const first of [()=>fail(0),body=>({...reply(body),requestId:randomUUID()})]){
  const h=setup((n,body)=>n===1?blank:n===2?first(body):n===3?reply(body,true):ledger);
  await h.open();h.select();await h.submit();assert.match(h.html(),/Retry recognition/);assert.doesNotMatch(h.html(),/sensitive server/);
  await h.click('Retry recognition');assert.deepEqual(h.calls[1].body,h.calls[2].body);assert.equal(h.calls.length,4);assert.match(h.html(),/Active/);
 }
});
test('stale gift versions, invalid identities and impossible revisions block grants',async()=>{
 for(const patch of [{giftVersion:3},{giftId:randomUUID()},{revision:4},{entries:[{...row,status:'invalid'}]},{entries:[{...row,reason:'leak'}]}]){
  const h=setup(()=>({...ledger,...patch}));await h.open();assert.match(h.html(),/role="alert"/);assert.doesNotMatch(h.html(),/Add recognition|Rowan Lee/);
 }
 const conflict=setup(n=>n===1?blank:fail(409));await conflict.open();conflict.select();await conflict.submit();
 assert.match(conflict.html(),/Reload/);assert.doesNotMatch(conflict.html(),/Retry recognition|sensitive server/);
});
test('person directory is private, paged and read-only, and clears old rows on failure',async()=>{
 const entries=Array.from({length:10},()=>({...pageRow,recognitionId:randomUUID(),giftId:randomUUID()}));
 const h=setup(n=>n===1?{entries,partyId,hasMore:true}:fail(403),{directory:true});
 h.select();await h.click('Show recognition');assert.match(h.html(),/Duplicate record/);assert.match(h.html(),/Gift-1/);assert.doesNotMatch(h.html(),/>Withdraw</);
 await h.click('Next page');assert.equal(h.calls[1].path,'/fundraising/recognition?partyId='+partyId+'&limit=10&offset=10');
 assert.ok(h.calls.every(call=>!call.method));assert.doesNotMatch(h.html(),/Duplicate record|Gift-1|sensitive server/);
});
test('directory rejects unrelated parties and ignores delayed responses after selection changes',async()=>{
 let resolve;const delayed=new Promise(done=>{resolve=done;});
 const h=setup(n=>n===1?delayed:{partyId,entries:[{...pageRow,partyId:randomUUID()}],hasMore:false},{directory:true});
 h.select();const pending=h.click('Show recognition');h.select(null);resolve({partyId,entries:[pageRow],hasMore:false});await pending;
 assert.ok(h.calls[0].signal.aborted);assert.doesNotMatch(h.html(),/Gift-1/);
 h.select();await h.click('Show recognition');assert.match(h.html(),/role="alert"/);assert.doesNotMatch(h.html(),/Gift-1/);
});

test('50 grants reserve a withdrawal for each remaining active recognition',async()=>{
 const entries=Array.from({length:49},()=>({...withdrawn,recognitionId:randomUUID()}));
 const h=setup(()=>({...blank,revision:99,entries:[row,...entries]}));await h.open();
 assert.match(h.html(),/recognition limit/);assert.doesNotMatch(h.html(),/Add recognition/);h.click('Withdraw');
 for(const value of ['why\nhere','why\u2028here','why\u2029here','x'.repeat(501)]){
  h.change('textarea',value);await h.submit();assert.equal(h.calls.length,1);
 }
});
test('accepted write with failed refresh offers a read-only reload without a second post',async()=>{
 const h=setup((n,body)=>n===1?blank:n===2?reply(body):n===3?fail(500):ledger);
 await h.open();h.select();await h.submit();assert.match(h.html(),/change was accepted/);assert.doesNotMatch(h.html(),/Retry recognition|Add recognition/);
 await h.click('Reload recognition');assert.match(h.html(),/Active/);assert.equal(h.calls.filter(call=>call.method==='POST').length,1);
});
test('same-name recipients remain distinguishable from search through withdrawal and only the chosen entry changes',async()=>{
 const otherId=randomUUID(),otherRecognition=randomUUID();
 const other={...row,partyId:otherId,recognitionId:otherRecognition};
 const people=[partyId,otherId].map(id=>({partyId:id,partyType:'person',displayName,status:'active'}));
 const directory=setup(()=>({parties:people}),{directory:true});
 const names=async h=>(await h.picker().props.client.request('/crm/parties?search=Rowan',{})).parties;
 const options=await names(directory);
 assert.ok(options[0].displayName.includes(partyId));assert.ok(options[1].displayName.includes(otherId));
 const h=setup((n,body)=>{
  if(n===1)return ledger;
  if(n===2)return {parties:people};
  if(n===3||n===5)return {...reply(body),recognitionId:otherRecognition};
  if(n===4)return {...ledger,revision:2,entries:[other,row]};
  return {...ledger,revision:3,entries:[{...withdrawn,partyId:otherId,recognitionId:otherRecognition},row]};
 });
 await h.open();const matches=await names(h);
 assert.ok(matches[0].displayName.includes(partyId));assert.ok(matches[1].displayName.includes(otherId));
 h.select(matches[1]);await h.submit();
 assert.equal(h.calls[2].body.partyId,otherId);
 const items=h.html().match(/<li>.*?<\/li>/g);
 assert.equal(items.length,2);assert.ok(items[0].includes(otherId));assert.ok(items[1].includes(partyId));
 h.click('Withdraw');const form=h.html().match(/<form.*?<\/form>/)[0];
 assert.ok(form.includes(displayName)&&form.includes(otherId)&&form.includes('Soft credit')&&!form.includes(partyId));
 h.change('textarea','Duplicate record');await h.submit();assert.equal(h.calls[4].body.recognitionId,otherRecognition);
 const updated=h.html().match(/<li>.*?<\/li>/g);
 assert.ok(updated[0].includes(otherId)&&updated[0].includes('Withdrawn'));assert.ok(updated[1].includes(partyId)&&updated[1].includes('Active'));
});
test('a replayed grant that was already withdrawn shows current status instead of a success claim',async()=>{
 const h=setup((n,body)=>n===1?blank:n===2?reply(body,true):{...ledger,revision:2,entries:[withdrawn]});
 await h.open();h.select();await h.submit();
 assert.match(h.html(),/now withdrawn/);assert.doesNotMatch(h.html(),/Recognition added/);
});
test('opening a gift from recognition and returning refreshes that recipient without losing selection',async()=>{
 const renderGift=(id,back)=>React.createElement('button',{onClick:back},'Back to recognition '+id);
 const h=setup(n=>({partyId,entries:[n===1?{...row,giftId,giftDate:pageRow.giftDate,externalRef:'Gift-1'}:pageRow],hasMore:false}),{directory:true,renderGift});
 h.select();await h.click('Show recognition');assert.match(h.html(),/Active/);
 h.click('Open gift');assert.ok(h.html().includes(giftId));assert.doesNotMatch(h.html(),/Show recognition/);
 await h.click('Back to recognition '+giftId);assert.match(h.html(),/Duplicate record/);assert.equal(h.calls[0].path,h.calls[1].path);
});
test('a marked business refusal shows its reason and does not ask for a reload',async()=>{
 const reason='That recognition already exists.';
 const h=setup(n=>{if(n===1)return blank;throw Object.assign(new Error(reason),{status:409,code:'CONFLICT_REFUSED'});});
 await h.open();h.select();await h.submit();
 assert.match(h.html(),/That recognition already exists\./);assert.doesNotMatch(h.html(),/Recognition or eligibility changed/);
});

const staleSignIn=()=>Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:403,code:SIGN_IN_AGAIN});
test('a stale sign-in on recognition shows the shared sentence, not a role requirement',async()=>{
 const h=setup(()=>{throw staleSignIn();},{directory:true});h.select();await h.click('Show recognition');
 assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE));assert.doesNotMatch(h.html(),/administrator or owner access/);
});

test('the panel loads a second copy of a credit whether the gift was voided or went to the person\'s own record',async()=>{
 const donorId=randomUUID(),personId=partyId;
 for(const [status,donor] of [['voided',donorId],['posted',personId]]){
  const stored=copy=>({gift_id:giftId,gift_version:2,revision:2,recognition_id:copy?randomUUID():recognitionId,kind:'soft_credit',party_id:personId,person_id:personId,display_name:displayName,
   party_status:'active',gift_status:status,gift_type:'cash',donor_id:donor,donor_person_id:donor,created_at:row.createdAt,withdrawn_at:null,reason:null,counted_elsewhere:copy});
  const served=await readRecognition({query:async()=>({rows:[stored(false),stored(true)]})},{tenantId:randomUUID(),giftId});
  const h=setup(()=>served,{extra:{status,partyId:donor}});await h.open();
  assert.doesNotMatch(h.html(),/Could not load recognition/);
  assert.equal(h.html().match(/Ineligible/g).length,2);assert.equal(h.html().match(/second copy of a credit/g).length,1);
 }
});
import {readRecognition} from '../server/production/fundraisingRecognition.js';
import {declined,saysNotSent,saysStillUnconfirmed} from './declined-support.js';
test('a cancelled confirmation records no recognition, or keeps an earlier unconfirmed request',async()=>{
 const h=setup(n=>n===1?blank:declined());
 await h.open();h.select();await h.submit();
 saysNotSent(h.html());assert.doesNotMatch(h.html(),/Retry recognition/);
 const again=setup(n=>n===1?blank:n===2?fail(0):declined());
 await again.open();again.select();await again.submit();
 await again.click('Retry recognition');
 saysStillUnconfirmed(again.html());assert.match(again.html(),/Retry recognition/);
});
