// Campaign email (migration 98): giving filters, one send per campaign, one permission check and one row per message
// before the provider is called, and the unsubscribe link. The provider is always a fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createMarketingDefinitionService} from '../../server/production/marketingDefinitions.js';
import {createMarketingCampaignService} from '../../server/production/marketingCampaigns.js';
import {createContactPermissionService} from '../../server/production/contactPermissionService.js';
import {createMarketingSendService} from '../../server/production/marketingSends.js';
import {createCampaignUnsubscribeService} from '../../server/production/campaignUnsubscribe.js';
import {UNSUBSCRIBE_REASON} from '../../server/persistence/campaignSendMigrations.js';
import {backup,code,funds,mergeFixture,refusesDamaged,restoresEqual} from './partyMergeFixture.js';
import {createProductionHarness} from '../e2e/production-harness.mjs';

const refused=(status,pattern)=>error=>error.status===status&&(!pattern||pattern.test(error.message));
const body=extra=>({requestId:randomUUID(),...extra});
const sender={senderName:'Hope Fund',postalAddress:'1 High Street, Springfield',replyTo:'hello@example.invalid'};
const clearNo=errorCode=>Object.assign(new Error('refused'),{refused:true,errorCode});

async function workspace(f,{modules=['core','marketing']}={}){
 const w=await f.world({modules}),members={owner:w.context()},names=[{identityId:w.identityId,role:'owner',displayName:'Ola Owner'}];
 const identityId=randomUUID();
 await f.owner.withAdminSession(async s=>{
  await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Sam Staff','fixture')",[identityId,`${identityId}@example.invalid`]);
  await s.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'staff','active')",[randomUUID(),w.tenantId,identityId]);
  const {rows:[m]}=await s.query('SELECT version FROM wimblo_platform.memberships WHERE tenant_id=$1 AND identity_id=$2',[w.tenantId,identityId]);
  members.staff=w.context(identityId,'staff',m.version);names.push({identityId,role:'staff',displayName:'Sam Staff'});
 });
 const as=(role,fn)=>w.run(fn,members[role]),deps={...f.deps,controlRepository:{listAssignmentMembers:async()=>names}};
 const permissions=createContactPermissionService(deps),definitions=createMarketingDefinitionService(deps),campaigns=createMarketingCampaignService(deps);
 // The fake provider: it records what it was given and answers whatever the test put in "answer".
 const outbox=[],logs=[],provider={answer:async()=>{}};
 const deliverCampaign=async message=>{outbox.push(message);await provider.answer(message);};
 const senderWith=extra=>createMarketingSendService({...deps,deliverCampaign,log:line=>logs.push(line),...extra});
 const sends=senderWith(),off=senderWith({deliverCampaign:null}),unsubscribe=createCampaignUnsubscribeService({tenantPool:f.tenantPool});
 const contact=async(partyId,value=`${randomUUID()}@example.invalid`)=>{
  const contactId=randomUUID();
  await w.q("INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value,is_primary) VALUES($1,$2,$3,'email',$4,$4,true)",[w.tenantId,contactId,partyId,value]);
  return contactId;
 };
 const read=partyId=>as('owner',auth=>permissions.read({auth,partyId}));
 const shown=async(partyId,contactId)=>(await read(partyId)).contacts.find(c=>c.contactId===contactId);
 const decide=async(partyId,contactId,action,{reason='Told us on the phone',role='owner'}={})=>{
  const row=await shown(partyId,contactId);
  return as(role,auth=>permissions.decide({auth,contactId,body:body({expectedVersion:row.version,contactVersion:row.contactVersion,partyVersion:row.partyVersion,action,reason})}));
 };
 const hold=async partyId=>{
  const {version}=(await read(partyId)).hold;
  return as('owner',auth=>permissions.setHold({auth,partyId,body:body({expectedVersion:version,held:true,reason:'Asked us to stop'})}));
 };
 const agreed=async(name,value)=>{const partyId=await w.person(name),contactId=await contact(partyId,value);await decide(partyId,contactId,'grant');return {partyId,contactId};};
 const audience=async(giving=null,name='Everyone')=>(await as('owner',auth=>definitions.saveAudience({auth,
  body:body({expectedVersion:0,name,partyType:'all',tag:null,list:null,giving})}))).audienceId;
 const preview=audienceId=>as('owner',auth=>definitions.preview({auth,audienceId,version:1}));
 const matched=async giving=>(await preview(await audience(giving,'G'))).recipients.map(r=>r.partyId).sort();
 const approve=async(giving=null)=>{
  const audienceId=await audience(giving,'A');
  const {templateId}=await as('owner',auth=>definitions.saveTemplate({auth,body:body({expectedVersion:0,name:'News',subject:'Spring news',body:'Thank you.'})}));
  await as('owner',auth=>definitions.approve({auth,templateId,body:body({expectedVersion:1})}));
  const {campaignId}=await as('owner',auth=>campaigns.save({auth,body:body({expectedVersion:0,name:'Spring',audienceId,audienceVersion:1,templateId,templateVersion:2})}));
  const {eligibleCount,sourceDigest}=await preview(audienceId);
  await as('owner',auth=>campaigns.approve({auth,campaignId,body:body({expectedVersion:1,eligibleCount,sourceDigest})}));
  return {campaignId,sourceDigest,audienceId,templateId};
 };
 const status=(campaignId,role='staff',service=sends)=>as(role,auth=>service.status({auth,campaignId,version:2}));
 const start=({campaignId,sourceDigest},{role='owner',service=sends,sent=body({expectedVersion:2,sourceDigest,...sender})}={})=>
  as(role,auth=>service.start({auth,campaignId,body:sent}));
 const next=(campaignId,sendId,{role='owner',service=sends}={})=>as(role,auth=>service.next({auth,campaignId,body:{sendId}}));
 const deliveries=()=>w.q(`SELECT d.position,d.status,d.reason,d.attempts,r.party_id,d.unsubscribed_at IS NOT NULL AS unsubscribed
  FROM marketing_deliveries d JOIN marketing_recipients r USING(tenant_id,campaign_id,campaign_version,position) ORDER BY d.position`);
 return {...w,members,as,permissions,definitions,campaigns,sends,off,senderWith,unsubscribe,outbox,logs,provider,contact,read,shown,decide,hold,agreed,
  audience,preview,matched,approve,status,start,next,deliveries};
}

