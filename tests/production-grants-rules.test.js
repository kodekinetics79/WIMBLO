import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES} from '../server/persistence/index.js';
import * as rules from '../server/production/grantsRules.js';

const code=expected=>error=>{assert.equal(error.code,expected,error.message);return true;};
const INVALID=code(PERSISTENCE_CODES.INVALID),CONFLICT=code(PERSISTENCE_CODES.CONFLICT),NOT_FOUND=code(PERSISTENCE_CODES.NOT_FOUND),ISOLATION=code(PERSISTENCE_CODES.ISOLATION);
const TODAY='2026-06-15';
const SHA='a'.repeat(64);

test('constants pin the stage, kind and category vocabularies and the legacy kind-to-category map',()=>{
 assert.deepEqual([...rules.GRANT_STAGES],['prospect','preparing','submitted','awarded','declined','closed']);
 assert.deepEqual([...rules.MILESTONE_KINDS],['application','report','agreement']);
 assert.deepEqual([...rules.DOCUMENT_CATEGORIES],['proposal','report','agreement','other']);
 assert.deepEqual({...rules.KIND_CATEGORY},{application:'proposal',report:'report',agreement:'agreement'});
 assert.ok(Object.isFrozen(rules.STAGE_TRANSITIONS)&&Object.isFrozen(rules.REOPEN_TRANSITIONS)&&Object.isFrozen(rules.KIND_CATEGORY));
 assert.equal(rules.MAX_ACTIVE_LINKS,120);
});

test('canSeeAdmin is true only for owner and admin',()=>{
 assert.deepEqual(['owner','admin','staff','viewer','',undefined,null,'Admin'].map(rules.canSeeAdmin),[true,true,false,false,false,false,false,false]);
});

// ---- stage transitions --------------------------------------------------------

const grant=(over={})=>({submittedOn:null,decisionDate:null,awardedCents:null,awardPeriodStart:null,awardPeriodEnd:null,...over});
const move=(from,to,over={})=>rules.assertStageTransition({from,to,actorRole:'staff',today:TODAY,grant:grant(),...over});

test('every legal staff transition passes and the full table is closed: nothing else is reachable',()=>{
 const staff={
  prospect:{preparing:{},submitted:{submittedOn:'2026-06-01'},closed:{reason:'Abandoned'}},
  preparing:{prospect:{reason:'Back to prospect'},submitted:{submittedOn:'2026-06-15'},closed:{reason:'Abandoned'}},
  submitted:{preparing:{reason:'Rework'},awarded:{decisionDate:'2026-06-10',awardedCents:500000},declined:{decisionDate:'2026-06-10'},closed:{reason:'Withdrawn'}},
  awarded:{closed:{reason:'Finished'}},declined:{},closed:{}
 };
 for(const from of rules.GRANT_STAGES)for(const to of rules.GRANT_STAGES){
  const extra=staff[from][to];
  const current=from==='submitted'||from==='awarded'?grant({submittedOn:'2026-06-01',decisionDate:from==='awarded'?'2026-06-10':null,awardedCents:from==='awarded'?1000:null}):grant();
  if(extra)assert.equal(move(from,to,{grant:current,...extra}).to,to,`${from} to ${to}`);
  else if(!(rules.REOPEN_TRANSITIONS[from]??[]).includes(to))assert.throws(()=>move(from,to,{grant:current,reason:'x'}),CONFLICT,`${from} to ${to} is refused`);
 }
 assert.deepEqual(Object.fromEntries(rules.GRANT_STAGES.map(stage=>[stage,[...rules.STAGE_TRANSITIONS[stage]]])),
  {prospect:['preparing','submitted','closed'],preparing:['prospect','submitted','closed'],submitted:['preparing','awarded','declined','closed'],awarded:['closed'],declined:[],closed:[]});
 assert.deepEqual(Object.fromEntries(Object.entries(rules.REOPEN_TRANSITIONS).map(([k,v])=>[k,[...v]])),{declined:['submitted'],closed:['preparing','awarded'],awarded:['submitted']});
});

test('a viewer can never move a grant, and illegal pairs are CONFLICT for staff',()=>{
 assert.throws(()=>move('prospect','preparing',{actorRole:'viewer'}),ISOLATION);
 assert.throws(()=>move('prospect','preparing',{actorRole:undefined}),ISOLATION);
 assert.throws(()=>move('prospect','awarded',{decisionDate:'2026-06-10',awardedCents:5}),CONFLICT);
 assert.throws(()=>move('prospect','prospect'),CONFLICT);
 assert.throws(()=>move('bogus','prospect'),INVALID);
 assert.throws(()=>move('prospect','nope'),INVALID);
});

