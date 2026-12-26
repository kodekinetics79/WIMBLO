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

async function run({source,name='default',props,reach=[],reply,move}){
 const state=[],effects=[],pending=[],focused=[],attached=new Set();
 let index=0,dirty=false,tree,queued=[];
 const react={...React,
  useState(initial){const k=index++;if(!(k in state))state[k]=typeof initial==='function'?initial():initial;
   return [state[k],next=>{const value=typeof next==='function'?next(state[k]):next;if(value!==state[k]){state[k]=value;dirty=true;}}];},
  useRef(initial){return state[index++]??={current:initial};},
  useMemo:fn=>fn(),useCallback:fn=>fn,useId:()=>'id',useContext:context=>context._currentValue,
  useEffect(fn,deps){queued.push({fn,deps});},useLayoutEffect(fn,deps){queued.push({fn,deps});}};
 const Component=load(source,name,react);
 const listeners={addEventListener(){},removeEventListener(){},setTimeout:()=>1,clearTimeout(){},setInterval:()=>1,clearInterval(){}};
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
 async function answer(){
  while(pending.length){
   const {path,options,resolve,reject}=pending.shift();
   const value=reply?.(path,options);
   if(value===undefined)reject(Object.assign(new Error('unavailable'),{status:500}));else resolve(value);
   await settle();
  }
 }
 try{
  render();await settle();
  for(const step of reach){await step({click,answer,settle,state,render});await settle();if(dirty)render();}
  assert.ok(pending.length,source+': a load is in flight');
  focused.length=0;
  if(move)doc.activeElement=control();
  await answer();
  return focused.length;
 }finally{globalThis.document=previous.document;globalThis.window=previous.window;}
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

for(const screen of screens){
 test(screen.title+': a finished load takes focus only if the person has not moved',async()=>{
  assert.ok(await run({...screen,move:false})>0,'focus follows the result');
  assert.equal(await run({...screen,move:true}),0,'focus stays on the control the person reached');
 });
}
