// Donor portal (migration 101): one-time emailed sign-in, the donor's own history, receipts, monthly gifts and email
// choice, and the database guards behind them.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {createDonorPortalService} from '../../server/production/donorPortal/donorPortalService.js';
import {createFundraisingReceiptService} from '../../server/production/fundraisingReceipts.js';
import {createGivingRepository} from '../../server/production/giving/givingRepository.js';
import {createGivingService} from '../../server/production/giving/givingService.js';
import {checkContactPermissions,createContactPermissionService} from '../../server/production/contactPermissionService.js';
import {createMarketingService} from '../../server/production/marketingService.js';
import {marketingContact,marketingContactSource,marketingOnce,recordMarketingDecision} from '../../server/production/marketingRepository.js';
import {UNSUBSCRIBE_REASON} from '../../server/persistence/campaignSendMigrations.js';
import {DONOR_REASON} from '../../server/persistence/donorPortalMigrations.js';
import {H,backup,mergeFixture,restoresEqual} from './partyMergeFixture.js';

const hash=value=>createHash('sha256').update(value).digest('hex');
const status=expected=>error=>error.status===expected;
const denied=error=>(error.detail?.pgCode??error.code)==='42501';
const refusedByDatabase=error=>['42501','23514','23503','23505'].includes(error.detail?.pgCode??error.code)||[403,409].includes(error.status);