test('reopen-type transitions are admin only and are refused on the stage route',()=>{
 const cases=[['declined','submitted',{}],['closed','preparing',{}],['closed','awarded',{awardedCents:5}],['awarded','submitted',{}]];
 for(const [from,to,current] of cases){
  const base={from,to,reason:'Because',grant:grant({submittedOn:'2026-06-01',decisionDate:'2026-06-10',...current})};
  assert.throws(()=>rules.assertStageTransition({...base,actorRole:'staff',today:TODAY}),ISOLATION,`${from}->${to} staff`);
  assert.throws(()=>rules.assertStageTransition({...base,actorRole:'viewer',today:TODAY}),ISOLATION);
  for(const role of ['owner','admin'])assert.equal(rules.assertStageTransition({...base,actorRole:role,today:TODAY,route:'reopen'}).reopen,true);
  assert.throws(()=>rules.assertStageTransition({...base,actorRole:'admin',today:TODAY,route:'stage'}),ISOLATION,'admins also use /reopen');
 }
 assert.throws(()=>rules.assertStageTransition({from:'prospect',to:'preparing',actorRole:'admin',today:TODAY,grant:grant(),route:'reopen'}),INVALID,'forward moves do not belong on /reopen');
});

test('reasons are required for the contracted transitions and bounded to 2000 characters',()=>{
 const need=[['preparing','prospect'],['submitted','preparing'],['prospect','closed'],['preparing','closed'],['submitted','closed'],['awarded','closed']];
 for(const [from,to] of need){
  const current=grant({submittedOn:'2026-06-01',decisionDate:from==='awarded'?'2026-06-10':null,awardedCents:from==='awarded'?5:null});
  assert.throws(()=>move(from,to,{grant:current}),INVALID,`${from}->${to} needs a reason`);
  assert.throws(()=>move(from,to,{grant:current,reason:'   '}),INVALID);
  assert.throws(()=>move(from,to,{grant:current,reason:'x'.repeat(2001)}),INVALID);
  assert.equal(move(from,to,{grant:current,reason:' Because '}).reason,'Because');
 }
 assert.equal(move('prospect','preparing').reason,null);
 assert.throws(()=>move('prospect','preparing',{reason:'x'.repeat(2001)}),INVALID);
 const declined=move('submitted','declined',{grant:grant({submittedOn:'2026-06-01'}),decisionDate:'2026-06-10'});
 assert.equal(declined.reason,null,'a decline reason is optional');
 assert.equal(move('submitted','declined',{grant:grant({submittedOn:'2026-06-01'}),decisionDate:'2026-06-10',reason:'Not a fit'}).reason,'Not a fit');
});

test('submitting needs a real date that is not in the future and sets submitted_on',()=>{
 const result=move('prospect','submitted',{submittedOn:'2026-06-15'});
 assert.deepEqual(result.patch,{stage:'submitted',submittedOn:'2026-06-15',decisionDate:null,awardedCents:null,awardPeriodStart:null,awardPeriodEnd:null});
 assert.ok(result.fields.includes('submittedOn')&&result.fields.includes('stage'));
 assert.throws(()=>move('prospect','submitted'),INVALID);
 assert.throws(()=>move('prospect','submitted',{submittedOn:'2026-06-16'}),INVALID,'future');
 assert.throws(()=>move('prospect','submitted',{submittedOn:'2026-02-30'}),INVALID,'impossible date');
 assert.throws(()=>move('preparing','submitted',{submittedOn:'15/06/2026'}),INVALID);
 assert.throws(()=>move('prospect','submitted',{submittedOn:'2026-06-01',decisionDate:'2026-06-02'}),INVALID,'irrelevant fields are refused');
 assert.throws(()=>move('prospect','preparing',{awardedCents:5}),INVALID);
});

test('awarding needs a decision date between submission and today, an amount in range and a coherent period',()=>{
 const submitted=grant({submittedOn:'2026-06-01'}),award=(over={})=>move('submitted','awarded',{grant:submitted,decisionDate:'2026-06-10',awardedCents:250000,...over});
 const ok=award({awardPeriodStart:'2026-07-01',awardPeriodEnd:'2027-06-30',reason:'Letter received'});
 assert.deepEqual(ok.patch,{stage:'awarded',submittedOn:'2026-06-01',decisionDate:'2026-06-10',awardedCents:250000,awardPeriodStart:'2026-07-01',awardPeriodEnd:'2027-06-30'});
 assert.deepEqual(award().patch.awardPeriodStart,null);
 assert.equal(award({decisionDate:'2026-06-01'}).patch.decisionDate,'2026-06-01','same day as submission is allowed');
 assert.equal(award({decisionDate:'2026-06-15'}).patch.decisionDate,'2026-06-15','today is allowed');
 assert.throws(()=>award({decisionDate:'2026-05-31'}),INVALID,'before submission');
 assert.throws(()=>award({decisionDate:'2026-06-16'}),INVALID,'future');
 assert.throws(()=>award({decisionDate:undefined}),INVALID);
 for(const bad of [0,-1,1.5,'100',null,undefined,rules.MAX_MONEY_CENTS+1,Number.MAX_SAFE_INTEGER+1])assert.throws(()=>award({awardedCents:bad}),INVALID,String(bad));
 assert.equal(award({awardedCents:rules.MAX_MONEY_CENTS}).patch.awardedCents,rules.MAX_MONEY_CENTS);
 assert.throws(()=>award({awardPeriodStart:'2026-07-01'}),INVALID,'both or neither');
 assert.throws(()=>award({awardPeriodEnd:'2026-07-01'}),INVALID);
 assert.throws(()=>award({awardPeriodStart:'2026-07-02',awardPeriodEnd:'2026-07-01'}),INVALID,'end before start');
 assert.equal(award({awardPeriodStart:'2026-07-01',awardPeriodEnd:'2026-07-01'}).patch.awardPeriodEnd,'2026-07-01');
 assert.throws(()=>move('submitted','awarded',{grant:grant(),decisionDate:'2026-06-10',awardedCents:5}),CONFLICT,'a submitted grant always has a submission date; refuse a corrupt snapshot');
});