test('Giving filters count posted money gifts, over merged records too',async t=>{
 const f=await mergeFixture(t),w=await workspace(f);
 await funds(f,w);
 const designation=(await w.q('SELECT designation_id FROM fundraising_designations'))[0].designation_id;
 const gift=(partyId,cents,date,type='cash')=>w.tx(async s=>{
  const id=randomUUID();
  await s.query(`INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,recorded_by_identity_id)
   VALUES($1,$2,$3,$4,$5,'USD',$6,$7,$8)`,[w.tenantId,id,partyId,date,cents,type,type==='in_kind'?'in_kind':'check',w.identityId]);
  await s.query("INSERT INTO fundraising_gift_allocations VALUES($1,$2,$3,$4,'USD')",[w.tenantId,id,designation,cents]);
 });
 const people={};
 for(const name of ['never','small','big','old','twin','kind'])people[name]=(await w.agreed(name)).partyId;
 const {never,small,big,old,twin,kind}=people,copy=await w.person('copy');
 await gift(small,500,'2026-05-01');await gift(big,6000,'2026-05-01');await gift(big,4000,'2024-05-01');
 await gift(old,9000,'2024-05-01');await gift(copy,7000,'2026-06-01');await gift(kind,99_000,'2026-05-01','in_kind');
 const ids=(...list)=>list.sort();
 assert.deepEqual(await w.matched(null),ids(never,small,big,old,twin,kind));
 assert.deepEqual(await w.matched({rule:'gave',since:null,minimumCents:1}),ids(small,big,old),'an in-kind gift is not money');
 assert.deepEqual(await w.matched({rule:'gave',since:'2026-01-01',minimumCents:5000}),ids(big),'the total inside the period');
 assert.deepEqual(await w.matched({rule:'gave',since:null,minimumCents:10_000}),ids(big),'the total of several gifts');
 assert.deepEqual(await w.matched({rule:'lapsed',since:'2026-01-01',minimumCents:1}),ids(old),'gave before and not since');
 await w.merge(copy,twin);
 assert.deepEqual(await w.matched({rule:'gave',since:'2026-06-01',minimumCents:7000}),ids(twin),'a merged record brings its gifts');
 // The saved rule comes back, and a campaign on it freezes the same people.
 const giving={rule:'gave',since:'2026-01-01',minimumCents:5000},made=await w.approve(giving);
 const listed=(await w.as('staff',auth=>w.definitions.audiences({auth}))).audiences.find(a=>a.audienceId===made.audienceId);
 assert.deepEqual(listed.giving,giving);
 assert.equal((await w.status(made.campaignId)).willReceive,2);
 // Without the gifts pack there is no such question to ask.
 await f.owner.withAdminSession(s=>s.query("UPDATE wimblo_platform.tenant_modules SET state='disabled' WHERE tenant_id=$1 AND module_key='fundraising'",[w.tenantId]));
 await assert.rejects(w.audience(giving,'New'),refused(409,/Fundraising/));
 await assert.rejects(w.preview(made.audienceId),refused(409,/Fundraising/));
});

