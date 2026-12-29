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
const refusal=text=>({error:text,code:'CONFLICT_REFUSED'});
const STALE=refusal('This record changed. Refresh and check it before trying again.');
const TAKEN=refusal('This is already linked to an opportunity.');
const OTHER_DONOR=refusal('This belongs to a different donor.');
const COVERED=refusal('This gift pays a linked pledge, so it is already counted there.');
const UNPOSTED=refusal('Only a posted gift can be linked.');
const TYPE=refusal('Fee payments and in-kind gifts are not money toward an ask.');
const CURRENCY=refusal('The currency does not match this opportunity.');
const UNIT=refusal('Gifts and pledges cannot be linked to an opportunity in JPY yet.');

test('Major gifts, asked against given, across HTTPS and PostgreSQL',async t=>{
 const {origin,accounts,tenantPool}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeSales:true,includeFundraising:true,includeStaff:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,other]=await Promise.all([a.owner,a.staff,a.viewer,b.owner].map(user=>login(t,origin,user)));
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const person=async name=>(await owner('/api/crm/people',{firstName:name,lastName:'Donor',displayName:name+' Donor'},201)).party.partyId;
 const ada=await person('Ada'),bea=await person('Bea');
 const {pipeline}=await owner('/api/crm/pipelines/default',{name:'Major gifts',stages:[['Cultivating','open',20],['Asked','open',50],['Given','won',100],['Declined','lost',0]]
  .map(([name,kind,probability],index)=>({stageId:randomUUID(),name,kind,position:index+1,probability}))},201);
 const ask=async(partyId,amountCents,currency='USD')=>{
  const {lead}=await owner('/api/crm/leads',{partyId,source:'Referral',expectedValueCents:amountCents,currency,probability:50,...(currency==='JPY'?{currencyScale:0}:{}),
   pipelineId:pipeline.pipelineId,stageId:pipeline.stages[0].stageId,expectedCloseDate:'2027-07-01'},201);
  return (await owner('/api/crm/leads/'+lead.leadId+'/convert',{expectedVersion:lead.version,name:'Ask '+amountCents,probability:50,...(currency==='JPY'?{currencyScale:0}:{}),expectedCloseDate:'2027-07-01'},201)).opportunity;
 };
 await owner(fr+'/settings',{baseCurrency:'USD',fiscalYearStartMonth:7,acknowledgementTaskEnabled:false,expectedVersion:0},200,'PUT');
 const {designationId}=(await owner(fr+'/designations',{name:'General',accountCode:'4000'},201)).designation;
 const gift=async(amountCents,over={})=>(await owner(fr+'/gifts',{partyId:ada,amountCents,giftDate:'2025-07-01',currency:'USD',
  giftType:'cash',paymentMethod:'check',giftKind:'one_time',allocations:[{designationId,amountCents}],...over},
  201,'POST',{'Idempotency-Key':randomUUID()})).gift;
 const pledge=async(amountCents,over={})=>(await owner(fr+'/pledges',{partyId:ada,name:'Pledge '+amountCents,amountCents,
  startDate:'2025-07-01',installments:4,frequency:'quarterly',...over},201)).pledge;
 const change=async(g,action,patch)=>(await owner(fr+'/gifts/'+g.giftId+'/'+action,{expectedVersion:g.version,reason:'Synthetic correction',...patch})).gift;
 const path=o=>'/api/crm/opportunities/'+o.opportunityId+'/gifts';
 const linkGift=g=>({...key(),kind:'gift',recordId:g.giftId,recordVersion:g.version});
 const linkPledge=p=>({...key(),kind:'pledge',recordId:p.pledgeId,recordVersion:p.version});
 const unlinkPath=(o,id)=>path(o)+'/'+id+'/unlink';
 const unlink=(expectedVersion,reason='Linked to the wrong ask')=>({...key(),expectedVersion,reason});
 const view=(o,actor=owner)=>actor(path(o));
 const money=async o=>{const v=await view(o);return [v.askedCents,v.receivedCents,v.pledgedCents];};
 const history=()=>rows('SELECT * FROM opportunity_gift_links WHERE tenant_id=$1 ORDER BY record_id,version');
 const opportunityRows=()=>rows('SELECT opportunity_id,version,amount_cents FROM opportunities WHERE tenant_id=$1 ORDER BY opportunity_id');

 const main=await ask(ada,1000000),second=await ask(ada,50000);

 await t.test('links a gift and a pledge without counting any money twice',async()=>{
  assert.deepEqual(await view(main),{currency:'USD',currencyScale:2,linkable:true,askedCents:1000000,receivedCents:0,pledgedCents:0,gifts:[],pledges:[]});
  const single=await gift(10000),promised=await pledge(200000),payment=await gift(50000,{pledgeId:promised.pledgeId});
  const offered=await owner(path(main)+'/eligible');
  assert.deepEqual(offered.gifts.map(g=>g.giftId).sort(),[single.giftId,payment.giftId].sort());
  assert.deepEqual(offered.pledges.map(p=>p.pledgeId),[promised.pledgeId]);
  assert.equal(offered.nextOffset,null);
  const before=await opportunityRows(),command=linkGift(single);
  const saved=await owner(path(main),command);
  assert.deepEqual(saved,{requestId:command.requestId,opportunityId:main.opportunityId,kind:'gift',recordId:single.giftId,version:1,linked:true,replayed:false});
  assert.deepEqual(await owner(path(main),command),{...saved,replayed:true});
  await owner(path(main),{...command,recordVersion:2},409);
  // The payment is linked first as a gift, then its pledge: it must still be counted once.
  await owner(path(main),linkGift(payment));
  assert.deepEqual(await money(main),[1000000,60000,0]);
  await owner(path(main),linkPledge(promised));
  assert.deepEqual(await money(main),[1000000,60000,150000]);
  // Unlinking the payment on its own leaves it counted through the pledge.
  await owner(unlinkPath(main,payment.giftId),unlink(1));
  assert.deepEqual(await money(main),[1000000,60000,150000]);
  assert.deepEqual(await owner(path(main),linkGift(payment),409),COVERED);
  assert.deepEqual(await owner(path(second),linkGift(payment),409),COVERED);
  // A later payment needs no second link.
  await gift(150000,{pledgeId:promised.pledgeId,giftDate:'2025-09-01'});
  assert.deepEqual(await money(main),[1000000,210000,0]);
  assert.deepEqual(await money(second),[50000,0,0]);
  const shown=await view(main);
  assert.deepEqual(shown.pledges.map(p=>[p.amountCents,p.receivedCents,p.toComeCents,p.status,p.counted,p.linkVersion]),[[200000,200000,0,'active',true,1]]);
  assert.deepEqual(shown.gifts.map(g=>[g.recordId,g.amountCents,g.counted,g.linkVersion]),[[single.giftId,10000,true,1]]);
  assert.deepEqual(await opportunityRows(),before);
  const audits=await rows("SELECT action,target_type,target_id,details FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action LIKE 'sales.gift_%' ORDER BY audit_id");
  assert.deepEqual(audits[0],{action:'sales.gift_linked',target_type:'opportunity',target_id:main.opportunityId,
   details:{opportunityId:main.opportunityId,kind:'gift',recordId:single.giftId,version:1}});
  assert.ok(!JSON.stringify(audits).includes('wrong ask'),'the reason stays out of the audit trail');
 });

 await t.test('one opportunity at a time, and unlinking frees the record',async()=>{
  const spare=await gift(2000);
  await owner(path(second),linkGift(spare));
  assert.deepEqual(await owner(path(main),linkGift(spare),409),TAKEN);
  assert.deepEqual(await owner(path(second),linkGift(spare),409),TAKEN);
  assert.deepEqual(await owner(unlinkPath(main,spare.giftId),unlink(1),409),STALE);
  assert.deepEqual(await owner(unlinkPath(second,spare.giftId),unlink(2),409),STALE);
  await owner(unlinkPath(second,spare.giftId),unlink(1,' '),400);
  assert.equal((await owner(unlinkPath(second,spare.giftId),unlink(1))).version,2);
  assert.equal((await owner(path(main),linkGift(spare))).version,3);
  await owner(unlinkPath(main,spare.giftId),unlink(3));
  // A gift linked elsewhere is not counted a second time through its pledge.
  const promised=await pledge(8000),payment=await gift(3000,{pledgeId:promised.pledgeId});
  await owner(path(second),linkGift(payment));
  await owner(path(main),linkPledge(promised));
  const row=(await view(main)).pledges.find(p=>p.recordId===promised.pledgeId);
  assert.deepEqual([row.receivedCents,row.toComeCents,row.elsewhereCents],[0,5000,3000]);
  assert.deepEqual(await money(second),[50000,3000,0]);
  await owner(unlinkPath(main,promised.pledgeId),unlink(1));
  await owner(unlinkPath(second,payment.giftId),unlink(1));
 });

 await t.test('refunds, voids and pledge changes are counted at what is left',async()=>{
  const o=await ask(bea,100000),returned=await gift(3000,{partyId:bea}),partly=await gift(4000,{partyId:bea}),voided=await gift(700,{partyId:bea});
  const stopped=await pledge(9000,{partyId:bea}),paid=await gift(1000,{partyId:bea,pledgeId:stopped.pledgeId});
  for(const g of [returned,partly,voided])await owner(path(o),linkGift(g));
  await owner(path(o),linkPledge(stopped));
  assert.deepEqual(await money(o),[100000,8700,8000]);
  const gone=await change(returned,'refund',{refundDate:'2025-07-02'});
  await change(partly,'refund',{refundDate:'2025-07-02',amountCents:1500,allocations:[{designationId,amountCents:2500}],requestId:randomUUID()});
  await change(voided,'void');
  assert.deepEqual(await money(o),[100000,3500,8000]);
  const shown=await view(o);
  const one=id=>{const g=shown.gifts.find(item=>item.recordId===id);return [g.status,g.amountCents,g.counted];};
  assert.deepEqual(one(returned.giftId),['refunded',3000,false]);
  assert.deepEqual(one(partly.giftId),['posted',2500,true]);
  assert.deepEqual(one(voided.giftId),['voided',700,false]);
  await change(paid,'void');
  assert.deepEqual(await money(o),[100000,2500,9000]);
  await owner(fr+'/pledges/'+stopped.pledgeId,{expectedVersion:stopped.version,status:'cancelled',reason:'Synthetic stop'},200,'PATCH');
  assert.deepEqual(await money(o),[100000,2500,0]);
  // Anything linked can be unlinked, whatever became of it.
  assert.equal((await owner(unlinkPath(o,gone.giftId),unlink(1))).linked,false);
  await owner(path(o),linkGift(gone),409);
 });

 await t.test('refuses other donors, other money and records that are not money received',async()=>{
  const o=await ask(ada,5000),yen=await ask(ada,5000,'JPY'),euro=await ask(ada,5000,'EUR');
  const theirs=await gift(100,{partyId:bea}),theirPledge=await pledge(100,{partyId:bea});
  const fee=await gift(200,{giftType:'fee_payment'}),kind=await gift(300,{giftType:'in_kind',paymentMethod:'in_kind'});
  const sponsor=await gift(400,{giftType:'sponsorship'}),gone=await change(await gift(500),'void'),good=await gift(600);
  const before=await history();
  assert.deepEqual(await owner(path(o),linkGift(theirs),409),OTHER_DONOR);
  assert.deepEqual(await owner(path(o),linkPledge(theirPledge),409),OTHER_DONOR);
  assert.deepEqual(await owner(path(o),linkGift(fee),409),TYPE);
  assert.deepEqual(await owner(path(o),linkGift(kind),409),TYPE);
  assert.deepEqual(await owner(path(o),linkGift(gone),409),UNPOSTED);
  assert.deepEqual(await owner(path(o),{...linkGift(good),recordVersion:2},409),STALE);
  assert.deepEqual(await owner(path(euro),linkGift(good),409),CURRENCY);
  assert.deepEqual(await owner(path(yen),linkGift(good),409),UNIT);
  assert.deepEqual([(await view(yen)).linkable,(await view(yen)).currencyScale],[false,0]);
  assert.deepEqual((await owner(path(yen)+'/eligible')).gifts,[]);
  await owner(path(o),linkGift({giftId:randomUUID(),version:1}),404);
  await owner('/api/crm/opportunities/'+randomUUID()+'/gifts',linkGift(good),404);
  for(const bad of [{...linkGift(good),amount:1},{...linkGift(good),kind:'grant'},{...linkGift(good),recordId:'x'}])await owner(path(o),bad,400);
  assert.deepEqual(await history(),before);
  // A sponsorship or grant is money from this donor, so it may count toward the ask.
  await owner(path(o),linkGift(sponsor));
  assert.deepEqual(await money(o),[5000,400,0]);
  await owner(unlinkPath(o,sponsor.giftId),unlink(1));
 });

 await t.test('a merged donor\'s earlier gifts and pledges still count',async()=>{
  const kept=await person('Dee'),duplicate=await person('Deedee');
  const o=await ask(duplicate,20000);
  const early=await gift(1100,{partyId:duplicate}),promised=await pledge(4000,{partyId:duplicate});
  await gift(1000,{partyId:duplicate,pledgeId:promised.pledgeId});
  await owner(path(o),linkGift(early));
  await tenantPool.withTransaction(tenantId,async db=>{
   await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[a.owner.identityId]);
   const {rows:[review]}=await db.query('SELECT public.wimblo_crm_merge_review_v2($1,$2) r',[duplicate,kept]);
   assert.deepEqual(review.r.blockers,[]);
   await db.query('SELECT public.wimblo_crm_merge_commit_v2($1,$2::jsonb,$3,$4,$5,$6)',
    [randomUUID(),JSON.stringify(review.r),'Reviewed these accidental duplicate records and confirmed the survivor',randomUUID(),'a'.repeat(64),'b'.repeat(64)]);
  });
  await owner(path(o),linkPledge(promised));
  const late=await gift(1200,{partyId:kept});
  await owner(path(o),linkGift(late));
  assert.deepEqual(await money(o),[20000,3300,3000]);
 });

 await t.test('the database refuses a link written around the service',async()=>{
  const o=await ask(ada,900),free=await gift(1300),theirs=await gift(1400,{partyId:bea}),promised=await pledge(1500),paying=await gift(100,{pledgeId:promised.pledgeId});
  await owner(path(o),linkPledge(promised));
  const write=(row={})=>tenantPool.withTransaction(tenantId,async db=>{
   const actor=row.actor??a.owner.identityId,record=row.recordId??free.giftId;
   await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
   await db.query(`INSERT INTO opportunity_gift_links(tenant_id,record_id,version,linked,opportunity_id,gift_id,pledge_id,reason,actor_identity_id,request_id,request_sha256,at)
    VALUES($1,$2,$3,true,$4,$2,NULL,NULL,$5,$6,$7,date_trunc('milliseconds',transaction_timestamp()))`,
    [tenantId,record,row.version??1,(row.opportunity??o).opportunityId,actor,randomUUID(),'c'.repeat(64)]);
  });
  const before=await history(),refused=error=>error.detail?.pgCode==='23514';
  await assert.rejects(()=>write({actor:a.staff.identityId}),/require administrator and module access/);
  await assert.rejects(()=>write({recordId:theirs.giftId}),refused);
  await assert.rejects(()=>write({recordId:paying.giftId}),refused);
  await assert.rejects(()=>write({version:3}),refused);
  const yen=await ask(ada,900,'JPY');
  await assert.rejects(()=>write({opportunity:yen}),/cannot be linked for this currency/);
  // History is only ever added to: the application's database role has no right to rewrite a row.
  const {rows:[rights]}=await tenantPool.withTenantSession(tenantId,db=>db.query(
   "SELECT has_table_privilege(current_user,'opportunity_gift_links','UPDATE') AS edit"));
  assert.deepEqual(rights,{edit:false});
  assert.deepEqual((await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT * FROM opportunity_gift_links'))).rows,[]);
  assert.deepEqual(await history(),before);
  await write();
  assert.equal((await history()).length,before.length+1);
 });

 await t.test('two people linking the same gift at once: one link, one plain refusal',async()=>{
  const contested=await gift(1700),before=(await history()).length;
  const results=await Promise.allSettled([main,second].map(o=>owner(path(o),linkGift(contested))));
  assert.deepEqual(results.map(r=>r.status).sort(),['fulfilled','rejected']);
  const refused=results.find(r=>r.status==='rejected').reason;
  assert.equal(refused.actual,409);
  assert.match(refused.message,/already linked/);
  assert.equal((await history()).length,before+1);
 });

 await t.test('staff can read and not link; viewers and other workspaces see nothing; both modules must be on',async()=>{
  const spare=await gift(1600),before=await history(),shown=await view(main);
  assert.deepEqual(await view(main,staff),shown);
  await staff(path(main)+'/eligible',undefined,403);
  await staff(path(main),linkGift(spare),403);
  await staff(unlinkPath(main,shown.pledges[0].recordId),unlink(shown.pledges[0].linkVersion),403);
  await viewer(path(main),undefined,403);
  await viewer(path(main),linkGift(spare),403);
  await other(path(main),undefined,404);
  await other(path(main),linkGift(spare),404);
  await owner(path(main),linkGift(spare),403,'POST',{'X-CSRF-Token':'invalid'});
  const modules=createModuleService({tenantPool});
  for(const code of ['fundraising','sales']){
   const active=(await modules.list(tenantId)).find(m=>m.code===code);
   const paused=await modules.suspend({tenantId,code,expectedVersion:active.version,reason:'Synthetic suspension'});
   await owner(path(main),undefined,403);
   await owner(path(main)+'/eligible',undefined,403);
   await owner(path(main),linkGift(spare),403);
   await owner(unlinkPath(main,shown.pledges[0].recordId),unlink(shown.pledges[0].linkVersion),403);
   if(code==='fundraising')await modules.enable({tenantId,code,expectedVersion:paused.version,actorIdentityId:a.owner.identityId,reason:'Synthetic restoration'});
  }
  assert.deepEqual(await history(),before);
 });
});