test('declining needs only a decision date and keeps the award empty',()=>{
 const result=move('submitted','declined',{grant:grant({submittedOn:'2026-06-01'}),decisionDate:'2026-06-10'});
 assert.deepEqual(result.patch,{stage:'declined',submittedOn:'2026-06-01',decisionDate:'2026-06-10',awardedCents:null,awardPeriodStart:null,awardPeriodEnd:null});
 assert.throws(()=>move('submitted','declined',{grant:grant({submittedOn:'2026-06-01'}),decisionDate:'2026-05-31'}),INVALID);
 assert.throws(()=>move('submitted','declined',{grant:grant({submittedOn:'2026-06-01'}),decisionDate:'2026-06-10',awardedCents:5}),INVALID);
});

test('the rework, withdraw and close-out transitions rewrite the columns the schema CHECKs expect',()=>{
 const rework=move('submitted','preparing',{grant:grant({submittedOn:'2026-06-01'}),reason:'Rework'});
 assert.equal(rework.patch.submittedOn,null);
 assert.equal(rework.patch.stage,'preparing');
 const withdrawn=move('submitted','closed',{grant:grant({submittedOn:'2026-06-01'}),reason:'Withdrawn'});
 assert.equal(withdrawn.patch.submittedOn,'2026-06-01','closing keeps history columns');
 const closeOut=move('awarded','closed',{grant:grant({submittedOn:'2026-06-01',decisionDate:'2026-06-10',awardedCents:9,awardPeriodStart:'2026-07-01',awardPeriodEnd:'2026-12-01'}),reason:'Done'});
 assert.deepEqual(closeOut.patch,{stage:'closed',submittedOn:'2026-06-01',decisionDate:'2026-06-10',awardedCents:9,awardPeriodStart:'2026-07-01',awardPeriodEnd:'2026-12-01'});
 assert.deepEqual(closeOut.requires,{noOpenMilestones:true,noActiveLinks:false});
 assert.deepEqual(withdrawn.requires,{noOpenMilestones:false,noActiveLinks:false});
});

test('each reopen transition clears exactly the columns the contract lists',()=>{
 const reopen=(from,to,g,over={})=>rules.assertStageTransition({from,to,actorRole:'admin',today:TODAY,reason:'Reviewed',route:'reopen',grant:g,...over});
 const declined=reopen('declined','submitted',grant({submittedOn:'2026-06-01',decisionDate:'2026-06-10'}));
 assert.deepEqual(declined.patch,{stage:'submitted',submittedOn:'2026-06-01',decisionDate:null,awardedCents:null,awardPeriodStart:null,awardPeriodEnd:null});
 const preAward=reopen('closed','preparing',grant({submittedOn:'2026-06-01'}));
 assert.deepEqual(preAward.patch,{stage:'preparing',submittedOn:null,decisionDate:null,awardedCents:null,awardPeriodStart:null,awardPeriodEnd:null});
 assert.throws(()=>reopen('closed','preparing',grant({submittedOn:'2026-06-01',decisionDate:'2026-06-10',awardedCents:9})),CONFLICT,'an awarded-then-closed grant cannot go back to preparing');
 const postAward=grant({submittedOn:'2026-06-01',decisionDate:'2026-06-10',awardedCents:9});
 assert.deepEqual(reopen('closed','awarded',postAward).patch,{stage:'awarded',submittedOn:'2026-06-01',decisionDate:'2026-06-10',awardedCents:9,awardPeriodStart:null,awardPeriodEnd:null});
 assert.throws(()=>reopen('closed','awarded',grant({submittedOn:'2026-06-01'})),CONFLICT,'a pre-award close has no award to restore');
 const rescind=reopen('awarded','submitted',grant({submittedOn:'2026-06-01',decisionDate:'2026-06-10',awardedCents:9,awardPeriodStart:'2026-07-01',awardPeriodEnd:'2026-08-01'}));
 assert.deepEqual(rescind.patch,{stage:'submitted',submittedOn:'2026-06-01',decisionDate:null,awardedCents:null,awardPeriodStart:null,awardPeriodEnd:null});
 assert.deepEqual(rescind.requires,{noOpenMilestones:false,noActiveLinks:true});
 assert.throws(()=>reopen('awarded','submitted',postAward,{reason:undefined}),INVALID,'reopen always needs a reason');
 assert.throws(()=>reopen('declined','submitted',grant({submittedOn:'2026-06-01',decisionDate:'2026-06-10'}),{reason:''}),INVALID);
});

