import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES,PersistenceError} from '../server/persistence/contract.js';
import {createGrantsService,giftReaderFor} from '../server/production/grantsService.js';

const tenantId=randomUUID(),identityId=randomUUID(),grantId=randomUUID(),funderId=randomUUID(),giftId=randomUUID(),milestoneId=randomUUID(),documentId=randomUUID(),linkId=randomUUID();
const selected={grantId,giftId,expectedGrantVersion:3,expectedGiftVersion:1};
const NOW=new Date('2026-06-15T12:00:00Z');
const ctx=role=>({tenantId,actorRole:role,actorIdentityId:identityId});
const codeOf=promise=>promise.then(()=>null,error=>error.code);

const modulesFor=(states={})=>{
  const calls=[];
  return {calls,authorize:async({tenantId:tenant,code,action})=>{
    calls.push([tenant,code,action]);
    const state=states[code]??'enabled',allowed=state==='enabled'||(['suspended','retiring'].includes(state)&&['read','export'].includes(action));
    return {allowed,state,code,action};
  }};
};
const grantRow=(over={})=>({grantId,version:3,funderPartyId:funderId,currency:'USD',stage:'awarded',requestedCents:500000,awardedCents:300000,...over});
const giftRow=(over={})=>({giftId,partyId:funderId,amountCents:100000,currency:'USD',giftType:'grant',status:'posted',giftDate:'2026-05-01',version:1,...over});
const linkRow=(over={})=>({linkId,grantId,giftId,amountCentsAtLink:100000,currency:'USD',giftDateAtLink:'2026-05-01',...over});

// A recording fake of the grants repository: every method logs its arguments and returns a canned value.
function fakeRepository(canned={}){
  const calls=[];
  const names=['listGrants','getGrantDetail','getReconciliationState','createGrant','updateGrant','transitionStage','amendAward','createDocument','archiveDocument','listMilestones','getMilestone','createMilestone','updateMilestone','completeMilestone','reopenMilestone','createGiftLink','unlinkGift','listActiveGiftLinks','giftHasActiveGrantLink','createOutcome','recordExpenditure','reviseOutcome','retireOutcome','submitResult','acceptResult','rejectResult','withdrawResult','reverseExpenditure'];
  const defaults={getReconciliationState:{version:3,linkIds:[]},getGrantDetail:{grant:grantRow(),milestones:[],documents:[],giftLinks:[],events:[],eventsTruncated:false},listActiveGiftLinks:[],giftHasActiveGrantLink:false,listGrants:{grants:[],nextCursor:null},listMilestones:{milestones:[],nextCursor:null},getMilestone:{milestone:{milestoneId},events:[]}};
  const repository=Object.fromEntries(names.map(name=>[name,async(...args)=>{calls.push([name,...args]);const value=name in canned?canned[name]:defaults[name]??{ok:name};return typeof value==='function'?value(...args):value;}]));
  return {calls,repository};
}
function build({states={},canned={},giftReader,summary=null}={}){
  const modules=modulesFor(states),{calls,repository}=fakeRepository(canned);
  const gifts=giftReader===undefined?{calls:[],getGift:async input=>{gifts.calls.push(input);return giftRow();}}:giftReader;
  return {modules,calls,gifts,service:createGrantsService({repository,moduleService:modules,giftReader:gifts,summary,clock:()=>NOW})};
}

test('the service is a frozen object with exactly the contract methods',()=>{
  const {service}=build();
  assert.ok(Object.isFrozen(service));
  assert.deepEqual(Object.keys(service).sort(),['acceptResult','addDocument','amendAward','archiveDocument','changeStage','completeMilestone','createGrant','createMilestone','createOutcome','getGrant','getMilestone','getReconciliation','getSummary','linkGift','listGrants','listMilestones','recordExpenditure','rejectResult','reopenGrant','reopenMilestone','retireOutcome','reverseExpenditure','reviseOutcome','submitResult','unlinkGift','updateGrant','updateMilestone','withdrawResult']);
});

test('construction refuses missing dependencies',()=>{
  const {repository}=fakeRepository(),moduleService=modulesFor();
  assert.throws(()=>createGrantsService({moduleService}),/repository/i);
  assert.throws(()=>createGrantsService({repository}),/module service/i);
  assert.throws(()=>createGrantsService(),/repository/i);
  assert.doesNotThrow(()=>createGrantsService({repository,moduleService}));
});

