import {wordingModules} from './wording-test-support.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {buildSync,transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {parseMoneyToCents} from '../src/production/fundraisingMoney.js';
import {createGrantsApi,describeGrantsError,grantsAccess} from '../src/production/grantsApi.js';
import {
  DOCUMENT_CATEGORIES,GRANT_STAGES,KIND_CATEGORY,NEXT_STAGES,addDays,allowedNextStages,eligibleEvidence,eligibleOwners,eventLabel,isOverdue,monthBounds,monthLabel,shiftMonth
} from '../src/production/grantsLabels.js';

const root=new URL('../',import.meta.url);
const flush=()=>new Promise(resolve=>setTimeout(resolve,0));
const source=path=>readFileSync(new URL(path,root),'utf8');

// ---------------------------------------------------------------------------------------------------------------
// Loaders (same house style as tests/production-fundraising-ui.test.js): `transform` stubs imports, `bundle` compiles a
// whole component graph so real React can render it or a hook-recording mock can drive it. Effects are collected, not run.
// ---------------------------------------------------------------------------------------------------------------

function transform(path){
  const module={exports:{}},code=transformSync(source(path),{loader:'jsx',format:'cjs'}).code;
  const require=id=>id==='react'?React:id.endsWith('.css')?{}:wordingModules[id]??{__esModule:true,default:()=>null};
  new Function('require','module','exports',code)(require,module,module.exports);
  return module.exports;
}
function bundle(path,react=React){
  const result=buildSync({entryPoints:[fileURLToPath(new URL(path,root))],bundle:true,write:false,format:'cjs',platform:'node',external:['react'],loader:{'.css':'empty'},logLevel:'silent'});
  const module={exports:{}};
  new Function('require','module','exports',result.outputFiles[0].text)(id=>{if(id==='react')return react;throw new Error(`Unexpected require ${id}`);},module,module.exports);
  return module.exports;
}
function hookHarness(path){
  let index=0,state=[],effects=[];
  const mock={...React,
    useContext:context=>context._currentValue,
    useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return [state[i],value=>{state[i]=typeof value==='function'?value(state[i]):value;}];},
    useRef(initial){const i=index++;return state[i]??=({current:initial});},
    useEffect(fn,deps){index++;effects.push({fn,deps});},
    useMemo(fn){index++;return fn();},
    useCallback(fn){index++;return fn;}
  };
  const exports=bundle(path,mock);
  return {exports,render(props,name='default'){index=0;effects=[];return exports[name](props);},effects:()=>effects};
}
const find=(node,predicate)=>{
  if(!node||typeof node!=='object')return null;
  if(predicate(node))return node;
  for(const child of React.Children.toArray(node.props?.children)){const match=find(child,predicate);if(match)return match;}
  return null;
};
const findAll=(node,predicate,found=[])=>{
  if(!node||typeof node!=='object')return found;
  if(predicate(node))found.push(node);
  for(const child of React.Children.toArray(node.props?.children))findAll(child,predicate,found);
  return found;
};
const textOf=node=>typeof node==='string'||typeof node==='number'?String(node):React.Children.toArray(node?.props?.children).map(textOf).join('');
const html=(Component,props)=>renderToStaticMarkup(React.createElement(Component,props));
const named=(tree,name)=>find(tree,node=>node.props?.name===name);

// ---------------------------------------------------------------------------------------------------------------
// Fixtures shaped exactly like the section 4 JSON shapes of docs/superpowers/plans/2026-12-11-grants-pack-v1.md.
// ---------------------------------------------------------------------------------------------------------------

const ID=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const FUNDER=ID(1),ME=ID(2),OWNER2=ID(3);
const core={code:'core',name:'Core CRM',state:'enabled',capabilities:{read:true,write:true,export:true}};
const rw={read:true,write:true,export:true},off={read:false,write:false,export:false};
const pack=(state,capabilities)=>({code:'grants',name:'Grants',state,capabilities});
const packs={
  enabled:[core,pack('enabled',rw)],
  suspended:[core,pack('suspended',{read:true,write:false,export:true})],
  retiring:[core,pack('retiring',rw)],
  disabled:[core,pack('disabled',off)],
  staleDisabled:[core,pack('disabled',rw)],
  absent:[core]
};
const grant=(extra={})=>({
  grantId:ID(100),funderPartyId:FUNDER,funderName:'Riverbend Community Fund (Synthetic)',name:'Literacy programme 2027',currency:'USD',requestedCents:2500050,stage:'awarded',
  applicationDeadline:'2026-09-30',submittedOn:'2026-09-20',decisionDate:'2026-11-05',awardedCents:2000000,awardPeriodStart:'2027-01-01',awardPeriodEnd:'2027-12-31',
  externalRef:'RCF-2026-17',notes:'Multi-year literacy work.',openMilestoneCount:1,nextMilestoneDue:'2026-12-20',createdByIdentityId:ME,version:4,
  createdAt:'2026-08-01T10:00:00.000Z',updatedAt:'2026-11-05T10:00:00.000Z',...extra
});
const milestone=(extra={})=>({
  milestoneId:ID(200),grantId:ID(100),name:'Interim report',kind:'report',dueDate:'2026-12-20',ownerIdentityId:ME,status:'open',reminderDaysBefore:7,adminOnly:false,completion:null,
  version:2,createdAt:'2026-11-06T10:00:00.000Z',updatedAt:'2026-11-06T10:00:00.000Z',...extra
});
const doc=(extra={})=>({
  documentId:ID(300),grantId:ID(100),title:'Interim report draft',category:'report',docStatus:'final',evidenceDate:'2026-12-01',visibility:'staff',source:'external',objectId:null,objectRevision:null,
  externalLocation:'https://files.example/report-1.pdf',fileName:'report-1.pdf',contentType:'application/pdf',sizeBytes:1024,sha256:'a'.repeat(64),integrityBasis:'staff_supplied',
  supersedesDocumentId:null,addedByIdentityId:ME,archived:null,version:1,createdAt:'2026-12-01T10:00:00.000Z',...extra
});
const link=(extra={})=>({
  linkId:ID(400),grantId:ID(100),giftId:ID(500),amountCentsAtLink:750000,currency:'USD',giftDateAtLink:'2026-11-20',linkedByIdentityId:ME,linkedAt:'2026-11-21T10:00:00.000Z',unlinked:null,version:1,...extra
});
const event=(extra={})=>({eventId:ID(600),targetType:'application',targetId:ID(100),action:'grant.stage_changed',actorIdentityId:ME,details:{from:'submitted',to:'awarded',reason:'Panel approved'},at:'2026-11-05T10:00:00.000Z',...extra});
const reconciliation=(extra={})=>({available:true,asOf:'2026-12-11',currency:'USD',requestedCents:2500050,awardedCents:2000000,awardUnknown:false,linkedCents:750000,receivedCents:750000,balanceCents:1250000,drift:[],...extra});
const detail=(extra={})=>({grant:grant(),milestones:[milestone()],documents:[doc()],giftLinks:[link()],events:[event()],eventsTruncated:false,expenditures:[],outcomes:[],...extra});
const members=[{identityId:ME,displayName:'Jordan Evaluator',role:'owner'},{identityId:OWNER2,displayName:'Sam Staff',role:'staff'},{identityId:ID(4),displayName:'Vic Viewer',role:'viewer'}];

// ---------------------------------------------------------------------------------------------------------------
// Access: the same shape as fundraisingAccess, with state-aware write.
// ---------------------------------------------------------------------------------------------------------------

test('grantsAccess separates read, staff write, admin and a suspended or retiring pack that never writes',()=>{
  const staff=grantsAccess(packs.enabled,'staff'),viewer=grantsAccess(packs.enabled,'viewer'),owner=grantsAccess(packs.enabled,'owner');
  assert.deepEqual([staff.visible,staff.writable,staff.admin,staff.readOnly,staff.state],[true,true,false,false,'enabled']);
  assert.deepEqual([viewer.visible,viewer.writable,viewer.admin,viewer.readOnly],[true,false,false,true]);
  assert.deepEqual([owner.visible,owner.writable,owner.admin,owner.readOnly],[true,true,true,false]);
  const frozen=grantsAccess(packs.suspended,'admin');
  assert.deepEqual([frozen.visible,frozen.writable,frozen.admin,frozen.readOnly,frozen.state],[true,false,false,true,'suspended']);
  const retiring=grantsAccess(packs.retiring,'owner');
  assert.deepEqual([retiring.writable,retiring.admin,retiring.readOnly,retiring.state],[false,false,true,'retiring'],'a retiring pack never writes even if its capabilities say so');
  assert.equal(grantsAccess(packs.enabled,'support').writable,false,'unknown roles read only');
});

test('grantsAccess hides the pack when it is disabled, absent, or core is not readable',()=>{
  for(const modules of [packs.disabled,packs.absent,packs.staleDisabled])assert.equal(grantsAccess(modules,'owner').visible,false);
  assert.equal(grantsAccess([{...core,capabilities:off},pack('enabled',rw)],'owner').visible,false,'the pack depends on core');
  assert.equal(grantsAccess([pack('enabled',rw)],'owner').visible,false);
  assert.equal(grantsAccess([core,pack('enabled',rw)],null).writable,false);
  assert.equal(grantsAccess([{...core,capabilities:{read:true,write:false,export:false}},pack('enabled',rw)],'owner').writable,false,'writes need core write too');
  assert.equal(grantsAccess([core,pack('enabled',['read','write'])],'staff').writable,true,'capabilities may also be a list');
  assert.equal(grantsAccess(undefined,'owner').visible,false);
});

// ---------------------------------------------------------------------------------------------------------------
// Labels, the stage graph and evidence rules.
// ---------------------------------------------------------------------------------------------------------------

test('stage graph offers only the next stages the role is allowed, with the route each one uses',()=>{
  const staff={writable:true,admin:false},admin={writable:true,admin:true},names=(item,access)=>allowedNextStages(item,access).map(entry=>entry.to);
  assert.deepEqual(names(grant({stage:'prospect'}),staff),['preparing','submitted','closed']);
  assert.deepEqual(names(grant({stage:'preparing'}),staff),['prospect','submitted','closed']);
  assert.deepEqual(names(grant({stage:'submitted'}),staff),['preparing','awarded','declined','closed']);
  assert.deepEqual(names(grant({stage:'awarded'}),staff),['closed']);
  assert.deepEqual(names(grant({stage:'awarded'}),admin),['closed','submitted']);
  assert.deepEqual(names(grant({stage:'declined'}),staff),[]);
  assert.deepEqual(names(grant({stage:'declined'}),admin),['submitted']);
  assert.deepEqual(names(grant({stage:'closed',awardedCents:null}),admin),['preparing'],'a pre-award close can only go back to preparing');
  assert.deepEqual(names(grant({stage:'closed',awardedCents:500}),admin),['awarded'],'a closed award can only be reopened to awarded');
  assert.deepEqual(names(grant({stage:'closed',awardedCents:500}),staff),[]);
  assert.deepEqual(names(grant({stage:'prospect'}),{writable:false,admin:false}),[],'a read-only workspace is offered nothing');
  const routes=Object.fromEntries(allowedNextStages(grant({stage:'awarded'}),admin).map(entry=>[entry.to,entry.route]));
  assert.deepEqual(routes,{closed:'stage',submitted:'reopen'});
  assert.equal(allowedNextStages(grant({stage:'declined'}),admin)[0].route,'reopen');
});

test('every transition states its required fields and reason rule from the contract',()=>{
  const by=(from,to,access={writable:true,admin:true},extra={})=>allowedNextStages(grant({stage:from,...extra}),access).find(entry=>entry.to===to);
  assert.deepEqual([by('prospect','preparing').reason,by('prospect','preparing').fields],['none',[]]);
  assert.deepEqual([by('preparing','prospect').reason,by('preparing','prospect').fields],['required',[]]);
  assert.deepEqual([by('prospect','submitted').reason,by('prospect','submitted').fields],['none',['submittedOn']]);
  assert.deepEqual([by('submitted','preparing').reason],['required']);
  assert.deepEqual([by('submitted','awarded').fields],[['decisionDate','awardedCents','awardPeriodStart','awardPeriodEnd']]);
  assert.deepEqual([by('submitted','declined').reason,by('submitted','declined').fields],['optional',['decisionDate']]);
  assert.deepEqual([by('submitted','closed').reason,by('awarded','closed').reason],['required','required']);
  for(const [from,to] of [['declined','submitted'],['awarded','submitted']])assert.equal(by(from,to).reason,'required',`${from} to ${to} is a reopen with a reason`);
  assert.deepEqual(NEXT_STAGES.prospect.map(entry=>entry.to),['preparing','submitted','closed']);
  assert.deepEqual(GRANT_STAGES.map(item=>item.value),['prospect','preparing','submitted','awarded','declined','closed']);
});

test('evidence offered for a milestone matches its kind, is final or submitted, unarchived and visible to the role',()=>{
  assert.deepEqual(KIND_CATEGORY,{application:'proposal',report:'report',agreement:'agreement'});
  assert.deepEqual(DOCUMENT_CATEGORIES.map(item=>item.value),['proposal','report','agreement','other']);
  const docs=[doc({documentId:ID(1)}),doc({documentId:ID(2),docStatus:'draft'}),doc({documentId:ID(3),category:'agreement'}),doc({documentId:ID(4),archived:{at:'2026-12-02T00:00:00Z',byIdentityId:ME,reason:'Replaced'}}),
    doc({documentId:ID(5),docStatus:'submitted'}),doc({documentId:ID(6),visibility:'admin'}),doc({documentId:ID(7),category:'other'})];
  assert.deepEqual(eligibleEvidence(docs,{kind:'report'},{admin:false}).map(item=>item.documentId),[ID(1),ID(5)]);
  assert.deepEqual(eligibleEvidence(docs,{kind:'report'},{admin:true}).map(item=>item.documentId),[ID(1),ID(5),ID(6)]);
  assert.deepEqual(eligibleEvidence(docs,{kind:'agreement'},{admin:false}).map(item=>item.documentId),[ID(3)]);
  assert.deepEqual(eligibleEvidence(docs,{kind:'application'},{admin:true}),[]);
  assert.deepEqual(eligibleEvidence(null,{kind:'report'},{admin:true}),[]);
});

test('owners offered for a milestone are active staff-or-above members only',()=>{
  assert.deepEqual(eligibleOwners(members).map(item=>item.identityId),[ME,OWNER2]);
  assert.deepEqual(eligibleOwners(undefined),[]);
});

test('overdue is conveyed by a rule on open milestones and event actions read as plain words',()=>{
  assert.equal(isOverdue(milestone({dueDate:'2026-12-10'}),'2026-12-11'),true);
  assert.equal(isOverdue(milestone({dueDate:'2026-12-11'}),'2026-12-11'),false);
  assert.equal(isOverdue(milestone({dueDate:'2026-12-10',status:'completed'}),'2026-12-11'),false);
  assert.equal(eventLabel('grant.stage_changed'),'Stage changed');
  assert.equal(eventLabel('something.new_thing'),'Something new thing');
  assert.equal(eventLabel(undefined),'Change recorded');
});