// ---- award amendment ------------------------------------------------------------

test('an award amendment needs a reason and cannot drop below what is already linked',()=>{
 assert.deepEqual(rules.assertAwardAmendment({awardedCents:1000,linkedCents:1000,reason:' Corrected '}),{awardedCents:1000,reason:'Corrected',period:undefined});
 assert.throws(()=>rules.assertAwardAmendment({awardedCents:999,linkedCents:1000,reason:'x'}),CONFLICT);
 assert.throws(()=>rules.assertAwardAmendment({awardedCents:1000,linkedCents:0,reason:''}),INVALID);
 assert.throws(()=>rules.assertAwardAmendment({awardedCents:1000,linkedCents:0}),INVALID);
 assert.throws(()=>rules.assertAwardAmendment({awardedCents:0,linkedCents:0,reason:'x'}),INVALID);
 assert.throws(()=>rules.assertAwardAmendment({awardedCents:10,linkedCents:-1,reason:'x'}),INVALID);
 assert.throws(()=>rules.assertAwardAmendment({awardedCents:10,linkedCents:'0',reason:'x'}),INVALID);
 assert.deepEqual(rules.assertAwardAmendment({awardedCents:10,linkedCents:0,reason:'x',awardPeriodStart:'2026-01-01',awardPeriodEnd:'2026-12-31'}).period,{start:'2026-01-01',end:'2026-12-31'});
 assert.deepEqual(rules.assertAwardAmendment({awardedCents:10,linkedCents:0,reason:'x',awardPeriodStart:null,awardPeriodEnd:null}).period,{start:null,end:null},'explicit nulls clear the period');
 assert.throws(()=>rules.assertAwardAmendment({awardedCents:10,linkedCents:0,reason:'x',awardPeriodStart:'2026-01-01'}),INVALID);
 assert.throws(()=>rules.assertAwardAmendment({awardedCents:10,linkedCents:0,reason:'x',awardPeriodStart:'2026-02-01',awardPeriodEnd:'2026-01-01'}),INVALID);
});

// ---- milestone completion -------------------------------------------------------

const DOC=randomUUID();
const milestone=(over={})=>({milestoneId:randomUUID(),kind:'report',status:'open',adminOnly:false,...over});
const document=(over={})=>({documentId:DOC,category:'report',docStatus:'final',visibility:'staff',source:'external',sha256:SHA,evidenceDate:'2026-06-01',archived:null,...over});
const complete=(over={})=>rules.assertMilestoneCompletion({milestone:milestone(),document:document(),object:null,completedOn:'2026-06-10',today:TODAY,actorRole:'staff',reference:'Report v2',confirmed:true,...over});

test('completion returns adminOnly and copies the document hash, for staff and a matching final document',()=>{
 assert.deepEqual(complete(),{adminOnly:false,completionSha256:SHA,reference:'Report v2'});
 assert.equal(complete({document:document({docStatus:'submitted'})}).adminOnly,false);
 assert.equal(complete({completedOn:'2026-06-01'}).adminOnly,false,'completed on the evidence date is allowed');
 assert.equal(complete({completedOn:TODAY}).adminOnly,false,'completed today is allowed');
});

test('completion refuses a viewer, a missing confirmation and a milestone that is not open',()=>{
 assert.throws(()=>complete({actorRole:'viewer'}),ISOLATION);
 for(const confirmed of [false,undefined,'true',1,null])assert.throws(()=>complete({confirmed}),INVALID,String(confirmed));
 assert.throws(()=>complete({milestone:milestone({status:'completed'})}),CONFLICT);
 assert.throws(()=>complete({milestone:null}),NOT_FOUND);
});

test('completion needs a bounded reference and a real, in-range date',()=>{
 for(const reference of [undefined,'','  ','x'.repeat(2001),5])assert.throws(()=>complete({reference}),INVALID);
 assert.equal(complete({reference:'x'.repeat(2000)}).reference.length,2000);
 assert.throws(()=>complete({completedOn:'2026-05-31'}),INVALID,'before the evidence date');
 assert.throws(()=>complete({completedOn:'2026-06-16'}),INVALID,'future');
 assert.throws(()=>complete({completedOn:'2026-13-01'}),INVALID);
 assert.throws(()=>complete({completedOn:undefined}),INVALID);
});

test('the evidence matrix: category by milestone kind, status final or submitted, not archived',()=>{
 const matrix=[['application','proposal'],['report','report'],['agreement','agreement']];
 for(const kind of rules.MILESTONE_KINDS)for(const category of rules.DOCUMENT_CATEGORIES){
  const matches=rules.KIND_CATEGORY[kind]===category,run=()=>complete({milestone:milestone({kind}),document:document({category})});
  if(matches)assert.equal(run().adminOnly,false,`${kind} accepts ${category}`);else assert.throws(run,INVALID,`${kind} refuses ${category}`);
 }
 for(const [kind,category] of matrix)assert.equal(complete({milestone:milestone({kind}),document:document({category})}).completionSha256,SHA);
 assert.throws(()=>complete({document:document({docStatus:'draft'})}),INVALID,'drafts are not evidence');
 assert.throws(()=>complete({document:document({archived:{at:'2026-06-02T00:00:00.000Z',byIdentityId:randomUUID(),reason:'Old'}})}),CONFLICT);
 assert.throws(()=>complete({document:null}),NOT_FOUND);
});