// ---- authorization: both packs, then the role, before the repository is ever touched ----

const CALLS={
  listGrants:[['viewer'],{}],getGrant:[['viewer'],{grantId}],listMilestones:[['viewer'],{}],getMilestone:[['viewer'],{milestoneId}],getReconciliation:[['viewer'],{grantId}],getSummary:[['viewer'],{}],
  createGrant:[['staff'],{funderPartyId:funderId}],updateGrant:[['staff'],{grantId,expectedVersion:1}],changeStage:[['staff'],{grantId,expectedVersion:1,toStage:'preparing'}],
  amendAward:[['staff'],{grantId,expectedVersion:1,awardedCents:1,reason:'x'}],addDocument:[['staff'],{grantId,visibility:'staff'}],createMilestone:[['staff'],{grantId}],
  updateMilestone:[['staff'],{milestoneId}],completeMilestone:[['staff'],{milestoneId,confirmed:true}],reopenMilestone:[['staff'],{milestoneId}],linkGift:[['staff'],selected],unlinkGift:[['staff'],{linkId}],
  recordExpenditure:[['staff'],{grantId}],createOutcome:[['staff'],{grantId}],reviseOutcome:[['staff'],{grantId,outcomeId:milestoneId}],retireOutcome:[['admin'],{grantId,outcomeId:milestoneId}],
  submitResult:[['staff'],{grantId,outcomeId:milestoneId}],withdrawResult:[['staff'],{grantId,resultId:milestoneId}],acceptResult:[['admin'],{grantId,resultId:milestoneId}],rejectResult:[['admin'],{grantId,resultId:milestoneId}],
  reverseExpenditure:[['admin'],{requestId:documentId,expenditureId:documentId,reason:'x'}],
  reopenGrant:[['admin'],{grantId,expectedVersion:1,toStage:'submitted',reason:'x'}],archiveDocument:[['admin'],{documentId,expectedVersion:1,reason:'x'}]
};
const ROLES=['owner','admin','staff','viewer'];
const summaryStub={summary:async()=>({summary:true})};

test('every method asks the grants pack and then the core pack for the matching action',async()=>{
  const READS=new Set(['listGrants','getGrant','listMilestones','getMilestone','getReconciliation','getSummary']);
  for(const [method,[[role],extra]] of Object.entries(CALLS)){
    const {service,modules}=build({summary:summaryStub});
    await service[method]({...ctx(role),...extra});
    assert.deepEqual(modules.calls.slice(0,2).map(([,code,action])=>[code,action]),[['grants',READS.has(method)?'read':'write'],['core',READS.has(method)?'read':'write']],method);
    assert.ok(modules.calls.every(([tenant])=>tenant===tenantId),method);
  }
});

test('a disabled grants or core pack denies every method with ISOLATION and never reaches the repository',async()=>{
  for(const pack of ['grants','core'])for(const [method,[[role],extra]] of Object.entries(CALLS)){
    const {service,calls}=build({states:{[pack]:'disabled'},summary:summaryStub});
    assert.equal(await codeOf(service[method]({...ctx(role),...extra})),PERSISTENCE_CODES.ISOLATION,`${pack} ${method}`);
    assert.equal(calls.length,0,`${pack} ${method}`);
  }
});

test('a suspended grants pack still reads but refuses every write',async()=>{
  const READS=['listGrants','getGrant','listMilestones','getMilestone','getReconciliation','getSummary'];
  for(const [method,[[role],extra]] of Object.entries(CALLS)){
    const {service}=build({states:{grants:'suspended'},summary:summaryStub});
    const code=await codeOf(service[method]({...ctx(role),...extra}));
    assert.equal(code,READS.includes(method)?null:PERSISTENCE_CODES.ISOLATION,method);
  }
});

test('the role matrix: viewers only read, staff write, only owner and admin reopen grants and archive documents',async()=>{
  const ADMIN_ONLY=['reopenGrant','archiveDocument','reverseExpenditure','retireOutcome','acceptResult','rejectResult'],READS=['listGrants','getGrant','listMilestones','getMilestone','getReconciliation','getSummary'];
  for(const [method,[,extra]] of Object.entries(CALLS))for(const role of [...ROLES,'helper',undefined]){
    const {service,calls}=build({summary:summaryStub});
    const allowed=READS.includes(method)?['owner','admin','staff','viewer']:ADMIN_ONLY.includes(method)?['owner','admin']:['owner','admin','staff'];
    const code=await codeOf(service[method]({...ctx(role),...extra}));
    assert.equal(code,allowed.includes(role)?null:PERSISTENCE_CODES.ISOLATION,`${method} as ${role}`);
    if(!allowed.includes(role))assert.equal(calls.length,0,`${method} as ${role}`);
  }
});

