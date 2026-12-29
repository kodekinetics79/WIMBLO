// Consent after two records are merged: one table of cases must give the same people in the preview, the campaign
// snapshot, the run check and both database guards, which compare the whole set when they commit.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createMarketingService} from '../../server/production/marketingService.js';
import {createMarketingDefinitionService} from '../../server/production/marketingDefinitions.js';
import {createMarketingCampaignService} from '../../server/production/marketingCampaigns.js';
import {createMarketingRunService} from '../../server/production/marketingRuns.js';
import {createMarketingResultsService} from '../../server/production/marketingResults.js';
import {createTestMarketingProvider} from '../../server/production/providers/marketingProvider.js';
import {createMembershipService} from '../../server/production/membershipService.js';
import {backup,funds,merged,mergeFixture,reason,restoresEqual} from './partyMergeFixture.js';
// A service refusal: its status, code and sentence.
const conflict=sentence=>error=>error.status===409&&error.code==='PERSISTENCE_CONFLICT'&&sentence.test(error.message);

async function modules(f){
 const w=await f.world(),time={now:null},clock=()=>time.now??new Date();
 const deps={...f.deps,controlRepository:w.controlRepository,clock};
 const consent=createMarketingService(deps),definitions=createMarketingDefinitionService(deps),campaigns=createMarketingCampaignService(deps);
 const runs=createMarketingRunService({...deps,provider:createTestMarketingProvider()}),results=createMarketingResultsService(deps);
 const membership=createMembershipService(f.deps);
 const call=fn=>w.run(fn);
 const body=extra=>({requestId:randomUUID(),...extra});
 const contact=async(partyId,isPrimary=true)=>{
  const contactId=randomUUID(),email=`${contactId}@example.invalid`;
  await w.q("INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value,is_primary) VALUES($1,$2,$3,'email',$4,$4,$5)",[w.tenantId,contactId,partyId,email,isPrimary]);
  return contactId;
 };
 const view=contactId=>call(auth=>consent.get({auth,contactId})).then(r=>r.contact);
 let tick=Date.now()-3_600_000;
 // Each decision is a second after the last one unless the caller holds the instant.
 const decide=async(contactId,action,at)=>{
  const current=await view(contactId);
  time.now=at??new Date(tick+=1000);
  try{return await call(auth=>consent.decide({auth,contactId,body:body({expectedVersion:current.version,contactVersion:current.contactVersion,partyVersion:current.partyVersion,action,reason})}));}
  finally{time.now=null;}
 };
 let definition;
 const define=async()=>definition??=await (async()=>{
  const {audienceId}=await call(auth=>definitions.saveAudience({auth,body:body({expectedVersion:0,name:'Everyone',partyType:'all',tag:null,list:null})}));
  const {templateId}=await call(auth=>definitions.saveTemplate({auth,body:body({expectedVersion:0,name:'News',subject:'Local',body:'Private.'})}));
  await call(auth=>definitions.approve({auth,templateId,body:body({expectedVersion:1})}));
  return {audienceId,templateId};
 })();
 const preview=async()=>{const {audienceId}=await define();return call(auth=>definitions.preview({auth,audienceId,version:1}));};
 const approve=async()=>{
  const {audienceId,templateId}=await define();
  const {campaignId}=await call(auth=>campaigns.save({auth,body:body({expectedVersion:0,name:`C ${randomUUID()}`,audienceId,audienceVersion:1,templateId,templateVersion:2})}));
  const {eligibleCount,sourceDigest}=await preview();
  await call(auth=>campaigns.approve({auth,campaignId,body:body({expectedVersion:1,eligibleCount,sourceDigest})}));
  return {campaignId,sourceDigest};
 };
 const status=campaignId=>call(auth=>runs.status({auth,campaignId,version:2}));
 const simulate=async({campaignId,sourceDigest},at)=>{
  time.now=at??null;
  try{return await call(auth=>runs.simulate({auth,campaignId,body:body({expectedVersion:2,sourceDigest})}));}finally{time.now=null;}
 };
 const frozen=campaignId=>call(auth=>campaigns.get({auth,campaignId,version:2})).then(r=>r.recipients.map(row=>row.partyId).sort());
 const figures=(campaignId,days=30)=>call(auth=>results.results({auth,campaignId,version:2,days}));
 const enroll=async partyId=>{
  const {planId}=await call(auth=>membership.savePlan({auth,body:body({expectedVersion:0,name:`Plan ${randomUUID()}`,description:'Members',active:true,graceDays:0})}));
  const today=new Date().toISOString().slice(0,10);
  await call(async auth=>membership.mutate({auth,action:'enroll',body:body({planId,planVersion:1,partyId,partyVersion:await w.partyVersion(partyId),startsOn:today,endsOn:today,reason})}));
 };
 return {...w,consent,definitions,campaigns,runs,call,contact,view,decide,preview,approve,status,simulate,frozen,figures,enroll};
}