test('admin-visibility evidence is hidden from staff and makes the milestone admin only',()=>{
 const adminDoc=document({visibility:'admin'});
 assert.throws(()=>complete({document:adminDoc,actorRole:'staff'}),NOT_FOUND);
 for(const actorRole of ['owner','admin'])assert.equal(complete({document:adminDoc,actorRole}).adminOnly,true);
 assert.equal(complete({milestone:milestone({adminOnly:true}),actorRole:'admin'}).adminOnly,true,'sticky once set');
 assert.equal(complete({milestone:milestone({adminOnly:true}),actorRole:'admin'}).adminOnly,true);
});

test('object evidence must still be active with the same hash as the register entry',()=>{
 const objectDoc=document({source:'object',objectId:'obj-1',objectRevision:1});
 assert.equal(complete({document:objectDoc,object:{state:'active',sha256:SHA}}).adminOnly,false);
 assert.throws(()=>complete({document:objectDoc,object:null}),CONFLICT,'object row missing');
 for(const state of ['staged','deletion_requested','deleted'])assert.throws(()=>complete({document:objectDoc,object:{state,sha256:SHA}}),CONFLICT,state);
 assert.throws(()=>complete({document:objectDoc,object:{state:'active',sha256:'b'.repeat(64)}}),CONFLICT,'hash drift');
 assert.equal(complete({document:document({source:'external'}),object:null}).completionSha256,SHA,'external evidence needs no object row');
});

test('milestone work is refused on declined and closed grants, and reopening only on closed ones',()=>{
 for(const stage of ['prospect','preparing','submitted','awarded'])assert.doesNotThrow(()=>rules.assertMilestoneWorkAllowed(stage));
 for(const stage of ['declined','closed'])assert.throws(()=>rules.assertMilestoneWorkAllowed(stage),CONFLICT);
 assert.doesNotThrow(()=>rules.assertMilestoneReopenAllowed('declined'));
 assert.throws(()=>rules.assertMilestoneReopenAllowed('closed'),CONFLICT);
});

// ---- reminders ------------------------------------------------------------------

test('reminder days are null or an integer from 1 to 90',()=>{
 assert.equal(rules.assertReminderDays(undefined),null);
 assert.equal(rules.assertReminderDays(null),null);
 for(const n of [1,7,90])assert.equal(rules.assertReminderDays(n),n);
 for(const bad of [0,-1,91,1.5,'7',NaN,Infinity])assert.throws(()=>rules.assertReminderDays(bad),INVALID,String(bad));
});

test('reminderAvailableAt is the reminder day at 00:00 UTC, never earlier than now',()=>{
 assert.equal(rules.reminderAvailableAt('2026-07-10',7,'2026-06-15T12:00:00.000Z'),'2026-07-03T00:00:00.000Z');
 assert.equal(rules.reminderAvailableAt('2026-07-10',7,new Date('2026-07-05T08:30:00.000Z')),'2026-07-05T08:30:00.000Z','a reminder day that has passed becomes due now');
 assert.equal(rules.reminderAvailableAt('2026-03-05',10,'2026-01-01T00:00:00.000Z'),'2026-02-23T00:00:00.000Z','crosses a month end');
 assert.equal(rules.reminderAvailableAt('2024-03-01',1,'2024-01-01T00:00:00.000Z'),'2024-02-29T00:00:00.000Z','leap day');
 assert.equal(rules.reminderAvailableAt('2026-07-10',null,'2026-06-15T12:00:00.000Z'),null);
 assert.throws(()=>rules.reminderAvailableAt('2026-07-10',0,'2026-06-15T12:00:00.000Z'),INVALID);
 assert.throws(()=>rules.reminderAvailableAt('nope',3,'2026-06-15T12:00:00.000Z'),INVALID);
 assert.throws(()=>rules.reminderAvailableAt('2026-07-10',3,'not a time'),INVALID);
});

// ---- cursors --------------------------------------------------------------------