test('registering admin-visibility evidence needs owner or admin; staff visibility evidence needs only a writer',async()=>{
  const staff=build();
  assert.equal(await codeOf(staff.service.addDocument({...ctx('staff'),grantId,visibility:'admin'})),PERSISTENCE_CODES.ISOLATION);
  assert.equal(staff.calls.length,0);
  assert.equal(await codeOf(staff.service.addDocument({...ctx('staff'),grantId,visibility:'staff'})),null);
  assert.equal(await codeOf(staff.service.addDocument({...ctx('staff'),grantId})),null);
  const admin=build();
  assert.equal(await codeOf(admin.service.addDocument({...ctx('admin'),grantId,visibility:'admin'})),null);
});

// ---- delegation ----

test('reads pass the tenant, the filters and includeAdmin (true only for owner and admin) to the repository',async()=>{
  for(const [role,includeAdmin] of [['owner',true],['admin',true],['staff',false],['viewer',false]]){
    const {service,calls}=build();
    await service.listGrants({...ctx(role),stage:'awarded',funderPartyId:funderId,deadlineFrom:'2026-01-01',deadlineTo:'2026-12-31',limit:20,cursor:'abc'});
    assert.deepEqual(calls[0],['listGrants',tenantId,{stage:'awarded',funderPartyId:funderId,deadlineFrom:'2026-01-01',deadlineTo:'2026-12-31',limit:20,cursor:'abc',includeAdmin}]);
    await service.listMilestones({...ctx(role),from:'2026-01-01',to:'2026-03-01',status:'open',kind:'report',ownerIdentityId:identityId,grantId,limit:10,cursor:'c'});
    assert.deepEqual(calls[1],['listMilestones',tenantId,{from:'2026-01-01',to:'2026-03-01',status:'open',kind:'report',ownerIdentityId:identityId,grantId,limit:10,cursor:'c',includeAdmin}]);
    await service.getGrant({...ctx(role),grantId});
    assert.deepEqual(calls[2],['getGrantDetail',tenantId,grantId,{includeAdmin,includePending:role!=='viewer'}]);
    await service.getMilestone({...ctx(role),milestoneId});
    assert.deepEqual(calls[3],['getMilestone',tenantId,milestoneId,{includeAdmin}]);
  }
});

test('a missing grant or an admin-only milestone hidden from the caller is NOT_FOUND, never a null body',async()=>{
  const {service}=build({canned:{getGrantDetail:null,getMilestone:null}});
  assert.equal(await codeOf(service.getGrant({...ctx('staff'),grantId})),PERSISTENCE_CODES.NOT_FOUND);
  assert.equal(await codeOf(service.getMilestone({...ctx('staff'),milestoneId})),PERSISTENCE_CODES.NOT_FOUND);
  assert.equal(await codeOf(service.getReconciliation({...ctx('staff'),grantId})),PERSISTENCE_CODES.NOT_FOUND);
});

test('the milestone calendar window is at most 366 days and must be ordered',async()=>{
  const {service,calls}=build();
  assert.equal(await codeOf(service.listMilestones({...ctx('viewer'),from:'2026-01-01',to:'2027-01-03'})),PERSISTENCE_CODES.INVALID);
  assert.equal(await codeOf(service.listMilestones({...ctx('viewer'),from:'2026-02-01',to:'2026-01-01'})),PERSISTENCE_CODES.INVALID);
  assert.equal(await codeOf(service.listMilestones({...ctx('viewer'),from:'2026-02-30',to:'2026-03-01'})),PERSISTENCE_CODES.INVALID);
  assert.equal(calls.length,0);
  assert.equal(await codeOf(service.listMilestones({...ctx('viewer'),from:'2026-01-01',to:'2027-01-02'})),null);
  assert.equal(await codeOf(service.listMilestones({...ctx('viewer'),from:'2026-01-01'})),null);
});