// Each case: decisions on the record that is merged away (`old`) and on the one that stays (`kept`), in the order made.
const CASES=[
 {name:'no decision anywhere',steps:[],eligible:false},
 {name:'retained grant only',steps:[['old','grant']],eligible:false},
 {name:'granted',steps:[['kept','grant']],eligible:true},
 {name:'withdrawn on the survivor',steps:[['kept','grant'],['kept','withdraw']],eligible:false},
 {name:'withdrawn before the survivor grant',steps:[['old','withdraw'],['kept','grant']],eligible:true},
 {name:'withdrawn after the survivor grant',steps:[['kept','grant'],['old','withdraw']],eligible:false},
 {name:'withdrawn at the same instant',steps:[['kept','grant','same'],['old','withdraw','same']],eligible:false},
 {name:'suppressed only',steps:[['kept','grant'],['old','suppress']],eligible:false},
 {name:'suppressed then released',steps:[['kept','grant'],['old','suppress'],['old','release']],eligible:false},
 {name:'suppressed, then the survivor agrees again',steps:[['kept','grant'],['old','suppress'],['kept','withdraw'],['kept','grant']],eligible:true},
 {name:'withdrawn then granted again',steps:[['kept','grant'],['old','withdraw'],['old','grant']],eligible:true},
 {name:'allowed again by staff',steps:[['kept','grant'],['old','withdraw'],['kept','withdraw'],['kept','grant']],eligible:true}
];

async function arrange(w){
 const same=new Date(),cases=[];
 for(const spec of CASES){
  const old=await w.person(`Old ${spec.name}`),kept=await w.person(`Kept ${spec.name}`);
  const ids={old:await w.contact(old),kept:await w.contact(kept)};
  for(const [who,action,when] of spec.steps)await w.decide(ids[who],action,when==='same'?same:undefined);
  cases.push({...spec,old,kept,ids,merges:[[old,kept]]});
 }
 {// A chain of three: the withdrawal is two merges away.
  const first=await w.person('Chain first'),second=await w.person('Chain second'),last=await w.person('Chain last');
  const ids={old:await w.contact(first),middle:await w.contact(second),kept:await w.contact(last)};
  await w.decide(ids.kept,'grant');await w.decide(ids.old,'withdraw');
  cases.push({name:'chain of three',eligible:false,old:first,kept:last,ids,merges:[[first,second],[second,last]]});
 }
 {// One person, never merged, with a second address they withdrew: today's behaviour stays.
  const person=await w.person('Two addresses'),ids={kept:await w.contact(person),other:await w.contact(person,false)};
  await w.decide(ids.kept,'grant');await w.decide(ids.other,'withdraw');
  cases.push({name:'own second address withdrawn',eligible:true,kept:person,ids,merges:[]});
 }
 return cases;
}