test('A campaign is previewed, sent once, and asks again for every message',async t=>{
 const f=await mergeFixture(t),w=await workspace(f);
 const ada=await w.agreed('Ada'),bea=await w.agreed('Bea'),cal=await w.agreed('Cal'),dee=await w.agreed('Dee');
 const quiet=await w.person('Quiet');await w.contact(quiet);
 const none=await w.person('None');
 const made=await w.approve(),{campaignId}=made;
 const why=await w.as('staff',auth=>w.definitions.excluded({auth,audienceId:made.audienceId,version:1}));
 assert.deepEqual(why.people.map(p=>[p.partyId,p.reason]).sort(),[[quiet,'unknown'],[none,'no_email']].sort());
 await w.decide(bea.partyId,bea.contactId,'withdraw');
 const before=await w.status(campaignId);
 assert.equal(before.delivery,'on');assert.equal(before.send,null);assert.equal(before.willReceive,3);
 assert.deepEqual(before.reasons,[{reason:'withdrawn',count:1}]);
 assert.ok(!JSON.stringify(before).includes('@example.invalid'));
 // Off means off, staff may look but not send, and nothing was recorded.
 assert.equal((await w.status(campaignId,'staff',w.off)).delivery,'off');
 await assert.rejects(w.start(made,{service:w.off}),refused(409,/turned off/));
 await assert.rejects(w.start(made,{role:'staff'}),refused(403));
 await assert.rejects(w.start({...made,sourceDigest:'0'.repeat(64)}),refused(409,/Approve it again/));
 assert.deepEqual(await w.q('SELECT 1 FROM marketing_sends'),[]);

 const sent=body({expectedVersion:2,sourceDigest:made.sourceDigest,...sender}),first=await w.start(made,{sent});
 assert.deepEqual(await w.start(made,{sent}),{...first,replayed:true});
 await assert.rejects(w.start(made),refused(409,/already sent/));
 await assert.rejects(w.next(campaignId,first.sendId,{role:'staff'}),refused(403));
 await assert.rejects(w.next(campaignId,first.sendId,{service:w.off}),refused(409,/turned off/));
 await assert.rejects(w.next(campaignId,randomUUID()),refused(404));
 // Cal says stop after the send started and before their turn.
 await w.hold(cal.partyId);
 const done=await w.next(campaignId,first.sendId);
 assert.equal(done.done,true);assert.equal(done.stopped,null);
 assert.deepEqual(done.counts,{sent:2,skipped:2,refused:0,notSent:0,unconfirmed:0,unsubscribed:0,remaining:0});
 const addresses=await w.q('SELECT normalized_value v FROM contact_points WHERE contact_id=ANY($1)',[[ada.contactId,dee.contactId]]);
 assert.deepEqual(w.outbox.map(m=>m.email).sort(),addresses.map(row=>row.v).sort());
 assert.equal(w.outbox[0].subject,'Spring news');assert.equal(w.outbox[0].senderName,'Hope Fund');
 assert.notEqual(w.outbox[0].token,w.outbox[1].token);
 const reasons=Object.fromEntries((await w.deliveries()).filter(d=>d.reason).map(d=>[d.party_id,d.reason]));
 assert.equal(reasons[bea.partyId],'withdrawn');assert.equal(reasons[cal.partyId],'held');
 // Asking again sends nothing.
 assert.equal((await w.next(campaignId,first.sendId)).done,true);assert.equal(w.outbox.length,2);
 const after=await w.status(campaignId);
 assert.equal(after.send.counts.sent,2);assert.equal(after.send.senderName,'Hope Fund');
 // The secret itself is nowhere in the database.
 assert.ok(!JSON.stringify(await w.q('SELECT * FROM marketing_deliveries')).includes(w.outbox[0].token.split('.')[1]));
});