test('writes hand the whole input, including the session actor, to the matching repository method',async()=>{
  const MAP={recordExpenditure:'recordExpenditure',reverseExpenditure:'reverseExpenditure',createOutcome:'createOutcome',reviseOutcome:'reviseOutcome',submitResult:'submitResult',acceptResult:'acceptResult',rejectResult:'rejectResult',withdrawResult:'withdrawResult',retireOutcome:'retireOutcome',createGrant:'createGrant',updateGrant:'updateGrant',amendAward:'amendAward',addDocument:'createDocument',archiveDocument:'archiveDocument',createMilestone:'createMilestone',updateMilestone:'updateMilestone',reopenMilestone:'reopenMilestone',unlinkGift:'unlinkGift'};
  for(const [method,target] of Object.entries(MAP)){
    const [[role],extra]=CALLS[method],{service,calls}=build();
    const input={...ctx(role),...extra,marker:method};
    const result=await service[method](input);
    assert.deepEqual(calls[0],[target,input],method);
    assert.deepEqual(result,{ok:target},method);
  }
});

test('stage changes and reopens both use transitionStage and tell it which route asked (the rules route option)',async()=>{
  const stage=build(),reopen=build();
  await stage.service.changeStage({...ctx('staff'),grantId,expectedVersion:2,toStage:'submitted',submittedOn:'2026-06-01'});
  assert.deepEqual(stage.calls[0],['transitionStage',{...ctx('staff'),grantId,expectedVersion:2,toStage:'submitted',submittedOn:'2026-06-01',route:'stage'}]);
  await reopen.service.reopenGrant({...ctx('admin'),grantId,expectedVersion:2,toStage:'submitted',reason:'new info'});
  assert.deepEqual(reopen.calls[0],['transitionStage',{...ctx('admin'),grantId,expectedVersion:2,toStage:'submitted',reason:'new info',route:'reopen'}]);
});

test('a caller cannot smuggle route:reopen through the stage route',async()=>{
  const {service,calls}=build();
  await service.changeStage({...ctx('staff'),grantId,expectedVersion:1,toStage:'submitted',route:'reopen'});
  assert.equal(calls[0][1].route,'stage');
});

test('milestone completion requires the explicit confirmation flag',async()=>{
  const {service,calls}=build();
  for(const confirmed of [undefined,false,'true',1])assert.equal(await codeOf(service.completeMilestone({...ctx('staff'),milestoneId,expectedVersion:1,expectedGrantVersion:1,confirmed})),PERSISTENCE_CODES.INVALID);
  assert.equal(calls.length,0);
  await service.completeMilestone({...ctx('staff'),milestoneId,expectedVersion:1,expectedGrantVersion:1,confirmed:true,documentId,reference:'ref',completedOn:'2026-06-01'});
  assert.equal(calls[0][0],'completeMilestone');
});

test('the summary is delegated with the caller role and the as-of day, default today from the clock',async()=>{
  const seen=[],summary={summary:async input=>{seen.push(input);return {asOf:input.asOf};}};
  const {service}=build({summary});
  assert.deepEqual(await service.getSummary({...ctx('viewer')}),{asOf:'2026-06-15'});
  assert.deepEqual(await service.getSummary({...ctx('viewer'),asOf:'2026-01-31'}),{asOf:'2026-01-31'});
  assert.deepEqual(seen[0],{tenantId,actorRole:'viewer',asOf:'2026-06-15'});
  assert.equal(await codeOf(service.getSummary({...ctx('viewer'),asOf:'2026-13-01'})),PERSISTENCE_CODES.INVALID);
  assert.equal(await codeOf(build().service.getSummary({...ctx('viewer')})),PERSISTENCE_CODES.NOT_FOUND);
});

// ---- gift links ----

test('linking a gift reads it through the gift reader with the session role and snapshots it for the repository',async()=>{
  const {service,calls,gifts}=build();
  const result=await service.linkGift({...ctx('staff'),...selected});
  assert.deepEqual(gifts.calls,[{tenantId,actorRole:'staff',actorIdentityId:identityId,giftId}]);
  const create=calls.find(([name])=>name==='createGiftLink');
  assert.deepEqual(create[1],{...ctx('staff'),grantId,expectedGrantVersion:3,gift:{giftId,partyId:funderId,amountCents:100000,currency:'USD',giftType:'grant',status:'posted',giftDate:'2026-05-01'}});
  assert.deepEqual(result,{ok:'createGiftLink'});
});