test('consent follows merged records in PostgreSQL',async t=>{
 const f=await mergeFixture(t),w=await modules(f),other=await modules(f);
 const cases=await arrange(w);
 const early=await w.approve();
 for(const row of cases)for(const [a,b] of row.merges)await w.merge(a,b);
 const expected=cases.filter(row=>row.eligible).map(row=>row.kept).sort();
 const named=ids=>cases.filter(row=>ids.includes(row.kept)).map(row=>row.name);

 await t.test('preview, snapshot, run check and both guards agree on the same people',async()=>{
  const seen=await w.preview();
  assert.deepEqual(named(seen.recipients.map(row=>row.partyId)),named(expected));
  assert.deepEqual(seen.recipients.map(row=>row.partyId).sort(),expected);
  const campaign=await w.approve();
  assert.deepEqual(await w.frozen(campaign.campaignId),expected);
  assert.equal((await w.status(campaign.campaignId)).eligible,true);
  await w.simulate(campaign);
  for(const row of cases){
   const seenContact=await w.view(row.ids.kept);
   assert.equal(seenContact.eligible,row.eligible,row.name);
  }
  const blockedEarlier=cases.find(row=>row.name==='withdrawn after the survivor grant');
  assert.equal((await w.view(blockedEarlier.ids.kept)).earlierWithdrawal,true);
  assert.equal((await w.view(cases.find(row=>row.name==='granted').ids.kept)).earlierWithdrawal,undefined);
 });

 await t.test('a campaign approved before the merge cannot run after it',async()=>{
  assert.equal((await w.status(early.campaignId)).eligible,false);
  await assert.rejects(()=>w.simulate(early),conflict(/This campaign cannot run a simulation/));
 });

 await t.test('a retained contact can be withdrawn and suppressed but not granted or released',async()=>{
  const row=cases.find(item=>item.name==='granted'),silent=cases.find(item=>item.name==='no decision anywhere');
  const shown=await w.view(row.ids.old);
  assert.equal(shown.partyName,`Kept ${row.name}`);assert.equal(shown.recordedName,`Old ${row.name}`);
  assert.equal(shown.personPartyId,row.kept);assert.equal(shown.eligible,false);
  const found=await w.call(auth=>w.consent.list({auth,q:`Kept ${silent.name}`}));
  assert.equal(found.contacts.length,2);
  await assert.rejects(()=>w.decide(row.ids.old,'grant'),merged(row.kept));
  const before=await w.approve();
  await w.decide(row.ids.old,'withdraw');
  assert.equal((await w.view(row.ids.kept)).eligible,false);
  assert.equal((await w.view(row.ids.kept)).earlierWithdrawal,true);
  assert.equal((await w.status(before.campaignId)).eligible,false);
  await assert.rejects(()=>w.simulate(before),conflict(/This campaign cannot run a simulation/));
  await w.decide(silent.ids.old,'suppress');
  await assert.rejects(()=>w.decide(silent.ids.old,'release'),merged(silent.kept));
  // The database refuses the same release when the application's check is passed by.
  await assert.rejects(()=>w.tx(async s=>{
   const {rows:[last]}=await s.query('SELECT * FROM marketing_contact_events WHERE contact_id=$1 ORDER BY version DESC LIMIT 1',[silent.ids.old]);
   const row={...last,version:last.version+1,action:'release',suppressed:false,request_id:randomUUID()},keys=Object.keys(row).filter(k=>k!=='at');
   await s.query(`INSERT INTO marketing_contact_events(${keys.join(',')},at) VALUES(${keys.map((_,i)=>`$${i+1}`).join(',')},transaction_timestamp())`,keys.map(k=>row[k]));
  }),error=>error.detail?.constraint==='marketing_consent_conflict'&&/Refresh the email contact and party/.test(error.message));
  await w.decide(row.ids.kept,'withdraw');await w.decide(row.ids.kept,'grant');
  assert.equal((await w.view(row.ids.kept)).eligible,true);
 });

 await t.test('a restored workspace equals the merged one',async()=>{
  await restoresEqual(await backup(f,w.tenantId));
 });

 await t.test('another workspace learns nothing about the survivor',async()=>{
  const row=cases[0];
  await assert.rejects(()=>other.view(row.ids.old),error=>error.status===404&&error.detail?.survivorPartyId===undefined&&!error.message.includes(row.kept));
 });
});