test('A lost answer is never sent again; a clear no may be',async t=>{
 const f=await mergeFixture(t),w=await workspace(f);
 for(const name of ['Ada','Bea','Cal','Dee','Eve'])await w.agreed(name);
 const made=await w.approve(),{campaignId}=made,{sendId}=await w.start(made);
 // 1: no answer. The batch stops and the message stays unconfirmed.
 w.provider.answer=async()=>{throw new Error('timeout');};
 let step=await w.next(campaignId,sendId);
 assert.deepEqual([step.stopped,step.counts.unconfirmed,step.counts.remaining],['unconfirmed',1,4]);
 // An HTTP error without the provider's own code (a gateway's 408, say) does not prove that nothing was sent.
 w.provider.answer=async()=>{throw clearNo(null);};
 step=await w.next(campaignId,sendId);
 assert.deepEqual([step.stopped,step.counts.unconfirmed,step.counts.notSent,step.counts.remaining],['unconfirmed',2,0,3]);
 // 2: a clear no for the whole service (for example a bad token) stops the batch and is tried again later.
 w.provider.answer=async()=>{throw clearNo(10);};
 step=await w.next(campaignId,sendId);
 assert.deepEqual([step.stopped,step.done,step.counts.notSent,step.counts.remaining],['notSent',false,1,2]);
 // 3: this address is suppressed at the provider: final, and the batch goes on.
 let calls=0;
 w.provider.answer=async()=>{if(++calls===1)throw clearNo(406);};
 step=await w.next(campaignId,sendId);
 assert.deepEqual([step.stopped,step.done],[null,true]);
 assert.deepEqual(step.counts,{sent:2,skipped:0,refused:1,notSent:0,unconfirmed:2,unsubscribed:0,remaining:0});
 // Only the clear no was asked for twice, each time with a new link.
 const asked=new Map();
 for(const m of w.outbox)asked.set(m.email,(asked.get(m.email)??0)+1);
 assert.deepEqual([...asked.values()].sort(),[1,1,1,1,2]);
 assert.equal(new Set(w.outbox.map(m=>m.token)).size,6);
 w.provider.answer=async()=>{};
 await w.next(campaignId,sendId);
 assert.equal(w.outbox.length,6);
});

test('A crash after the provider took the message leaves a row that blocks a second copy',async t=>{
 const f=await mergeFixture(t),w=await workspace(f);
 await w.agreed('Ada');await w.agreed('Bea');
 const made=await w.approve(),{campaignId}=made,{sendId}=await w.start(made);
 // The row exists, committed, before the provider hears of the message.
 let seen;
 w.provider.answer=async()=>{seen??=(await w.deliveries()).map(d=>d.status);};
 const broken={withTransaction:(id,fn,options)=>f.tenantPool.withTransaction(id,db=>fn(new Proxy(db,{get:(target,key)=>key!=='query'?Reflect.get(target,key):
  (sql,args)=>/send:outcome/.test(sql)?Promise.reject(new Error('connection lost')):target.query(sql,args)})),options)};
 const step=await w.next(campaignId,sendId,{service:w.senderWith({tenantPool:broken})});
 assert.deepEqual(seen,['attempted']);
 assert.equal(step.stopped,'unconfirmed');assert.equal(w.logs[0].event,'campaign_outcome_not_saved');
 assert.ok(!JSON.stringify(w.logs).includes('@'));
 const done=await w.next(campaignId,sendId);
 assert.deepEqual([done.counts.sent,done.counts.unconfirmed],[1,1]);
 assert.equal(new Set(w.outbox.map(m=>m.email)).size,2);assert.equal(w.outbox.length,2);
 // Three browsers at once still send each person one message.
 const more=await workspace(f);
 for(const name of ['A','B','C','D','E'])await more.agreed(name);
 const busy=await more.approve(),started=await more.start(busy);
 await Promise.all([1,2,3].map(()=>more.next(busy.campaignId,started.sendId)));
 assert.equal(more.outbox.length,5);assert.equal(new Set(more.outbox.map(m=>m.email)).size,5);
});