test('linking refuses missing or malformed versions before reading either record',async()=>{
  for(const field of ['expectedGiftVersion','expectedGrantVersion']){
    for(const bad of [undefined,null,-1,0,1.5,'3',Number.MAX_SAFE_INTEGER+1]){
      const {service,calls,gifts}=build();
      assert.equal(await codeOf(service.linkGift({...ctx('staff'),...selected,[field]:bad})),PERSISTENCE_CODES.INVALID);
      assert.deepEqual(calls,[]);assert.deepEqual(gifts.calls,[]);
    }
  }
});

test('linking refuses changed gift and grant selections before checking totals or writing',async()=>{
  for(const [grant,gift,expectedReads] of [
    [grantRow({version:4}),giftRow(),0],[grantRow({grantId:randomUUID()}),giftRow(),0],
    [grantRow(),giftRow({version:2}),1],[grantRow(),giftRow({giftId:randomUUID()}),1]
  ]){
    let reads=0;
    const {service,calls}=build({canned:{getGrantDetail:{grant}},giftReader:{getGift:async()=>{reads++;return gift;}}});
    await assert.rejects(service.linkGift({...ctx('staff'),...selected}),error=>error.code===PERSISTENCE_CODES.CONFLICT&&error.status===409);
    assert.equal(reads,expectedReads);
    assert.deepEqual(calls.map(([name])=>name),['getGrantDetail']);
  }
});

test('each gift rule refuses before the repository is asked to link',async()=>{
  const cases=[
    ['not posted',giftRow({status:'voided'}),PERSISTENCE_CODES.CONFLICT],['refunded',giftRow({status:'refunded'}),PERSISTENCE_CODES.CONFLICT],
    ['not a grant gift',giftRow({giftType:'cash'}),PERSISTENCE_CODES.CONFLICT],['other donor',giftRow({partyId:randomUUID()}),PERSISTENCE_CODES.CONFLICT],
    ['other currency',giftRow({currency:'EUR'}),PERSISTENCE_CODES.CONFLICT],['future gift',giftRow({giftDate:'2026-06-16'}),PERSISTENCE_CODES.CONFLICT],
    ['over the award',giftRow({amountCents:300001}),PERSISTENCE_CODES.CONFLICT],
    ['no amount',giftRow({amountCents:0}),PERSISTENCE_CODES.INVALID],['float amount',giftRow({amountCents:10.5}),PERSISTENCE_CODES.INVALID],['bad date',giftRow({giftDate:'nope'}),PERSISTENCE_CODES.INVALID]
  ];
  for(const [label,gift,expected] of cases){
    const {service,calls}=build({giftReader:{getGift:async()=>gift}});
    assert.equal(await codeOf(service.linkGift({...ctx('staff'),...selected})),expected,label);
    assert.equal(calls.some(([name])=>name==='createGiftLink'),false,label);
  }
  const today=build({giftReader:{getGift:async()=>giftRow({giftDate:'2026-06-15'})}});
  assert.equal(await codeOf(today.service.linkGift({...ctx('staff'),...selected})),null);
});

test('only awarded or closed grants accept links; the stage is checked before the gift is read',async()=>{
  for(const stage of ['prospect','preparing','submitted','declined']){
    const {service,gifts}=build({canned:{getGrantDetail:{grant:grantRow({stage})}}});
    assert.equal(await codeOf(service.linkGift({...ctx('staff'),...selected})),PERSISTENCE_CODES.CONFLICT,stage);
    assert.equal(gifts.calls.length,0,stage);
  }
  for(const stage of ['awarded','closed']){
    const {service}=build({canned:{getGrantDetail:{grant:grantRow({stage})}}});
    assert.equal(await codeOf(service.linkGift({...ctx('staff'),...selected})),null,stage);
  }
});

test('without a gift reader linking is forbidden; fundraising errors surface unchanged',async()=>{
  const none=build({giftReader:null});
  assert.equal(await codeOf(none.service.linkGift({...ctx('staff'),...selected})),PERSISTENCE_CODES.ISOLATION);
  const denied=build({giftReader:{getGift:async()=>{throw new PersistenceError(PERSISTENCE_CODES.ISOLATION,'Capability is unavailable for this action.');}}});
  assert.equal(await codeOf(denied.service.linkGift({...ctx('staff'),...selected})),PERSISTENCE_CODES.ISOLATION);
  const gone=build({giftReader:{getGift:async()=>{throw new PersistenceError(PERSISTENCE_CODES.NOT_FOUND,'Gift was not found.');}}});
  assert.equal(await codeOf(gone.service.linkGift({...ctx('staff'),...selected})),PERSISTENCE_CODES.NOT_FOUND);
  assert.equal(await codeOf(build().service.linkGift({...ctx('staff'),grantId:randomUUID(),giftId:'nope'})),PERSISTENCE_CODES.INVALID);
});

