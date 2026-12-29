import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
async function login(t,origin,{email,password,secret}){
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const {challengeToken}=await (await client.post('/api/auth/login',{data:{email,password}})).json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}});
 assert.equal(verified.status(),200);
 let {csrfToken}=await verified.json();
 return async(url,data,expected=200,method=data?'POST':'GET',extraHeaders={})=>{
  const response=await client.fetch(url,{method,data,headers:{'X-CSRF-Token':csrfToken,...extraHeaders}});
  const status=response.status(),body=await response.json();
  if(expected!==null)assert.equal(status,expected,method+' '+url+' '+JSON.stringify(body));
  if(status>=400&&status<500)assert.deepEqual(body,body.code==='CONFLICT_REFUSED'&&status===409?{error:String(body.error),code:'CONFLICT_REFUSED'}:{error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'});
  if(url==='/api/auth/tenant'&&status===200)csrfToken=body.csrfToken;
  return expected===null?{status,body}:body;
 };
}

const key=()=>({requestId:randomUUID()});
const fr='/api/fundraising',grants='/api/grants';
const link=(gift,expectedVersion)=>({...key(),giftId:gift.giftId,giftVersion:gift.version,expectedVersion});
const unlink=(gift,expectedVersion)=>({...link(gift,expectedVersion),reason:'Synthetic allocation correction'});
const benefit=(expectedVersion,completed=true)=>({...key(),expectedVersion,index:0,completed});
const event=name=>({...key(),name,location:'Community room',startsAt:'2027-05-02T13:00:00.000Z',endsAt:'2027-05-02T14:00:00.000Z',
 capacity:10,ticketTypes:[{name:'General',capacity:10}]});
const target=id=>'/api/events/'+id+'/sponsorships';

test('Internal event sponsorships reconcile existing gifts once across tenant-scoped HTTPS and PostgreSQL',async t=>{
 const {origin,accounts,tenantPool,grantMembership,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeEvents:true,includeFundraising:true,includeGrants:true,includeStaff:true,includeHelper:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,helper,other]=await Promise.all([a.owner,a.staff,a.viewer,a.helper,b.owner].map(user=>login(t,origin,user)));
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const org=async(name,actor=owner,status='active')=>(await actor('/api/crm/organizations',{displayName:name,legalName:name,status},201)).party.partyId;
 const partyId=await org('Local sponsor'),alternate=await org('Second sponsor'),inactive=await org('Inactive sponsor',owner,'inactive');
 const foreign=await org('Foreign sponsor',other);
 const {party:person}=await owner('/api/crm/people',{firstName:'Local',lastName:'Guest',displayName:'Local Guest'},201);
 const {eventId}=await owner('/api/events',event('North workshop'),201);
 const second=await owner('/api/events',event('South workshop'),201);
 const base=target(eventId),south=target(second.eventId);
 const agreement=(over={})=>({...key(),partyId,title:'Workshop sponsor',amountCents:10000,currency:'USD',benefits:['Signage','Program listing'],...over});
 const configure=async actor=>{
  await actor(fr+'/settings',{baseCurrency:'USD',fiscalYearStartMonth:7,acknowledgementTaskEnabled:false,expectedVersion:0},200,'PUT');
  return (await actor(fr+'/designations',{name:'General sponsorship',accountCode:'4000'},201)).designation.designationId;
 };
 const postGift=async(actor,id,designationId,amountCents,over={})=>(await actor(fr+'/gifts',{partyId:id,amountCents,giftDate:'2025-07-01',
  currency:'USD',giftType:'sponsorship',paymentMethod:'check',giftKind:'one_time',allocations:[{designationId,amountCents}],...over},
  201,'POST',{'Idempotency-Key':randomUUID()})).gift;
 const giftPath=gift=>fr+'/gifts/'+gift.giftId;
 const correct=(gift,patch,expected=200)=>owner(giftPath(gift)+'/corrections',{expectedVersion:gift.version,reason:'Synthetic correction',...patch},expected);
 const entries=async(path=base)=>(await staff(path)).sponsorships;
 const snapshot=async()=>({
  agreements:await rows('SELECT * FROM event_sponsorships WHERE tenant_id=$1 ORDER BY sponsorship_id'),
  actions:await rows('SELECT * FROM event_sponsorship_actions WHERE tenant_id=$1 ORDER BY sponsorship_id,version'),
  keys:await rows('SELECT * FROM event_requests WHERE tenant_id=$1 ORDER BY request_id'),
  audits:await rows("SELECT actor_identity_id,transaction_key,action,target_type,target_id,details FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action LIKE 'events.sponsorship%' ORDER BY audit_id")
 });
 const money=async()=>({
  gifts:await rows('SELECT * FROM fundraising_gifts WHERE tenant_id=$1 ORDER BY gift_id'),
  allocations:await rows('SELECT * FROM fundraising_gift_allocations WHERE tenant_id=$1 ORDER BY gift_id,designation_id'),
  receipts:await rows('SELECT * FROM fundraising_receipts WHERE tenant_id=$1 ORDER BY receipt_id'),
  events:await rows('SELECT * FROM fundraising_events WHERE tenant_id=$1 ORDER BY event_id'),
  jobs:await rows('SELECT count(*) FROM wimblo_platform.durable_jobs WHERE tenant_id=$1')
 });
 const command=agreement();
 assert.deepEqual(await owner(base),{currency:null,sponsorships:[]});
 await owner(base,command,409);
 const designationId=await configure(owner);
 const foreignGift=await postGift(other,foreign,await configure(other),1000);
 const gift=(amount,over)=>postGift(owner,partyId,designationId,amount,over);
 await t.test('assignment requires an open event, an active organization, configured currency and an authorized writer',async()=>{
  const before=await snapshot();
  assert.deepEqual(await staff(base),{currency:'USD',sponsorships:[]});
  for(const actor of [helper,viewer]){
   await actor(base,undefined,403);
   await actor(base,command,403);
  }
  await staff(base,command,403);
  await other(base,undefined,404);
  await other(base,agreement({partyId:foreign}),404);
  await owner(base,agreement({partyId:foreign}),404);
  await owner(base,command,403,'POST',{'X-CSRF-Token':'invalid'});
  for(const changes of [{partyId:inactive},{partyId:person.partyId},{currency:'CAD'}])await owner(base,agreement(changes),409);
  for(const changes of [{amountCents:0},{amountCents:1.5},{amountCents:1000000000001},{benefits:[]},{benefits:['Banner','Banner']},{fee:1}]){
   await owner(base,agreement(changes),400);
  }
  assert.deepEqual(await snapshot(),before);
 });

 const first=await owner(base,command),{sponsorshipId}=first;
 await t.test('the first agreement protects the configured currency before the first gift',async()=>{
  const settingsPath=fr+'/settings';
  const before=await owner(settingsPath);
  assert.equal(before.settings.baseCurrency,'USD');
  assert.deepEqual(await rows('SELECT gift_id FROM fundraising_gifts WHERE tenant_id=$1'),[]);
  assert.deepEqual(await owner(settingsPath,{baseCurrency:'CAD',fiscalYearStartMonth:7,acknowledgementTaskEnabled:false,expectedVersion:before.settings.version},409,'PUT'),
   {error:'The tenant currency cannot change once fundraising records exist.',code:'CONFLICT_REFUSED'});
  assert.deepEqual(await owner(settingsPath),before);
 });
 const path=base+'/'+sponsorshipId,links=path+'/links',release=path+'/unlink',benefits=path+'/benefits';
 const eligible=(prefix=path,offset=0)=>prefix+'/eligible-gifts?offset='+offset;
 const state=async()=> (await entries()).find(s=>s.sponsorshipId===sponsorshipId);
 const totals=async(version,received,reserved)=>{
  const item=await state();
  assert.deepEqual([item.version,item.receivedCents,item.reservedCents,item.balanceCents],[version,received,reserved,10000-received]);
  return item;
 };
 await t.test('command replays bind actor and payload, while foreign and cross-event access returns no agreement',async()=>{
  assert.deepEqual(first,{requestId:command.requestId,sponsorshipId,version:1,replayed:false});
  assert.deepEqual(await owner(base,command),{...first,replayed:true});
  await owner(base,{...command,amountCents:20000},409);
  await owner(base,agreement({title:command.title.toLowerCase()}),409);
  await other(eligible(),undefined,404);
  await owner(eligible(south+'/'+sponsorshipId),undefined,404);
  await owner(south+'/'+sponsorshipId+'/benefits',benefit(1),404);
  await staff(eligible(),undefined,403);
  await staff(links,link(foreignGift,1),403);
  await owner(links,link(foreignGift,1),404);
  const item=await totals(1,0,0);
  assert.equal(item.partyId,partyId);
  assert.equal(item.displayName,'Local sponsor');
  assert.deepEqual(item.benefits,command.benefits.map(name=>({name,completed:false})));
  assert.deepEqual(item.links,[]);
 });
 // Reuse the other tenant's authenticated actor as a newly admitted admin here, within the login limit.
 const {membershipId}=await grantMembership({tenantId,identityId:b.owner.identityId,role:'admin'});
 await other('/api/auth/tenant',{membershipId});
 const admin=other;
 await admin(base,command,409);
 const {pledge:{pledgeId}}=await owner(fr+'/pledges',{partyId,name:'Separate pledge',amountCents:30000,startDate:'2025-01-01',
  installments:4,frequency:'quarterly',designationId},201);
 const past=await gift(4000),future=await gift(6000,{giftDate:'2099-07-01'}),tooLarge=await gift(10001);
 const wrong=[tooLarge,await gift(1000,{giftType:'cash'}),await gift(1000,{partyId:alternate}),await gift(1000,{giftKind:'recurring'}),
  await gift(1000,{pledgeId}),await gift(1000,{giftKind:'pledge_payment'})];
 await t.test('selection includes only whole eligible sponsorship gifts, with gift and agreement version checks',async()=>{
  const before=await money();
  const page=await admin(eligible());
  assert.equal(page.nextOffset,null);
  assert.deepEqual(page.gifts.map(g=>g.giftId).sort(),[past.giftId,future.giftId].sort());
  for(const item of [past,future]){
   const {giftId,giftDate,amountCents,version}=item;
   assert.deepEqual(page.gifts.find(g=>g.giftId===giftId),{giftId,giftDate,amountCents,version});
  }
  for(const item of wrong)await owner(links,link(item,1),409);
  await owner(links,{...link(past,1),giftVersion:2},409);
  await admin(links,link(past,2),409);
  assert.deepEqual(await money(),before);
  await totals(1,0,0);
 });

 await owner('/api/events/'+eventId+'/close',{...key(),expectedVersion:1});
 await t.test('closing stops new commitments but staff can fulfill benefits and admins can reconcile',async()=>{
  await owner(base,agreement({title:'Late sponsor'}),409);
  const action=benefit(1),result=await staff(benefits,action);
  assert.deepEqual(result,{requestId:action.requestId,sponsorshipId,version:2,replayed:false});
  assert.deepEqual(await staff(benefits,action),{...result,replayed:true});
  await owner(benefits,action,409);
  await staff(benefits,benefit(1,false),409);
  assert.equal((await totals(2,0,0)).benefits[0].completed,true);
 });

 const action=link(past,2);
 await t.test('audit failure rolls back the link, request key and version without changing any gift or allocation',async()=>{
  const url=localDatabaseUrl();url.pathname='/'+database;
  const db=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
  const before=await snapshot(),balances=await money();
  try{
   await db.withAdminSession(async session=>{
    await session.query(`CREATE FUNCTION fail_sponsorship_audit() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN IF NEW.action='events.sponsorship_link' THEN RAISE EXCEPTION 'Synthetic audit failure'; END IF; RETURN NEW; END $$`);
    await session.query('CREATE TRIGGER fail_sponsorship_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION fail_sponsorship_audit()');
   });
   const result=await admin(links,action,null);
   assert.ok([500,503].includes(result.status),JSON.stringify(result));
   assert.deepEqual(await snapshot(),before);
   assert.deepEqual(await money(),balances);
  }finally{
   try{await db.withAdminSession(async session=>{
    await session.query('DROP TRIGGER IF EXISTS fail_sponsorship_audit ON wimblo_platform.sensitive_audit');
    await session.query('DROP FUNCTION IF EXISTS fail_sponsorship_audit()');
   });}finally{await db.end();}
  }
 });

 await t.test('current and future gifts share the cap but only current posted amounts count as received',async()=>{
  const extra=await gift(1),before=await money();
  const pair=await Promise.all([admin(links,action),admin(links,action)]);
  assert.deepEqual(pair.find(r=>!r.replayed),{requestId:action.requestId,sponsorshipId,version:3,replayed:false});
  assert.deepEqual(pair.find(r=>r.replayed),{requestId:action.requestId,sponsorshipId,version:3,replayed:true});
  await totals(3,4000,0);
  await owner(links,link(past,3),409);
  await owner(links,link(future,3));
  await totals(4,4000,6000);
  await owner(links,link(extra,4),409);
  assert.deepEqual(await admin(eligible()),{gifts:[],nextOffset:null});
  await staff(release,unlink(past,4),403);
  await owner(release,{...unlink(past,4),giftVersion:2},409);
  await owner(release,{...unlink(past,4),reason:' '},400);
  for(const patch of [{giftType:'grant'},{giftDate:'2025-07-02'},{partyId:alternate},{pledgeId},{giftKind:'recurring'},
   {amountCents:3000,allocations:[{designationId,amountCents:3000}]}])await correct(past,patch,409);
  await assert.rejects(()=>rows("UPDATE fundraising_gifts SET gift_type='grant' WHERE tenant_id=$1 AND gift_id=$2",past.giftId),
   e=>e.detail?.pgCode==='23514');
  assert.deepEqual(await money(),before);
  assert.equal((await owner(fr+'/pledges/'+pledgeId)).pledge.receivedCents,1000);
 });

 await t.test('void and refund release capacity while preserving the link amount, date and current gift status',async()=>{
  const {gift:voided}=await owner(giftPath(past)+'/void',{expectedVersion:1,reason:'Synthetic duplicate'});
  const afterVoid=await totals(4,0,6000);
  const item=afterVoid.links.find(r=>r.giftId===past.giftId);
  assert.deepEqual(item,{giftId:past.giftId,amountCents:4000,giftDate:past.giftDate,giftVersion:voided.version,status:'voided',linked:true});
  await owner(release,unlink(past,4),409);
  const replacement=await gift(4000);
  await owner(links,link(replacement,4));
  await totals(5,4000,6000);
  const {gift:refunded}=await owner(giftPath(replacement)+'/refund',{expectedVersion:1,refundDate:'2025-07-02',reason:'Synthetic refund'});
  const afterRefund=await totals(5,0,6000);
  const refundedRow=afterRefund.links.find(r=>r.giftId===replacement.giftId);
  assert.equal(refundedRow.status,'refunded');
  assert.equal(refundedRow.giftVersion,refunded.version);
  const last=await gift(4000);
  await owner(links,link(last,5));
  await totals(6,4000,6000);
  const before=await money(),remove=unlink(future,6);
  const released=await owner(release,remove);
  assert.deepEqual(await owner(release,remove),{...released,replayed:true});
  const freed=await totals(7,4000,0);
  assert.equal(freed.links.find(g=>g.giftId===future.giftId).linked,false);
  assert.ok((await owner(eligible())).gifts.some(g=>g.giftId===future.giftId));
  await owner(links,link(future,7));
  const reattached=await totals(8,4000,6000);
  assert.deepEqual(reattached.links.filter(g=>g.giftId===future.giftId).map(g=>g.linked).sort(),[false,true]);
  assert.deepEqual(await money(),before);
 });

 await t.test('concurrent assignments across events can claim a given gift only once',async()=>{
  const northEvent=await owner('/api/events',event('Third workshop'),201);
  const bases=[south,target(northEvent.eventId)];
  const agreements=await Promise.all(bases.map(url=>owner(url,agreement({amountCents:2000}))));
  const urls=agreements.map((r,i)=>bases[i]+'/'+r.sponsorshipId);
  const shared=await gift(2000),before=await money();
  const outcomes=await Promise.all([owner(urls[0]+'/links',link(shared,1),null),admin(urls[1]+'/links',link(shared,1),null)]);
  assert.deepEqual(outcomes.map(r=>r.status).sort(),[200,409],JSON.stringify(outcomes));
  const wins=outcomes.findIndex(r=>r.status===200),loses=1-wins;
  const amounts=await Promise.all(bases.map(async url=>(await entries(url))[0].receivedCents));
  assert.equal(amounts[wins],2000);
  assert.equal(amounts[loses],0);
  assert.ok(!(await owner(eligible(urls[loses]))).gifts.some(g=>g.giftId===shared.giftId));
  await owner(urls[wins]+'/unlink',unlink(shared,2));
  await admin(urls[loses]+'/links',link(shared,1));
  assert.equal((await entries(bases[wins]))[0].receivedCents,0);
  assert.equal((await entries(bases[loses]))[0].receivedCents,2000);
  assert.deepEqual(await money(),before);
 });

 await t.test('changing a grant-linked gift type does not free it for sponsorship until the award link is released',async()=>{
  const source=await gift(1200,{giftType:'grant'});
  let {grant}=await owner(grants,{name:'Synthetic award',funderPartyId:partyId,requestedCents:5000,currency:'USD',applicationDeadline:'2025-04-01'},201);
  const grantPath=grants+'/'+grant.grantId;
  for(const update of [{toStage:'preparing'},{toStage:'submitted',submittedOn:'2025-03-21'},{toStage:'awarded',decisionDate:'2025-04-01',awardedCents:5000}]){
   ({grant}=await owner(grantPath+'/stage',{expectedVersion:grant.version,...update}));
  }
  const grantLink=gift=>({giftId:gift.giftId,expectedGiftVersion:gift.version,expectedGrantVersion:grant.version});
  const {giftLink}=await owner(grantPath+'/gift-links',grantLink(source),201);
  const {gift:changed}=await correct(source,{giftType:'sponsorship'});
  const {sponsorshipId:id}=await owner(south,agreement({title:'Separate commitment',amountCents:1200}));
  const prefix=south+'/'+id;
  const available=async()=>(await admin(eligible(prefix))).gifts.some(g=>g.giftId===changed.giftId);
  const before=await money();
  assert.equal(await available(),false);
  await owner(prefix+'/links',link(changed,1),409);
  await owner(grants+'/gift-links/'+giftLink.linkId+'/unlink',{expectedVersion:giftLink.version,reason:'Correct gift source'});
  assert.equal(await available(),true);
  await owner(prefix+'/links',link(changed,1));
  await owner(grantPath+'/gift-links',grantLink(changed),409);
  await correct(changed,{giftType:'grant'},409);
  assert.deepEqual(await money(),before);
  await owner(prefix+'/unlink',unlink(changed,2));
  const {gift:restored}=await correct(changed,{giftType:'grant'});
  await owner(grantPath+'/gift-links',grantLink(restored),201);
  assert.equal((await owner(grantPath+'/reconciliation')).receivedCents,1200);
  assert.equal((await entries(south)).find(item=>item.sponsorshipId===id).receivedCents,0);
 });

 await t.test('inactive sponsors keep history and permit a corrective unlink without changing either gift',async()=>{
  const sponsor=await org('Former sponsor');
  const {sponsorshipId:id}=await owner(south,agreement({partyId:sponsor,title:'Local partner',amountCents:5000}));
  const url=south+'/'+id,read=async()=>(await entries(south)).find(r=>r.sponsorshipId===id);
  const paid=await gift(2000,{partyId:sponsor}),candidate=await gift(1000,{partyId:sponsor});
  const original=await money();
  await owner(url+'/links',link(paid,1));
  await staff(url+'/benefits',benefit(2));
  const active=await read();
  assert.equal(active.organizationActive,true);
  assert.equal(active.receivedCents,2000);
  assert.deepEqual((await admin(eligible(url))).gifts.map(g=>g.giftId),[candidate.giftId]);
  await owner('/api/crm/parties/'+sponsor,{expectedVersion:1,status:'inactive'},200,'PATCH');
  const retained={...active,organizationActive:false};
  assert.deepEqual(await read(),retained);
  await admin(eligible(url),undefined,409);
  await staff(url+'/benefits',benefit(3,false),409);
  await owner(url+'/links',link(candidate,3),409);
  assert.deepEqual(await read(),retained);
  const request=unlink(paid,3);
  await staff(url+'/unlink',request,403);
  const result=await admin(url+'/unlink',request);
  assert.deepEqual(result,{requestId:request.requestId,sponsorshipId:id,version:4,replayed:false});
  assert.deepEqual(await read(),{...retained,version:4,receivedCents:0,balanceCents:5000,links:[{...active.links[0],linked:false}]});
  assert.deepEqual(await money(),original);
 });

 await t.test('eligible pages have no duplicates or missing gifts when dates tie',async()=>{
  const paged=await org('Paged sponsor');
  const {sponsorshipId:id}=await admin(south,agreement({title:'Community match',partyId:paged,amountCents:99}));
  const prefix=south+'/'+id,ids=[];
  for(let i=0;i<51;i++)ids.push((await gift(1,{partyId:paged})).giftId);
  const first=await owner(eligible(prefix)),last=await admin(eligible(prefix,first.nextOffset));
  assert.equal(first.gifts.length,50);
  assert.equal(first.nextOffset,50);
  assert.equal(last.nextOffset,null);
  assert.deepEqual([...first.gifts,...last.gifts].map(g=>g.giftId).sort(),ids.sort());
 });

 await t.test('immutable records have exactly one matching receipt and audit each and stay invisible to the other tenant',async()=>{
  const {agreements,actions,keys,audits}=await snapshot();
  const changes=[...agreements.map(row=>({...row,action:'created',version:1})),...actions];
  assert.equal(audits.length,changes.length);
  for(const r of changes){
   const entry=audits.find(a=>a.transaction_key===r.request_id);
   assert.deepEqual([entry.action,entry.actor_identity_id,entry.target_type,entry.target_id],
    ['events.sponsorship_'+r.action,r.actor_identity_id,'event_sponsorship',r.sponsorship_id]);
   assert.deepEqual(entry.details,{eventId:r.event_id,version:r.version});
   assert.equal(keys.filter(k=>k.request_id===r.request_id&&k.actor_identity_id===r.actor_identity_id).length,1);
  }
  for(const table of ['event_sponsorships','event_sponsorship_actions']){
   const hidden=await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT * FROM '+table));
   assert.deepEqual(hidden.rows,[]);
   for(const sql of ['UPDATE '+table+' SET at=now()','DELETE FROM '+table]){
    await assert.rejects(()=>rows(sql+' WHERE tenant_id=$1'),e=>e.detail?.pgCode==='42501');
   }
  }
  assert.deepEqual(await rows('SELECT receipt_id FROM fundraising_receipts WHERE tenant_id=$1'),[]);
 });

 await t.test('suspension blocks list, eligibility, replay and new writes without changing history',async()=>{
  const modules=createModuleService({tenantPool}),before=await snapshot();
  for(const code of ['fundraising','events']){
   const active=(await modules.list(tenantId)).find(m=>m.code===code);
   const paused=await modules.suspend({tenantId,code,expectedVersion:active.version,reason:'Synthetic suspension'});
   await staff(base,undefined,403);
   await admin(eligible(),undefined,403);
   await owner(base,command,403);
   await admin(links,action,403);
   await staff(benefits,benefit(8,false),403);
   assert.deepEqual(await snapshot(),before);
   if(code==='fundraising')await modules.enable({tenantId,code,expectedVersion:paused.version,actorIdentityId:a.owner.identityId,reason:'Synthetic restoration'});
  }
 });
});