test('calendar month maths is exact across leap years and year ends',()=>{
  assert.deepEqual(monthBounds('2026-12'),{from:'2026-12-01',to:'2026-12-31'});
  assert.deepEqual(monthBounds('2028-02'),{from:'2028-02-01',to:'2028-02-29'});
  assert.deepEqual(monthBounds('2027-02'),{from:'2027-02-01',to:'2027-02-28'});
  assert.equal(shiftMonth('2026-12',1),'2027-01');assert.equal(shiftMonth('2026-01',-1),'2025-12');assert.equal(shiftMonth('2026-05',0),'2026-05');
  assert.equal(monthLabel('2026-12'),'December 2026');assert.equal(monthLabel('2027-01'),'January 2027');
  assert.equal(addDays('2026-12-11',-365),'2025-12-11');assert.equal(addDays('2026-03-01',-1),'2026-02-28');assert.equal(addDays('2026-12-31',1),'2027-01-01');
});

// ---------------------------------------------------------------------------------------------------------------
// API wrapper: every route, body and unwrapping.
// ---------------------------------------------------------------------------------------------------------------

const refusal=(status,message,code='REQUEST_REFUSED')=>Object.assign(new Error(message),{status,code,name:'ProductionApiError'});
const queryOf=path=>Object.fromEntries(new URLSearchParams(path.split('?')[1]||''));
function stubClient(routes){
  const calls=[];
  return {calls,request:async(path,options={})=>{
    calls.push({path,method:options.method||'GET',body:options.body,signal:options.signal});
    const key=`${options.method||'GET'} ${path.split('?')[0]}`,handler=routes[key];
    if(handler===undefined)throw Object.assign(new Error(`Unexpected ${key}`),{status:404});
    const value=typeof handler==='function'?handler(path,options):handler;
    if(value instanceof Error)throw value;
    return value;
  }};
}

test('the API wrapper unwraps every response and sends the exact routes and bodies the contract defines',async()=>{
  const item=grant(),part=milestone(),paper=doc(),gl=link(),rec=reconciliation();
  const client=stubClient({
    'GET /grants':{grants:[item],nextCursor:'abc'},
    'POST /grants':{grant:item},
    [`GET /grants/${item.grantId}`]:detail(),
    [`PATCH /grants/${item.grantId}`]:{grant:{...item,version:5}},
    [`POST /grants/${item.grantId}/stage`]:{grant:{...item,stage:'closed'}},
    [`POST /grants/${item.grantId}/reopen`]:{grant:{...item,stage:'awarded'}},
    [`POST /grants/${item.grantId}/award`]:{grant:{...item,awardedCents:2100000}},
    [`POST /grants/${item.grantId}/documents`]:{document:paper},
    [`POST /grants/documents/${paper.documentId}/archive`]:{document:{...paper,archived:{at:'x',byIdentityId:ME,reason:'r'}}},
    'GET /grants/milestones':{milestones:[part],nextCursor:null},
    [`GET /grants/milestones/${part.milestoneId}`]:{milestone:part,events:[event()]},
    [`POST /grants/${item.grantId}/milestones`]:{milestone:part},
    [`PATCH /grants/milestones/${part.milestoneId}`]:{milestone:{...part,version:3}},
    [`POST /grants/milestones/${part.milestoneId}/complete`]:{milestone:{...part,status:'completed'}},
    [`POST /grants/milestones/${part.milestoneId}/reopen`]:{milestone:part},
    [`POST /grants/${item.grantId}/gift-links`]:{giftLink:gl},
    [`POST /grants/gift-links/${gl.linkId}/unlink`]:{giftLink:{...gl,unlinked:{at:'x',byIdentityId:ME,reason:'r'}}},
    [`GET /grants/${item.grantId}/reconciliation`]:rec,
    'GET /grants/summary':{asOf:'2026-12-11',pipeline:[],decisionsLast365:[],milestones:{open:1,overdue:0,dueNext30:1,completedLast30:0},upcoming:[]},
    'GET /crm/members':{members}
  }),api=createGrantsApi(client);
  const page=await api.listGrants({stage:'awarded',funderPartyId:FUNDER,deadlineFrom:'2026-01-01',deadlineTo:'',limit:25,cursor:'abc'});
  assert.deepEqual([page.grants.length,page.nextCursor],[1,'abc']);
  assert.deepEqual(queryOf(client.calls.at(-1).path),{stage:'awarded',funderPartyId:FUNDER,deadlineFrom:'2026-01-01',limit:'25',cursor:'abc'},'empty filters are omitted');
  assert.equal((await api.listGrants({})).nextCursor,'abc');
  assert.equal((await api.createGrant({name:'x'})).grantId,item.grantId);
  const full=await api.getGrant(item.grantId);
  assert.deepEqual([full.grant.grantId,full.milestones.length,full.documents.length,full.giftLinks.length,full.events.length,full.eventsTruncated],[item.grantId,1,1,1,1,false]);
  assert.equal((await api.updateGrant(item.grantId,{expectedVersion:4,name:'y'})).version,5);
  assert.equal((await api.changeStage(item.grantId,{expectedVersion:4,toStage:'closed',reason:'Done'})).stage,'closed');
  assert.deepEqual(client.calls.at(-1).body,{expectedVersion:4,toStage:'closed',reason:'Done'});
  assert.equal((await api.reopenGrant(item.grantId,{expectedVersion:4,toStage:'awarded',reason:'Mistake'})).stage,'awarded');
  assert.equal((await api.amendAward(item.grantId,{expectedVersion:4,awardedCents:2100000,reason:'Increase'})).awardedCents,2100000);
  assert.equal((await api.addDocument(item.grantId,{title:'t'})).documentId,paper.documentId);
  assert.equal((await api.archiveDocument(paper.documentId,{expectedVersion:1,reason:'r'})).archived.reason,'r');
  assert.equal((await api.listMilestones({from:'2026-12-01',to:'2026-12-31',ownerIdentityId:ME,status:'open',limit:100})).milestones.length,1);
  assert.deepEqual(queryOf(client.calls.at(-1).path),{from:'2026-12-01',to:'2026-12-31',ownerIdentityId:ME,status:'open',limit:'100'});
  assert.deepEqual((await api.getMilestone(part.milestoneId)).events.length,1);
  assert.equal((await api.createMilestone(item.grantId,{name:'m'})).milestoneId,part.milestoneId);
  assert.equal((await api.updateMilestone(part.milestoneId,{expectedVersion:2})).version,3);
  assert.equal((await api.completeMilestone(part.milestoneId,{expectedVersion:2})).status,'completed');
  assert.equal((await api.reopenMilestone(part.milestoneId,{expectedVersion:3,reason:'r'})).milestoneId,part.milestoneId);
  assert.equal((await api.linkGift(item.grantId,{giftId:ID(500),expectedGiftVersion:3,expectedGrantVersion:4})).linkId,gl.linkId);
  assert.deepEqual(client.calls.at(-1).body,{giftId:ID(500),expectedGiftVersion:3,expectedGrantVersion:4});
  assert.equal((await api.unlinkGift(gl.linkId,{expectedVersion:1,reason:'r'})).unlinked.reason,'r');
  assert.equal((await api.getReconciliation(item.grantId,{asOf:'2026-12-11'})).balanceCents,1250000);
  assert.equal(queryOf(client.calls.at(-1).path).asOf,'2026-12-11');
  assert.equal((await api.getSummary()).milestones.open,1);
  assert.deepEqual((await api.listMembers()).map(entry=>entry.identityId),[ME,OWNER2,ID(4)]);
  for(const call of client.calls)assert.ok(call.path.startsWith('/grants')||call.path==='/crm/members',call.path);
});

test('the API wrapper tolerates a wrapped reconciliation and empty detail arrays',async()=>{
  const client=stubClient({[`GET /grants/${ID(100)}`]:{grant:grant()},[`GET /grants/${ID(100)}/reconciliation`]:{reconciliation:reconciliation({available:false})}}),api=createGrantsApi(client);
  const bare=await api.getGrant(ID(100));
  assert.deepEqual([bare.milestones,bare.documents,bare.giftLinks,bare.events,bare.eventsTruncated],[[],[],[],[],false]);
  assert.equal((await api.getReconciliation(ID(100))).available,false);
});

test('errors classify into conflict, forbidden, unavailable, not-found and validation outcomes with grants wording',()=>{
  assert.equal(describeGrantsError(refusal(409,'x')).kind,'conflict');
  assert.match(describeGrantsError(refusal(409,'x')).message,/This record changed; reload/);
  assert.deepEqual([describeGrantsError(refusal(404,'x')).kind,describeGrantsError(refusal(404,'x')).message],['not-found','Not found or not available to your role.']);
  assert.deepEqual([describeGrantsError(refusal(403,'x','MODULE_UNAVAILABLE')).kind,describeGrantsError(refusal(403,'x','MODULE_UNAVAILABLE')).message],['unavailable','Grants is not available for this organization.']);
  assert.equal(describeGrantsError(refusal(403,'Recent authentication is required.','SIGN_IN_AGAIN')).kind,'reauth');
  assert.equal(describeGrantsError(refusal(403,'nope')).kind,'forbidden');
  assert.deepEqual([describeGrantsError(refusal(400,'Amount is invalid.')).kind,describeGrantsError(refusal(400,'Amount is invalid.')).message],['invalid','Amount is invalid.']);
  assert.equal(describeGrantsError(Object.assign(new Error('offline'),{code:'NETWORK_ERROR',status:0})).kind,'network');
  assert.equal(describeGrantsError(Object.assign(new Error('a'),{name:'AbortError'})).kind,'aborted');
  assert.equal(describeGrantsError(new Error('boom')).kind,'error');
});

test('money entered for an award is parsed through the shared exact parser, never a float',()=>{
  assert.deepEqual(parseMoneyToCents('20000.05'),{ok:true,cents:2000005});
  assert.equal(parseMoneyToCents('0.1').cents+parseMoneyToCents('0.2').cents,parseMoneyToCents('0.30').cents);
  assert.equal(parseMoneyToCents('10000000000.01').ok,false);
});


// ---------------------------------------------------------------------------------------------------------------
// The shared form dialog: native dialog, validation before any request, focus on the first invalid field.
// ---------------------------------------------------------------------------------------------------------------

const formOf=tree=>find(tree,node=>node.type==='form');
const type=(tree,name,value)=>named(tree,name).props.onChange({target:{name,value,type:'text',checked:false}});
const check=(tree,name,checked)=>named(tree,name).props.onChange({target:{name,value:'',type:'checkbox',checked}});
const submit=async(tree)=>{await formOf(tree).props.onSubmit({preventDefault(){}});await flush();};
const reasonField={name:'reason',label:'Reason',type:'textarea',required:true,maxLength:2000};

test('the form dialog validates before sending, keeps focus on the first invalid field and shows a reload action on conflict',async()=>{
  const sent=[];let fail=null;
  const props={title:'Test action',submitLabel:'Do it',idPrefix:'gr-test',fields:[reasonField,{name:'amount',label:'Amount',type:'money',required:true}],onClose(){},onReload(){},
    onSubmit:async values=>{if(fail)throw fail;sent.push(values);}};
  const h=hookHarness('src/production/GrantsFormDialog.jsx');
  let tree=h.render(props);
  assert.equal(tree.props.title,'Test action');assert.equal(formOf(tree).props['aria-label'],'Test action');assert.equal(formOf(tree).props.noValidate,true);
  await submit(tree);tree=h.render(props);
  assert.equal(sent.length,0,'an empty form is refused before any request');
  assert.equal(named(tree,'reason').props['aria-invalid'],'true');assert.match(textOf(tree),/Reason is required\./);assert.match(textOf(tree),/Amount is required\./);
  assert.ok(h.effects().some(effect=>Array.isArray(effect.deps)&&effect.deps.length===1),'a failed submit bumps the tick that moves focus to the first invalid control');
  type(tree,'reason','Because');type(tree,'amount','12.50');tree=h.render(props);
  await submit(tree);tree=h.render(props);
  assert.deepEqual(sent,[{reason:'Because',amount:1250}],'money is cleaned to exact integer cents');
  fail=Object.assign(new Error('changed'),{status:409});await submit(tree);tree=h.render(props);
  assert.match(textOf(tree),/This record changed; reload/);assert.ok(buttonLabelled(tree,'Reload'));
});

const buttonLabelled=(tree,label)=>find(tree,node=>node.type==='button'&&textOf(node).trim()===label);

test('the form dialog can derive its fields from the current values, carry an intro and block submit with a stated reason',async()=>{
  const props={title:'Dynamic',submitLabel:'Go',idPrefix:'gr-dyn',onClose(){},onSubmit:async()=>{},intro:()=>React.createElement('p',null,'Read this first'),blocked:'Nothing can be chosen yet.',
    fields:values=>[{name:'pick',label:'Pick',type:'select',required:true,options:[{value:'a',label:'A'}],placeholder:'Choose'},...(values.pick==='a'?[{name:'extra',label:'Extra',type:'text',required:true}]:[])]};
  const h=hookHarness('src/production/GrantsFormDialog.jsx');
  let tree=h.render(props);
  assert.equal(named(tree,'extra'),null);assert.match(textOf(tree),/Read this first/);assert.match(textOf(tree),/Nothing can be chosen yet\./);
  assert.equal(buttonLabelled(tree,'Go').props.disabled,true,'a blocked dialog cannot submit');
  type(tree,'pick','a');tree=h.render(props);
  assert.ok(named(tree,'extra'),'a chosen value reveals its follow-up field');
});

// ---------------------------------------------------------------------------------------------------------------
// Funder picker: organizations only, never a create action.
// ---------------------------------------------------------------------------------------------------------------

const searchResult=[{partyId:ID(10),displayName:'Riverbend Community Fund (Synthetic)',partyType:'organization'},{partyId:ID(11),displayName:'Morgan Rivera (Synthetic)',partyType:'person'},
  {partyId:ID(12),displayName:'Harbor Trust (Synthetic)',partyType:'organization'}];

test('the funder picker searches parties but shows only organizations and offers no way to create one',async()=>{
  const client=stubClient({'GET /crm/parties':{parties:searchResult}}),h=hookHarness('src/production/GrantsFunderPicker.jsx'),picked=[];
  const props={client,value:null,onChange:value=>picked.push(value),delay:0,inputId:'gr-funder'};
  let tree=h.render(props);
  const input=find(tree,node=>node.type==='input');
  assert.equal(input.props['aria-required'],'true');assert.match(textOf(tree),/Funder/);
  input.props.onChange({target:{value:'riv'}});tree=h.render(props);
  h.effects().at(-1).fn();await flush();tree=h.render(props);
  assert.match(client.calls[0].path,/^\/crm\/parties\?/);assert.equal(queryOf(client.calls[0].path).search,'riv');assert.equal(queryOf(client.calls[0].path).type,'organization');
  assert.equal(queryOf(client.calls[0].path).excludeMerged,'true','merged records are left out before the limit');
  const text=textOf(tree);
  assert.match(text,/Riverbend Community Fund/);assert.match(text,/Harbor Trust/);assert.doesNotMatch(text,/Morgan Rivera/,'a person can never be a funder');
  assert.doesNotMatch(renderToStaticMarkup(tree),/Create|Add (a )?(funder|organization)|New organization/i);
  const link=find(tree,node=>node.type==='a');assert.match(link.props.href,/view=people/);assert.match(textOf(link),/People & organizations/);
  find(tree,node=>node.type==='button'&&/Harbor Trust/.test(textOf(node))).props.onClick();
  assert.deepEqual(picked,[{partyId:ID(12),displayName:'Harbor Trust (Synthetic)',partyType:'organization'}]);
});