test('The link in the email records the opt-out, with no sign-in and no administrator',async t=>{
 const f=await mergeFixture(t),w=await workspace(f),other=await workspace(f);
 const ada=await w.agreed('Ada','family@example.invalid'),cal=await w.agreed('Cal');
 const made=await w.approve(),{sendId}=await w.start(made);
 await w.next(made.campaignId,sendId);
 const {token}=w.outbox.find(m=>m.email==='family@example.invalid');
 assert.ok(token.startsWith(w.tenantId+'.'));
 // Opening the page changes nothing.
 assert.deepEqual(await w.unsubscribe.lookup({token}),{senderName:'Hope Fund'});
 assert.equal((await w.shown(ada.partyId,ada.contactId)).state,'allowed');
 // Ada got a new address since, and her old one is now on Bea's record.
 await w.q("UPDATE contact_points SET normalized_value='ada@example.invalid',display_value='ada@example.invalid',version=version+1,updated_at=now() WHERE contact_id=$1",[ada.contactId]);
 const bea=await w.agreed('Bea','family@example.invalid');
 // It works after Marketing is switched off and the sender is gone.
 const membership=status=>f.owner.withAdminSession(async s=>{
  await s.query('UPDATE wimblo_platform.memberships SET status=$3 WHERE tenant_id=$1 AND identity_id=$2',[w.tenantId,w.identityId,status]);
  return (await s.query('SELECT version FROM wimblo_platform.memberships WHERE tenant_id=$1 AND identity_id=$2',[w.tenantId,w.identityId])).rows[0].version;
 });
 await f.owner.withAdminSession(s=>s.query("UPDATE wimblo_platform.tenant_modules SET state='disabled' WHERE tenant_id=$1 AND module_key='marketing'",[w.tenantId]));
 await membership('suspended');
 assert.deepEqual(await w.unsubscribe.confirm({token}),{senderName:'Hope Fund'});
 assert.deepEqual(await w.unsubscribe.confirm({token}),{senderName:'Hope Fund'},'pressing twice is fine');
 const events=await w.q("SELECT contact_id,action,consent,reason FROM marketing_contact_events WHERE action='withdraw'");
 assert.deepEqual(events.map(e=>e.contact_id).sort(),[ada.contactId,bea.contactId].sort(),'the person written to, and the record that has the address now, once each');
 assert.ok(events.every(e=>e.reason===UNSUBSCRIBE_REASON&&e.consent==='withdrawn'));
 assert.equal((await w.deliveries()).filter(d=>d.unsubscribed).length,1);
 w.members.owner=w.context(w.identityId,'owner',await membership('active'));
 assert.ok(JSON.stringify(await w.read(ada.partyId)).includes('The recipient'));
 assert.equal((await w.shown(ada.partyId,ada.contactId)).state,'withdrawn');
 // A wrong, cut or foreign link finds nothing.
 const secret=token.split('.')[1];
 for(const bad of ['x',token.slice(0,-1),`${other.tenantId}.${secret}`,`${w.tenantId}.${'A'.repeat(43)}`]){
  assert.equal(await w.unsubscribe.lookup({token:bad}),null);assert.equal(await w.unsubscribe.confirm({token:bad}),null);
 }
 // Nobody signed in can write the recipient's reason, and nobody can mark a message as unsubscribed without its link.
 await assert.rejects(w.decide(cal.partyId,cal.contactId,'withdraw',{reason:UNSUBSCRIBE_REASON}),code('42501'));
 await assert.rejects(w.q('UPDATE marketing_deliveries SET unsubscribed_at=now() WHERE unsubscribed_at IS NULL'),code('42501'));
 assert.equal((await w.shown(cal.partyId,cal.contactId)).state,'allowed');
});