async function setup(t){
 const f=await mergeFixture(t,{});
 const sent=[],stopped=new Set();
 const connector={stopMonthly:async({subscriptionId})=>{stopped.add(subscriptionId);},monthlyState:async({subscriptionId})=>stopped.has(subscriptionId)?'stopped':'active'};
 const giving=createGivingService({repository:createGivingRepository(f.deps),connector,appOrigin:'https://app.example',createGift:null});
 const portals=createDonorPortalService({...f.deps,appOrigin:'https://app.example',deliver:async message=>{sent.push(message);},stopMonthly:giving.stopMonthlyFor});
 const receipts=createFundraisingReceiptService({tenantPool:f.tenantPool,moduleService:{authorize:async()=>({allowed:true})}});

 // The owner writes as a restore does, and is held to the same tenant scope as everyone else.
 const asOwner=(tenantId,fn)=>f.owner.withAdminSession(async s=>{
  await s.query("SELECT set_config('wimblo.tenant_id',$1,false)",[tenantId]);
  try{return await fn(s);}finally{await s.query("SELECT set_config('wimblo.tenant_id','',false)");}
 });
 // An organization with fundraising set up and an open portal.
 async function organization(modules=['core','payments']){
  const w=await f.world({modules}),T=w.tenantId,A=w.identityId;
  const auth=w.context(),caller={tenantId:T,actorRole:'owner',actorIdentityId:A};
  const designation=randomUUID();
  await w.q("INSERT INTO fundraising_settings(tenant_id,base_currency) VALUES($1,'USD')",[T]);
  await w.q("INSERT INTO fundraising_designations(tenant_id,designation_id,name,department,account_code) VALUES($1,$2,'General','Dev','4000')",[T,designation]);
  await receipts.approveReceiptProfile({...caller,organizationName:'Hope Foundation',address:'1 Main St',taxIdentifier:'12-3456789',signatureLabel:'Treasurer',customFooter:'',approved:true,expectedProfileVersion:0});
  await receipts.approveReceiptPolicy({...caller,jurisdictionCode:'US-CA',receiptWording:'Synthetic wording.',statementWording:'Synthetic wording.',statementTitle:'Giving statement',includeReceiptedGifts:true,effectiveFrom:'2020-01-01',approvalReference:'TEST-1',approved:true,expectedVersion:0});
  const opened=await w.run(()=>portals.saveSettings(auth,{status:'open',expectedVersion:0}),auth);
  const slug=opened.url.split('/donor/')[1];

  const person=async(name,email,{primary=true}={})=>{
   const partyId=await w.person(name),contactId=randomUUID();
   if(email)await contact(partyId,email,contactId,primary);
   return {partyId,contactId,email};
  };
  const contact=(partyId,email,contactId=randomUUID(),primary=true)=>w.q('INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value,is_primary) VALUES($1,$2,$3,\'email\',$4,$4,$5)',[T,contactId,partyId,email,primary]);
  const gift=(party,amount,{date='2025-03-01',type='cash'}={})=>w.tx(async db=>{
   const id=randomUUID();
   await db.query("INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,recorded_by_identity_id,idempotency_key,request_sha256) VALUES($1,$2,$3,$4,$5,'USD',$6,'check',$7,$8,$9)",[T,id,party,date,amount,type,A,`donor-${id}`,H]);
   await db.query("INSERT INTO fundraising_gift_allocations(tenant_id,gift_id,designation_id,amount_cents,currency) VALUES($1,$2,$3,$4,'USD')",[T,id,designation,amount]);
   return id;
  });
  const receipt=async giftId=>{
   const prepared=await receipts.prepareReceipt({...caller,giftId,profileVersion:1,benefitsAssessment:'None provided',revenueClassification:'Contribution'});
   return receipts.issueReceipt({...caller,receiptId:prepared.receiptId,expectedVersion:prepared.version,snapshotSha256:prepared.snapshotSha256,issueDate:'2026-01-20',channel:'print',printed:true,handSigned:true});
  };
  const account='acct_'+randomUUID().replace(/-/g,''),page=randomUUID();
  await asOwner(T,async s=>{
   await s.query("INSERT INTO giving_accounts(tenant_id,provider,provider_account_id,actor_identity_id) VALUES($1,'stripe',$2,$3)",[T,account,A]);
   await s.query("INSERT INTO giving_pages(tenant_id,page_id,public_slug,title,currency,minimum_minor,maximum_minor,daily_limit,status,actor_identity_id) VALUES($1,$2,$3,'Monthly friends','USD',100,100000,10,'open',$4)",[T,page,'give-'+randomUUID().slice(0,8),A]);
  });
  const monthly=async email=>{
   const id=randomUUID(),subscription='sub_'+randomUUID().replace(/-/g,'');
   await asOwner(T,s=>s.query("INSERT INTO online_monthly_gifts(tenant_id,monthly_id,page_id,provider,provider_account_id,donor_name,donor_email,amount_minor,currency,state,subscription_id) VALUES($1,$2,$3,'stripe',$4,'Donor',$5,2500,'USD','active',$6)",[T,id,page,account,email,subscription]));
   return id;
  };
  const found=()=>portals.portal(slug);
  // Ask for a link and use it.
  const link=async email=>{
   const before=sent.length;
   portals.requestLink(await found(),{email});await portals.settled();
   return sent.length>before?sent.at(-1).token:null;
  };
  const signIn=async email=>portals.signIn(await found(),await link(email));
  const dashboard=async session=>portals.dashboard(await found(),session);
  const permissions=createContactPermissionService({...f.deps,controlRepository:{listAssignmentMembers:async()=>[{identityId:A,role:'owner',displayName:'Ola Owner'}]}});
  const history=async partyId=>(await w.run(()=>permissions.read({auth,partyId}),auth)).history;
  // An answer as the donor's session would write it, receipt and all, so only the guard can refuse it.
  const answerAs=(contactId,{session=null,action='grant',reason=DONOR_REASON}={})=>w.tx(async db=>{
   if(session)await db.query("SELECT set_config('wimblo.donor_session',$1,true)",[session]);
   await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[w.helperId]);
   const {rows:[c]}=await db.query(`SELECT c.party_id,c.version,p.version AS party_version,(SELECT coalesce(max(version),0)+1 FROM marketing_contact_events e WHERE e.contact_id=c.contact_id) AS next
    FROM contact_points c JOIN parties p ON p.tenant_id=c.tenant_id AND p.party_id=c.party_id WHERE c.contact_id=$1`,[contactId]);
   const ctx={db,tenantId:T,actor:w.helperId,at:new Date().toISOString()},body={requestId:randomUUID(),action,reason};
   await marketingOnce(ctx,{operation:'donor-portal-email',contactId,body},async()=>{
    await recordMarketingDecision(ctx,{contactId,partyId:c.party_id,contactVersion:c.version,partyVersion:c.party_version},body,Number(c.next));
    return {contactId,version:Number(c.next),action};
   });
  });
  const mailable=async contactId=>{
   const [c]=await w.q('SELECT version FROM contact_points WHERE contact_id=$1',[contactId]);
   return (await w.tx(db=>checkContactPermissions({db,tenantId:T},{channel:'email',recipients:[{contactId,contactVersion:c.version}]})))[0].allowed;
  };
  // Whether a campaign would send to this contact.
  const campaignSends=async contactId=>marketingContact((await w.q(`${marketingContactSource} AND c.contact_id=$2`,[T,contactId]))[0]).eligible;
  return {...w,auth,slug,person,contact,gift,receipt,monthly,found,link,signIn,dashboard,permissions,history,answerAs,mailable,campaignSends};
 }
 return {f,portals,sent,stopped,organization,asOwner};
}

