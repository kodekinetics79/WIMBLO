import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createProductionHarness} from '../e2e/production-harness.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
async function login(t,origin,{email,password,secret}){
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const {challengeToken}=await (await client.post('/api/auth/login',{data:{email,password}})).json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}});
 assert.equal(verified.status(),200);
 const {csrfToken}=await verified.json();
 return async(url,data,expected=200,method=data?'POST':'GET',extraHeaders={})=>{
  const response=await client.fetch(url,{method,data,headers:{'X-CSRF-Token':csrfToken,...extraHeaders}});
  const status=response.status(),body=await response.json();
  assert.equal(status,expected,method+' '+url+' '+JSON.stringify(body));
  return body;
 };
}

const key=()=>({requestId:randomUUID()});
const fr='/api/fundraising';
const event=name=>({...key(),name,location:'Community room',startsAt:'2027-05-02T13:00:00.000Z',endsAt:'2027-05-02T14:00:00.000Z',
 capacity:10,ticketTypes:[{name:'General',capacity:10}]});
const link=gift=>({...key(),giftId:gift.giftId,giftVersion:gift.version});
const refusal=text=>({error:text,code:'CONFLICT_REFUSED'});
const TAKEN=refusal('This gift is already linked to an event.'),WRONG=refusal('Fee payments and sponsorships cannot be linked here.'),
 UNPOSTED=refusal('Only a posted gift can be linked.'),STALE=refusal('This gift changed. Refresh and check it before trying again.');