test('cursors round trip and every tampered form is refused as INVALID',()=>{
 const id=randomUUID(),cursor=rules.encodeCursor({d:'2026-06-15',id});
 assert.match(cursor,/^[A-Za-z0-9_-]+$/);
 assert.deepEqual(rules.decodeCursor(cursor),{d:'2026-06-15',id});
 assert.equal(rules.decodeCursor(undefined),null);
 assert.equal(rules.decodeCursor(null),null);
 const forge=value=>Buffer.from(typeof value==='string'?value:JSON.stringify(value)).toString('base64url');
 const bad=[
  'not base64 !!',cursor+'=',cursor+'A',forge('{not json'),forge({d:'2026-06-15'}),forge({id}),forge({d:'2026-06-15',id,x:1}),forge({d:'2026-02-30',id}),forge({d:'2026-06-15',id:'nope'}),
  forge({d:20260615,id}),forge([ '2026-06-15',id ]),forge('null'),forge('1'),'x'.repeat(2000),42,{},forge({d:'2026-06-15',id:id.toUpperCase()+'x'})
 ];
 for(const value of bad)assert.throws(()=>rules.decodeCursor(value),INVALID,String(value).slice(0,40));
 assert.throws(()=>rules.encodeCursor({d:'bad',id}),INVALID);
 assert.throws(()=>rules.encodeCursor({d:'2026-06-15',id:'bad'}),INVALID);
 assert.throws(()=>rules.encodeCursor(null),INVALID);
});

// ---- input normalizers ----------------------------------------------------------

const funder=randomUUID(),owner=randomUUID();
const grantInput=(over={})=>({funderPartyId:funder,name:' Community Fund 2026 ',currency:'usd',requestedCents:500000,applicationDeadline:'2026-09-30',...over});

test('grant creation normalizes text and currency and defaults to the prospect stage',()=>{
 assert.deepEqual(rules.normalizeGrantInput(grantInput()),{funderPartyId:funder,name:'Community Fund 2026',currency:'USD',requestedCents:500000,stage:'prospect',applicationDeadline:'2026-09-30',externalRef:null,notes:null});
 assert.equal(rules.normalizeGrantInput(grantInput({stage:'preparing',externalRef:' REF-9 ',notes:' n '})).stage,'preparing');
 assert.equal(rules.normalizeGrantInput(grantInput({requestedCents:0})).requestedCents,0,'zero is allowed for requested');
 for(const stage of ['submitted','awarded','declined','closed','x'])assert.throws(()=>rules.normalizeGrantInput(grantInput({stage})),INVALID,stage);
 for(const over of [{funderPartyId:'nope'},{name:''},{name:'x'.repeat(251)},{currency:'US'},{requestedCents:-1},{requestedCents:rules.MAX_MONEY_CENTS+1},{requestedCents:1.5},{applicationDeadline:'2026-02-31'},{externalRef:'x'.repeat(201)},{notes:'x'.repeat(8001)}])
  assert.throws(()=>rules.normalizeGrantInput(grantInput(over)),INVALID,JSON.stringify(over).slice(0,60));
});

const existing=(over={})=>({grantId:randomUUID(),funderPartyId:funder,name:'Community Fund 2026',currency:'USD',requestedCents:500000,stage:'prospect',applicationDeadline:'2026-09-30',externalRef:null,notes:null,...over});

test('a grant patch changes only allowed keys, and funder or currency only while prospect or preparing',()=>{
 const result=rules.normalizeGrantPatch(existing(),{name:'Renamed',requestedCents:600000,notes:null});
 assert.deepEqual(result.changedFields,['name','requestedCents']);
 assert.equal(result.next.name,'Renamed');
 assert.equal(result.next.requestedCents,600000);
 assert.equal(rules.normalizeGrantPatch(existing({stage:'preparing'}),{funderPartyId:randomUUID()}).changedFields[0],'funderPartyId');
 assert.equal(rules.normalizeGrantPatch(existing(),{currency:'cad'}).next.currency,'CAD');
 for(const stage of ['submitted','awarded','declined','closed']){
  assert.throws(()=>rules.normalizeGrantPatch(existing({stage}),{funderPartyId:randomUUID()}),INVALID,`funder frozen at ${stage}`);
  assert.throws(()=>rules.normalizeGrantPatch(existing({stage}),{currency:'CAD'}),INVALID,`currency frozen at ${stage}`);
  assert.equal(rules.normalizeGrantPatch(existing({stage}),{name:'Still editable'}).changedFields[0],'name');
 }
 assert.deepEqual(rules.normalizeGrantPatch(existing({stage:'awarded'}),{name:'Edited',funderPartyId:funder,currency:'usd'}).changedFields,['name'],'an unchanged funder or currency is not a change');
});

test('a grant patch refuses unknown keys, no-op patches and invalid values',()=>{
 assert.throws(()=>rules.normalizeGrantPatch(existing(),{stage:'closed'}),INVALID);
 assert.throws(()=>rules.normalizeGrantPatch(existing(),{awardedCents:5}),INVALID);
 assert.throws(()=>rules.normalizeGrantPatch(existing(),{}),INVALID);
 assert.throws(()=>rules.normalizeGrantPatch(existing(),{name:'Community Fund 2026'}),INVALID);
 assert.throws(()=>rules.normalizeGrantPatch(existing(),{requestedCents:-5}),INVALID);
 assert.throws(()=>rules.normalizeGrantPatch(existing(),{applicationDeadline:'soon'}),INVALID);
 assert.throws(()=>rules.normalizeGrantPatch(existing(),{externalRef:'x'.repeat(201)}),INVALID);
});