test('only an owner or administrator opens the portal, and only an open portal answers',async t=>{
 const {f,portals,organization}=await setup(t),o=await organization();
 const shown=await o.run(()=>portals.settings(o.auth),o.auth);
 assert.deepEqual({status:shown.status,version:shown.version,emailReady:shown.emailReady},{status:'open',version:1,emailReady:true});
 assert.deepEqual(await portals.portal(o.slug),{tenantId:o.tenantId,name:'Merge fixture',slug:o.slug});
 await assert.rejects(()=>o.run(()=>portals.saveSettings(o.helperAuth,{status:'closed',expectedVersion:1}),o.helperAuth),status(403));
 await assert.rejects(()=>o.run(()=>portals.saveSettings(o.auth,{status:'closed',expectedVersion:0}),o.auth),status(409));
 const silent=createDonorPortalService({...f.deps,appOrigin:'https://app.example'});
 await assert.rejects(()=>o.run(()=>silent.saveSettings(o.auth,{status:'open',expectedVersion:1}),o.auth),status(409));
 await o.run(()=>portals.saveSettings(o.auth,{status:'closed',expectedVersion:1}),o.auth);
 assert.equal(await portals.portal(o.slug),null);
 assert.equal(await portals.portal('nobody-00000000'),null);
});

test('a link reaches only a known address, works once, expires and is capped, and only hashes are stored',async t=>{
 const {portals,sent,organization,asOwner}=await setup(t),o=await organization();
 await o.person('Dana Donor','dana@example.invalid');
 await o.monthly('monthly-only@example.invalid');
 assert.equal(await o.link('stranger@example.invalid'),null);
 assert.equal((await o.q('SELECT count(*)::int AS n FROM donor_sign_ins'))[0].n,0);
 assert.ok(await o.link('monthly-only@example.invalid'));
 const token=await o.link('  Dana@Example.invalid ');
 assert.equal(sent.at(-1).email,'dana@example.invalid');
 assert.equal(sent.at(-1).organizationName,'Merge fixture');
 const stored=await o.q("SELECT token_sha256 FROM donor_sign_ins WHERE email='dana@example.invalid'");
 assert.deepEqual(stored.map(row=>row.token_sha256),[hash(token)]);

 const found=await o.found();
 assert.equal(await portals.signIn(found,'x'.repeat(43)),null);
 const attempts=await Promise.all([portals.signIn(found,token),portals.signIn(found,token)]);
 const [session]=attempts.filter(Boolean);
 assert.equal(attempts.filter(Boolean).length,1,'the link works once, also when pressed twice at once');
 assert.deepEqual((await o.q('SELECT token_sha256 FROM donor_sessions')).map(row=>row.token_sha256),[hash(session)]);
 assert.equal((await o.dashboard(session)).email,'dana@example.invalid');

 // A link and a session past their end, written as the owner writes a restore.
 const old='y'.repeat(43),linkId=randomUUID(),ended='z'.repeat(43);
 await asOwner(o.tenantId,async s=>{
  await s.query("INSERT INTO donor_sign_ins(tenant_id,link_id,email,token_sha256,created_at,expires_at) VALUES($1,$2,'dana@example.invalid',$3,now()-interval '2 hours',now()-interval '105 minutes')",[o.tenantId,linkId,hash(old)]);
  await s.query("INSERT INTO donor_sessions(tenant_id,session_id,link_id,email,token_sha256,created_at,expires_at) VALUES($1,$2,$3,'dana@example.invalid',$4,now()-interval '2 hours',now()-interval '1 hour')",[o.tenantId,randomUUID(),linkId,hash(ended)]);
 });
 assert.equal(await portals.signIn(found,old),null);
 assert.equal(await o.dashboard(ended),null);

 await portals.signOut(found,session);
 assert.equal(await o.dashboard(session),null);

 // Three links in fifteen minutes for one address: this one has one already.
 for(let i=0;i<2;i++)assert.ok(await o.link('dana@example.invalid'),`link ${i}`);
 const count=sent.length;
 assert.equal(await o.link('dana@example.invalid'),null);
 assert.equal(sent.length,count);
});