test('a chosen funder is shown by name with a change action, and a search with no organizations says so',async()=>{
  const chosen=html(bundle('src/production/GrantsFunderPicker.jsx').default,{client:stubClient({}),value:{partyId:ID(10),displayName:'Riverbend Community Fund (Synthetic)'},onChange(){}});
  assert.match(chosen,/Riverbend Community Fund/);assert.match(chosen,/Change funder/);
  assert.equal(html(bundle('src/production/GrantsFunderPicker.jsx').default,{client:stubClient({}),value:{partyId:ID(10),displayName:'X'},disabled:true,onChange(){}}).includes('Change funder'),false);
  const client=stubClient({'GET /crm/parties':{parties:[searchResult[1]]}}),h=hookHarness('src/production/GrantsFunderPicker.jsx'),props={client,value:null,onChange(){},delay:0};
  let tree=h.render(props);find(tree,node=>node.type==='input').props.onChange({target:{value:'mor'}});tree=h.render(props);
  h.effects().at(-1).fn();await flush();tree=h.render(props);
  assert.match(textOf(tree),/No matching organizations/);
});

// ---------------------------------------------------------------------------------------------------------------
// Stage dialog: only allowed moves, conditional fields, exact money, reopen route, award amendment.
// ---------------------------------------------------------------------------------------------------------------

const stageProps=(client,extra={})=>({client,grant:grant({stage:'submitted',decisionDate:null,awardedCents:null,awardPeriodStart:null,awardPeriodEnd:null}),access:{writable:true,admin:false},
  today:'2026-12-11',locale:'en-US',linkedCents:0,onClose(){},onDone(){},onReload(){},...extra});
const fieldNames=(dialog,values={})=>dialog.props.fields(values).map(spec=>spec.name);
const specNamed=(dialog,values,name)=>dialog.props.fields(values).find(spec=>spec.name===name);

test('the stage dialog offers only the moves the role may make and reveals fields for the chosen move',()=>{
  const staff=hookHarness('src/production/GrantsStageDialog.jsx').render(stageProps(stubClient({})));
  assert.deepEqual(specNamed(staff,{},'toStage').options.map(option=>option.value),['preparing','awarded','declined','closed']);
  assert.deepEqual(fieldNames(staff,{}),['toStage']);
  assert.deepEqual(fieldNames(staff,{toStage:'awarded'}),['toStage','decisionDate','awardedCents','awardPeriodStart','awardPeriodEnd']);
  assert.deepEqual(fieldNames(staff,{toStage:'declined'}),['toStage','decisionDate','reason']);
  assert.equal(specNamed(staff,{toStage:'declined'},'reason').required,false,'a decline reason is optional');
  assert.equal(specNamed(staff,{toStage:'closed'},'reason').required,true);
  assert.equal(specNamed(staff,{toStage:'awarded'},'decisionDate').min,'2026-09-20','a decision cannot precede submission');
  assert.equal(specNamed(staff,{toStage:'awarded'},'decisionDate').max,'2026-12-11','a decision cannot be in the future');
  assert.equal(specNamed(staff,{toStage:'awarded'},'awardedCents').type,'money');
  const prospect=hookHarness('src/production/GrantsStageDialog.jsx').render(stageProps(stubClient({}),{grant:grant({stage:'prospect',submittedOn:null})}));
  assert.deepEqual(fieldNames(prospect,{toStage:'submitted'}),['toStage','submittedOn']);
  assert.equal(specNamed(prospect,{toStage:'submitted'},'submittedOn').max,'2026-12-11');
  const admin=hookHarness('src/production/GrantsStageDialog.jsx').render(stageProps(stubClient({}),{grant:grant({stage:'awarded'}),access:{writable:true,admin:true}}));
  assert.deepEqual(specNamed(admin,{},'toStage').options.map(option=>option.value),['closed','submitted']);
  assert.match(admin.props.title,/stage/i);
});

test('recording an award sends exact integer cents and only the fields that move needs',async()=>{
  const done=[],client=stubClient({[`POST /grants/${ID(100)}/stage`]:{grant:grant({stage:'awarded',version:5})}}),props=stageProps(client,{onDone:(message,updated)=>done.push([message,updated.stage])});
  const dialog=hookHarness('src/production/GrantsStageDialog.jsx').render(props);
  await dialog.props.onSubmit({toStage:'awarded',decisionDate:'2026-12-01',awardedCents:parseMoneyToCents('20000.05').cents,awardPeriodStart:'2027-01-01',awardPeriodEnd:'2027-12-31',reason:''});
  assert.deepEqual(client.calls[0].body,{expectedVersion:4,toStage:'awarded',decisionDate:'2026-12-01',awardedCents:2000005,awardPeriodStart:'2027-01-01',awardPeriodEnd:'2027-12-31'});
  assert.deepEqual(done,[['Stage changed to Awarded.','awarded']]);
  await dialog.props.onSubmit({toStage:'closed',reason:'Funder withdrew the call',awardedCents:null});
  assert.deepEqual(client.calls[1].body,{expectedVersion:4,toStage:'closed',reason:'Funder withdrew the call'});
});

test('an award period needs both dates in order, and reopen moves use the reopen route with a reason',async()=>{
  const dialog=hookHarness('src/production/GrantsStageDialog.jsx').render(stageProps(stubClient({})));
  const end=specNamed(dialog,{toStage:'awarded'},'awardPeriodEnd'),start=specNamed(dialog,{toStage:'awarded'},'awardPeriodStart');
  assert.match(end.validate('',{awardPeriodStart:'2027-01-01',awardPeriodEnd:''}),/end date/i);assert.match(start.validate('',{awardPeriodStart:'',awardPeriodEnd:'2027-12-31'}),/start date/i);
  assert.match(end.validate('2026-12-31',{awardPeriodStart:'2027-01-01',awardPeriodEnd:'2026-12-31'}),/on or after/i);
  assert.ok(!end.validate('2027-12-31',{awardPeriodStart:'2027-01-01',awardPeriodEnd:'2027-12-31'}));assert.ok(!end.validate('',{awardPeriodStart:'',awardPeriodEnd:''}));
  const client=stubClient({[`POST /grants/${ID(100)}/reopen`]:{grant:grant({stage:'submitted',version:5})}}),done=[];
  const reopen=hookHarness('src/production/GrantsStageDialog.jsx').render(stageProps(client,{grant:grant({stage:'declined'}),access:{writable:true,admin:true},onDone:message=>done.push(message)}));
  await reopen.props.onSubmit({toStage:'submitted',reason:'Funder asked us to resubmit'});
  assert.equal(client.calls[0].path,`/grants/${ID(100)}/reopen`);assert.deepEqual(client.calls[0].body,{expectedVersion:4,toStage:'submitted',reason:'Funder asked us to resubmit'});assert.deepEqual(done,['Stage changed to Submitted.']);
});

test('closing an awarded grant with open milestones warns before the server refuses',()=>{
  const dialog=hookHarness('src/production/GrantsStageDialog.jsx').render(stageProps(stubClient({}),{grant:grant({stage:'awarded',openMilestoneCount:2})}));
  assert.equal(dialog.props.intro({toStage:'submitted'}),null);
  assert.match(renderToStaticMarkup(dialog.props.intro({toStage:'closed'})),/2 open milestones/);
  assert.equal(hookHarness('src/production/GrantsStageDialog.jsx').render(stageProps(stubClient({}),{grant:grant({stage:'awarded',openMilestoneCount:0})})).props.intro({toStage:'closed'}),null);
});

test('amending an award refuses an amount below what is already linked and sends the amendment body',async()=>{
  const client=stubClient({[`POST /grants/${ID(100)}/award`]:{grant:grant({awardedCents:2100000,version:5})}}),done=[];
  const props=stageProps(client,{mode:'award',grant:grant({stage:'awarded'}),linkedCents:750000,onDone:message=>done.push(message)}),dialog=hookHarness('src/production/GrantsStageDialog.jsx').render(props);
  assert.match(dialog.props.title,/award/i);assert.deepEqual(fieldNames(dialog,{}),['awardedCents','reason','awardPeriodStart','awardPeriodEnd']);
  const money=specNamed(dialog,{},'awardedCents');
  assert.equal(money.value,'20000.00','the field starts from the current award');
  assert.match(money.validate(700000,{}),/\$7,500\.00 already linked/);assert.ok(!money.validate(750000,{}));
  await dialog.props.onSubmit({awardedCents:2100000,reason:'Funder topped up',awardPeriodStart:'',awardPeriodEnd:''});
  assert.deepEqual(client.calls[0].body,{expectedVersion:4,awardedCents:2100000,reason:'Funder topped up'});assert.deepEqual(done,['Award amended.']);
});

// ---------------------------------------------------------------------------------------------------------------
// Milestone dialogs.
// ---------------------------------------------------------------------------------------------------------------

const docs=[doc(),doc({documentId:ID(301),title:'Agreement signed',category:'agreement'}),doc({documentId:ID(302),title:'Draft report',docStatus:'draft'}),doc({documentId:ID(303),title:'Admin report',visibility:'admin'})];
const mileProps=(client,extra={})=>({client,grant:grant(),milestone:milestone(),members,documents:docs,access:{writable:true,admin:false},today:'2026-12-11',locale:'en-US',onClose(){},onDone(){},onReload(){},...extra});

test('the complete dialog offers only matching final or submitted evidence, needs a reference and a confirmation, and sends the contract body',async()=>{
  const done=[],client=stubClient({[`POST /grants/milestones/${ID(200)}/complete`]:{milestone:milestone({status:'completed',version:3})}});
  const h=hookHarness('src/production/GrantsMilestoneDialogs.jsx');
  const dialog=h.render(mileProps(client,{onDone:message=>done.push(message)}),'MilestoneCompleteDialog');
  const pick=specNamed(dialog,{},'documentId');
  assert.deepEqual(pick.options.map(option=>option.value),[ID(300)],'a draft, a different category and an admin-only document are not offered to staff');
  assert.match(pick.options[0].label,/Interim report draft/);
  const chosen=dialog.props.fields({documentId:ID(300)});
  assert.equal(chosen.find(spec=>spec.name==='completedOn').min,'2026-12-01','completion cannot precede the evidence date');
  assert.equal(chosen.find(spec=>spec.name==='completedOn').max,'2026-12-11');
  const confirm=chosen.find(spec=>spec.name==='confirmed');
  assert.deepEqual([confirm.type,Boolean(confirm.mustBeTrue)],['checkbox',true]);assert.match(confirm.label,/I confirm/);
  assert.equal(chosen.find(spec=>spec.name==='reference').required,true);
  assert.deepEqual(h.render(mileProps(client,{access:{writable:true,admin:true}}),'MilestoneCompleteDialog').props.fields({}).find(spec=>spec.name==='documentId').options.map(option=>option.value),[ID(300),ID(303)]);
  await dialog.props.onSubmit({documentId:ID(300),completedOn:'2026-12-05',reference:'Filed with the funder portal',confirmed:true});
  assert.deepEqual(client.calls[0].body,{expectedVersion:2,expectedGrantVersion:4,completedOn:'2026-12-05',documentId:ID(300),reference:'Filed with the funder portal',confirmed:true});
  assert.deepEqual(done,['Milestone completed.']);
  const none=h.render(mileProps(client,{documents:[doc({docStatus:'draft'})]}),'MilestoneCompleteDialog');
  assert.match(none.props.blocked,/Register a final or submitted report document first/);
});

test('milestone create and edit send grant and milestone versions, eligible owners only, and clear a reminder with null',async()=>{
  const done=[],client=stubClient({[`POST /grants/${ID(100)}/milestones`]:{milestone:milestone()},[`PATCH /grants/milestones/${ID(200)}`]:{milestone:milestone({version:3})}});
  const h=hookHarness('src/production/GrantsMilestoneDialogs.jsx'),create=h.render(mileProps(client,{milestone:null,onDone:message=>done.push(message)}),'MilestoneFormDialog');
  assert.match(create.props.title,/Add milestone/);
  assert.deepEqual(specNamed(create,{},'ownerIdentityId').options.map(option=>option.value),[ME,OWNER2],'a viewer cannot own a milestone');
  assert.equal(specNamed(create,{},'reminderDaysBefore').max,90);
  await create.props.onSubmit({name:'Final report',kind:'report',dueDate:'2027-06-30',ownerIdentityId:OWNER2,reminderDaysBefore:''});
  assert.deepEqual(client.calls[0].body,{expectedGrantVersion:4,name:'Final report',kind:'report',dueDate:'2027-06-30',ownerIdentityId:OWNER2});
  await create.props.onSubmit({name:'Final report',kind:'report',dueDate:'2027-06-30',ownerIdentityId:OWNER2,reminderDaysBefore:14});
  assert.equal(client.calls[1].body.reminderDaysBefore,14);
  const edit=h.render(mileProps(client,{onDone:message=>done.push(message)}),'MilestoneFormDialog');
  assert.match(edit.props.title,/Edit milestone/);assert.equal(specNamed(edit,{},'name').value,'Interim report');assert.equal(specNamed(edit,{},'reminderDaysBefore').value,'7');
  await edit.props.onSubmit({name:'Interim report',kind:'report',dueDate:'2026-12-20',ownerIdentityId:ME,reminderDaysBefore:''});
  assert.deepEqual(client.calls[2].body,{expectedVersion:2,expectedGrantVersion:4,reminderDaysBefore:null});
  await edit.props.onSubmit({name:'Interim report',kind:'report',dueDate:'2026-12-20',ownerIdentityId:ME,reminderDaysBefore:7});
  assert.equal(client.calls.length,3,'an unchanged edit sends nothing');
  assert.deepEqual(done,['Milestone added.','Milestone added.','Milestone changed.','No changes to save.']);
});

test('reopening a milestone needs a reason and sends the milestone version',async()=>{
  const client=stubClient({[`POST /grants/milestones/${ID(200)}/reopen`]:{milestone:milestone()}}),done=[];
  const dialog=hookHarness('src/production/GrantsMilestoneDialogs.jsx').render(mileProps(client,{milestone:milestone({status:'completed',version:3}),onDone:message=>done.push(message)}),'MilestoneReopenDialog');
  assert.equal(dialog.props.fields.find(spec=>spec.name==='reason').required,true);
  await dialog.props.onSubmit({reason:'Wrong evidence attached'});
  assert.deepEqual(client.calls[0].body,{expectedVersion:3,reason:'Wrong evidence attached'});assert.deepEqual(done,['Milestone reopened.']);
});