test('The database answers on its own: tenants are apart, rows are final, and a refused person gets no attempt',async t=>{
 const f=await mergeFixture(t),w=await workspace(f),other=await workspace(f);
 const ada=await w.agreed('Ada');await w.agreed('Bea');
 const made=await w.approve(),{sendId}=await w.start(made);
 const [{position}]=await w.q('SELECT position FROM marketing_recipients WHERE party_id=$1',[ada.partyId]);
 const attempt=[`INSERT INTO marketing_deliveries(tenant_id,send_id,campaign_id,campaign_version,position,status,unsubscribe_sha256,attempts,attempted_at)
  VALUES($1,$2,$3,2,$4,'attempted',$5,1,now())`,[w.tenantId,sendId,made.campaignId,position,'c'.repeat(64)]];
 await w.hold(ada.partyId);
 await assert.rejects(w.q(...attempt),code('23514','marketing_send_conflict'),'a held person');
 await assert.rejects(other.q(...attempt),code('42501'));
 assert.deepEqual(await other.q('SELECT 1 FROM marketing_sends'),[]);assert.deepEqual(await other.q('SELECT 1 FROM marketing_deliveries'),[]);
 await w.next(made.campaignId,sendId);
 await assert.rejects(w.q("UPDATE marketing_deliveries SET status='not_sent',finished_at=now() WHERE status='sent'"),code('23514','marketing_send_conflict'));
 await assert.rejects(w.q("UPDATE marketing_sends SET sender_name='X'"),code('42501'));
 const {rows}=await f.owner.withAdminSession(s=>s.query("SELECT relname,relrowsecurity r,relforcerowsecurity f FROM pg_class WHERE relname IN ('marketing_sends','marketing_deliveries') ORDER BY 1"));
 assert.deepEqual(rows,[{relname:'marketing_deliveries',r:true,f:true},{relname:'marketing_sends',r:true,f:true}]);
 // Not even the database owner can empty the history in one statement.
 for(const table of ['marketing_deliveries','marketing_sends'])
  await assert.rejects(f.owner.withAdminSession(s=>s.query(`TRUNCATE ${table} CASCADE`)),code('42501'),table);
});

test('Backup and restore keep the send, and a person merged after approval is asked about again',async t=>{
 const f=await mergeFixture(t),w=await workspace(f);
 await w.agreed('Ada');
 const bea=await w.agreed('Bea'),keep=await w.person('Bea again');
 const made=await w.approve(),{sendId}=await w.start(made);
 await w.merge(bea.partyId,keep);
 await w.hold(keep);
 const done=await w.next(made.campaignId,sendId);
 assert.deepEqual([done.counts.sent,done.counts.skipped],[1,1],'the hold on the surviving record counts');
 const {token}=w.outbox[0];
 await w.unsubscribe.confirm({token});
 const saved=await backup(f,w.tenantId);
 assert.equal(saved.dump.tenantData.marketing_sends.length,1);assert.equal(saved.dump.tenantData.marketing_deliveries.length,2);
 assert.ok(!JSON.stringify(saved.dump).includes(token.split('.')[1]));
 assert.ok(JSON.stringify(saved.dump).includes(createHash('sha256').update(token).digest('hex')));
 await refusesDamaged(saved,d=>{d.marketing_sends[0].recipient_count=99;},()=>true);
 await restoresEqual(saved);
});