test('a few requests from a stranger do not lock a donor out for the day, and the day still has a limit',async t=>{
 const {organization,asOwner}=await setup(t),o=await organization();
 await o.person('Dana Donor','dana@example.invalid');await o.person('Eli Elsewhere','eli@example.invalid');
 await o.link('eli@example.invalid');
 const earlier=(email,count)=>asOwner(o.tenantId,async s=>{
  for(let i=0;i<count;i++)await s.query("INSERT INTO donor_sign_ins(tenant_id,link_id,email,token_sha256,created_at,expires_at) VALUES($1,$2,$3,$4,now()-interval '2 hours',now()-interval '105 minutes')",[o.tenantId,randomUUID(),email,hash(randomUUID())]);
 });
 await earlier('dana@example.invalid',5);
 assert.ok(await o.link('dana@example.invalid'),'five older requests leave the donor able to sign in');
 await earlier('eli@example.invalid',19);
 assert.equal(await o.link('eli@example.invalid'),null,'twenty in a day is the limit');
});

test('a donor sees only their own giving and receipts, and nothing across organizations',async t=>{
 const {portals,organization}=await setup(t),o=await organization(),other=await organization();
 const dana=await o.person('Dana Donor','dana@example.invalid'),eli=await o.person('Eli Elsewhere','eli@example.invalid');
 const mine=await o.receipt(await o.gift(dana.partyId,10000,{date:'2026-01-15'}));
 await o.gift(dana.partyId,300,{type:'fee_payment'});
 const theirs=await o.receipt(await o.gift(eli.partyId,77700,{date:'2026-01-15'}));
 await o.monthly('eli@example.invalid');
 const session=await o.signIn('dana@example.invalid');
 const seen=await o.dashboard(session);
 assert.equal(seen.known,true);
 assert.deepEqual(seen.gifts,[{date:'2026-01-15',amountMinor:10000,currency:'USD',refunded:false}]);
 assert.deepEqual(seen.receipts.map(r=>r.id),[mine.receiptId]);
 assert.deepEqual(seen.monthly,[]);

 const file=await portals.receipt(await o.found(),session,'receipt',mine.receiptId);
 assert.equal(file.content.subarray(0,5).toString(),'%PDF-');
 assert.equal(await portals.receipt(await o.found(),session,'receipt',theirs.receiptId),null);
 assert.equal(await portals.receipt(await o.found(),session,'annual',mine.receiptId),null);
 assert.equal(await portals.receipt(await o.found(),session,'statement',mine.receiptId),null);

 // The same session secret means nothing at another organization, even one that knows the same address.
 await other.person('Dana Twin','dana@example.invalid');
 assert.equal(await other.dashboard(session),null);
 assert.equal(await portals.receipt(await other.found(),session,'receipt',mine.receiptId),null);
 const elsewhere=await other.dashboard(await other.signIn('dana@example.invalid'));
 assert.deepEqual([elsewhere.gifts,elsewhere.receipts],[[],[]]);
});

test('an address that does not point to exactly one living person shows no history',async t=>{
 const {organization}=await setup(t),o=await organization();
 const first=await o.person('Pat One','shared@example.invalid'),second=await o.person('Pat Two','Shared@example.invalid');
 await o.gift(first.partyId,1000);await o.gift(second.partyId,2000);
 const seen=await o.dashboard(await o.signIn('shared@example.invalid'));
 assert.equal(seen.known,false);
 assert.deepEqual([seen.gifts,seen.receipts,seen.emails],[[],[],null]);

 const gone=await o.person('Gone Donor','gone@example.invalid');
 await o.gift(gone.partyId,1000);
 const session=await o.signIn('gone@example.invalid');
 assert.equal((await o.dashboard(session)).known,true);
 await o.q('UPDATE people SET is_deceased=true WHERE party_id=$1',[gone.partyId]);
 assert.equal((await o.dashboard(session)).known,false,'the person is worked out again on every request');
});