// ---------------------------------------------------------------------------------------------------------------
// Document dialogs: external evidence by default, object revisions as an advanced path, no checksum ever sent for objects.
// ---------------------------------------------------------------------------------------------------------------

const docProps=(client,extra={})=>({client,grant:grant(),documents:docs,access:{writable:true,admin:false},today:'2026-12-11',locale:'en-US',onClose(){},onDone(){},onReload(){},...extra});

test('registering external evidence validates the checksum and sends only the fields for that source',async()=>{
  const client=stubClient({[`POST /grants/${ID(100)}/documents`]:{document:doc()}}),done=[];
  const h=hookHarness('src/production/GrantsDocumentDialog.jsx'),dialog=h.render(docProps(client,{onDone:message=>done.push(message)}),'DocumentRegisterDialog');
  assert.match(dialog.props.title,/Register document/);
  const names=values=>dialog.props.fields(values).map(spec=>spec.name);
  assert.deepEqual(names({source:'external'}),['title','category','docStatus','evidenceDate','source','supersedesDocumentId','externalLocation','sha256','fileName','contentType','sizeBytes']);
  assert.deepEqual(names({source:'object'}),['title','category','docStatus','evidenceDate','source','supersedesDocumentId','objectId','objectRevision','fileName','contentType','sizeBytes']);
  assert.equal(dialog.props.fields({}).some(spec=>spec.name==='visibility'),false,'staff cannot mark a document owner-and-admin only');
  const adminDialog=h.render(docProps(client,{access:{writable:true,admin:true},onDone:message=>done.push(message)}),'DocumentRegisterDialog');
  assert.deepEqual(adminDialog.props.fields({}).find(spec=>spec.name==='visibility').options.map(option=>option.value),['staff','admin']);
  const sha=dialog.props.fields({source:'external'}).find(spec=>spec.name==='sha256');
  assert.match(sha.validate('abc',{}),/64/);assert.ok(!sha.validate('A'.repeat(64),{}),'upper case hex is normalised, not refused');assert.match(sha.validate('g'.repeat(64),{}),/64/);
  assert.equal(dialog.props.fields({}).find(spec=>spec.name==='evidenceDate').max,'2026-12-11');
  await dialog.props.onSubmit({title:'Signed agreement',category:'agreement',docStatus:'final',evidenceDate:'2026-12-02',source:'external',supersedesDocumentId:'',externalLocation:'https://files.example/a.pdf',
    sha256:'B'.repeat(64),fileName:'a.pdf',contentType:'',sizeBytes:2048});
  assert.deepEqual(client.calls[0].body,{title:'Signed agreement',category:'agreement',docStatus:'final',evidenceDate:'2026-12-02',source:'external',externalLocation:'https://files.example/a.pdf',sha256:'b'.repeat(64),fileName:'a.pdf',sizeBytes:2048});
  await adminDialog.props.onSubmit({title:'Board minutes',category:'other',docStatus:'draft',evidenceDate:'2026-12-02',visibility:'admin',source:'object',supersedesDocumentId:ID(300),objectId:'obj-1',objectRevision:2});
  assert.deepEqual(client.calls[1].body,{title:'Board minutes',category:'other',docStatus:'draft',evidenceDate:'2026-12-02',visibility:'admin',source:'object',objectId:'obj-1',objectRevision:2,supersedesDocumentId:ID(300)});
  assert.equal('sha256' in client.calls[1].body,false,'the server reads the checksum from the object catalog');assert.deepEqual(done,['Document registered.','Document registered.']);
});

test('archiving a document needs a reason and states that it cannot be undone',async()=>{
  const client=stubClient({[`POST /grants/documents/${ID(300)}/archive`]:{document:doc()}}),done=[];
  const dialog=hookHarness('src/production/GrantsDocumentDialog.jsx').render(docProps(client,{document:doc({version:2}),onDone:message=>done.push(message)}),'DocumentArchiveDialog');
  assert.match(dialog.props.description,/cannot be undone/);assert.match(dialog.props.description,/completion evidence/);
  assert.equal(dialog.props.fields.find(spec=>spec.name==='reason').required,true);
  await dialog.props.onSubmit({reason:'Superseded by the final version'});
  assert.deepEqual(client.calls[0].body,{expectedVersion:2,reason:'Superseded by the final version'});assert.deepEqual(done,['Document archived.']);
});

// ---------------------------------------------------------------------------------------------------------------
// Gift links: eligible gifts come from Fundraising read-only; the grant service stays the authority.
// ---------------------------------------------------------------------------------------------------------------

const giftRow=(extra={})=>({giftId:ID(500),version:3,partyId:FUNDER,giftDate:'2026-11-20',amountCents:750000,currency:'USD',giftType:'grant',status:'posted',externalRef:'RCF-PAY-1',...extra});

test('the link dialog offers only posted same-currency grant gifts from the funder that are not already linked',async()=>{
  const gifts=[giftRow(),giftRow({giftId:ID(501),giftType:'cash'}),giftRow({giftId:ID(502),currency:'EUR'}),giftRow({giftId:ID(503),status:'voided'}),giftRow({giftId:ID(504),giftDate:'2027-01-02'}),
    giftRow({giftId:ID(505),amountCents:100000,externalRef:null}),giftRow({giftId:ID(506),partyId:ID(99)})],done=[];
  const client=stubClient({'GET /fundraising/gifts':{gifts,nextCursor:null,asOf:'2026-12-11'},[`POST /grants/${ID(100)}/gift-links`]:{giftLink:link()}});
  const h=hookHarness('src/production/GrantsGiftDialogs.jsx'),props={client,grant:grant(),giftLinks:[link({giftId:ID(505)})],today:'2026-12-11',locale:'en-US',onClose(){},onDone:message=>done.push(message),onReload(){},seedGifts:gifts};
  const dialog=h.render(props,'GiftLinkDialog');
  assert.deepEqual(dialog.props.fields.find(spec=>spec.name==='giftId').options.map(option=>option.value),[ID(500)]);
  assert.match(dialog.props.fields.find(spec=>spec.name==='giftId').options[0].label,/2026-11-20 · \$7,500\.00 · RCF-PAY-1/);
  assert.match(renderToStaticMarkup(dialog.props.intro),/\$20,000\.00 awarded/);
  await dialog.props.onSubmit({giftId:ID(500)});
  assert.deepEqual(client.calls.at(-1).body,{giftId:ID(500),expectedGiftVersion:3,expectedGrantVersion:4});assert.deepEqual(done,['Gift linked.']);
  const empty=hookHarness('src/production/GrantsGiftDialogs.jsx').render({...props,seedGifts:[]},'GiftLinkDialog');
  assert.match(empty.props.blocked,/No eligible posted grant gifts/);
});

test('the link dialog loads gifts through the fundraising routes and explains when fundraising is unreadable',async()=>{
  const client=stubClient({'GET /fundraising/gifts':()=>Object.assign(new Error('no'),{status:403})}),h=hookHarness('src/production/GrantsGiftDialogs.jsx');
  const props={client,grant:grant(),giftLinks:[],today:'2026-12-11',locale:'en-US',onClose(){},onDone(){},onReload(){}};
  let dialog=h.render(props,'GiftLinkDialog');
  assert.match(dialog.props.blocked,/Loading/);
  h.effects()[0].fn();await flush();dialog=h.render(props,'GiftLinkDialog');
  const call=client.calls[0];assert.equal(queryOf(call.path).partyId,FUNDER);assert.equal(queryOf(call.path).status,'posted');
  assert.match(dialog.props.blocked,/Fundraising must be readable/);
});

test('unlinking a gift needs a reason and sends the link version',async()=>{
  const client=stubClient({[`POST /grants/gift-links/${ID(400)}/unlink`]:{giftLink:link()}}),done=[];
  const dialog=hookHarness('src/production/GrantsGiftDialogs.jsx').render({client,grant:grant(),link:link({version:2}),today:'2026-12-11',locale:'en-US',onClose(){},onDone:message=>done.push(message),onReload(){}},'GiftUnlinkDialog');
  assert.equal(dialog.props.fields.find(spec=>spec.name==='reason').required,true);
  await dialog.props.onSubmit({reason:'Linked to the wrong award'});
  assert.deepEqual(client.calls[0].body,{expectedVersion:2,reason:'Linked to the wrong award'});assert.deepEqual(done,['Gift unlinked.']);
});

// ---------------------------------------------------------------------------------------------------------------
// Create and edit a grant: organization funder, per-grant currency, money as exact cents, funder and currency locked after preparing.
// ---------------------------------------------------------------------------------------------------------------

const editProps=(client,extra={})=>({client,grant:null,access:{writable:true,admin:false},defaultCurrency:'USD',today:'2026-12-11',locale:'en-US',onClose(){},onDone(){},onReload(){},...extra});

test('a new grant needs an organization funder, a currency, exact money and a deadline, and sends only what was entered',async()=>{
  const done=[],client=stubClient({'POST /grants':{grant:grant({stage:'preparing'})}}),h=hookHarness('src/production/GrantsEditDialog.jsx');
  const dialog=h.render(editProps(client,{onDone:(message,created)=>done.push([message,created.grantId])}));
  assert.match(dialog.props.title,/New grant/);
  assert.deepEqual(fieldNames(dialog),['funderPartyId','name','currency','requestedCents','applicationDeadline','stage','externalRef','notes']);
  assert.deepEqual([specNamed(dialog,{},'funderPartyId').type,specNamed(dialog,{},'funderPartyId').required],['funder',true]);
  assert.equal(specNamed(dialog,{},'currency').value,'USD');assert.match(specNamed(dialog,{},'currency').validate('US',{}),/three letters/i);
  assert.match(specNamed(dialog,{},'currency').validate('U$D',{}),/three letters/i);assert.ok(!specNamed(dialog,{},'currency').validate('eur',{}));
  assert.deepEqual([specNamed(dialog,{},'requestedCents').type,specNamed(dialog,{},'requestedCents').allowZero],['money',true]);
  assert.deepEqual(specNamed(dialog,{},'stage').options.map(option=>option.value),['prospect','preparing']);
  await dialog.props.onSubmit({funderPartyId:{partyId:FUNDER,displayName:'Riverbend'},name:'Literacy programme 2027',currency:'usd',requestedCents:2500050,applicationDeadline:'2027-03-01',stage:'preparing',externalRef:'',notes:''});
  assert.deepEqual(client.calls[0].body,{funderPartyId:FUNDER,name:'Literacy programme 2027',currency:'USD',requestedCents:2500050,applicationDeadline:'2027-03-01',stage:'preparing'});
  assert.deepEqual(done,[['Grant created.',ID(100)]]);
  await dialog.props.onSubmit({funderPartyId:{partyId:FUNDER},name:'N',currency:'USD',requestedCents:0,applicationDeadline:'2027-03-01',stage:'prospect',externalRef:'REF-1',notes:'Some notes'});
  assert.deepEqual(client.calls[1].body,{funderPartyId:FUNDER,name:'N',currency:'USD',requestedCents:0,applicationDeadline:'2027-03-01',stage:'prospect',externalRef:'REF-1',notes:'Some notes'});
});

test('editing a grant sends only changes with the version, clears optional text with null, and locks funder and currency once past preparing',async()=>{
  const done=[],client=stubClient({[`PATCH /grants/${ID(100)}`]:{grant:grant({version:5})}}),h=hookHarness('src/production/GrantsEditDialog.jsx');
  const early=grant({stage:'preparing',submittedOn:null,decisionDate:null,awardedCents:null,awardPeriodStart:null,awardPeriodEnd:null}),dialog=h.render(editProps(client,{grant:early,onDone:message=>done.push(message)}));
  assert.match(dialog.props.title,/Edit grant/);
  assert.deepEqual(fieldNames(dialog),['funderPartyId','name','currency','requestedCents','applicationDeadline','externalRef','notes']);
  assert.equal(specNamed(dialog,{},'requestedCents').value,'25000.50');assert.equal(specNamed(dialog,{},'funderPartyId').value.partyId,FUNDER);
  const values={funderPartyId:{partyId:FUNDER},name:early.name,currency:'USD',requestedCents:2500050,applicationDeadline:early.applicationDeadline,externalRef:early.externalRef,notes:early.notes};
  await dialog.props.onSubmit(values);assert.equal(client.calls.length,0);assert.deepEqual(done,['No changes to save.']);
  await dialog.props.onSubmit({...values,funderPartyId:{partyId:ID(77)},requestedCents:3000000,notes:'',externalRef:'RCF-2'});
  assert.deepEqual(client.calls[0].body,{expectedVersion:4,funderPartyId:ID(77),requestedCents:3000000,notes:null,externalRef:'RCF-2'});assert.equal(done.at(-1),'Grant saved.');
  const late=h.render(editProps(client,{grant:grant({stage:'awarded'})}));
  assert.deepEqual(fieldNames(late),['name','requestedCents','applicationDeadline','externalRef','notes'],'the funder and currency cannot change after preparing');
});

test('the grant currency field refuses currencies without two decimals but keeps the one a grant already has',()=>{
  const h=hookHarness('src/production/GrantsEditDialog.jsx'),client=stubClient({});
  const fresh=h.render(editProps(client));
  for(const code of ['HUF','PKR','IDR','COP'])assert.ok(!specNamed(fresh,{},'currency').validate(code,{}),code);
  for(const code of ['JPY','KRW','kwd','BHD','TND'])assert.match(specNamed(fresh,{},'currency').validate(code,{}),/two decimal places/,code);
  const legacy=h.render(editProps(client,{grant:grant({stage:'preparing',currency:'JPY'})}));
  assert.ok(!specNamed(legacy,{},'currency').validate('JPY',{}));
  assert.match(specNamed(legacy,{},'currency').validate('KWD',{}),/two decimal places/);
});

// ---------------------------------------------------------------------------------------------------------------
// The saved base currency of the workspace.
test('the grant form always accepts the workspace base currency, and both places that open it pass it on',async()=>{
  const form=hookHarness('src/production/GrantsEditDialog.jsx').render(editProps(stubClient({}),{baseCurrency:'JPY'})),spec=specNamed(form,{},'currency');
  assert.ok(!spec.validate('JPY',{}));assert.equal(spec.value,'JPY');
  assert.match(spec.validate('KWD',{}),/two decimal places/);
  const client=stubClient({'GET /grants':{grants:[],nextCursor:null,baseCurrency:'JPY'},[`GET /grants/${ID(100)}`]:{grant:grant(),baseCurrency:'JPY'}}),api=createGrantsApi(client);
  assert.equal((await api.listGrants({})).baseCurrency,'JPY');
  assert.equal((await api.getGrant(ID(100))).baseCurrency,'JPY');
  const pipeline=hookHarness('src/production/GrantsPipeline.jsx'),props=pipelineProps(client,{seed:{pipeline:{grants:[grant()],nextCursor:null,baseCurrency:'JPY'}}});
  let tree=pipeline.render(props);buttonLabelled(tree,'New grant').props.onClick();tree=pipeline.render(props);
  assert.equal(find(tree,node=>node.type?.name==='GrantsEditDialog').props.baseCurrency,'JPY');
  assert.match(source('src/production/GrantsDetail.jsx'),/<GrantsEditDialog \{\.\.\.common\} baseCurrency=\{data\.baseCurrency\}\/>/);
});