const docInput=(over={})=>({title:' Final report ',category:'report',docStatus:'final',evidenceDate:'2026-06-01',source:'external',externalLocation:'https://example.org/report.pdf',sha256:SHA,...over});

test('document registration: external evidence needs a location and a lowercase sha256',()=>{
 const doc=rules.normalizeDocumentInput(docInput());
 assert.deepEqual(doc,{title:'Final report',category:'report',docStatus:'final',evidenceDate:'2026-06-01',visibility:'staff',source:'external',objectId:null,objectRevision:null,
  externalLocation:'https://example.org/report.pdf',fileName:null,contentType:null,sizeBytes:null,sha256:SHA,supersedesDocumentId:null});
 assert.equal(rules.normalizeDocumentInput(docInput({sha256:'A'.repeat(64)})).sha256,SHA,'hashes are stored lowercase');
 for(const over of [{externalLocation:undefined},{externalLocation:''},{externalLocation:'x'.repeat(2001)},{sha256:undefined},{sha256:'abc'},{sha256:'g'.repeat(64)},{objectId:'obj'},{objectRevision:1}])
  assert.throws(()=>rules.normalizeDocumentInput(docInput(over)),INVALID,JSON.stringify(over).slice(0,50));
 const withMeta=rules.normalizeDocumentInput(docInput({fileName:'r.pdf',contentType:'application/pdf',sizeBytes:0,visibility:'admin',supersedesDocumentId:DOC}));
 assert.deepEqual([withMeta.fileName,withMeta.contentType,withMeta.sizeBytes,withMeta.visibility,withMeta.supersedesDocumentId],['r.pdf','application/pdf',0,'admin',DOC]);
 for(const over of [{fileName:'x'.repeat(256)},{contentType:'x'.repeat(201)},{sizeBytes:-1},{sizeBytes:1.5},{supersedesDocumentId:'nope'}])
  assert.throws(()=>rules.normalizeDocumentInput(docInput(over)),INVALID,JSON.stringify(over).slice(0,50));
});

test('document registration: object evidence names a revision and may carry a matching client hash only',()=>{
 const obj={source:'object',objectId:'obj-1',objectRevision:2,externalLocation:undefined,sha256:undefined};
 const doc=rules.normalizeDocumentInput(docInput(obj));
 assert.deepEqual([doc.source,doc.objectId,doc.objectRevision,doc.externalLocation,doc.sha256],['object','obj-1',2,null,null]);
 assert.equal(rules.normalizeDocumentInput(docInput({...obj,sha256:SHA})).sha256,SHA,'a client hash is kept so the repository can compare it with the catalog');
 for(const over of [{objectId:undefined},{objectRevision:undefined},{objectRevision:0},{objectRevision:1.5},{objectId:''},{objectId:'x'.repeat(129)},{externalLocation:'https://x.example'}])
  assert.throws(()=>rules.normalizeDocumentInput(docInput({...obj,...over})),INVALID,JSON.stringify(over).slice(0,50));
});

test('document vocabulary and visibility',()=>{
 for(const over of [{category:'budget'},{docStatus:'archived'},{visibility:'public'},{source:'upload'},{title:''},{title:'x'.repeat(251)},{evidenceDate:'2026-02-30'}])
  assert.throws(()=>rules.normalizeDocumentInput(docInput(over)),INVALID,JSON.stringify(over));
 assert.doesNotThrow(()=>rules.assertCanRegisterDocument({visibility:'staff'},'staff'));
 assert.doesNotThrow(()=>rules.assertCanRegisterDocument({visibility:'admin'},'admin'));
 assert.throws(()=>rules.assertCanRegisterDocument({visibility:'admin'},'staff'),ISOLATION);
 assert.throws(()=>rules.assertCanRegisterDocument({visibility:'staff'},'viewer'),ISOLATION);
});

const msInput=(over={})=>({name:' Final report due ',kind:'report',dueDate:'2026-12-01',ownerIdentityId:owner,...over});

test('milestone creation normalizes input and validates the reminder',()=>{
 assert.deepEqual(rules.normalizeMilestoneInput(msInput()),{name:'Final report due',kind:'report',dueDate:'2026-12-01',ownerIdentityId:owner,reminderDaysBefore:null});
 assert.equal(rules.normalizeMilestoneInput(msInput({reminderDaysBefore:14})).reminderDaysBefore,14);
 for(const over of [{name:''},{name:'x'.repeat(251)},{kind:'audit'},{dueDate:'2026-02-30'},{ownerIdentityId:'x'},{reminderDaysBefore:0},{reminderDaysBefore:91}])
  assert.throws(()=>rules.normalizeMilestoneInput(msInput(over)),INVALID,JSON.stringify(over));
});