test('a missing grant is NOT_FOUND before any cross-pack read',async()=>{
  const {service,gifts}=build({canned:{getGrantDetail:null}});
  assert.equal(await codeOf(service.linkGift({...ctx('staff'),...selected})),PERSISTENCE_CODES.NOT_FOUND);
  assert.equal(gifts.calls.length,0);
});

// ---- reconciliation ----

const link=(n,over={})=>linkRow({linkId:randomUUID(),giftId:`00000000-0000-4000-8000-00000000000${n}`,...over});
function reconcile({grant=grantRow(),links=[],gifts={},states,asOf}={}){
  const reader={calls:[],getGift:async input=>{reader.calls.push(input);const value=gifts[input.giftId];if(value instanceof Error)throw value;if(value===undefined)throw new PersistenceError(PERSISTENCE_CODES.NOT_FOUND,'Gift was not found.');return value;}};
  const built=build({giftReader:reader,states,canned:{getGrantDetail:{grant},listActiveGiftLinks:links,getReconciliationState:{version:grant.version,linkIds:links.map(item=>item.linkId).reverse()}}});
  return {...built,reader,run:()=>built.service.getReconciliation({...ctx('viewer'),grantId,asOf})};
}

test('reconciliation: requested, awarded, linked, received and balance from live gifts as of a date',async()=>{
  const a=link(1,{amountCentsAtLink:100000}),b=link(2,{amountCentsAtLink:50000}),c=link(3,{amountCentsAtLink:25000});
  const {run,reader}=reconcile({links:[a,b,c],gifts:{[a.giftId]:giftRow({giftId:a.giftId,amountCents:100000}),[b.giftId]:giftRow({giftId:b.giftId,amountCents:50000,giftDate:'2026-06-14'}),[c.giftId]:giftRow({giftId:c.giftId,amountCents:25000,giftDate:'2026-06-14'})}});
  const result=await run();
  assert.deepEqual(result,{available:true,asOf:'2026-06-15',currency:'USD',requestedCents:500000,awardedCents:300000,awardUnknown:false,linkedCents:175000,receivedCents:175000,balanceCents:125000,drift:[]});
  assert.equal(reader.calls.length,3);
  assert.ok(reader.calls.every(call=>call.tenantId===tenantId&&call.actorRole==='viewer'&&call.actorIdentityId===identityId));
});

test('reconciliation refuses a mixed snapshot when the grant or active links change during the gift read',async()=>{
  const original=link(1);
  for(const [change,finalState] of [
    ['unlink and pledge',{version:3,linkIds:[]}],
    ['unlink and correct',{version:3,linkIds:[]}],
    ['relink same gift',{version:3,linkIds:[randomUUID()]}],
    ['add link',{version:3,linkIds:[original.linkId,randomUUID()]}],
    ['change award',{version:4,linkIds:[original.linkId]}],
    ['missing grant',null]
  ]){
    let read=false;
    const {service}=build({canned:{
      listActiveGiftLinks:[original],
      getReconciliationState:()=>{assert.ok(read,'the guard must run after the fundraising read');return finalState;}
    },giftReader:{getGift:async()=>{
      read=true;
      return giftRow({giftId:original.giftId,pledgeId:change==='unlink and pledge'?randomUUID():null,
        amountCents:change==='unlink and correct'?50000:original.amountCentsAtLink});
    }}});
    await assert.rejects(service.getReconciliation({...ctx('viewer'),grantId}),
      error=>error.status===409&&error.code===PERSISTENCE_CODES.CONFLICT&&/reload/i.test(error.message),change);
  }
});

test('reconciliation counts a gift only when dated on or before as-of',async()=>{
  const a=link(1),b=link(2,{amountCentsAtLink:50000});
  const {run}=reconcile({asOf:'2026-05-01',links:[a,b],gifts:{[a.giftId]:giftRow({giftId:a.giftId,giftDate:'2026-05-01'}),[b.giftId]:giftRow({giftId:b.giftId,amountCents:50000,giftDate:'2026-05-02'})}});
  const result=await run();
  assert.equal(result.asOf,'2026-05-01');assert.equal(result.receivedCents,100000);assert.equal(result.linkedCents,150000);assert.equal(result.balanceCents,200000);assert.deepEqual(result.drift,[]);
});

