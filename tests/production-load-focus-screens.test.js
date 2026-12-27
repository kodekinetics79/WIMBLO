import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';

// Each screen runs on a small hook runtime: its own load and focus effects are real, the network and DOM are stubs.
const tick=()=>new Promise(done=>setImmediate(done));
const control=()=>({isConnected:true,matches:()=>false,closest:selector=>selector.startsWith(':is(button')?{}:null});
const bundles=new Map();
function load(source,name,react){
 if(!bundles.has(source))bundles.set(source,buildSync({entryPoints:[fileURLToPath(new URL('../src/production/'+source+'.jsx',import.meta.url))],
  write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']}).outputFiles[0].text);
 const module={exports:{}};
 new Function('require','module','exports',bundles.get(source))(id=>{assert.equal(id,'react');return react;},module,module.exports);
 return module.exports[name];
}
function walk(node,visit){
 if(Array.isArray(node))return node.forEach(child=>walk(child,visit));
 if(node?.children&&!React.isValidElement(node))return walk(node.children,visit); // a portal
 if(!React.isValidElement(node))return;
 visit(node);walk(node.props.children,visit);
}
const text=node=>typeof node==='string'?node:Array.isArray(node)?node.map(text).join(''):React.isValidElement(node)?text(node.props.children):'';

async function mount({source,name='default',props,reply},use){
 const state=[],effects=[],pending=[],focused=[],timers=[],attached=new Set();
 let index=0,dirty=false,tree,queued=[],beforeEffects=null;
 const react={...React,
  useState(initial){const k=index++;if(!(k in state))state[k]=typeof initial==='function'?initial():initial;
   return [state[k],next=>{const value=typeof next==='function'?next(state[k]):next;if(value!==state[k]){state[k]=value;dirty=true;}}];},
  useRef(initial){return state[index++]??={current:initial};},
  useMemo:fn=>fn(),useCallback:fn=>fn,useId:()=>'id',useContext:context=>context._currentValue,
  useEffect(fn,deps){queued.push({fn,deps});},useLayoutEffect(fn,deps){queued.push({fn,deps});}};
 const Component=load(source,name,react);
 const listeners={addEventListener(){},removeEventListener(){},clearTimeout(){},clearInterval(){},
  setTimeout:(fn,ms)=>timers.push({fn,ms}),setInterval:(fn,ms)=>timers.push({fn,ms,every:true})};
 const doc={...listeners,activeElement:control(),visibilityState:'visible',hidden:false,defaultView:listeners,getElementById:()=>null,body:{nodeType:1}};
 const previous={document:globalThis.document,window:globalThis.window};
 globalThis.document=doc;globalThis.window=listeners;
 const request=(path,options={})=>new Promise((resolve,reject)=>pending.push({path,options,resolve,reject}));
 const client={request,listAuditEvents:()=>request('/audit')};
 const given=typeof props==='function'?props(client):{client,...props};
 function render(){
  index=0;queued=[];dirty=false;tree=Component(given);
  for(const ref of attached)ref.current=null;attached.clear();
  walk(tree,node=>{for(const key of ['ref','heading','feedback']){
   const ref=node.props[key];if(!ref||typeof ref!=='object'||!('current' in ref))continue;
   ref.current={focus(){focused.push(node.type?.name||node.type);},querySelector:()=>null,contains:()=>false,children:[],close(){},showModal(){}};attached.add(ref);
  }});
  beforeEffects?.();beforeEffects=null;
  queued.forEach(({fn,deps},n)=>{
   const last=effects[n];
   if(last&&deps&&last.length===deps.length&&deps.every((value,i)=>Object.is(value,last[i])))return;
   effects[n]=deps;fn();
  });
 }
 async function settle(){for(let i=0;i<20;i++){await tick();if(!dirty)return;render();}}
 function click(label){
  let element;walk(tree,node=>{if(!element&&node.type==='button'&&text(node).includes(label))element=node;});
  assert.ok(element,source+': button "'+label+'"');
  element.props.onClick({currentTarget:doc.activeElement,preventDefault(){}});
 }
 async function answerOne(){
  const {path,options,resolve,reject}=pending.shift();
  const value=reply?.(path,options);
  if(value===undefined||value instanceof Error)reject(value??Object.assign(new Error('unavailable'),{status:500}));else resolve(value);
  await settle();
 }
 async function answer(){while(pending.length)await answerOne();}
 // The person lands on another control; a removed control leaves focus on the body.
 const move=()=>{doc.activeElement=control();},drop=()=>{doc.activeElement=doc.body;};
 // The result is drawn first and its focus effect runs a moment later; the person moves in between.
 const moveWhileDrawing=()=>{beforeEffects=move;};
 function submit(){
  let form;walk(tree,node=>{if(!form&&node.type==='form')form=node;});
  assert.ok(form,source+': a form');form.props.onSubmit({preventDefault(){}});
 }
 function recheck(){
  const timer=timers.filter(item=>item.every||(item.ms!==8000&&item.ms!==10000)).at(-1);
  assert.ok(timer,source+': a background recheck is scheduled');timer.fn();
 }
 try{
  render();await settle();
  return await use({click,submit,answer,answerOne,settle,state,render,move,moveWhileDrawing,drop,recheck,focused,pending,given,
   async after(){await settle();if(dirty)render();}});
 }finally{globalThis.document=previous.document;globalThis.window=previous.window;}
}

async function run({reach=[],move,...screen}){
 return mount(screen,async page=>{
  for(const step of reach){await step(page);await page.after();}
  assert.ok(page.pending.length,screen.source+': a load is in flight');
  page.focused.length=0;
  if(move==='while drawing')page.moveWhileDrawing();else if(move)page.move();
  await page.answer();
  return page.focused.length;
 });
}

const id=randomUUID(),other=randomUUID();
const owner={read:true,write:true,admin:true,plans:true,role:'owner',canAdmin:true};
const session=role=>({identity:{identityId:id},membership:{membershipId:id,tenantId:other,role,status:'active'}});
const press=label=>({click})=>click(label);
const answered=({answer})=>answer();
// Some loads are only reached after an earlier save or choice; set that state directly (by useState order).
const preset=(slot,value)=>({state,render})=>{state[slot]=value;render();};
const savedChange={saved:{command:{shiftId:id},result:{signupId:id}},error:'Change accepted.'};
const campaign={campaignId:id,version:1,status:'approved',recipientCount:1,sourceDigest:'a'.repeat(64)};

const screens=[
 {title:'event check-in',source:'EventHelpers',name:'HelperSession',props:{session:session('helper'),memberships:[]},reply:path=>path.includes('event-checkin')?{events:[]}:undefined},
 {title:'event helper access',source:'EventHelpers',name:'EventHelperAccess',props:{event:{eventId:id,status:'open'},access:owner},reach:[press('Manage helpers')]},
 {title:'volunteer shifts',source:'VolunteerSelf',name:'SelfSession',props:{session:session('helper'),memberships:[]}},
 {title:'volunteer access',source:'VolunteerSelfDialog',name:'VolunteerSelfAccess',props:{opportunity:{opportunityId:id},access:owner},reach:[press('Manage volunteer access')]},
 {title:'events',source:'EventsWorkspace',name:'EventsSession',props:{access:owner}},
 {title:'membership',source:'MembershipWorkspace',name:'MembershipSession',props:{access:owner}},
 {title:'membership dues',source:'MembershipDues',name:'MembershipDues',props:{access:owner,enrollment:{enrollmentId:id,version:1}},reach:[answered,press('Refresh dues')]},
 {title:'membership payments',source:'OfflinePayments',props:{access:owner,enrollment:{enrollmentId:id,version:1},term:{termVersion:1},onRefused(){}}},
 {title:'member access',source:'MemberSelf',name:'MemberSelfAccess',props:{access:owner,enrollment:{enrollmentId:id,version:1},onRefused(){}}},
 {title:'my membership',source:'MemberSelf',name:'MemberSession',props:{session:session('helper'),memberships:[]}},
 {title:'marketing permissions',source:'MarketingWorkspace',name:'MarketingSession',props:{access:owner}},
 {title:'marketing definitions',source:'MarketingDefinitions',props:{access:owner,kind:'templates',onRecovery(){}}},
 {title:'marketing campaigns',source:'MarketingCampaigns',props:{access:owner,onRecovery(){}}},
 {title:'marketing test run',source:'MarketingRuns',props:{access:owner,campaign,current:true,onRefused(){}},reach:[answered,press('Refresh test run')]},
 {title:'marketing results',source:'MarketingResults',props:{campaign,onRefused(){}},reach:[answered,press('Refresh results')]},
 {title:'payments',source:'PaymentsWorkspace',name:'PaymentsSession',props:{access:owner,sources:{}}},
 {title:'payment settlements',source:'PaymentsSettlements',props:{access:owner,provider:'test',sources:{},onGuard(){}}},
 {title:'payment sources',source:'PaymentsSources',props:{access:owner,provider:'test',sources:{gift:true},row:{settlementId:id,postingId:other,currency:'USD',currencyScale:2,grossMinor:100,refundMinor:0,lossMinor:0,status:'posted'},onGuard(){}}},
 {title:'volunteer',source:'VolunteerWorkspace',name:'VolunteerSession',props:{access:owner,identityId:id}},
 {title:'volunteer reminders',source:'VolunteerReminders',name:'VolunteerReminders',props:{access:owner,opportunity:{opportunityId:id,shiftCount:1,status:'open'}},reach:[answered,preset(0,savedChange),press('Refresh reminders')]},
 {title:'volunteer hours',source:'VolunteerHours',name:'VolunteerHours',props:{access:owner,identityId:id,detail:{opportunity:{opportunityId:id}}},reach:[answered,preset(0,savedChange),press('Refresh hours')]},
 {title:'intelligence',source:'IntelligenceWorkspace',name:'IntelligenceSession',props:{access:owner}},
 {title:'service follow-up task',source:'ServiceTask',name:'ServiceTask',props:{access:owner,row:{caseId:id,version:1},onRecovery(){},onRefused(){}},reach:[answered,press('Refresh follow-up')]},
 {title:'sponsorships',source:'EventSponsorships',name:'EventSponsorships',props:{access:owner,event:{eventId:id,status:'open'}}},
 {title:'follow-ups',source:'EventFollowUps',name:'EventFollowUps',props:{access:owner,event:{eventId:id},rows:[{registrationId:id,displayName:'Lee',status:'checked_in'}]}},
 {title:'gift import history',source:'FundraisingImportHistory',props:{access:owner,currency:'USD'},reach:[press('Review earlier batches')]},
 {title:'recognition',source:'FundraisingRecognition',name:'GiftRecognition',props:{access:{...owner,canWrite:true},gift:{giftId:id,version:1,status:'posted',partyId:other}},reach:[press('Manage recognition')]},
 {title:'directory',source:'DirectoryWorkspace',props:{role:'owner',writable:true},reach:[answered,press('Reload results')]},
 {title:'teams',source:'WorkspaceTeams',props:{role:'owner'},reach:[answered,press('Refresh teams')]},
 {title:'invitations',source:'WorkspaceInvitations',props:{role:'owner'},reach:[answered,press('Refresh invitations')]},
 {title:'connection',source:'WorkspaceConnection',props:{role:'owner'},reach:[answered,press('Refresh connection')]},
 {title:'audit log',source:'AuditWorkspace',props:{},reach:[answered,press('Refresh')]},
 {title:'modules',source:'WorkspaceModules',props:{},reach:[answered,press('Try again')]},
 {title:'settings',source:'WorkspaceSettings',props:{writable:true}},
 {title:'relationship profile',source:'RelationshipProfile',props:{party:{partyId:id,status:'active'},writable:true}},
 {title:'sales catalog',source:'SalesCatalog',props:{},reach:[press('Products and services')]},
 {title:'sales targets',source:'SalesTargets',props:{},reach:[preset(2,'USD'),press('Team targets')]},
 {title:'quote drafts',source:'QuoteDrafts',props:{opportunity:{opportunityId:id,version:1,currency:'USD',currencyScale:2,status:'open'}},reach:[press('Quote drafts')]},
 {title:'import history',source:'ConstituentImport',props:{permitted:true},reply:path=>path.includes('/history')?{batches:[],nextBefore:null}:undefined,reach:[press('Browse imports')]},
 {title:'saved reports',source:'ReportsWorkspace',props:{},reply:path=>path.startsWith('/crm/reports?limit')?{reports:[{reportId:path.includes('before=')?other:id,name:'Totals',definition:{}}],hasMore:true}:undefined,reach:[answered,press('Older reports')]},
];

// Success replies, so that dropping the check on a success path is noticed.
const stamp='2026-01-01T00:00:00.000Z';
const settlement={settlementId:id,postingId:null,version:1,status:'unmatched',intentId:null,intentVersion:null,createdAt:stamp,updatedAt:stamp,
 currency:'USD',currencyScale:2,grossMinor:100,feeMinor:0,refundMinor:0,lossMinor:0,netMinor:100};
const paymentsReply=path=>path.startsWith('/payments/intents?')?{provider:'disabled',intents:[],page:1,hasMore:false}
 :path.startsWith('/payments/settlements?')?{settlements:[settlement],page:1,hasMore:false}:undefined;
const directoryReply=path=>path.endsWith('/views')?{views:[]}:{parties:[],hasMore:false};
const opportunity={opportunityId:id,name:'Pantry',location:'Hall',assignmentVersion:1,reminderCount:0,nextReminderAt:null};
const event={eventId:id,name:'Gala',location:'Hall',assignmentVersion:1,startsAt:stamp,endsAt:'2026-01-02T00:00:00.000Z'};
const payments=screens.find(screen=>screen.title==='payments');
const successes=[
 {...payments,title:'payments, loaded',reply:paymentsReply},
 {title:'directory, loaded',source:'DirectoryWorkspace',props:{role:'owner',writable:true},reply:directoryReply,reach:[answered,({submit})=>submit()]},
 {title:'volunteer shifts, loaded',source:'VolunteerSelf',name:'SelfSession',props:{session:session('helper'),memberships:[]},reply:()=>({opportunities:[]})},
 {title:'gift import history, loaded',source:'FundraisingImportHistory',props:{access:owner,currency:'USD'},reply:()=>({batches:[],hasMore:false}),reach:[press('Review earlier batches')]},
 {title:'recognition of a changed gift',source:'FundraisingRecognition',name:'GiftRecognition',props:{access:{...owner,canWrite:true},gift:{giftId:id,version:1,status:'posted',partyId:other}},
  reply:()=>({giftId:id,giftVersion:2,revision:0,entries:[]}),reach:[press('Manage recognition')]},
];
screens.push(...successes);

test('payments: moving while the settlement check is still on its way keeps focus',async()=>{
 await mount({...payments,reply:paymentsReply},async page=>{
  page.focused.length=0;
  await page.answerOne();
  assert.match(page.pending[0]?.path??'',/settlements/,'the second read is in flight');
  page.move();
  await page.answer();
  assert.equal(page.focused.length,0);
 });
});

test('directory: a response for a replaced scope does not use up the newer load\'s check',async()=>{
 await mount({source:'DirectoryWorkspace',props:{role:'owner',writable:true},reply:directoryReply},async page=>{
  await page.answer();await page.after();
  page.submit();await page.after();
  const stale=page.pending.splice(0);
  page.given.client={...page.given.client};page.render();await page.after();
  await page.answer();await page.after();
  page.submit();await page.after();
  const newer=page.pending.splice(0);
  page.pending.push(...stale);await page.answer();
  page.move();page.focused.length=0;
  page.pending.push(...newer);await page.answer();
  assert.equal(page.focused.length,0);
 });
});

const refused=()=>Object.assign(new Error('refused'),{status:403});
const rechecks=[
 {title:'volunteer shifts',source:'VolunteerSelf',name:'SelfSession',props:{session:session('helper'),memberships:[]},ok:()=>({opportunities:[opportunity]})},
 {title:'my membership',source:'MemberSelf',name:'MemberSession',props:{session:session('helper'),memberships:[]},ok:()=>({asOf:'2026-01-01',enrollments:[]})},
 {title:'event check-in',source:'EventHelpers',name:'HelperSession',props:{session:session('helper'),memberships:[]},ok:()=>({events:[event]})},
];
for(const screen of rechecks){
 for(const [where,position,takes] of [['stays on a control that survives','move',false],['reaches the message when the control is removed','drop',true]]){
  test(screen.title+': after a failed background recheck focus '+where,async()=>{
   let failing=false;
   await mount({...screen,reply:path=>failing?refused():screen.ok(path)},async page=>{
    await page.answer();await page.after();
    failing=true;page.recheck();await page.after();
    assert.ok(page.pending.length,'the recheck is in flight');
    page.focused.length=0;page[position]();
    await page.answer();
    assert.equal(page.focused.length>0,takes);
   });
  });
 }
}

for(const [where,before,during,takes] of [
 ['stays on a control that survives','move','move',false],
 ['is left alone when the person was not on a control','drop','drop',false],
 ['reaches the message when the control is removed','move','drop',true],
])test('intelligence: after a failed background poll focus '+where,async()=>{
 let failing=false;
 const reply=()=>failing?refused():{enabled:false,version:0,changedAt:null,provider:'disabled'};
 await mount({source:'IntelligenceWorkspace',name:'IntelligenceSession',props:{access:owner},reply},async page=>{
  await page.answer();await page.after();
  page[before]();failing=true;page.recheck();await page.after();
  assert.ok(page.pending.length,'the poll is in flight');
  page.focused.length=0;page[during]();
  await page.answer();
  assert.equal(page.focused.length>0,takes);
 });
});

for(const screen of screens){
 test(screen.title+': a finished load takes focus only if the person has not moved',async()=>{
  assert.ok(await run({...screen,move:false})>0,'focus follows the result');
  assert.equal(await run({...screen,move:true}),0,'focus stays on the control the person reached');
  assert.equal(await run({...screen,move:'while drawing'}),0,'also when the person reached it while the result was being drawn');
 });
}