// Pipeline: a table (never drag and drop), filters, cursor paging, text status.
// ---------------------------------------------------------------------------------------------------------------

const early=extra=>grant({grantId:ID(101),name:'Capital campaign',funderName:'Harbor Trust (Synthetic)',stage:'prospect',requestedCents:1234567,applicationDeadline:'2026-12-01',submittedOn:null,decisionDate:null,
  awardedCents:null,awardPeriodStart:null,awardPeriodEnd:null,openMilestoneCount:0,nextMilestoneDue:null,externalRef:null,notes:null,version:1,...extra});
const pipelineSeed={grants:[grant(),early()],nextCursor:null};
const pipelineProps=(client,extra={})=>({client,access:{writable:true,admin:false,readOnly:false},locale:'en-US',today:'2026-12-11',seed:{pipeline:pipelineSeed},onOpen(){},...extra});

test('the pipeline is an accessible table with captions, scoped headers, exact money and text status',()=>{
  const {default:Pipeline}=bundle('src/production/GrantsPipeline.jsx'),markup=html(Pipeline,pipelineProps(stubClient({})));
  assert.match(markup,/<caption>Grants by application deadline<\/caption>/);
  for(const heading of ['Grant','Funder','Stage','Requested','Awarded','Deadline','Next milestone'])assert.match(markup,new RegExp(`<th scope="col">${heading}</th>`));
  assert.match(markup,/<th scope="row">Literacy programme 2027<\/th>/);
  assert.match(markup,/Riverbend Community Fund \(Synthetic\)/);assert.match(markup,/Awarded<\/span>/);assert.match(markup,/Prospect<\/span>/);
  assert.match(markup,/\$25,000\.50/);assert.match(markup,/\$20,000\.00/);assert.match(markup,/\$12,345\.67/);assert.match(markup,/Not awarded/);
  assert.match(markup,/2026-12-20/);assert.match(markup,/1 open/);assert.match(markup,/None/);
  assert.match(markup,/Deadline passed/,'a prospect past its deadline says so in words');
  assert.equal((markup.match(/Deadline passed/g)||[]).length,1,'an awarded grant is not flagged');
  assert.doesNotMatch(markup,/draggable|onDrag|role="listbox"/);
  assert.match(markup,/aria-label="View grant Capital campaign"/);
});

test('the pipeline offers New grant only to writers and hides every write control from a read-only workspace',()=>{
  const {default:Pipeline}=bundle('src/production/GrantsPipeline.jsx');
  assert.match(html(Pipeline,pipelineProps(stubClient({}))),/New grant/);
  assert.doesNotMatch(html(Pipeline,pipelineProps(stubClient({}),{access:{writable:false,admin:false,readOnly:true}})),/New grant/);
  assert.match(html(Pipeline,pipelineProps(stubClient({}),{seed:{pipeline:{grants:[],nextCursor:null}}})),/No grants yet/);
});

test('applying filters reloads the list with only the filters that were set and refuses a reversed date range',async()=>{
  const client=stubClient({'GET /grants':{grants:[grant()],nextCursor:null}}),h=hookHarness('src/production/GrantsPipeline.jsx'),props=pipelineProps(client,{seed:undefined});
  let tree=h.render(props);
  h.effects()[0].fn();await flush();tree=h.render(props);
  assert.equal(client.calls[0].path,'/grants?limit=25');assert.match(textOf(tree),/Literacy programme 2027/);
  named(tree,'stage').props.onChange({target:{name:'stage',value:'awarded'}});named(tree,'deadlineFrom').props.onChange({target:{name:'deadlineFrom',value:'2026-09-01'}});
  named(tree,'deadlineTo').props.onChange({target:{name:'deadlineTo',value:'2026-08-01'}});tree=h.render(props);
  find(tree,node=>node.type==='form'&&node.props['aria-label']==='Grant filters').props.onSubmit({preventDefault(){}});tree=h.render(props);
  assert.equal(client.calls.length,1,'a reversed range sends nothing');assert.match(textOf(tree),/start date must be on or before/i);
  named(tree,'deadlineTo').props.onChange({target:{name:'deadlineTo',value:'2026-12-31'}});tree=h.render(props);
  find(tree,node=>node.type==='form'&&node.props['aria-label']==='Grant filters').props.onSubmit({preventDefault(){}});tree=h.render(props);
  h.effects()[0].fn();await flush();
  assert.deepEqual(queryOf(client.calls.at(-1).path),{stage:'awarded',deadlineFrom:'2026-09-01',deadlineTo:'2026-12-31',limit:'25'});
});

test('load more follows the server cursor and never repeats a grant',async()=>{
  const client=stubClient({'GET /grants':path=>queryOf(path).cursor?{grants:[grant(),early({grantId:ID(102),name:'Third'})],nextCursor:null}:{grants:[grant()],nextCursor:'next-1'}});
  const h=hookHarness('src/production/GrantsPipeline.jsx'),props=pipelineProps(client,{seed:{pipeline:{grants:[grant()],nextCursor:'next-1'}}});
  let tree=h.render(props);
  await buttonLabelled(tree,'Load more grants').props.onClick();tree=h.render(props);
  assert.equal(queryOf(client.calls[0].path).cursor,'next-1');
  assert.deepEqual(findAll(tree,node=>node.type==='th'&&node.props.scope==='row').map(textOf),['Literacy programme 2027','Third']);
  assert.equal(buttonLabelled(tree,'Load more grants'),null,'no cursor, no button');
});

test('a failed pipeline load says so with a retry, and opening a grant reports its id',async()=>{
  const opened=[],{default:Pipeline}=bundle('src/production/GrantsPipeline.jsx');
  const seeded=hookHarness('src/production/GrantsPipeline.jsx').render(pipelineProps(stubClient({}),{onOpen:id=>opened.push(id)}));
  find(seeded,node=>node.type==='button'&&node.props['aria-label']==='View grant Capital campaign').props.onClick();assert.deepEqual(opened,[ID(101)]);
  const client=stubClient({'GET /grants':()=>refusal(500,'boom')}),h=hookHarness('src/production/GrantsPipeline.jsx'),props=pipelineProps(client,{seed:undefined});
  let tree=h.render(props);h.effects()[0].fn();await flush();tree=h.render(props);
  assert.match(textOf(tree),/This view could not load/);assert.ok(buttonLabelled(tree,'Try again'));assert.equal(typeof Pipeline,'function');
});

// ---------------------------------------------------------------------------------------------------------------
// Calendar: an agenda grouped by month, overdue in words, my milestones, month navigation.
// ---------------------------------------------------------------------------------------------------------------

const row=(extra={})=>({...milestone(extra),grantName:'Literacy programme 2027',funderPartyId:FUNDER,overdue:false,...(extra.overdue===undefined?{}:{overdue:extra.overdue})});
const done1={completedOn:'2026-12-01',documentId:ID(300),reference:'Filed',sha256:'a'.repeat(64),completedByIdentityId:ME,completedAt:'2026-12-01T10:00:00.000Z'};
const calendarSeed={milestones:[row({milestoneId:ID(213),name:'Signed agreement',kind:'agreement',dueDate:'2026-12-02',status:'completed',completion:done1}),row({milestoneId:ID(210),name:'Overdue filing',dueDate:'2026-12-05',overdue:true}),
  row({milestoneId:ID(211),name:'Interim report',dueDate:'2026-12-20',ownerIdentityId:OWNER2}),row({milestoneId:ID(212),name:'Final report',dueDate:'2027-01-15',adminOnly:true})],nextCursor:null};
const calProps=(client,extra={})=>({client,access:{writable:true,admin:true,readOnly:false},identityId:ME,members,locale:'en-US',today:'2026-12-11',seed:{calendar:calendarSeed},onOpen(){},...extra});

test('the calendar is an agenda grouped under month headings with overdue and completion stated in words',()=>{
  const {default:Calendar}=bundle('src/production/GrantsCalendar.jsx'),markup=html(Calendar,calProps(stubClient({})));
  assert.match(markup,/<h3[^>]*>December 2026<\/h3>/);assert.match(markup,/<h3[^>]*>January 2027<\/h3>/);
  assert.ok(markup.indexOf('December 2026')<markup.indexOf('January 2027'));
  assert.match(markup,/Overdue/);assert.equal((markup.match(/Overdue<\/span>/g)||[]).length,1,'only the open past-due milestone is flagged');
  assert.match(markup,/Completed 2026-12-01/);assert.match(markup,/Jordan Evaluator/);assert.match(markup,/Sam Staff/);
  assert.match(markup,/Owner and admin only/,'an admin-only milestone is labelled for the admin who can see it');
  assert.match(markup,/aria-label="Open grant Literacy programme 2027"/);assert.match(markup,/aria-live="polite"/);assert.match(markup,/December 2026/);
  for(const label of ['Previous month','Next month','This month','My milestones','Overdue only'])assert.match(markup,new RegExp(label));
  assert.doesNotMatch(markup,/<table|role="grid"/,'an agenda, not a visual month grid');
  assert.match(html(Calendar,calProps(stubClient({}),{seed:{calendar:{milestones:[],nextCursor:null}}})),/No milestones in this window/);
});

test('calendar navigation and filters ask the server for exactly the window and owner chosen',async()=>{
  const client=stubClient({'GET /grants/milestones':{milestones:[],nextCursor:null}}),h=hookHarness('src/production/GrantsCalendar.jsx'),props=calProps(client,{seed:undefined});
  const load=async()=>{h.effects()[0].fn();await flush();return queryOf(client.calls.at(-1).path);};
  let tree=h.render(props);
  assert.deepEqual(await load(),{from:'2026-12-01',to:'2026-12-31',limit:'100'});
  buttonLabelled(tree,'Next month').props.onClick();tree=h.render(props);
  assert.deepEqual(await load(),{from:'2027-01-01',to:'2027-01-31',limit:'100'});
  buttonLabelled(tree,'This month').props.onClick();tree=h.render(props);
  named(tree,'mine').props.onChange({target:{name:'mine',checked:true,type:'checkbox'}});tree=h.render(props);
  assert.deepEqual(await load(),{from:'2026-12-01',to:'2026-12-31',ownerIdentityId:ME,limit:'100'});
  named(tree,'kind').props.onChange({target:{name:'kind',value:'report'}});tree=h.render(props);
  assert.equal((await load()).kind,'report');
  named(tree,'overdueOnly').props.onChange({target:{name:'overdueOnly',checked:true,type:'checkbox'}});tree=h.render(props);
  const overdue=await load();assert.deepEqual([overdue.from,overdue.to,overdue.status],['2025-12-11','2026-12-10','open']);
  assert.ok((Date.parse(overdue.to)-Date.parse(overdue.from))/86400000<=366,'the window stays within the server limit of 366 days');
});

test('calendar load more follows the cursor and opening a milestone opens its grant',async()=>{
  const opened=[],client=stubClient({'GET /grants/milestones':{milestones:[row({milestoneId:ID(299),name:'Later one',dueDate:'2026-12-28'})],nextCursor:null}});
  const h=hookHarness('src/production/GrantsCalendar.jsx'),props=calProps(client,{seed:{calendar:{milestones:[calendarSeed.milestones[1]],nextCursor:'c1'}},onOpen:id=>opened.push(id)});
  let tree=h.render(props);await buttonLabelled(tree,'Load more milestones').props.onClick();tree=h.render(props);
  assert.equal(queryOf(client.calls[0].path).cursor,'c1');assert.match(textOf(tree),/Later one/);
  find(tree,node=>node.type==='button'&&node.props['aria-label']==='Open grant Literacy programme 2027').props.onClick();assert.deepEqual(opened,[ID(100)]);
});

// ---------------------------------------------------------------------------------------------------------------
// Grant detail: panels, role-aware actions, reconciliation, history, honest errors.
// ---------------------------------------------------------------------------------------------------------------

const detailProps=(client,extra={})=>({client,access:{writable:true,admin:false,readOnly:false},grantId:ID(100),members,locale:'en-US',today:'2026-12-11',
  seed:{detail:detail(),reconciliation:reconciliation()},onClose(){},onChanged(){},...extra});
const WRITE_LABELS=/Edit grant|Change stage|Amend award|Add milestone|Register document|Link gift|Complete milestone|Edit milestone|Reopen milestone|Unlink gift|Archive document/;
const detailMarkup=(extra={},seed={detail:detail(),reconciliation:reconciliation()})=>html(bundle('src/production/GrantsDetail.jsx').default,detailProps(stubClient({}),{seed,...extra}));

test('the grant detail shows summary facts, three captioned tables and history with exact money',()=>{
  const markup=detailMarkup();
  assert.match(markup,/<h2 id="gr-detail-title" tabindex="-1">Literacy programme 2027<\/h2>/);assert.match(markup,/Riverbend Community Fund \(Synthetic\)/);assert.match(markup,/Back to grants/);
  for(const text of ['\\$25,000\\.50','\\$20,000\\.00','2026-09-30','2026-09-20','2026-11-05','2027-01-01 to 2027-12-31','RCF-2026-17'])assert.match(markup,new RegExp(text));
  for(const caption of ['Milestones for Literacy programme 2027','Documents for Literacy programme 2027','Linked gifts for Literacy programme 2027'])assert.match(markup,new RegExp(`<caption>${caption}</caption>`));
  assert.ok((markup.match(/<th scope="col">/g)||[]).length>=15);assert.match(markup,/<th scope="row">Interim report<\/th>/);
  assert.match(markup,/Stage changed/);assert.match(markup,/Panel approved/);assert.match(markup,/Submitted to Awarded/);
  assert.match(markup,/aria-live="polite"/);
  for(const label of ['Edit grant','Change stage','Amend award','Add milestone','Register document','Link gift','Complete milestone Interim report','Edit milestone Interim report','Unlink gift'])assert.match(markup,new RegExp(label));
});

test('documents state how their integrity was established and never overstate a staff-supplied checksum',()=>{
  const external=detailMarkup(),object=detailMarkup({},{detail:detail({documents:[doc({source:'object',objectId:'obj-1',objectRevision:3,externalLocation:null,integrityBasis:'object_catalog'})]}),reconciliation:reconciliation()});
  assert.match(external,/Supplied by staff, not independently verified/);assert.match(external,/aaaaaaaaaaaa…/);assert.match(external,/title="a{64}"/);assert.doesNotMatch(external,/Checked against the stored object/);
  assert.match(object,/Checked against the stored object/);assert.match(object,/Stored object obj-1, revision 3/);
  const archived=detailMarkup({},{detail:detail({documents:[doc({archived:{at:'2026-12-05T10:00:00.000Z',byIdentityId:ME,reason:'Superseded'}}),doc({documentId:ID(301),visibility:'admin',title:'Board paper'})]}),reconciliation:reconciliation()});
  assert.match(archived,/Archived 2026-12-05: Superseded/);assert.match(archived,/Owner and admin only/);
});

