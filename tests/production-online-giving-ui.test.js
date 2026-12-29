import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

const built=buildSync({entryPoints:[fileURLToPath(new URL('../src/production/OnlineGiving.jsx',import.meta.url))],
 write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']}).outputFiles[0].text;
const tick=()=>new Promise(done=>setImmediate(done));
function find(node,predicate){
 if(!React.isValidElement(node))return;
 if(predicate(node))return node;
 for(const child of React.Children.toArray(node.props.children)){const hit=find(child,predicate);if(hit)return hit;}
}
const text=node=>typeof node==='string'||typeof node==='number'?String(node):Array.isArray(node)?node.map(text).join(''):
 React.isValidElement(node)?text(node.props.children):'';
const fail=(status,code='REQUEST_REFUSED',message='private diagnostic')=>{throw Object.assign(new Error(message),{status,code});};

// A small hook runtime: effects run when their dependencies change, the network is a stub.
function screen(reply,props={}){
 const state=[],effects=[],calls=[],went=[];
 let i=0,queued=[];
 const react={...React,
  useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useMemo:fn=>fn(),useCallback:fn=>fn,useId:()=>'id',useContext:context=>context._currentValue,
  useEffect(fn,deps){queued.push({fn,deps});}};
 const module={exports:{}};
 new Function('require','module','exports',built)(id=>{assert.equal(id,'react');return react;},module,module.exports);
 const client={request:async(path,options={})=>{calls.push({path,method:options.method||'GET',body:options.body});return reply(path,options);}};
 const tree=()=>{i=0;queued=[];return module.exports.default({client,access:owner,assign:url=>went.push(url),...props});};
 function effectsRun(){
  tree();
  queued.forEach(({fn,deps},n)=>{
   const last=effects[n];
   if(last&&deps&&last.length===deps.length&&deps.every((value,at)=>Object.is(value,last[at])))return;
   effects[n]=deps;fn();
  });
 }
 async function settle(){for(let n=0;n<6;n++){await tick();effectsRun();}}
 const button=label=>find(tree(),node=>node.type==='button'&&text(node)===label);
 return {calls,went,tree,settle,button,
  async mount(){effectsRun();await settle();},
  html:()=>{const node=tree();return node?renderToStaticMarkup(node):'';},
  find:predicate=>find(tree(),predicate),
  async click(label){const node=button(label);assert.ok(node,'button "'+label+'"');node.props.onClick({preventDefault(){}});await settle();},
  async type(name,value){const node=find(tree(),item=>item.props.name===name);assert.ok(node,'field '+name);node.props.onChange({target:{name,value}});await settle();},
  async submit(){const form=find(tree(),node=>node.type==='form');assert.ok(form,'a form');await form.props.onSubmit({preventDefault(){}});await settle();},
  posted:()=>calls.filter(call=>call.method!=='GET')};
}

const owner={role:'owner',admin:true,writable:true};
const designationId=randomUUID(),partyId=randomUUID(),donationId=randomUUID();
const page={pageId:randomUUID(),slug:'winter',title:'Winter appeal',designationId,currency:'USD',minimumMinor:500,maximumMinor:100000,dailyLimit:20,status:'open',version:3,url:'https://crm.example.test/give/winter'};
const donation=(over={})=>({donationId,status:'paid',donorName:'Sam Lee',donorEmail:'sam@example.test',amountCents:2500,currency:'USD',reference:'ch_1',pageTitle:'Winter appeal',designationId,paidOn:'2026-12-26',giftId:null,giftStatus:null,...over});
const none={items:[],more:false};
function server({account={connected:true,onboarding:'finished'},pages=[page],waiting=[donation()],reported=[],dismissed=[],review=[],recorded=[],monthly=[],rest=[],post=()=>({})}={}){
 return (path,options)=>{
  if(options.method&&options.method!=='GET')return post(path,options);
  if(path.startsWith('/giving/')&&path!=='/giving/donations'&&!account)return fail(404);
  if(path==='/giving/account')return account;
  if(path==='/giving/pages')return {pages};
  if(path==='/giving/monthly')return {items:monthly,next:rest.length?'c 1':null};
  if(path==='/giving/monthly?after=c%201')return {items:rest,next:null};
  if(path==='/giving/donations')return {waiting:{items:waiting,more:false},reported:{items:reported,more:false},dismissed:{items:dismissed,more:false},review:{items:review,more:false},recorded:{items:recorded,more:false}};
  if(path==='/fundraising/settings')return {settings:{configured:true,baseCurrency:'USD'}};
  if(path.startsWith('/fundraising/designations'))return {designations:[{designationId,name:'General',status:'active'}]};
  return fail(404);
 };
}

test('nothing is shown when the server has no online donations at all, or to someone who is not an administrator',async()=>{
 const off=screen(()=>fail(404,'NOT_FOUND'));await off.mount();
 assert.equal(off.html(),'');assert.deepEqual(off.calls.map(call=>call.path),['/giving/account','/giving/donations']);
 for(const props of [{access:{role:'staff',admin:false,writable:true}},{client:{synthetic:true,request:()=>assert.fail('no request')}}]){
  const other=screen(()=>assert.fail('no request'),props);await other.mount();assert.equal(other.html(),'');
 }
});

test('connecting Stripe posts an empty body and leaves only for Stripe',async()=>{
 let url='https://connect.stripe.com/setup/s/acct_1/x';
 const h=screen(server({account:{connected:false,onboarding:null},pages:[],waiting:[],post:()=>({url})}));await h.mount();
 assert.match(h.html(),/Online giving/);assert.match(h.html(),/no real money/);
 await h.click('Connect Stripe');
 assert.deepEqual(h.posted(),[{path:'/giving/account/onboarding',method:'POST',body:{}}]);
 assert.deepEqual(h.went,[url]);
 url='https://connect.stripe.com.evil.test/';await h.click('Connect Stripe');
 assert.equal(h.went.length,1);assert.match(h.html(),/role="alert"/);
});

test('the account line follows what Stripe says',async()=>{
 for(const [onboarding,label] of [['unfinished','Finish Stripe setup'],['pending','Review Stripe setup'],['unknown','Open Stripe setup']]){
  const h=screen(server({account:{connected:true,onboarding}}));await h.mount();assert.ok(h.button(label),onboarding);
 }
 const done=screen(server());await done.mount();
 assert.match(done.html(),/can take payments/);assert.ok(!/Stripe setup|Connect Stripe/.test(done.html()));
});

test('a page shows its public link and can be closed with the version it was read with',async()=>{
 const h=screen(server({post:()=>({})}));await h.mount();
 assert.match(h.html(),/href="https:\/\/crm\.example\.test\/give\/winter"/);
 await h.click('Close page');
 assert.deepEqual(h.posted(),[{path:'/giving/pages/'+page.pageId,method:'PUT',body:{expectedVersion:3,title:'Winter appeal',designationId,minimumMinor:500,maximumMinor:100000,dailyLimit:20,status:'closed'}}]);
});

test('a new page sends exact whole amounts, and a wrong one is named before anything is sent',async()=>{
 const h=screen(server({pages:[]}));await h.mount();
 await h.click('New giving page');
 await h.type('title','Spring appeal');await h.type('slug','Spring Appeal');await h.type('minimum','5');await h.type('maximum','4');await h.type('dailyLimit','50');
 await h.submit();
 assert.equal(h.posted().length,0);assert.match(h.html(),/lowercase letters/);assert.match(h.html(),/at least the smallest/);
 await h.type('slug','spring');await h.type('maximum','1000.50');await h.submit();
 assert.deepEqual(h.posted(),[{path:'/giving/pages',method:'POST',body:{slug:'spring',title:'Spring appeal',designationId:null,minimumMinor:500,maximumMinor:100050,dailyLimit:50,status:'open'}}]);
});

test('a waiting donation is recorded for the donor and designation staff choose',async()=>{
 let answer=()=>fail(409,'CONFLICT');
 const h=screen(server({post:()=>answer()}));await h.mount();
 assert.match(h.html(),/sam@example\.test/);assert.match(h.html(),/\$25\.00/);
 await h.click('Record as gift');
 await h.submit();assert.equal(h.posted().length,0,'a donor is required');
 const picker=h.find(node=>node.props.inputId==='og-donor');
 picker.props.onChange({partyId,displayName:'Sam Lee'});await h.settle();
 await h.submit();
 assert.match(h.html(),/already recorded/);assert.ok(!h.html().includes('private diagnostic'));
 answer=()=>({giftId:randomUUID(),created:true});await h.submit();
 assert.deepEqual(h.posted().at(-1),{path:`/giving/donations/${donationId}/record`,method:'POST',body:{partyId,designationId}});
 assert.match(h.html(),/Gift recorded/);assert.ok(!h.find(node=>node.type==='form'),'the dialog closed');
});

const report=(over={})=>donation({status:'reported',reference:null,pageTitle:null,designationId:null,reportedBy:'Acme Forms',reportedId:'txn-1',paymentMethod:'check',...over});

test('a reported donation is never shown as paid, and staff are told to find the money before they record it',async()=>{
 const h=screen(server({waiting:[],reported:[report()],recorded:[report({donationId:randomUUID(),donorName:'Bo Hart',giftId:randomUUID(),giftStatus:'posted'})]}));await h.mount();
 const html=h.html();
 assert.match(html,/Reported by another system[^]*has not checked that any money arrived[^]*Sam Lee[^]*Reported by Acme Forms, not checked by Wimblo[^]*txn-1[^]*Check[^]*Dated/);
 assert.match(html,/Bo Hart[^]*Reported by Acme Forms, not checked by Wimblo/,'also once it is recorded');
 assert.doesNotMatch(html,/Paid <time|Stripe reference/);
 await h.click('Record as gift');
 assert.match(h.find(node=>node.props.idPrefix==='og-record').props.description,/Acme Forms reported it and Wimblo has not checked the payment/);
 h.find(node=>node.props.inputId==='og-donor').props.onChange({partyId,displayName:'Sam Lee'});await h.settle();
 h.find(node=>node.props.name==='designationId').props.onChange({target:{value:designationId}});await h.settle();
 await h.submit();
 assert.deepEqual(h.posted(),[{path:`/giving/donations/${donationId}/record`,method:'POST',body:{partyId,designationId}}]);
});

test('a reported donation is dismissed after a confirmation, and stays in view as dismissed',async()=>{
 const h=screen(server({waiting:[donation()],reported:[report()],dismissed:[report({donationId:randomUUID(),donorName:'Bo Hart',status:'dismissed'})]}));await h.mount();
 assert.match(h.html(),/Dismissed[^]*Bo Hart[^]*Reported by Acme Forms, not checked by Wimblo/);
 assert.equal(h.html().match(/>Dismiss</g).length,1,'only a waiting report can be dismissed');
 await h.click('Dismiss');
 assert.match(h.find(node=>node.props.idPrefix==='og-dismiss').props.description,/25\.00[^]*Sam Lee[^]*cannot be undone/);
 await h.click('Keep it waiting');assert.deepEqual(h.posted(),[]);
 await h.click('Dismiss');await h.submit();
 assert.deepEqual(h.posted(),[{path:`/giving/donations/${donationId}/dismiss`,method:'POST',body:{}}]);
 assert.match(h.html(),/The report from Acme Forms is dismissed/);
 const read=screen(server({reported:[report()]}),{access:{...owner,writable:false}});await read.mount();assert.ok(!read.button('Dismiss'));
});

test('a dismissal that is refused keeps its reason beside the question, and an empty history takes no space',async()=>{
 const h=screen(server({reported:[report()],post:()=>fail(409)}));await h.mount();
 assert.doesNotMatch(h.html(),/Dismissed/);
 await h.click('Dismiss');await h.submit();
 assert.match(h.html(),/role="alert"[^>]*>This donation was already recorded, or it changed/);
});

test('without Stripe on the server, only reported and recorded donations are left',async()=>{
 const h=screen(server({account:null,waiting:[],reported:[report()]}));await h.mount();
 assert.match(h.html(),/Reported by Acme Forms/);assert.ok(h.button('Record as gift'));
 assert.doesNotMatch(h.html(),/Stripe|Giving pages|Monthly gifts|no real money|Waiting to be recorded|Needing review/);
 const empty=screen(server({account:null,waiting:[]}));await empty.mount();assert.match(empty.html(),/No reported donations are waiting/);
});

test('a new supporter is added with the CRM form and then chosen',async()=>{
 const h=screen(server());await h.mount();
 await h.click('Record as gift');await h.click('Add a new record');
 const create=h.find(node=>typeof node.props.onCreated==='function');
 assert.equal(create.props.writable,true);
 assert.deepEqual(create.props.initialDraft,{displayName:'Sam Lee',firstName:'Sam',lastName:'Lee',legalName:'Sam Lee'});
 create.props.onCreated({partyId,displayName:'Sam Lee',partyType:'person'});await h.settle();
 assert.equal(h.find(node=>node.props.inputId==='og-donor').props.value.partyId,partyId);
});

test('a donation to review offers no recording, and a read-only owner no changes',async()=>{
 const h=screen(server({waiting:[],review:[donation({status:'review'})],recorded:[donation({donationId:randomUUID(),giftId:randomUUID(),giftStatus:'voided'})]}));await h.mount();
 assert.ok(!h.button('Record as gift'));assert.match(h.html(),/refund or dispute/);assert.match(h.html(),/voided/);
 const readOnly=screen(server(),{access:{...owner,writable:false}});await readOnly.mount();
 for(const label of ['Record as gift','New giving page','Close page','Edit'])assert.ok(!readOnly.button(label),label);
});

test('a failed load says so and can be tried again',async()=>{
 let down=true;const ok=server();
 const h=screen((path,options)=>down?fail(503):ok(path,options));await h.mount();
 assert.match(h.html(),/role="alert"/);down=false;await h.click('Reload online giving');assert.match(h.html(),/Winter appeal/);
});

const promise=(over={})=>({monthlyId:randomUUID(),donorName:'Ada Park',donorEmail:'ada@example.test',amountCents:1500,currency:'USD',pageTitle:'Winter appeal',state:'active',since:'2026-12-20',...over});

test('monthly gifts show their state, and one that is running can be stopped after confirming',async()=>{
 const failing=promise({state:'failing',donorName:'Bo Hart'}),stopped=promise({state:'stopped',donorName:'Cy Moss'});
 let answer=()=>fail(503);
 const h=screen(server({waiting:[donation({monthly:true})],monthly:[failing,stopped],post:()=>answer()}));await h.mount();
 assert.match(h.html(),/Bo Hart[^]*\$15\.00[^]*Payment failing since[^]*2026-12-20[^]*Cy Moss[^]*Stopped/);
 assert.match(h.html(),/Sam Lee[^]*Monthly gift/);
 await h.click('Stop monthly gift');
 assert.equal(h.posted().length,0,'nothing stops before it is confirmed');
 assert.match(h.html(),/not refunded/);
 await h.submit();
 assert.match(h.html(),/may already have stopped/);assert.ok(h.find(node=>node.type==='form'),'the dialog stays open');
 answer=()=>({state:'stopped'});await h.submit();
 assert.deepEqual(h.posted().at(-1),{path:`/giving/monthly/${failing.monthlyId}/stop`,method:'POST',body:{}});
 assert.match(h.html(),/The monthly gift from Bo Hart is stopped/);assert.ok(!h.find(node=>node.type==='form'));
 const done=screen(server({monthly:[stopped]}));await done.mount();assert.ok(!done.button('Stop monthly gift'));
 const readOnly=screen(server({monthly:[promise()]}),{access:{...owner,writable:false}});await readOnly.mount();
 assert.match(readOnly.html(),/Ada Park[^]*Active since/);assert.ok(!readOnly.button('Stop monthly gift'));
 // Payments is suspended and Stripe still charges: stopping is all that is left.
 const suspended=screen(server({monthly:[promise()]}),{access:{...owner,writable:false},canStop:true});await suspended.mount();
 assert.ok(suspended.button('Stop monthly gift'));for(const label of ['Record as gift','New giving page','Close page','Edit'])assert.ok(!suspended.button(label),label);
});

test('every monthly gift can be reached, however many there are',async()=>{
 const first=promise({donorName:'Bo Hart'}),last=promise({donorName:'Cy Moss'});
 const h=screen(server({monthly:[first],rest:[first,last]}));await h.mount();
 assert.doesNotMatch(h.html(),/Cy Moss/);assert.match(h.html(),/role="status"[^>]*>1 monthly gift shown; there are more/);
 await h.click('Load more monthly gifts');
 assert.equal(h.html().match(/Bo Hart/g).length,1,'one that moved in the order is not shown twice');
 assert.match(h.html(),/Cy Moss/);assert.match(h.html(),/role="status"[^>]*>2 monthly gifts shown, and there are no more/);assert.ok(!h.button('Load more monthly gifts'));
 let down=true;const ok=server({monthly:[first],rest:[last]});
 const broken=screen((path,options)=>path.includes('after=')&&down?fail(503):ok(path,options));await broken.mount();
 await broken.click('Load more monthly gifts');assert.match(broken.html(),/role="alert"/);assert.match(broken.html(),/Bo Hart/);
 down=false;await broken.click('Load more monthly gifts');assert.match(broken.html(),/Cy Moss/);assert.doesNotMatch(broken.html(),/role="alert"/);
});

test('a refused giving page moves focus to the first field that is wrong',async()=>{
 const ui=screen(server());await ui.mount();await ui.click('New giving page');
 const form=ui.find(node=>node.type==='form'),asked=[];let focused=0;
 form.props.ref.current={querySelector:selector=>{asked.push(selector);return {focus:()=>focused++};}};
 await ui.submit();
 assert.deepEqual(asked,['[aria-invalid="true"]']);assert.equal(focused,1);assert.equal(ui.posted().length,0);
});