test('reconciliation balance never goes below zero',async()=>{
  const a=link(1,{amountCentsAtLink:400000});
  const {run}=reconcile({links:[a],gifts:{[a.giftId]:giftRow({giftId:a.giftId,amountCents:400000})}});
  const result=await run();
  assert.equal(result.receivedCents,400000);assert.equal(result.balanceCents,0);
});

test('every drift reason is reported against its link and excludes the gift from received when it no longer qualifies',async()=>{
  const missing=link(1),voided=link(2),amount=link(3),party=link(4),currency=link(5),type=link(6),fine=link(7);
  const gifts={
    [voided.giftId]:giftRow({giftId:voided.giftId,status:'voided'}),
    [amount.giftId]:giftRow({giftId:amount.giftId,amountCents:90000}),
    [party.giftId]:giftRow({giftId:party.giftId,partyId:randomUUID()}),
    [currency.giftId]:giftRow({giftId:currency.giftId,currency:'EUR'}),
    [type.giftId]:giftRow({giftId:type.giftId,giftType:'cash'}),
    [fine.giftId]:giftRow({giftId:fine.giftId})
  };
  const {run}=reconcile({links:[missing,voided,amount,party,currency,type,fine],gifts});
  const result=await run();
  const reasons=Object.fromEntries(result.drift.map(item=>[item.linkId,item.reason]));
  assert.deepEqual(reasons,{[missing.linkId]:'gift_missing',[voided.linkId]:'gift_not_posted',[amount.linkId]:'amount_changed',[party.linkId]:'party_changed',[currency.linkId]:'currency_changed',[type.linkId]:'type_changed'});
  assert.deepEqual(result.drift.map(item=>Object.keys(item).sort()),result.drift.map(()=>['giftId','linkId','reason']));
  // Only the unchanged-qualifying gift and the amount-changed gift (live amount, still a posted grant gift of the funder) count as received.
  assert.equal(result.receivedCents,100000+90000);
  assert.equal(result.linkedCents,700000);
});

test('a gift that fails several checks reports each reason',async()=>{
  const a=link(1);
  const {run}=reconcile({links:[a],gifts:{[a.giftId]:giftRow({giftId:a.giftId,partyId:randomUUID(),giftType:'cash',amountCents:1})}});
  const result=await run();
  assert.deepEqual(result.drift.map(item=>item.reason).sort(),['amount_changed','party_changed','type_changed']);
  assert.equal(result.receivedCents,0);
});

test('without a readable fundraising pack reconciliation degrades to available:false with the grant side only',async()=>{
  const a=link(1,{amountCentsAtLink:100000}),b=link(2,{amountCentsAtLink:20000});
  const denied=new PersistenceError(PERSISTENCE_CODES.ISOLATION,'Capability is unavailable for this action.');
  const fromReader=reconcile({links:[a,b],gifts:{[a.giftId]:denied,[b.giftId]:denied}});
  const noReader=build({giftReader:null,canned:{getGrantDetail:{grant:grantRow()},listActiveGiftLinks:[a,b]}});
  for(const result of [await fromReader.run(),await noReader.service.getReconciliation({...ctx('viewer'),grantId})]){
    assert.deepEqual(result,{available:false,asOf:'2026-06-15',currency:'USD',requestedCents:500000,awardedCents:300000,awardUnknown:false,linkedCents:120000});
  }
});

test('an unavailable fundraising read for any link makes the whole answer unavailable rather than a partial total',async()=>{
  const a=link(1),b=link(2);
  const {run}=reconcile({links:[a,b],gifts:{[a.giftId]:giftRow({giftId:a.giftId}),[b.giftId]:new PersistenceError(PERSISTENCE_CODES.ISOLATION,'no')}});
  assert.equal((await run()).available,false);
});

test('other fundraising failures propagate so a transient outage is not reported as drift',async()=>{
  const a=link(1);
  const {run}=reconcile({links:[a],gifts:{[a.giftId]:new PersistenceError(PERSISTENCE_CODES.UNAVAILABLE,'pool exhausted')}});
  await assert.rejects(run,/pool exhausted/);
});