test('Over HTTP: strict commands, then the page and the one-click post work without a session',async t=>{
 const outbox=[],root=fileURLToPath(new URL('../../',import.meta.url));
 const {origin,accounts}=await createProductionHarness(root,cleanup=>t.after(cleanup),{includeMarketing:true,includeStaff:true,deliverCampaign:async m=>{outbox.push(m);}});
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const context=async headers=>{const c=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:headers,maxRedirects:0});t.after(()=>c.dispose());return c;};
 const login=async({email,password,secret})=>{
  const c=await context({Origin:origin}),{challengeToken}=await (await c.post('/api/auth/login',{data:{email,password}})).json();
  const {csrfToken}=await (await c.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}})).json();
  return async(url,data,expected=200)=>{const r=await c.fetch('/api'+url,{method:data?'POST':'GET',data,headers:{'X-CSRF-Token':csrfToken}});
   assert.equal(r.status(),expected,url+' '+await r.text());return r.json();};
 };
 const owner=await login(accounts.desktop.owner),staff=await login(accounts.desktop.staff),command=(expectedVersion,extra)=>({requestId:randomUUID(),expectedVersion,...extra});
 for(const name of ['ada','bea']){
  const {party}=await owner('/crm/people',{firstName:name,lastName:'Local',displayName:name},201);
  const {contact}=await owner(`/crm/parties/${party.partyId}/contacts`,{type:'email',value:name+'@example.invalid',isPrimary:true},201);
  await owner(`/marketing/contacts/${contact.contactId}/decisions`,command(0,{action:'grant',partyVersion:1,contactVersion:1,reason:'Local synthetic evidence'}));
 }
 const {audienceId}=await owner('/marketing/audiences',command(0,{name:'All',partyType:'all',tag:null,list:null}));
 for(const giving of [{rule:'lapsed',since:null,minimumCents:1},{rule:'gave',since:'2026-02-30',minimumCents:1},{rule:'gave',since:null,minimumCents:0},{rule:'never',since:null,minimumCents:1}])
  await owner('/marketing/audiences',command(0,{name:'Bad',partyType:'all',tag:null,list:null,giving}),400);
 const {templateId}=await owner('/marketing/templates',command(0,{name:'News',subject:'Spring',body:'Thank you.'}));
 await owner(`/marketing/templates/${templateId}/approve`,command(1));
 const {campaignId}=await owner('/marketing/campaigns',command(0,{name:'Spring',audienceId,audienceVersion:1,templateId,templateVersion:2}));
 const {sourceDigest,eligibleCount}=await owner(`/marketing/audiences/${audienceId}/preview?version=1`);
 await owner(`/marketing/campaigns/${campaignId}/approve`,command(1,{sourceDigest,eligibleCount}));
 const send=`/marketing/campaigns/${campaignId}/send`,sent=command(2,{sourceDigest,...sender});
 assert.equal((await staff(send+'?version=2')).willReceive,2);
 await staff(send,sent,403);
 for(const bad of [{senderName:'A" <x@y.z>'},{postalAddress:' '},{replyTo:'nobody'},{to:'x@example.invalid'}])await owner(send,{...sent,...bad},400);
 const {sendId}=await owner(send,sent);
 assert.equal((await owner(send+'/continue',{sendId})).counts.sent,2);
 // A supporter's browser, then a mail program: neither has a session.
 const [first,second]=outbox.map(m=>'/unsubscribe/'+m.token),browser=await context({}),program=await context({});
 const page=await browser.get(first);
 assert.equal(page.status(),200);assert.match(await page.text(),/Stop emailing me/);assert.equal(page.headers()['cache-control'],'no-store');
 assert.equal((await browser.get('/unsubscribe/assets/give.css')).status(),200);
 assert.match(await (await browser.post(first,{headers:{Origin:origin},form:{}})).text(),/You are unsubscribed/);
 assert.equal((await program.post(second,{form:{'List-Unsubscribe':'One-Click'}})).status(),200);
 assert.equal((await browser.get('/unsubscribe/nothing')).status(),404);
 const after=await staff(send+'?version=2');
 assert.equal(after.send.counts.unsubscribed,2);assert.ok(after.people.every(p=>p.unsubscribed));
 assert.equal((await owner(`/marketing/audiences/${audienceId}/excluded?version=1`)).reasons[0].reason,'withdrawn');
});