test('a viewer is offered no write control and a suspended pack reads as read-only with the same panels',()=>{
  const viewer=detailMarkup({access:{writable:false,admin:false,readOnly:true}});
  assert.doesNotMatch(viewer,WRITE_LABELS);assert.match(viewer,/Interim report/);assert.match(viewer,/Interim report draft/);assert.match(viewer,/Back to grants/);
  assert.doesNotMatch(detailMarkup({access:{writable:false,admin:false,readOnly:true}},{detail:detail({milestones:[milestone({status:'completed',completion:done1})]}),reconciliation:reconciliation()}),/Reopen milestone/);
});

test('grant history and record days are shown in the workspace zone, while calendar dates stay as typed',()=>{
  const late='2026-12-05T22:00:00.000Z',archived={at:late,byIdentityId:ME,reason:'Superseded'};
  const markup=detailMarkup({access:{writable:true,admin:false,readOnly:false,timeZone:'Asia/Riyadh'}},{detail:detail({documents:[doc({archived})],giftLinks:[link({linkedAt:late})]}),reconciliation:reconciliation()});
  assert.match(markup,/Archived 2026-12-06: Superseded/);assert.match(markup,/2026-12-06<\/td>/);
  assert.match(markup,/Nov 5, 2026, 1:00 PM Asia\/Riyadh/);assert.doesNotMatch(markup,/ UTC/);
  for(const calendar of ['2026-12-01','2026-09-30','2026-12-20'])assert.ok(markup.includes(calendar),calendar);
});

test('archiving is offered to owners and admins only, and only for documents not yet archived',()=>{
  assert.doesNotMatch(detailMarkup(),/Archive document/);
  assert.match(detailMarkup({access:{writable:true,admin:true,readOnly:false}}),/Archive document Interim report draft/);
  assert.doesNotMatch(detailMarkup({access:{writable:true,admin:true,readOnly:false}},{detail:detail({documents:[doc({archived:{at:'2026-12-05T10:00:00.000Z',byIdentityId:ME,reason:'r'}})]}),reconciliation:reconciliation()}),/Archive document/);
});

test('declined and closed grants offer no new milestones, completion or reopening, and overdue is said in words',()=>{
  const finished=stage=>detailMarkup({},{detail:detail({grant:grant({stage}),milestones:[milestone(),milestone({milestoneId:ID(201),name:'Done report',status:'completed',completion:done1})]}),reconciliation:reconciliation()});
  for(const stage of ['declined','closed'])for(const label of ['Add milestone','Complete milestone','Edit milestone'])assert.doesNotMatch(finished(stage),new RegExp(label),`${stage} ${label}`);
  assert.match(finished('declined'),/Reopen milestone Done report/,'only a closed grant refuses to reopen a milestone');assert.doesNotMatch(finished('closed'),/Reopen milestone/);
  const late=detailMarkup({},{detail:detail({milestones:[milestone({dueDate:'2026-12-01'})]}),reconciliation:reconciliation()});
  assert.match(late,/Overdue<\/span>/);assert.doesNotMatch(detailMarkup(),/Overdue<\/span>/);
  const completed=detailMarkup({},{detail:detail({milestones:[milestone({status:'completed',completion:done1})]}),reconciliation:reconciliation()});
  assert.match(completed,/Completed 2026-12-01/);assert.match(completed,/Interim report draft/);assert.match(completed,/Reopen milestone Interim report/);
});

test('reconciliation shows exact totals, every drift reason in words, and says so when the award or fundraising is unknown',()=>{
  const ok=detailMarkup();
  for(const [label,money] of [['Requested','\\$25,000\\.50'],['Awarded','\\$20,000\\.00'],['Linked to gifts','\\$7,500\\.00'],['Received','\\$7,500\\.00'],['Balance remaining','\\$12,500\\.00']])assert.match(ok,new RegExp(`${label}[\\s\\S]{0,60}${money}`));
  assert.match(ok,/No drift found/);
  const drift=detailMarkup({},{detail:detail(),reconciliation:reconciliation({drift:[{linkId:ID(400),giftId:ID(500),reason:'amount_changed'},{linkId:ID(400),giftId:ID(500),reason:'gift_not_posted'}]})});
  assert.match(drift,/The gift amount changed after it was linked/);assert.match(drift,/The gift was voided or refunded/);assert.doesNotMatch(drift,/No drift found/);
  assert.match(detailMarkup({},{detail:detail(),reconciliation:reconciliation({awardUnknown:true,awardedCents:null,balanceCents:0})}),/Award amount not recorded/);
  const blind=detailMarkup({},{detail:detail(),reconciliation:{available:false,asOf:'2026-12-11',currency:'USD',requestedCents:2500050,awardedCents:2000000,awardUnknown:false,linkedCents:750000}});
  assert.match(blind,/Fundraising is not available to your role/);assert.doesNotMatch(blind,/Balance remaining/);assert.match(blind,/\$7,500\.00/);
  assert.match(detailMarkup({},{detail:detail({grant:grant({stage:'prospect',awardedCents:null,submittedOn:null,decisionDate:null,awardPeriodStart:null,awardPeriodEnd:null}),giftLinks:[]}),reconciliation:null}),/Gifts can be linked once the grant is awarded/);
});

test('an unlinked gift shows its reason and offers no second unlink; a truncated history says so',()=>{
  const markup=detailMarkup({},{detail:detail({giftLinks:[link({unlinked:{at:'2026-12-02T10:00:00.000Z',byIdentityId:ME,reason:'Wrong award'}})],eventsTruncated:true}),reconciliation:reconciliation({linkedCents:0})});
  assert.match(markup,/Unlinked 2026-12-02: Wrong award/);assert.doesNotMatch(markup,/Unlink gift/);assert.match(markup,/Showing the latest events only/);
});

test('a 404 reads as not found or not available to the role; other failures offer a retry',async()=>{
  const client=stubClient({[`GET /grants/${ID(100)}`]:()=>refusal(404,'nope')}),h=hookHarness('src/production/GrantsDetail.jsx'),props=detailProps(client,{seed:undefined});
  let tree=h.render(props);h.effects()[0].fn();await flush();tree=h.render(props);
  assert.match(textOf(tree),/Not found or not available to your role\./);assert.ok(buttonLabelled(tree,'Back to grants'));
  const failing=stubClient({[`GET /grants/${ID(100)}`]:()=>refusal(500,'boom')}),h2=hookHarness('src/production/GrantsDetail.jsx'),props2=detailProps(failing,{seed:undefined});
  let tree2=h2.render(props2);h2.effects()[0].fn();await flush();tree2=h2.render(props2);
  assert.ok(buttonLabelled(tree2,'Try again'));
});

const dialogOf=(tree,name)=>find(tree,node=>typeof node.type==='function'&&node.type.name===name);
const detailClient=()=>stubClient({[`GET /grants/${ID(100)}`]:detail(),[`GET /grants/${ID(100)}/reconciliation`]:reconciliation()});

test('each action opens its dialog with the right record, and finishing one closes it, announces the result and reloads',async()=>{
  const client=detailClient(),changed=[],h=hookHarness('src/production/GrantsDetail.jsx'),props=detailProps(client,{access:{writable:true,admin:true,readOnly:false},onChanged:updated=>changed.push(updated)});
  let tree=h.render(props);
  const open=label=>{const target=buttonLabelled(tree,label)||find(tree,node=>node.type==='button'&&node.props['aria-label']===label);target.props.onClick();tree=h.render(props);};
  open('Change stage');let stage=dialogOf(tree,'GrantsStageDialog');
  assert.equal(stage.props.grant.grantId,ID(100));assert.equal(stage.props.access.admin,true);assert.equal(stage.props.mode,'stage');
  stage.props.onDone('Stage changed to Closed.',{grantId:ID(100)});tree=h.render(props);
  assert.equal(dialogOf(tree,'GrantsStageDialog'),null);assert.match(textOf(tree),/Stage changed to Closed\./);assert.equal(changed.length,1);
  assert.ok(client.calls.some(call=>call.path===`/grants/${ID(100)}`),'finishing re-reads the grant from the server');
  open('Amend award');stage=dialogOf(tree,'GrantsStageDialog');assert.deepEqual([stage.props.mode,stage.props.linkedCents],['award',750000]);
  open('Edit grant');assert.equal(dialogOf(tree,'GrantsEditDialog').props.grant.grantId,ID(100));
  open('Add milestone');assert.equal(dialogOf(tree,'MilestoneFormDialog').props.milestone,null);
  open('Edit milestone Interim report');assert.equal(dialogOf(tree,'MilestoneFormDialog').props.milestone.milestoneId,ID(200));
  open('Complete milestone Interim report');
  const complete=dialogOf(tree,'MilestoneCompleteDialog');assert.equal(complete.props.milestone.milestoneId,ID(200));assert.equal(complete.props.documents.length,1);assert.equal(complete.props.grant.version,4);
  open('Register document');assert.equal(dialogOf(tree,'DocumentRegisterDialog').props.grant.grantId,ID(100));
  open('Archive document Interim report draft');assert.equal(dialogOf(tree,'DocumentArchiveDialog').props.document.documentId,ID(300));
  open('Link gift');assert.equal(dialogOf(tree,'GiftLinkDialog').props.giftLinks.length,1);
  open('Unlink gift of $7,500.00 dated 2026-11-20');assert.equal(dialogOf(tree,'GiftUnlinkDialog').props.link.linkId,ID(400));
  dialogOf(tree,'GiftUnlinkDialog').props.onClose();tree=h.render(props);assert.equal(dialogOf(tree,'GiftUnlinkDialog'),null);
});

test('a dialog that hits a conflict can reload the whole grant and closes itself',async()=>{
  const client=detailClient(),h=hookHarness('src/production/GrantsDetail.jsx'),props=detailProps(client);
  let tree=h.render(props);buttonLabelled(tree,'Change stage').props.onClick();tree=h.render(props);
  const before=client.calls.length;dialogOf(tree,'GrantsStageDialog').props.onReload();tree=h.render(props);
  assert.equal(dialogOf(tree,'GrantsStageDialog'),null);assert.ok(client.calls.length>before);
});

// ---------------------------------------------------------------------------------------------------------------
// The workspace: access gating, read-only banner, tabs, detail routing.
// ---------------------------------------------------------------------------------------------------------------

const wsSeed={pipeline:pipelineSeed,calendar:calendarSeed,detail:detail(),reconciliation:reconciliation(),members};
const wsProps=(extra={})=>({client:detailClient(),modules:packs.enabled,role:'staff',identityId:ME,locale:'en-US',today:'2026-12-11',seed:wsSeed,...extra});
const renderWs=(extra={})=>html(bundle('src/production/GrantsWorkspace.jsx').default,wsProps(extra));
const WS_WRITE=/New grant|Edit grant|Change stage|Add milestone|Register document|Link gift|Complete milestone|Unlink gift|Archive document/;

test('a disabled, absent or unreadable pack renders no workspace at all, even when asked for directly',()=>{
  for(const modules of [packs.disabled,packs.absent,packs.staleDisabled,[pack('enabled',rw)]]){
    const markup=renderWs({modules,initialGrantId:ID(100)});
    assert.match(markup,/Grants is not available for this organization/);assert.doesNotMatch(markup,/role="tablist"|Literacy programme|New grant|<table/);
  }
});

test('staff see the pipeline and calendar tabs with working controls and no read-only banner',()=>{
  const markup=renderWs();
  assert.match(markup,/<h1[^>]*>Grants<\/h1>/);assert.match(markup,/role="tab"[^>]*>Pipeline</);assert.match(markup,/role="tab"[^>]*>Calendar</);
  assert.match(markup,/Grant pipeline/);assert.match(markup,/New grant/);assert.doesNotMatch(markup,/read-only for this workspace/);
  const calendar=renderWs({initialTab:'calendar'});assert.match(calendar,/Milestone calendar/);assert.doesNotMatch(calendar,/Grant pipeline/);
  assert.match(markup,/aria-selected="true"[^>]*>Pipeline|>Pipeline<\/button>/);
});

test('every read-only state shows the banner and hides write controls on every screen',()=>{
  const cases=[['viewer',packs.enabled],['admin',packs.suspended],['owner',packs.retiring],['staff',[core,pack('enabled',{read:true,write:false,export:false})]]];
  for(const [role,modules] of cases){
    for(const view of [{},{initialTab:'calendar'},{initialGrantId:ID(100)}]){
      const markup=renderWs({role,modules,...view});
      assert.match(markup,/Grants is read-only for this workspace/,`${role} banner`);assert.doesNotMatch(markup,WS_WRITE,`${role} ${JSON.stringify(view)} write controls`);
      assert.match(markup,/Read-only/);
    }
  }
  assert.match(renderWs({role:'admin',modules:packs.suspended}),/suspended/i);assert.match(renderWs({role:'viewer'}),/Your role can view grants but not change them/);
});

test('the synthetic evaluation labels its Grants data as read-only sample data',()=>{
  assert.match(renderWs({synthetic:true,role:'owner',modules:[core,pack('enabled',{read:true,write:false,export:false})]}),/Sample grants data is read-only in this evaluation/);
  assert.doesNotMatch(renderWs({role:'owner'}),/Sample grants data/);
});

test('a requested grant opens the detail view in place of the tabs, with a way back',()=>{
  const markup=renderWs({initialGrantId:ID(100)});
  assert.match(markup,/Back to grants/);assert.match(markup,/Milestones for Literacy programme 2027/);assert.doesNotMatch(markup,/role="tablist"/);
});

const sessionProps=(extra={})=>({...wsProps(extra),access:grantsAccess(extra.modules||packs.enabled,extra.role||'staff')});

test('opening a grant from the pipeline or calendar shows its detail and closing returns to the tab',()=>{
  const h=hookHarness('src/production/GrantsWorkspace.jsx'),props=sessionProps();
  let tree=h.render(props,'GrantsSession');
  const pipeline=dialogOf(tree,'GrantsPipeline');assert.ok(pipeline);assert.equal(pipeline.props.access.writable,true);
  pipeline.props.onOpen(ID(101));tree=h.render(props,'GrantsSession');
  const detailView=dialogOf(tree,'GrantsDetail');assert.equal(detailView.props.grantId,ID(101));assert.equal(dialogOf(tree,'GrantsPipeline'),null);
  detailView.props.onClose();tree=h.render(props,'GrantsSession');assert.ok(dialogOf(tree,'GrantsPipeline'));
});