test('campaign results count merged people once and keep every cent',async t=>{
 const f=await mergeFixture(t),w=await modules(f),{gift}=await funds(f,w);
 const people={};
 for(const name of ['A','B','C','E']){
  people[name]=await w.person(`Result ${name}`);
  if(name!=='E')await w.decide(await w.contact(people[name]),'grant');
 }
 // Gifts carry the fixture's date, so the first run is recorded just before it.
 const first=await w.approve(),second=await w.approve();
 await w.simulate(first,new Date('2025-02-20T12:00:00Z'));await w.simulate(second);
 await gift(people.A,1001);await gift(people.B,2002);await gift(people.C,4004);await gift(people.E,8008);
 await w.enroll(people.A);await w.enroll(people.B);
 const money=async()=>(await w.figures(first.campaignId)).gifts;
 const members=async()=>(await w.figures(second.campaignId)).memberships;
 assert.deepEqual(await money(),{status:'available',people:3,totals:[{currency:'USD',scale:2,gifts:3,cashMinor:7007,inKindMinor:0}]});
 assert.deepEqual(await members(),{status:'available',people:2,memberships:2});
 await w.merge(people.A,people.B);
 assert.deepEqual(await money(),{status:'available',people:2,totals:[{currency:'USD',scale:2,gifts:3,cashMinor:7007,inKindMinor:0}]});
 assert.deepEqual(await members(),{status:'available',people:1,memberships:2});
 // A record that was not a recipient, merged into one that was, is the same person as that recipient.
 await w.merge(people.E,people.C);
 assert.deepEqual(await money(),{status:'available',people:2,totals:[{currency:'USD',scale:2,gifts:4,cashMinor:15015,inKindMinor:0}]});
 assert.equal((await w.figures(first.campaignId)).recipientCount,3);
});

async function race(f,w,first,second){
 let release,held;const holding=new Promise(resolve=>{held=resolve;});
 const holder=w.tx(async s=>{await s.query('SELECT public.wimblo_crm_write_gate()');held();await new Promise(resolve=>{release=resolve;});});
 await holding;
 const settle=promise=>promise.then(value=>({value}),error=>({error}));
 let one,two;
 try{one=settle(first());await f.waitBlocked(1);two=settle(second());await f.waitBlocked(2);}finally{release();}
 await holder;
 return Promise.all([one,two]);
}

test('a merge racing a withdrawal never leaves the survivor mailable',async t=>{
 const f=await mergeFixture(t),w=await modules(f);
 for(const mergeFirst of [true,false]){
  await t.test(`merge ${mergeFirst?'first':'second'}`,async()=>{
   const a=await w.person('Race old'),b=await w.person('Race kept'),old=await w.contact(a),kept=await w.contact(b);
   await w.decide(kept,'grant');
   const reviewed=await w.review(a,b),shown=await w.view(old);
   const withdraw=()=>w.call(auth=>w.consent.decide({auth,contactId:old,body:{requestId:randomUUID(),expectedVersion:shown.version,
    contactVersion:shown.contactVersion,partyVersion:shown.partyVersion,action:'withdraw',reason}}));
   const clash=()=>w.commit(reviewed);
   const [one,two]=mergeFirst?await race(f,w,clash,withdraw):await race(f,w,withdraw,clash);
   assert.equal(one.error,undefined,one.error?.message);
   if(two.error){
    assert.equal(two.error.status??409,409,two.error.message);
    if(mergeFirst)await w.decide(old,'withdraw');else await w.merge(a,b);
   }
   assert.equal((await w.view(kept)).eligible,false);
  });
 }
});