test('Gifts for an event: linked, unlinked and totalled across HTTPS and PostgreSQL',async t=>{
 const {origin,accounts,tenantPool}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeEvents:true,includeFundraising:true,includeStaff:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,other]=await Promise.all([a.owner,a.staff,a.viewer,b.owner].map(user=>login(t,origin,user)));
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const person=async name=>(await owner('/api/crm/people',{firstName:name,lastName:'Giver',displayName:name+' Giver'},201)).party.partyId;
 const giver=await person('Ada'),second=await person('Bea');
 const {eventId}=await owner('/api/events',event('North gala'),201);
 const south=(await owner('/api/events',event('South gala'),201)).eventId;
 const base='/api/events/'+eventId+'/gifts',southBase='/api/events/'+south+'/gifts';
 const unlinkPath=(gift,path=base)=>path+'/'+gift.giftId+'/unlink';
 const unlink=(expectedVersion,reason='Linked to the wrong event')=>({...key(),expectedVersion,reason});
 await owner(fr+'/settings',{baseCurrency:'USD',fiscalYearStartMonth:7,acknowledgementTaskEnabled:false,expectedVersion:0},200,'PUT');
 const {designationId}=(await owner(fr+'/designations',{name:'General',accountCode:'4000'},201)).designation;
 const gift=async(amountCents,over={})=>(await owner(fr+'/gifts',{partyId:giver,amountCents,giftDate:'2025-07-01',currency:'USD',
  giftType:'cash',paymentMethod:'check',giftKind:'one_time',allocations:[{designationId,amountCents}],...over},
  201,'POST',{'Idempotency-Key':randomUUID()})).gift;
 const change=async(g,action,patch)=>(await owner(fr+'/gifts/'+g.giftId+'/'+action,{expectedVersion:g.version,reason:'Synthetic correction',...patch})).gift;
 const list=(path=base,actor=owner)=>actor(path);
 const offeredPath=(partyId=giver,offset=0,path=base)=>path+'/eligible?partyId='+partyId+'&offset='+offset;
 const eligible=(...args)=>owner(offeredPath(...args));
 const ids=items=>items.map(item=>item.giftId).sort();
 const history=()=>rows('SELECT * FROM event_gift_links WHERE tenant_id=$1 ORDER BY gift_id,version');
 const money=()=>rows('SELECT gift_id,version,status,gift_type,amount_cents,currency,party_id FROM fundraising_gifts WHERE tenant_id=$1 ORDER BY gift_id');

 const cash=await gift(10000),kind=await gift(2500,{giftType:'in_kind',paymentMethod:'in_kind'});

 await t.test('links, unlinks and links again; one event at a time',async()=>{
  assert.deepEqual(await list(),{totals:[],gifts:[],page:1,hasMore:false});
  const offered=await eligible();
  assert.equal(offered.nextOffset,null);
  assert.deepEqual(ids(offered.gifts),ids([cash,kind]));
  assert.deepEqual(offered.gifts.find(g=>g.giftId===cash.giftId),
   {giftId:cash.giftId,version:1,giftType:'cash',giftDate:'2025-07-01',amountCents:10000,currency:'USD'});
  assert.deepEqual((await eligible(second)).gifts,[]);
  const before=await money(),command=link(cash);
  const saved=await owner(base,command);
  assert.deepEqual(saved,{requestId:command.requestId,eventId,giftId:cash.giftId,version:1,linked:true,replayed:false});
  assert.deepEqual(await owner(base,command),{...saved,replayed:true});
  await owner(base,{...command,giftVersion:2},409);
  assert.deepEqual(await owner(base,link(cash),409),TAKEN);
  assert.deepEqual(await owner(southBase,link(cash),409),TAKEN);
  assert.deepEqual((await list()).gifts,[{giftId:cash.giftId,giftVersion:1,linkVersion:1,personPartyId:giver,displayName:'Ada Giver',
   giftType:'cash',giftDate:'2025-07-01',amountCents:10000,currency:'USD',status:'posted',counted:true}]);
  assert.deepEqual(ids((await eligible()).gifts),ids([kind]));
  // An unlink names the event and the version the person saw, and needs a reason.
  assert.deepEqual(await owner(unlinkPath(cash,southBase),unlink(1),409),STALE);
  assert.deepEqual(await owner(unlinkPath(cash),unlink(2),409),STALE);
  await owner(unlinkPath(cash),unlink(1,' '),400);
  const removed=await owner(unlinkPath(cash),unlink(1));
  assert.deepEqual([removed.version,removed.linked],[2,false]);
  assert.deepEqual((await list()).gifts,[]);
  assert.deepEqual(ids((await eligible()).gifts),ids([cash,kind]));
  assert.equal((await owner(southBase,link(cash))).version,3);
  assert.deepEqual((await list()).gifts,[]);
  assert.equal((await list(southBase)).gifts[0].linkVersion,3);
  await owner(unlinkPath(cash,southBase),unlink(3));
  assert.equal((await owner(base,link(cash))).version,5);
  assert.deepEqual((await history()).map(row=>[row.version,row.linked,row.event_id===eventId,row.reason!==null]),
   [[1,true,true,false],[2,false,true,true],[3,true,false,false],[4,false,false,true],[5,true,true,false]]);
  assert.deepEqual(await money(),before);
  const audits=await rows("SELECT action,target_type,target_id,details FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action LIKE 'events.gift_%' ORDER BY audit_id");
  assert.equal(audits.length,5);
  assert.deepEqual(audits[0],{action:'events.gift_linked',target_type:'fundraising_gift',target_id:cash.giftId,details:{eventId,giftId:cash.giftId,version:1}});
  assert.equal(audits[1].action,'events.gift_unlinked');
 });

 await t.test('refuses fee payments, sponsorships and gifts that are not posted',async()=>{
  const fee=await gift(500,{giftType:'fee_payment'}),sponsor=await gift(600,{giftType:'sponsorship'});
  const voided=await change(await gift(700),'void'),refunded=await change(await gift(800),'refund',{refundDate:'2025-07-02'});
  const posted=await gift(900),before=await history();
  assert.deepEqual(await owner(base,link(fee),409),WRONG);
  assert.deepEqual(await owner(base,link(sponsor),409),WRONG);
  assert.deepEqual(await owner(base,link(voided),409),UNPOSTED);
  assert.deepEqual(await owner(base,link(refunded),409),UNPOSTED);
  assert.deepEqual(await owner(base,{...link(posted),giftVersion:2},409),STALE);
  await owner(base,link({giftId:randomUUID(),version:1}),404);
  await owner('/api/events/'+randomUUID()+'/gifts',link(posted),404);
  for(const bad of [{...link(posted),amount:1},{giftId:posted.giftId,giftVersion:1},{...link(posted),giftId:'x'}])await owner(base,bad,400);
  assert.deepEqual(ids((await eligible()).gifts),ids([kind,posted]));
  assert.deepEqual(await history(),before);
 });

 await t.test('a gift refunded or changed to a sponsorship after linking is shown and not counted',async()=>{
  const returned=await gift(3000),recast=await gift(4000);
  for(const g of [kind,returned,recast])await owner(base,link(g));
  assert.deepEqual((await list()).totals,[{currency:'USD',cashCents:17000,inKindCents:2500,count:4}]);
  const after=await change(returned,'refund',{refundDate:'2025-07-02'});
  await change(recast,'corrections',{giftType:'sponsorship'});
  const page=await list();
  assert.deepEqual(page.totals,[{currency:'USD',cashCents:10000,inKindCents:2500,count:2}]);
  const shown=id=>{const g=page.gifts.find(item=>item.giftId===id);return [g.status,g.giftType,g.counted];};
  assert.deepEqual(shown(returned.giftId),['refunded','cash',false]);
  assert.deepEqual(shown(recast.giftId),['posted','sponsorship',false]);
  // Any linked gift can be unlinked, whatever became of it.
  assert.equal((await owner(unlinkPath(after),unlink(1,'Refunded before the event'))).linked,false);
 });

 await t.test('a gift linked as a sponsorship cannot also be linked as a gift',async()=>{
  const organization=(await owner('/api/crm/organizations',{displayName:'Local sponsor',legalName:'Local sponsor',status:'active'},201)).party.partyId;
  const backing=await gift(5000,{partyId:organization,giftType:'sponsorship'});
  const sponsorships='/api/events/'+eventId+'/sponsorships';
  const {sponsorshipId}=await owner(sponsorships,{...key(),partyId:organization,title:'Stage sponsor',amountCents:5000,currency:'USD',benefits:['Signage']});
  await owner(sponsorships+'/'+sponsorshipId+'/links',{...key(),giftId:backing.giftId,giftVersion:1,expectedVersion:1});
  assert.deepEqual((await eligible(organization)).gifts,[]);
  assert.deepEqual(await owner(base,link(backing),409),WRONG);
 });

 await t.test('gifts, sponsorship and ticket charges are never added together',async()=>{
  const page=await list();
  assert.deepEqual(Object.keys(page),['totals','gifts','page','hasMore']);
  // The 5000 sponsorship received on this event is in no gift total.
  assert.deepEqual(page.totals,[{currency:'USD',cashCents:10000,inKindCents:2500,count:2}]);
  assert.equal((await owner('/api/events/'+eventId+'/sponsorships')).sponsorships[0].receivedCents,5000);
 });

 await t.test('pages hold 25 linked gifts and 50 offered gifts while totals cover every counted gift',async()=>{
  const many=await person('Cal'),made=[];
  for(let i=0;i<51;i++)made.push(await gift(1,{partyId:many,giftDate:'2025-08-01'}));
  const first=await eligible(many),last=await eligible(many,first.nextOffset);
  assert.deepEqual([first.gifts.length,first.nextOffset,last.gifts.length,last.nextOffset],[50,50,1,null]);
  assert.deepEqual(ids([...first.gifts,...last.gifts]),ids(made));
  for(const g of made.slice(0,26))await owner(southBase,link(g));
  const one=await list(southBase),two=await owner(southBase+'?page=2');
  assert.deepEqual([one.gifts.length,one.hasMore,two.gifts.length,two.hasMore,two.page],[25,true,1,false,2]);
  assert.deepEqual(one.totals,[{currency:'USD',cashCents:26,inKindCents:0,count:26}]);
  assert.deepEqual(two.totals,one.totals);
  await owner(southBase+'?page=0',undefined,400);
  await owner(southBase+'?limit=5',undefined,400);
  await owner(base+'/eligible',undefined,400);
 });

 await t.test('a merged person\'s earlier gifts are offered and listed under the record that was kept',async()=>{
  const kept=await person('Dee'),duplicate=await person('Deedee');
  const early=await gift(1100,{partyId:duplicate}),spare=await gift(1150,{partyId:duplicate}),late=await gift(1200,{partyId:kept});
  await owner(base,link(early));
  await tenantPool.withTransaction(tenantId,async db=>{
   await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[a.owner.identityId]);
   const {rows:[review]}=await db.query('SELECT public.wimblo_crm_merge_review_v2($1,$2) r',[duplicate,kept]);
   assert.deepEqual(review.r.blockers,[]);
   await db.query('SELECT public.wimblo_crm_merge_commit_v2($1,$2::jsonb,$3,$4,$5,$6)',
    [randomUUID(),JSON.stringify(review.r),'Reviewed these accidental duplicate records and confirmed the survivor',randomUUID(),'a'.repeat(64),'b'.repeat(64)]);
  });
  const [{status}]=await rows('SELECT status FROM parties WHERE tenant_id=$1 AND party_id=$2',duplicate);
  assert.equal(status,'merged');
  assert.deepEqual(ids((await eligible(kept)).gifts),ids([spare,late]));
  const shown=(await list()).gifts.find(g=>g.giftId===early.giftId);
  assert.deepEqual([shown.personPartyId,shown.displayName],[kept,'Dee Giver']);
 });

 await t.test('the database refuses a link written around the service',async()=>{
  const free=await gift(1300),fee=await gift(1400,{giftType:'fee_payment'});
  const write=(row,receipt=true)=>tenantPool.withTransaction(tenantId,async db=>{
   const requestId=randomUUID(),actor=row.actor??a.owner.identityId,version=row.version??1;
   await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
   const {rows:[{at}]}=await db.query("SELECT date_trunc('milliseconds',transaction_timestamp()) AS at");
   await db.query('INSERT INTO event_gift_links(tenant_id,gift_id,version,linked,event_id,reason,actor_identity_id,request_id,at) VALUES($1,$2,$3,true,$4,NULL,$5,$6,$7)',
    [tenantId,row.giftId,version,eventId,actor,requestId,at]);
   if(receipt)await db.query('INSERT INTO event_requests(tenant_id,request_id,actor_identity_id,request_sha256,result,created_at) VALUES($1,$2,$3,$4,$5::jsonb,$6)',
    [tenantId,requestId,actor,'c'.repeat(64),JSON.stringify({requestId,eventId,giftId:row.giftId,version,linked:receipt!=='mismatched',replayed:false}),at]);
  });
  const before=await history(),refused=error=>error.detail?.pgCode==='23514';
  await assert.rejects(()=>write({giftId:fee.giftId}),refused);
  await assert.rejects(()=>write({giftId:free.giftId,actor:a.staff.identityId}),/require administrator and module access/);
  await assert.rejects(()=>write({giftId:free.giftId,version:3}),refused);
  await assert.rejects(()=>write({giftId:free.giftId},false),/event_gift_links_tenant_id_request_id_fkey/);
  await assert.rejects(()=>write({giftId:free.giftId},'mismatched'),/receipt/i);
  assert.deepEqual((await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT * FROM event_gift_links'))).rows,[]);
  assert.deepEqual(await history(),before);
  await write({giftId:free.giftId});
  assert.equal((await history()).length,before.length+1);
 });

 await t.test('both modules must be on; staff can read and not link',async()=>{
  const spare=await gift(1500),before=await history(),linked=(await list()).gifts.find(g=>g.counted);
  assert.deepEqual(await list(base,staff),await list());
  await staff(offeredPath(),undefined,403);
  await staff(base,link(spare),403);
  await staff(unlinkPath(linked),unlink(linked.linkVersion),403);
  await viewer(base,undefined,403);
  await viewer(base,link(spare),403);
  await other(base,undefined,404);
  await other(base,link(spare),404);
  await owner(base,link(spare),403,'POST',{'X-CSRF-Token':'invalid'});
  const modules=createModuleService({tenantPool});
  for(const code of ['fundraising','events']){
   const active=(await modules.list(tenantId)).find(m=>m.code===code);
   const paused=await modules.suspend({tenantId,code,expectedVersion:active.version,reason:'Synthetic suspension'});
   await owner(base,undefined,403);
   await owner(offeredPath(),undefined,403);
   await owner(base,link(spare),403);
   await owner(unlinkPath(linked),unlink(linked.linkVersion),403);
   if(code==='fundraising')await modules.enable({tenantId,code,expectedVersion:paused.version,actorIdentityId:a.owner.identityId,reason:'Synthetic restoration'});
  }
  assert.deepEqual(await history(),before);
 });
});