test('a donor stops their own monthly gift and no one else’s',async t=>{
 const {portals,stopped,organization}=await setup(t),o=await organization();
 const mine=await o.monthly('Dana@example.invalid'),theirs=await o.monthly('eli@example.invalid');
 const session=await o.signIn('dana@example.invalid');
 const seen=await o.dashboard(session);
 assert.deepEqual(seen.monthly.map(gift=>gift.monthlyId),[mine]);
 assert.equal(seen.known,false,'a monthly gift alone is not a person record');
 const found=await o.found();
 assert.equal(await portals.cancelMonthly(found,session,theirs),false);
 assert.equal(stopped.size,0);
 assert.equal(await portals.cancelMonthly(found,session,mine),true);
 assert.equal(stopped.size,1);
 assert.equal((await o.dashboard(session)).monthly[0].state,'stopped');
 assert.equal(await portals.cancelMonthly(found,'q'.repeat(43),mine),null);
 assert.deepEqual((await o.q('SELECT action,record_id FROM donor_portal_events')).map(e=>[e.action,e.record_id]),[['monthly_stop',mine]]);
});

test('an email choice is recorded in the contact history as the donor’s own',async t=>{
 const {f,portals,organization}=await setup(t),o=await organization();
 const dana=await o.person('Dana Donor','dana@example.invalid'),eli=await o.person('Eli Elsewhere','eli@example.invalid');
 const session=await o.signIn('dana@example.invalid'),found=await o.found();
 const emails=async()=>(await o.dashboard(session)).emails;
 assert.deepEqual(await emails(),{allowed:false,stopped:false,held:false,canAllow:true,canStop:true});
 await portals.chooseEmail(found,session,'allow');
 assert.equal((await emails()).allowed,true);
 await portals.chooseEmail(found,session,'stop');
 assert.deepEqual(await emails(),{allowed:false,stopped:true,held:false,canAllow:true,canStop:false});
 await portals.chooseEmail(found,session,'stop');
 assert.deepEqual((await o.q('SELECT contact_id,action,reason FROM marketing_contact_events ORDER BY version')),
  [{contact_id:dana.contactId,action:'grant',reason:DONOR_REASON},{contact_id:dana.contactId,action:'withdraw',reason:DONOR_REASON}]);

 const history=await o.history(dana.partyId);
 assert.ok(history.every(row=>row.by==='The donor'),JSON.stringify(history));

 // The database takes a donor answer only for the donor's own person, and only with the donor's session.
 await assert.rejects(()=>o.answerAs(eli.contactId,{session}),denied);
 await assert.rejects(()=>o.answerAs(eli.contactId,{session,action:'withdraw'}),denied);
 await assert.rejects(()=>o.answerAs(dana.contactId),denied);
 await assert.rejects(()=>o.answerAs(eli.contactId),denied,'staff cannot write an answer as the donor');
});

test('only a yes or no on a contact reads as the donor’s act, and a hold cannot borrow the words',async t=>{
 const {organization,asOwner}=await setup(t),o=await organization();
 const dana=await o.person('Dana Donor','dana@example.invalid');
 for(const reason of [DONOR_REASON,UNSUBSCRIBE_REASON]){
  await assert.rejects(()=>o.run(()=>o.permissions.setHold({auth:o.auth,partyId:dana.partyId,body:{requestId:randomUUID(),expectedVersion:0,held:true,reason}}),o.auth),error=>error.code==='PERSISTENCE_INVALID');
  await assert.rejects(()=>o.tx(async db=>{
   await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[o.identityId]);
   await db.query('INSERT INTO party_contact_holds(tenant_id,party_id,version,held,reason,actor_identity_id,request_id,request_sha256) VALUES($1,$2,1,true,$3,$4,$5,$6)',[o.tenantId,dana.partyId,reason,o.identityId,randomUUID(),H]);
  }),denied);
 }
 // A hold already there with those words is still the member's act.
 await asOwner(o.tenantId,s=>s.query('INSERT INTO party_contact_holds(tenant_id,party_id,version,held,reason,actor_identity_id,request_id,request_sha256) VALUES($1,$2,1,true,$3,$4,$5,$6)',[o.tenantId,dana.partyId,DONOR_REASON,o.identityId,randomUUID(),H]));
 assert.deepEqual((await o.history(dana.partyId)).map(row=>[row.action,row.by]),[['hold','Ola Owner']]);
});