test('tabs move with the arrow keys and Home and End, and only the active panel is shown',()=>{
  const h=hookHarness('src/production/GrantsWorkspace.jsx'),props=sessionProps();
  let tree=h.render(props,'GrantsSession');
  const tab=key=>find(tree,node=>node.props?.role==='tab'&&node.props.id===`gr-tab-${key}`);
  assert.equal(tab('pipeline').props.tabIndex,0);assert.equal(tab('calendar').props.tabIndex,-1);
  tab('pipeline').props.onKeyDown({key:'ArrowRight',preventDefault(){}});tree=h.render(props,'GrantsSession');
  assert.equal(tab('calendar').props['aria-selected'],true);assert.ok(dialogOf(tree,'GrantsCalendar'));assert.equal(dialogOf(tree,'GrantsPipeline'),null);
  tab('calendar').props.onKeyDown({key:'Home',preventDefault(){}});tree=h.render(props,'GrantsSession');assert.equal(tab('pipeline').props['aria-selected'],true);
});

test('members load once for owner names and the calendar, tolerating a failed member list',async()=>{
  const client=stubClient({'GET /crm/members':{members}}),h=hookHarness('src/production/GrantsWorkspace.jsx'),props=sessionProps({client,seed:{...wsSeed,members:undefined}});
  let tree=h.render(props,'GrantsSession');h.effects()[0].fn();await flush();tree=h.render(props,'GrantsSession');
  assert.equal(client.calls[0].path,'/crm/members');assert.equal(dialogOf(tree,'GrantsPipeline').props.access.writable,true);
  const bad=stubClient({'GET /crm/members':()=>refusal(500,'x')}),h2=hookHarness('src/production/GrantsWorkspace.jsx'),props2=sessionProps({client:bad,seed:{...wsSeed,members:undefined},initialTab:'calendar'});
  let tree2=h2.render(props2,'GrantsSession');h2.effects()[0].fn();await flush();tree2=h2.render(props2,'GrantsSession');
  assert.deepEqual(dialogOf(tree2,'GrantsCalendar').props.members,[],'owner names fall back instead of blocking the calendar');
});

// ---------------------------------------------------------------------------------------------------------------
// Navigation: gated by the pack, after Fundraising, and never reachable by deep link when the pack is off.
// ---------------------------------------------------------------------------------------------------------------

const workspace=transform('src/production/CrmWorkspace.jsx');
const fundPack=(state,capabilities)=>({code:'fundraising',name:'Fundraising',state,capabilities});

test('Grants navigation appears only when the pack reads, and carries read-only and writable flags',()=>{
  const item=(modules,role)=>workspace.navigationForModules(modules,role).find(entry=>entry.key==='grants');
  assert.deepEqual([item(packs.enabled,'staff').label,item(packs.enabled,'staff').writable,item(packs.enabled,'staff').readOnly],['Grants',true,false]);
  assert.deepEqual([item(packs.enabled,'viewer').writable,item(packs.enabled,'viewer').readOnly],[false,true]);
  assert.deepEqual([item(packs.suspended,'admin').writable,item(packs.suspended,'admin').readOnly,item(packs.suspended,'admin').state],[false,true,'suspended']);
  assert.deepEqual([item(packs.retiring,'owner').writable,item(packs.retiring,'owner').readOnly],[false,true],'a retiring pack never writes');
  assert.equal(item(packs.disabled,'owner'),undefined);assert.equal(item(packs.absent,'owner'),undefined);assert.equal(item(packs.staleDisabled,'owner'),undefined,'state disabled wins over stale capabilities');
  assert.equal(workspace.navigationForModules([pack('enabled',rw)],'owner').some(entry=>entry.key==='grants'),false,'the pack depends on core, so it is not offered without it');
  assert.equal(item([core,pack('enabled',{read:true,write:true,export:true})],'support').writable,false);
});

test('the Grants item sits after Fundraising and before the work timeline, and never disturbs the other items',()=>{
  const keys=modules=>workspace.navigationForModules(modules,'owner').map(entry=>entry.key);
  assert.deepEqual(keys([core,fundPack('enabled',rw),pack('enabled',rw)]),['home','people','fundraising','grants','work','reports']);
  assert.deepEqual(keys([core,pack('enabled',rw)]),['home','people','grants','work','reports']);
  assert.deepEqual(keys([core,fundPack('enabled',rw)]),['home','people','fundraising','work','reports']);
  assert.deepEqual(keys(packs.absent),['home','people','work','reports']);
});