test('a grant without an award reports awardedCents null and a zero balance; an awarded grant missing its amount is flagged unknown',async()=>{
  const closed=await reconcile({grant:grantRow({stage:'closed',awardedCents:null})}).run();
  assert.deepEqual([closed.awardedCents,closed.awardUnknown,closed.balanceCents,closed.linkedCents,closed.receivedCents],[null,false,0,0,0]);
  const unknown=await reconcile({grant:grantRow({stage:'awarded',awardedCents:null})}).run();
  assert.deepEqual([unknown.awardedCents,unknown.awardUnknown,unknown.balanceCents],[null,true,0]);
});

test('reconciliation validates the as-of date and refuses unsafe link amounts',async()=>{
  assert.equal(await codeOf(reconcile({asOf:'2026-02-30'}).run()),PERSISTENCE_CODES.INVALID);
  const bad=link(1,{amountCentsAtLink:Number.MAX_SAFE_INTEGER+2});
  assert.equal(await codeOf(reconcile({links:[bad]}).run()),PERSISTENCE_CODES.VERIFICATION);
});

test('reconciliation asks for grant detail without admin-only rows and never mutates anything',async()=>{
  const {run,calls}=reconcile();
  await run();
  assert.deepEqual(calls.map(([name])=>name),['getGrantDetail','listActiveGiftLinks','getReconciliationState']);
  assert.deepEqual(calls.at(-1),['getReconciliationState',tenantId,grantId]);
  assert.deepEqual(calls.find(([name])=>name==='getGrantDetail').slice(1),[tenantId,grantId,{includeAdmin:false}]);
});

// ---- the fundraising adapter ----

test('giftReaderFor adapts the fundraising service: it unwraps the gift and is null when fundraising is absent',async()=>{
  const {giftReaderFor}=await import('../server/production/grantsService.js');
  assert.equal(giftReaderFor(null),null);assert.equal(giftReaderFor(undefined),null);assert.equal(giftReaderFor({}),null);
  const seen=[],reader=giftReaderFor({getGift:async input=>{seen.push(input);return {gift:giftRow(),events:[],receipts:[]};}});
  const input={tenantId,actorRole:'staff',actorIdentityId:identityId,giftId};
  assert.deepEqual(await reader.getGift(input),giftRow());assert.deepEqual(seen,[input]);
  assert.ok(Object.isFrozen(reader));
  const gone=giftReaderFor({getGift:async()=>{throw new PersistenceError(PERSISTENCE_CODES.NOT_FOUND,'Gift was not found.');}});
  assert.equal(await codeOf(gone.getGift(input)),PERSISTENCE_CODES.NOT_FOUND);
  assert.equal(await giftReaderFor({getGift:async()=>({})}).getGift(input),null);
});


test('the same gift cannot be linked to two grant awards',async()=>{
 const f=build({canned:{getGrantDetail:{grant:grantRow()},listActiveGiftLinks:[],giftHasActiveGrantLink:true}});
 assert.equal(await codeOf(f.service.linkGift({...ctx('staff'),...selected})),PERSISTENCE_CODES.CONFLICT);
 assert.equal(f.calls.some(([name])=>name==='createGiftLink'),false);
});

test('the workspace base currency comes from the fundraising service: reads carry it, writes pass it on, a request body cannot set it',async()=>{
  const asked=[],reader=giftReaderFor({getGift:async()=>null,getSettings:async input=>{asked.push(input.tenantId);return {baseCurrency:'JPY'};}});
  const {service,calls}=build({giftReader:reader});
  assert.equal((await service.listGrants(ctx('viewer'))).baseCurrency,'JPY');
  assert.equal((await service.getGrant({...ctx('viewer'),grantId})).baseCurrency,'JPY');
  await service.createGrant({...ctx('staff'),currency:'JPY',baseCurrency:'KWD'});
  assert.equal(calls.at(-1)[1].baseCurrency,'JPY');
  await service.updateGrant({...ctx('staff'),grantId,expectedVersion:1,currency:'JPY'});
  assert.equal(calls.at(-1)[1].baseCurrency,'JPY');
  assert.deepEqual([...new Set(asked)],[tenantId]);
  const closed=build({giftReader:giftReaderFor({getGift:async()=>null,getSettings:async()=>{throw new PersistenceError(PERSISTENCE_CODES.ISOLATION,'Capability is unavailable for this action.');}})});
  assert.equal('baseCurrency' in await closed.service.listGrants(ctx('viewer')),false);
  await closed.service.createGrant({...ctx('staff'),currency:'JPY',baseCurrency:'JPY'});
  assert.equal('baseCurrency' in closed.calls.at(-1)[1],false,'a supplied value is dropped');
});