test('stopping covers every address of the donor, while yes covers only the one signed in with',async t=>{
 const {portals,organization}=await setup(t),o=await organization();
 const dana=await o.person('Dana Donor','dana@example.invalid'),work=randomUUID();
 await o.contact(dana.partyId,'dana.work@example.invalid',work,false);
 const eli=await o.person('Eli Elsewhere','eli@example.invalid');
 const found=await o.found();
 await portals.chooseEmail(found,await o.signIn('dana@example.invalid'),'allow');
 assert.equal(await o.mailable(dana.contactId),true);
 assert.equal(await o.mailable(work),false);

 const session=await o.signIn('dana.work@example.invalid');
 assert.equal((await o.dashboard(session)).emails.canStop,true);
 await portals.chooseEmail(found,session,'stop');
 assert.equal(await o.mailable(dana.contactId),false,'campaigns use the primary address');
 assert.equal(await o.campaignSends(dana.contactId),false);
 assert.deepEqual((await o.q("SELECT contact_id FROM marketing_contact_events WHERE action='withdraw'")).map(e=>e.contact_id).sort(),[dana.contactId,work].sort());
 assert.deepEqual((await o.dashboard(session)).emails,{allowed:false,stopped:true,held:false,canAllow:false,canStop:false});

 // The database allows exactly that: a no for any address of this donor, a yes for none but the proven one.
 const third=randomUUID();
 await o.contact(dana.partyId,'dana.old@example.invalid',third,false);
 await assert.rejects(()=>o.answerAs(dana.contactId,{session}),denied);
 await assert.rejects(()=>o.answerAs(third,{session}),denied);
 await assert.rejects(()=>o.answerAs(eli.contactId,{session,action:'withdraw'}),denied);
 await o.answerAs(third,{session,action:'withdraw'});
});

test('the portal shows the answer campaigns use, and lets the donor agree again',async t=>{
 const {portals,organization}=await setup(t),o=await organization();
 const dana=await o.person('Dana Donor','dana@example.invalid'),old=await o.person('Dana Before','before@example.invalid');
 const found=await o.found(),session=await o.signIn('dana@example.invalid');
 await portals.chooseEmail(found,session,'allow');
 await o.answerAs(old.contactId,{session:await o.signIn('before@example.invalid'),action:'withdraw'});
 await o.merge(old.partyId,dana.partyId);
 assert.equal(await o.campaignSends(dana.contactId),false);
 const shown=(await o.dashboard(session)).emails;
 assert.deepEqual([shown.allowed,shown.stopped,shown.canAllow],[false,true,true]);
 await portals.chooseEmail(found,session,'allow');
 assert.equal(await o.campaignSends(dana.contactId),true);
 assert.equal((await o.dashboard(session)).emails.allowed,true);
});

test('Marketing’s decision history names the donor, not a member',async t=>{
 const {f,portals,organization}=await setup(t),o=await organization(['core','payments','marketing']);
 const dana=await o.person('Dana Donor','dana@example.invalid');
 await portals.chooseEmail(await o.found(),await o.signIn('dana@example.invalid'),'allow');
 const marketing=createMarketingService(f.deps);
 const {events}=await o.run(()=>marketing.get({auth:o.auth,contactId:dana.contactId}),o.auth);
 assert.deepEqual(events.map(event=>[event.action,event.chosenBy]),[['grant','donor']]);
});

test('the database keeps sessions tied to a used link, and donor history is kept',async t=>{
 const {organization}=await setup(t),o=await organization();
 await o.person('Dana Donor','dana@example.invalid');
 const session=await o.signIn('dana@example.invalid');
 const [used]=await o.q('SELECT link_id FROM donor_sign_ins');
 const forge=(sql,values)=>assert.rejects(()=>o.q(sql,values),refusedByDatabase,sql);
 await forge("INSERT INTO donor_sessions(tenant_id,session_id,link_id,email,token_sha256,expires_at) VALUES($1,$2,$3,'dana@example.invalid',$4,now()+interval '1 hour')",[o.tenantId,randomUUID(),used.link_id,H]);
 await forge('UPDATE donor_sign_ins SET used_at=NULL');
 await forge("UPDATE donor_sessions SET email='eli@example.invalid'");
 await forge("UPDATE donor_sessions SET expires_at=expires_at+interval '1 day'");
 await forge('DELETE FROM donor_sessions');
 await forge("INSERT INTO donor_portal_events(tenant_id,event_id,session_id,action) SELECT tenant_id,$1,session_id,'monthly_stop' FROM donor_sessions",[randomUUID()]);
 await forge("UPDATE donor_portals SET public_slug='another-slug-1'");
 assert.ok((await o.dashboard(session)).email);
});

test('portal rows survive a workspace backup and restore',async t=>{
 const {f,organization}=await setup(t),o=await organization();
 await o.person('Dana Donor','dana@example.invalid');
 await o.signIn('dana@example.invalid');
 await restoresEqual(await backup(f,o.tenantId));
});