test('CrmWorkspace lazy-loads Grants, routes only when the nav offers it, and hands over the signed-in identity',()=>{
  const text=source('src/production/CrmWorkspace.jsx');
  assert.match(text,/lazy\(\(\)=>import\('\.\/GrantsWorkspace\.jsx'\)\)/);assert.match(text,/if\(route==='grants'&&admitted\('grants'\)\)return <GrantsWorkspace\b[^>]*identityId=\{session\.identity\.identityId\}/);
  assert.match(text,/navigate\(next,focus=true\)\{if\(!navigation\.some\(item=>item\.key===next\)\)\{[^}]*return;/,'navigation refuses a route the pack does not offer');
});

test('a deep link to Grants falls back to the operating brief when the pack is disabled and routes to it when enabled',()=>{
  const session={identity:{identityId:ME,displayName:'Avery Chen'},membership:{membershipId:ID(9),tenantId:ID(8),role:'staff'}},client={request:async()=>({})};
  const render=modules=>html(workspace.default,{client,session,memberships:[],modules,initialRoute:'grants',initialParties:[],initialMobile:false});
  const off=render(packs.disabled);
  assert.match(off,/<h1>Welcome/);assert.doesNotMatch(off,/>Grants</);assert.doesNotMatch(off,/Grant pipeline|Grants is not available/);
  const on=render(packs.enabled);
  assert.match(on,/<span>Grants<\/span>/);assert.match(on,/aria-current="page"[^>]*><span>Grants<\/span>/);assert.doesNotMatch(on,/<h1>Welcome/);
});

// ---------------------------------------------------------------------------------------------------------------
// Synthetic evaluation: deterministic, read-only, fake organizations only.
// ---------------------------------------------------------------------------------------------------------------

import {createSyntheticEvaluationClient,SYNTHETIC_BASELINE} from '../src/production/syntheticEvaluationClient.js';

test('synthetic evaluation ships read-only deterministic Grants data and never touches the network',async()=>{
  const original=global.fetch;let fetched=0;global.fetch=()=>{fetched++;throw new Error('network is off');};
  try{
    const client=createSyntheticEvaluationClient(),again=createSyntheticEvaluationClient(),{modules}=await client.request('/modules'),synthetic=modules.find(item=>item.code==='grants');
    assert.deepEqual(synthetic.capabilities,{read:true,write:false,export:false});
    const nav=workspace.navigationForModules(modules,'owner').find(item=>item.key==='grants');assert.deepEqual([nav.readOnly,nav.writable],[true,false]);
    const api=createGrantsApi(client),page=await api.listGrants({limit:25});
    assert.ok(page.grants.length>=3&&page.grants.length<=4);assert.deepEqual([...new Set(page.grants.map(item=>item.stage))].sort().length>=3,true);
    for(const item of page.grants){
      const funder=SYNTHETIC_BASELINE.parties.find(party=>party.partyId===item.funderPartyId);
      assert.equal(funder?.partyType,'organization',`${item.name} is funded by a synthetic organization`);assert.equal(item.funderName,funder.displayName);
      assert.match(item.name+funder.displayName,/Synthetic/);
    }
    assert.deepEqual(await createGrantsApi(again).listGrants({limit:25}),page,'two clients return identical data');
    assert.deepEqual(page.grants.map(item=>item.applicationDeadline),[...page.grants.map(item=>item.applicationDeadline)].sort(),'ordered by deadline');
    const awarded=page.grants.find(item=>item.stage==='awarded'),full=await api.getGrant(awarded.grantId);
    assert.deepEqual([full.grant.grantId,full.milestones.length>=2,full.documents.length>=1,full.giftLinks.length>=1,full.events.length>=1],[awarded.grantId,true,true,true,true]);
    assert.ok(full.milestones.some(item=>item.status==='completed'&&item.completion?.documentId&&full.documents.some(entry=>entry.documentId===item.completion.documentId)),'completion cites registered evidence');
    assert.ok(full.milestones.some(item=>item.status==='open'&&item.dueDate<'2026-11-30'),'one milestone is overdue');
    assert.equal(full.milestones.some(item=>item.adminOnly),false);assert.equal(full.documents.some(item=>item.visibility==='admin'),false);
    assert.equal(awarded.openMilestoneCount,full.milestones.filter(item=>item.status==='open').length);
    const rec=await api.getReconciliation(awarded.grantId,{asOf:'2026-11-30'});
    assert.deepEqual([rec.available,rec.awardUnknown,rec.currency],[true,false,'USD']);assert.ok(rec.drift.length>=1,'one link carries a drift example');
    assert.equal(rec.linkedCents,full.giftLinks.filter(item=>!item.unlinked).reduce((sum,item)=>sum+item.amountCentsAtLink,0));assert.equal(rec.balanceCents,Math.max(0,rec.awardedCents-rec.receivedCents));
    const calendar=await api.listMilestones({from:'2026-11-01',to:'2026-12-31',limit:100});
    assert.ok(calendar.milestones.length>=2);assert.ok(calendar.milestones.every(item=>item.grantName&&item.funderPartyId));assert.ok(calendar.milestones.some(item=>item.overdue===true));
    assert.equal((await api.listMilestones({status:'open',kind:'report',limit:100})).milestones.every(item=>item.status==='open'&&item.kind==='report'),true);
    assert.equal((await api.listMilestones({ownerIdentityId:ID(99),limit:100})).milestones.length,0);
    assert.equal((await api.listGrants({stage:'declined'})).grants.every(item=>item.stage==='declined'),true);
    assert.deepEqual((await api.listGrants({funderPartyId:ID(99)})).grants,[]);
    const summary=await api.getSummary({asOf:'2026-11-30'});assert.equal(summary.asOf,'2026-11-30');assert.ok(summary.pipeline.length>=1);
    await assert.rejects(()=>api.getGrant(ID(98)),error=>error.status===404);
    for(const attempt of [()=>api.createGrant({}),()=>api.changeStage(awarded.grantId,{}),()=>api.completeMilestone(full.milestones[0].milestoneId,{}),()=>api.linkGift(awarded.grantId,{giftId:ID(5),expectedGiftVersion:1,expectedGrantVersion:awarded.version})])
      await assert.rejects(attempt,error=>error.status===403&&/read-only/i.test(error.message));
    assert.equal(fetched,0);
    const search=await client.request('/crm/parties?search=riverbend&type=organization&limit=8');
    assert.ok(search.parties.some(party=>party.partyType==='organization'),'the funder search finds a synthetic organization');
    const text=JSON.stringify(await client.request('/grants?limit=100'))+JSON.stringify(full);
    assert.doesNotMatch(text,/@[a-z0-9.-]+\.[a-z]{2,}/i,'no email-like values');assert.doesNotMatch(text,/\b\d{3}[-. ]\d{3}[-. ]\d{4}\b/,'no phone-like values');
  }finally{global.fetch=original;}
});

test('synthetic dashboards and report previews answer the grants datasets from the synthetic grants',async()=>{
  const client=createSyntheticEvaluationClient(),all=(await client.request('/grants?limit=100')),milestones=(await client.request('/grants/milestones?from=2000-01-01&to=2099-12-31&limit=100')).milestones;
  const total=async dataset=>(await client.request(`/crm/dashboard?dataset=${dataset}&from=2000-01-01&to=2099-12-31`)).dashboard.total;
  assert.equal(await total('grants'),all.grants.length);assert.equal(await total('grant_milestones'),milestones.length);
  assert.equal((await client.request('/crm/dashboard?dataset=grants&from=2000-01-01&to=2000-01-02')).dashboard.total,0,'the dashboard honours its date range on the deadline');
  const run=body=>client.request('/crm/reports/execute',{method:'POST',body:{definition:body}});
  const rows=await run({dataset:'grants',columns:['name','stage','requestedCents','applicationDeadline']});
  assert.equal(rows.dataset,'grants');assert.equal(rows.rows.length,all.grants.length);assert.deepEqual(Object.keys(rows.rows[0]),['name','stage','requestedCents','applicationDeadline']);
  assert.deepEqual(rows.rows.map(row=>row.requestedCents).sort(),all.grants.map(item=>item.requestedCents).sort());
  const big=Math.max(...all.grants.map(item=>item.requestedCents)),filtered=await run({dataset:'grants',columns:['requestedCents'],filters:[{field:'requestedCents',operator:'gte',value:big}]});
  assert.ok(filtered.rows.length>=1&&filtered.rows.every(row=>row.requestedCents>=big));
  const open=await run({dataset:'grant_milestones',columns:['name','status','dueDate'],filters:[{field:'status',operator:'eq',value:'open'}]});
  assert.equal(open.dataset,'grant_milestones');assert.ok(open.rows.length>=1&&open.rows.every(row=>row.status==='open'));
  const byName=await run({dataset:'grants',columns:['name'],filters:[{field:'name',operator:'contains',value:'literacy'}]});assert.equal(byName.rows.length,1);
  const people=await run({dataset:'parties',columns:['displayName'],filters:[{field:'displayName',operator:'contains',value:'atlas'}]});assert.deepEqual(people.rows.map(row=>row.displayName),['Atlas Workshop (Synthetic)']);
});

test('grants source stays inside the house rules: no network, storage, dialogs, raw HTML or float money, and only token colours in the grants CSS', () => {
  const dir=new URL('../src/production/',import.meta.url),names=['GrantsWorkspace.jsx','GrantsPipeline.jsx','GrantsCalendar.jsx','GrantsDetail.jsx','GrantsStageDialog.jsx','GrantsMilestoneDialogs.jsx',
    'GrantsDocumentDialog.jsx','GrantsFunderPicker.jsx','GrantsFormDialog.jsx','GrantsEditDialog.jsx','GrantsGiftDialogs.jsx','GrantsSpendingDialog.jsx','GrantsOutcomeDialog.jsx',
    'GrantsStates.jsx','grantsApi.js','grantsLabels.js','syntheticGrants.js'];
  for(const name of names){
    const source=readFileSync(new URL(name,dir),'utf8');
    assert.doesNotMatch(source,/\bfetch\(|localStorage|sessionStorage|dangerouslySetInnerHTML|\bconfirm\(|\balert\(|parseFloat|toFixed|Math\.round/,`${name} uses a forbidden API`);
    assert.ok(source.split('\n').every(line=>line.length<=240),`${name} has an over-long line`);
  }
  const css=readFileSync(new URL('production.css',dir),'utf8'),start=css.indexOf('/* grants pack'),end=css.indexOf('/* fundraising annual employee receipts:',start);
  assert.ok(start>=0&&end>start,'grants CSS has explicit section boundaries');
  const grants=css.slice(start,end);
  assert.ok(grants.length>100,'grants CSS block exists');
  assert.doesNotMatch(grants,/#[0-9a-fA-F]{3,8}\b|rgba?\(|gradient|box-shadow/);
  assert.deepEqual([...new Set([...grants.matchAll(/max-width:(\d+)px/g)].map(match=>match[1]))].sort(),['700','900']);
});

test('pipeline and grant detail name a merged funder as it is now and say which record holds the grant',()=>{
  const merged={funderName:'Old Funder',funderPersonId:ID(11),funderRecordedName:'Old Funder',funderPersonName:'New Funder'};
  const {default:Pipeline}=bundle('src/production/GrantsPipeline.jsx');
  assert.match(html(Pipeline,pipelineProps(stubClient({}),{seed:{pipeline:{grants:[grant(merged)],nextCursor:null}}})),/<td>New Funder<div>Recorded under Old Funder<\/div><\/td>/);
  const markup=detailMarkup({},{detail:detail({grant:grant(merged)}),reconciliation:reconciliation()});
  assert.match(markup,/<p>New Funder<\/p>/);assert.match(markup,/Recorded under Old Funder, an earlier record of this organization/);
});

// ---------------------------------------------------------------------------------------------------------------
// Spending against the award, and outcomes.
// ---------------------------------------------------------------------------------------------------------------
const spent=(extra={})=>({expenditureId:ID(700),grantId:ID(100),currency:'USD',amountCents:500000,spentOn:'2027-02-01',category:'Salaries',description:'February payroll',documentId:null,reversesId:null,reason:null,actorIdentityId:ME,at:'2027-02-02T10:00:00.000Z',...extra});
const outcomeResult=(extra={})=>({resultId:ID(801),version:1,status:'submitted',outcomeVersion:1,target:'1000',periodStart:'2027-01-01',periodEnd:'2027-01-31',value:'250.5',method:'Sign-in sheets',
  evidence:{documentId:ID(300),title:'January sheets'},reason:null,submittedByIdentityId:ID(900),submittedAt:'2027-02-01T10:00:00.000Z',actorIdentityId:ID(900),at:'2027-02-01T10:00:00.000Z',...extra});
const outcome=(extra={})=>({outcomeId:ID(800),grantId:ID(100),version:1,name:'Meals served',measure:'Meals handed out',unitKind:'count',direction:'at_least',baseline:'10',target:'1000',targetDate:'2027-12-31',
  retired:false,reason:null,actorIdentityId:ME,at:'2027-01-01T10:00:00.000Z',value:null,met:null,resultCount:0,results:[outcomeResult()],...extra});
const tracked=(extra={})=>({detail:detail({expenditures:[spent()],outcomes:[outcome()],...extra}),reconciliation:reconciliation()});
const adminAccess={access:{writable:true,admin:true,readOnly:false}},readAccess={access:{writable:false,admin:false,readOnly:true}};

test('the grant detail shows spent and remaining totals, captioned spending and outcome tables and the role-aware actions',()=>{
  const staff=detailMarkup({},tracked());
  for(const caption of ['Spending for Literacy programme 2027','Outcomes for Literacy programme 2027'])assert.match(staff,new RegExp(`<caption>${caption}</caption>`));
  assert.match(staff,/<dt>Spent<\/dt><dd>\$5,000\.00<\/dd>/);assert.match(staff,/<dt>Remaining<\/dt><dd>\$15,000\.00<\/dd>/);
  for(const text of ['February payroll','Meals served','250\\.5','At least 1000','No accepted results yet','Waiting for review','January sheets','Record spending','Add outcome','Submit result for Meals served','Revise outcome Meals served'])assert.match(staff,new RegExp(text));
  assert.doesNotMatch(staff,/Reverse spending|Retire outcome|Accept result|Reject result|Withdraw result/);
  assert.match(detailMarkup(adminAccess,tracked()),/aria-label="Reverse spending of \$5,000\.00 dated 2027-02-01"/);
  assert.match(detailMarkup(adminAccess,tracked()),/aria-label="Retire outcome Meals served"/);
  const viewer=detailMarkup(readAccess,tracked());
  assert.match(viewer,/February payroll/);assert.doesNotMatch(viewer,/Record spending|Reverse spending|Add outcome|Submit result|Revise outcome|Retire outcome|(Accept|Reject|Withdraw) result/);
  assert.ok(staff.indexOf('gr-milestones-title')<staff.indexOf('gr-outcomes-title')&&staff.indexOf('gr-outcomes-title')<staff.indexOf('gr-documents-title'),'outcomes follow milestones');
});

test('a reversed entry cannot be reversed again, a closed grant only takes reversals and a retired outcome takes no update',()=>{
  const reversed=detailMarkup(adminAccess,tracked({expenditures:[spent({expenditureId:ID(701),amountCents:-500000,reversesId:ID(700),reason:'Entered twice'}),spent()]}));
  assert.doesNotMatch(reversed,/aria-label="Reverse spending/);assert.match(reversed,/Entered twice/);assert.match(reversed,/<dt>Spent<\/dt><dd>\$0\.00<\/dd>/);
  const closed=detailMarkup(adminAccess,tracked({grant:grant({stage:'closed'})}));
  assert.doesNotMatch(closed,/Record spending/);assert.match(closed,/Reverse spending of/);assert.doesNotMatch(closed,/Add outcome|Submit result for|Revise outcome|Retire outcome|Accept result/);
  const early=detailMarkup(adminAccess,tracked({expenditures:[],grant:grant({stage:'submitted',awardedCents:null})}));
  assert.match(early,/Add outcome/);assert.doesNotMatch(early,/Record spending|Submit result for/);
  assert.doesNotMatch(detailMarkup(adminAccess,tracked({outcomes:[outcome({retired:true})]})),/Submit result for|Revise outcome|Retire outcome/);
});

test('a result is reviewed by someone other than its submitter, and only accepted values are shown as progress',()=>{
  const as=(access,identityId,result)=>detailMarkup({...access,identityId},tracked({outcomes:[outcome({results:[outcomeResult(result)]})]}));
  const other=as(adminAccess,ME,{});
  for(const action of ['Accept','Reject'])assert.match(other,new RegExp(`aria-label="${action} result for Meals served, 2027-01-01 to 2027-01-31"`));
  assert.doesNotMatch(other,/Withdraw result for/,'only its submitter withdraws a pending result');
  const own=as(adminAccess,ID(900),{});
  assert.doesNotMatch(own,/(Accept|Reject) result for/);assert.match(own,/Withdraw result for/);assert.match(own,/Another owner or admin must review this/);
  const accepted={status:'accepted',actorIdentityId:ME,version:2};
  assert.match(as(adminAccess,ME,accepted),/Withdraw result for/);
  assert.doesNotMatch(as({access:{writable:true,admin:false,readOnly:false}},ID(900),accepted),/(Accept|Reject|Withdraw) result for/);
  // Once the grant is closed or rescinded a pending result can only be turned down.
  for(const ended of [{stage:'closed'},{stage:'submitted',awardedCents:null}]){
    const at=identityId=>detailMarkup({...adminAccess,identityId},tracked({expenditures:[],grant:grant(ended)}));
    assert.doesNotMatch(at(ME),/Accept result for/);assert.match(at(ME),/Reject result for/);assert.match(at(ID(900)),/Withdraw result for/);
  }
  const totals=extra=>detailMarkup(readAccess,tracked({outcomes:[outcome({results:[],...extra})]}));
  assert.match(totals({value:'1200',met:true}),/Target met/);assert.match(totals({value:'900',met:false}),/Target not met/);
  assert.match(totals({unitKind:'percent',direction:'at_most',target:'12.5',value:'10',met:true}),/At most 12\.5%/);
  assert.match(as(readAccess,ME,{...accepted,evidence:{restricted:true}}),/Restricted to owners and admins/);
});

test('the spending and outcome dialogs send the contract routes and bodies',async()=>{
  const client=stubClient({[`POST /grants/${ID(100)}/expenditures`]:{expenditure:spent()},[`POST /grants/expenditures/${ID(700)}/reverse`]:{expenditure:spent()},
    [`POST /grants/${ID(100)}/outcomes`]:{outcome:outcome()},...Object.fromEntries([`outcomes/${ID(800)}/revise`,`outcomes/${ID(800)}/retire`,`outcomes/${ID(800)}/results`,...['accept','reject','withdraw'].map(name=>`results/${ID(801)}/${name}`)]
      .map(path=>[`POST /grants/${ID(100)}/${path}`,{outcome:outcome()}]))});
  const done=[],base={client,grant:grant({stage:'awarded'}),documents:[doc({documentId:ID(300),title:'Invoice'}),doc({documentId:ID(301),visibility:'admin'}),doc({documentId:ID(302),archived:{at:'x',byIdentityId:ME,reason:'r'}})],
    today:'2027-03-10',locale:'en-US',onClose(){},onReload(){},onDone:message=>done.push(message)};
  const spending=hookHarness('src/production/GrantsSpendingDialog.jsx');
  const record=spending.render({...base,remainingCents:100000},'SpendingRecordDialog');
  const spec=name=>record.props.fields.find(item=>item.name===name);
  assert.deepEqual(spec('documentId').options.map(option=>option.value),[ID(300)]);
  assert.equal(spec('spentOn').min,grant().awardPeriodStart);assert.equal(spec('spentOn').max,'2027-03-10','no spending in the future');
  assert.match(spec('amountCents').validate(100001,{}),/remaining/i);assert.ok(!spec('amountCents').validate(100000,{}));
  await record.props.onSubmit({amountCents:100000,spentOn:'2027-03-01',category:'Supplies',description:'Books',documentId:''});
  const {requestId,...sent}=client.calls[0].body;assert.match(requestId,/^[0-9a-f-]{36}$/);
  // A second try from the same dialog repeats the request instead of recording the money twice.
  await record.props.onSubmit({amountCents:100000,spentOn:'2027-03-01',category:'Supplies',description:'Books',documentId:''});
  assert.equal(client.calls[1].body.requestId,requestId);client.calls.splice(1,1);done.pop();
  assert.deepEqual(sent,{amountCents:100000,spentOn:'2027-03-01',category:'Supplies',description:'Books'});
  const reversing=spending.render({...base,expenditure:spent()},'SpendingReverseDialog');
  assert.doesNotMatch(reversing.props.fields[0].help,/history/i,'the history does not show reasons');
  await reversing.props.onSubmit({reason:'Entered twice'});
  const {requestId:reversalId,...reversal}=client.calls[1].body;assert.match(reversalId,/^[0-9a-f-]{36}$/);assert.deepEqual(reversal,{reason:'Entered twice'});
  await reversing.props.onSubmit({reason:'Entered twice'});
  assert.equal(client.calls[2].body.requestId,reversalId,'a second try repeats the request');done.pop();
  client.calls.length=0;
  const outcomes=hookHarness('src/production/GrantsOutcomeDialog.jsx'),field=(view,name)=>view.props.fields.find(item=>item.name===name),sentBody=index=>{const {requestId:id,...body}=client.calls[index].body;assert.match(id,/^[0-9a-f-]{36}$/);return body;};
  const create=outcomes.render(base,'OutcomeFormDialog'),target=field(create,'target'),count={unitKind:'count'};
  for(const bad of ['-1','1.00001','ten','1e3','10000000001'])assert.ok(target.validate(bad,count),bad);
  assert.ok(!target.validate('12.5',count));assert.ok(target.validate('101',{unitKind:'percent'}));assert.ok(!target.validate('-5',{unitKind:'score'}));
  const defined={name:'Meals served',measure:'Meals handed out',direction:'at_least',target:'1000.50',targetDate:'2027-12-31'};
  await create.props.onSubmit({...defined,unitKind:'count',baseline:''});
  assert.deepEqual(sentBody(0),{...defined,unitKind:'count',baseline:null},'values travel as exact text');
  const revise=outcomes.render({...base,outcome:outcome({version:3})},'OutcomeFormDialog');
  assert.equal(field(revise,'unitKind'),undefined,'the unit cannot change');assert.equal(field(revise,'target').value,'1000');
  await revise.props.onSubmit({...defined,baseline:'10',reason:'Funder asked'});
  assert.deepEqual(sentBody(1),{...defined,unitKind:'count',baseline:'10',reason:'Funder asked',expectedVersion:3});
  await outcomes.render({...base,outcome:outcome()},'OutcomeRetireDialog').props.onSubmit({reason:'Mistyped'});
  assert.deepEqual(sentBody(2),{expectedVersion:1,reason:'Mistyped'});
  const uploaded=[doc({documentId:ID(300),title:'Sheets',uploaded:true}),doc({documentId:ID(301),uploaded:true,visibility:'admin'}),doc({documentId:ID(302)}),doc({documentId:ID(303),uploaded:true,archived:{at:'x',byIdentityId:ME,reason:'r'}})];
  const submitProps={...base,documents:uploaded,outcome:outcome(),access:{writable:true,admin:false}},result=outcomes.render(submitProps,'ResultSubmitDialog');
  assert.deepEqual(field(result,'documentId').options.map(option=>option.value),[ID(300)],'only current scanned uploads this person can see');
  assert.deepEqual(field(outcomes.render({...submitProps,access:{writable:true,admin:true}},'ResultSubmitDialog'),'documentId').options.map(option=>option.value),[ID(300),ID(301)]);
  assert.match(field(result,'periodEnd').validate('2027-02-10',{periodStart:'2027-01-31'}),/already covers 2027-01-01 to 2027-01-31/);
  assert.ok(!field(result,'periodEnd').validate('2027-02-28',{periodStart:'2027-02-01'}));assert.equal(field(result,'periodEnd').max,'2027-03-10');
  const none=outcomes.render({...submitProps,documents:[doc()],onUpload(){}},'ResultSubmitDialog');
  assert.match(none.props.blocked,/passed the file scan/);assert.ok(none.props.intro,'offers the upload');assert.equal(result.props.blocked,null);
  const reported={periodStart:'2027-02-01',periodEnd:'2027-02-28',value:'12.5',method:'Sheets',documentId:ID(300)};
  await result.props.onSubmit(reported);
  assert.deepEqual(sentBody(3),{...reported,expectedVersion:1});
  const review=name=>outcomes.render({...base,outcome:outcome(),result:outcomeResult({version:2}),review:name},'ResultReviewDialog').props;
  await review('accept').onSubmit({});assert.deepEqual(sentBody(4),{expectedVersion:2});
  await review('reject').onSubmit({reason:'Wrong month'});assert.deepEqual(sentBody(5),{expectedVersion:2,reason:'Wrong month'});
  await review('withdraw').onSubmit({reason:'Wrong file'});assert.deepEqual(sentBody(6),{expectedVersion:2,reason:'Wrong file'});
  assert.deepEqual(client.calls.slice(3).map(call=>call.path.split('/').at(-1)),['results','accept','reject','withdraw']);
  assert.deepEqual(done,['Spending recorded.','Spending reversed.','Outcome added.','Outcome revised.','Outcome retired.','Result submitted for review.','Result accepted.','Result rejected.','Result withdrawn.']);
});