test('a milestone patch is limited to the editable keys and refuses no-ops',()=>{
 const current={name:'Final report due',kind:'report',dueDate:'2026-12-01',ownerIdentityId:owner,reminderDaysBefore:null};
 const r=rules.normalizeMilestonePatch(current,{dueDate:'2026-12-15',reminderDaysBefore:7});
 assert.deepEqual(r.changedFields,['dueDate','reminderDaysBefore']);
 assert.equal(r.next.dueDate,'2026-12-15');
 assert.equal(rules.normalizeMilestonePatch({...current,reminderDaysBefore:7},{reminderDaysBefore:null}).next.reminderDaysBefore,null);
 assert.throws(()=>rules.normalizeMilestonePatch(current,{status:'completed'}),INVALID);
 assert.throws(()=>rules.normalizeMilestonePatch(current,{grantId:randomUUID()}),INVALID);
 assert.throws(()=>rules.normalizeMilestonePatch(current,{}),INVALID);
 assert.throws(()=>rules.normalizeMilestonePatch(current,{name:'Final report due'}),INVALID);
 assert.throws(()=>rules.normalizeMilestonePatch(current,{kind:'x'}),INVALID);
});

test('milestone owners must be owner, admin or staff members',()=>{
 for(const role of ['owner','admin','staff'])assert.equal(rules.assertOwnerRole(role),role);
 for(const role of ['viewer','helper',null,undefined,''])assert.throws(()=>rules.assertOwnerRole(role),INVALID,String(role));
});

// ---- gift link eligibility --------------------------------------------------------

const gift=(over={})=>({giftId:randomUUID(),partyId:funder,amountCents:100000,currency:'USD',giftType:'grant',status:'posted',giftDate:'2026-06-01',...over});
const linkGrant=(over={})=>({funderPartyId:funder,currency:'USD',stage:'awarded',awardedCents:500000,...over});
const link=(over={})=>rules.assertGiftLinkable({gift:gift(),grant:linkGrant(),linkedCents:0,activeLinks:0,today:TODAY,...over});

test('a gift links only when posted, a grant-type gift from the funder, same currency, dated, and inside the award',()=>{
 assert.doesNotThrow(()=>link());
 assert.doesNotThrow(()=>link({grant:linkGrant({stage:'closed'})}));
 assert.doesNotThrow(()=>link({linkedCents:400000}),'exactly the award is allowed');
 assert.throws(()=>link({linkedCents:400001}),CONFLICT,'over the award');
 for(const stage of ['prospect','preparing','submitted','declined'])assert.throws(()=>link({grant:linkGrant({stage})}),CONFLICT,stage);
 assert.throws(()=>link({grant:linkGrant({stage:'closed',awardedCents:null})}),CONFLICT,'a pre-award close has nothing to link to');
 for(const status of ['voided','refunded'])assert.throws(()=>link({gift:gift({status})}),CONFLICT,status);
 assert.throws(()=>link({gift:gift({giftType:'cash'})}),CONFLICT);
 assert.throws(()=>link({gift:gift({pledgeId:randomUUID()})}),CONFLICT,'already counted toward a pledge');
 assert.throws(()=>link({gift:gift({partyId:randomUUID()})}),CONFLICT);
 assert.throws(()=>link({gift:gift({currency:'CAD'})}),CONFLICT);
 assert.throws(()=>link({gift:gift({giftDate:'2026-06-16'})}),CONFLICT,'future gift');
 assert.throws(()=>link({gift:gift({amountCents:0})}),INVALID);
 assert.throws(()=>link({gift:gift({amountCents:rules.MAX_MONEY_CENTS+1})}),INVALID);
 assert.throws(()=>link({gift:null}),INVALID);
});

test('the link cap is 120 active links per grant',()=>{
 assert.doesNotThrow(()=>link({activeLinks:119}));
 assert.throws(()=>link({activeLinks:120}),CONFLICT);
 assert.throws(()=>link({activeLinks:-1}),INVALID);
 assert.throws(()=>link({linkedCents:-1}),INVALID);
});

test('the workspace base currency is always allowed for a grant, and no other exception is made',()=>{
 assert.equal(rules.normalizeGrantInput(grantInput({currency:'jpy'}),{baseCurrency:'JPY'}).currency,'JPY');
 assert.equal(rules.normalizeGrantPatch(existing(),{currency:'JPY'},{baseCurrency:'JPY'}).next.currency,'JPY');
 assert.throws(()=>rules.normalizeGrantInput(grantInput({currency:'KWD'}),{baseCurrency:'JPY'}),INVALID);
 assert.throws(()=>rules.normalizeGrantPatch(existing(),{currency:'KWD'},{baseCurrency:'JPY'}),INVALID);
});

test('a new grant or a changed grant currency must use two decimals; a stored one still edits',()=>{
 for(const currency of ['HUF','PKR','IDR','COP'])assert.equal(rules.normalizeGrantInput(grantInput({currency})).currency,currency);
 for(const currency of ['JPY','KRW','KWD','BHD','TND','ZZZ']){
  assert.throws(()=>rules.normalizeGrantInput(grantInput({currency})),INVALID,currency);
  assert.throws(()=>rules.normalizeGrantPatch(existing(),{currency}),INVALID,currency);
 }
 assert.deepEqual(rules.normalizeGrantPatch(existing({currency:'JPY'}),{name:'Renamed',currency:'jpy'}).changedFields,['name']);
});
