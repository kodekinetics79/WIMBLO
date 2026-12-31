// Reported donations (migration 103) against real PostgreSQL: the signed request, the table rules that keep them apart from
// checked money, two tenants, and the staff queue.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import {request as httpsRequest} from 'node:https';
import {fileURLToPath} from 'node:url';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createGivingRepository} from '../../server/production/giving/givingRepository.js';
import {createDonationQueue} from '../../server/production/giving/givingService.js';
import {createReportedDonationService} from '../../server/production/giving/reportedDonations.js';
import {createFundraisingRepository} from '../../server/production/fundraisingRepository.js';
import {createFundraisingService} from '../../server/production/fundraisingService.js';
import {MIGRATIONS} from '../../server/persistence/index.js';
import {PERSISTENCE_CODES as C} from '../../server/persistence/contract.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';
import {mergeFixture,backup,restoresEqual,refusesDamaged,funds,code,pgCode} from './partyMergeFixture.js';

const unique=prefix=>prefix+randomBytes(6).toString('hex');
const gift={id:'txn-1',source:'Acme Forms',donorName:'Sam Lee',donorEmail:'sam@example.invalid',amountMinor:2500,currency:'USD',paymentMethod:'check',donatedAt:'2026-12-01T18:00:00-05:00'};
const insertSql=(table,row)=>[`INSERT INTO ${table}(${Object.keys(row)}) VALUES(${Object.keys(row).map((_,i)=>`$${i+1}`)})`,Object.values(row)];
const conflict={code:C.CONFLICT};

async function setup(t,options){
 const f=await mergeFixture(t,options);
 const admin=(sql,values=[])=>f.owner.withAdminSession(s=>s.query(sql,values)).then(result=>result.rows);
 const charity=async()=>{
  const w=await f.world({modules:['core','payments']}),{tenantId}=w;await funds(f,w);
  const raw=(sql,values=[])=>f.tenantPool.withTransaction(tenantId,s=>s.query(sql,values));
  // The signature has its own tests; here the request is already the workspace's.
  const {receive}=createReportedDonationService({connectionService:{withSignedRequest:({body},fn)=>f.tenantPool.withTransaction(tenantId,s=>fn(s,{tenantId,time:Date.now(),donationsEnabled:true}))}});
  const send=(over={})=>receive({body:Buffer.from(JSON.stringify({...gift,...over}))});
  const row=over=>({tenant_id:tenantId,donation_id:randomUUID(),provider:'custom',donor_name:'Sam Lee',donor_email:'sam@example.invalid',amount_minor:2500,currency:'USD',
   session_id:unique('custom_'),reported_by:'Acme Forms',reported_id:'txn-9',reported_method:'cash',...over});
  return {...w,raw,send,row,insert:over=>raw(...insertSql('online_donations',row(over)))};
 };
 return {f,charity,admin};
}
const fails=async(promise,expected,label)=>assert.rejects(promise,error=>expected.includes(pgCode(error)),label);

test('a report is kept once, also when copies arrive together, and touches no gift, payment or person',async t=>{
 const {f,charity,admin}=await setup(t),a=await charity(),b=await charity();
 const all=await Promise.all(Array.from({length:6},()=>a.send()));
 assert.equal(new Set(all.map(row=>row.donationId)).size,1);assert.equal(all.filter(row=>!row.replayed).length,1);
 await assert.rejects(a.send({amountMinor:2501}),conflict);
 const theirs=await b.send();
 assert.equal(theirs.replayed,false,'another workspace may be sent the same ID');assert.notEqual(theirs.donationId,all[0].donationId);
 const rows=await admin('SELECT provider,status,reported_by,reported_id,reported_method,page_id,provider_reference FROM online_donations WHERE tenant_id=$1',[a.tenantId]);
 assert.deepEqual(rows,[{provider:'custom',status:'reported',reported_by:'Acme Forms',reported_id:'txn-1',reported_method:'check',page_id:null,provider_reference:null}]);
 assert.equal((await admin('SELECT * FROM online_donation_events WHERE tenant_id=$1',[a.tenantId])).length,1);
 for(const table of ['payment_intents','payment_events','fundraising_gifts','fundraising_receipts','parties'])
  assert.deepEqual(await admin(`SELECT count(*)::int n FROM ${table} WHERE tenant_id=$1`,[a.tenantId]),[{n:0}],table);
 assert.equal((await b.raw('SELECT * FROM online_donations')).rows.length,1,'each workspace reads only its own');
 for(const key of ['payments','fundraising']){
  const state=value=>admin(`UPDATE wimblo_platform.tenant_modules SET state=$2 WHERE tenant_id=$1 AND module_key=$3`,[a.tenantId,value,key]);
  await state('suspended');
  await assert.rejects(a.send({id:'txn-2'}),{code:C.UNAVAILABLE},key);assert.equal((await a.send()).replayed,true);
  await fails(a.insert(),['42501'],key+' skipping the service');
  await state('enabled');
 }
});

test('the database itself keeps a report apart from checked money',async t=>{
 const {charity}=await setup(t),a=await charity(),b=await charity();
 for(const [over,label] of [[{status:'reported'},'reported at once'],[{status:'paid'},'paid'],[{reported_by:null},'nobody'],[{reported_id:null},'no ID'],[{reported_method:null},'no method'],
  [{session_id:null},'no reference'],[{provider_reference:'ch_1'},'a provider reference'],[{provider_account_id:'acct_1'},'an account'],[{page_id:randomUUID()},'a page'],
  [{reserved_at:'2020-01-01T00:00:00Z'},'back-dated'],[{reported_method:'in_kind'},'method'],[{currency:'EUR'},'currency']])
  await fails(a.insert(over),['23514','23503'],label);
 await fails(a.insert({provider:'stripe'}),['23514','42501'],'a provider that Wimblo checks');
 await fails(a.insert({tenant_id:b.tenantId}),['42501'],'another tenant');
 const {donationId}=await a.send();
 const update=set=>a.raw(`UPDATE online_donations SET ${set} WHERE donation_id=$1`,[donationId]);
 await fails(update("status='paid'"),['23514'],'becomes paid');await fails(update("status='review'"),['23514']);
 await fails(update("provider_reference='ch_1'"),['23514']);await fails(update("reported_by='Stripe'"),['42501'],'no right to change it');
 // Marked without the event, and an event that calls itself paid.
 const loose=a.row();await a.raw(...insertSql('online_donations',loose));
 await fails(a.raw("UPDATE online_donations SET status='reported' WHERE donation_id=$1",[loose.donation_id]),['23514']);
 const event=over=>({tenant_id:a.tenantId,provider:'custom',provider_event_id:loose.session_id,event_type:'donation.reported',donation_id:loose.donation_id,object_id:loose.session_id,
  outcome:'reported',body_sha256:'a'.repeat(64),provider_paid_at:'2026-12-01T00:00:00Z',...over});
 for(const [over,label] of [[{outcome:'paid',provider_reference:'ch_1'},'paid'],[{outcome:'review',provider_paid_at:null},'review'],[{provider_paid_at:null},'no date'],[{provider:'stripe'},'provider'],
  [{donation_id:randomUUID()},'no donation'],[{object_id:'custom_other'},'another reference'],[{},'its donation is not marked']])
  await fails(a.raw(...insertSql('online_donation_events',event(over))),['23514','23503'],label);
});

test('staff see who reported a donation and record it once, marked in the gift itself',async t=>{
 const {f,charity,admin}=await setup(t),a=await charity(),b=await charity();
 const fundraising=createFundraisingService({moduleService:f.deps.moduleService,repository:createFundraisingRepository({tenantPool:f.tenantPool,auditService:f.deps.auditService})});
 const queue=createDonationQueue({repository:createGivingRepository(f.deps),createGift:fundraising.createGift});
 const list=w=>w.run(auth=>queue.listDonations(auth)),{donationId}=await a.send(),partyId=await a.person();
 const [{designation_id:designationId}]=await admin('SELECT designation_id FROM fundraising_designations WHERE tenant_id=$1',[a.tenantId]);
 const record=(w,donor=partyId)=>w.run(auth=>queue.record(auth,donationId,{partyId:donor,designationId}));
 let seen=await list(a);
 assert.deepEqual([seen.waiting.items,seen.review.items,seen.recorded.items],[[],[],[]]);
 const [item]=seen.reported.items;
 assert.deepEqual([item.donationId,item.reportedBy,item.reportedId,item.paymentMethod,item.status,item.reference],[donationId,'Acme Forms','txn-1','check','reported',null]);
 assert.deepEqual((await list(b)).reported.items,[]);
 await assert.rejects(record(b),{code:C.NOT_FOUND});
 const both=await Promise.all([record(a),record(a)]);
 assert.deepEqual(both.map(row=>row.created).sort(),[false,true]);
 const gifts=await admin('SELECT amount_cents::int AS amount,external_ref,payment_method,gift_date::text AS day FROM fundraising_gifts WHERE tenant_id=$1',[a.tenantId]);
 assert.deepEqual(gifts,[{amount:2500,external_ref:'Reported by Acme Forms: txn-1',payment_method:'check',day:item.paidOn}]);
 assert.deepEqual(await admin('SELECT count(*)::int n FROM fundraising_receipts WHERE tenant_id=$1',[a.tenantId]),[{n:0}],'no receipt by itself');
 seen=await list(a);
 assert.deepEqual([seen.reported.items.length,seen.recorded.items[0].reportedBy,seen.recorded.items[0].status],[0,'Acme Forms','reported']);
 // The longest names the request may hold still fit a gift reference.
 const long=await a.send({id:'x'.repeat(100),source:'S'.repeat(80)});
 assert.equal((await a.run(auth=>queue.record(auth,long.donationId,{partyId,designationId}))).created,true);
});

test('staff dismiss a report for good: audited, kept, not brought back by a repeat, and never recorded',async t=>{
 const {f,charity,admin}=await setup(t),a=await charity(),b=await charity();
 const repository=createGivingRepository(f.deps),fundraising=createFundraisingService({moduleService:f.deps.moduleService,repository:createFundraisingRepository({tenantPool:f.tenantPool,auditService:f.deps.auditService})});
 const queue=createDonationQueue({repository,createGift:fundraising.createGift});
 const {donationId}=await a.send(),partyId=await a.person(),dismiss=(w,id=donationId)=>w.run(auth=>queue.dismiss(auth,id)),list=()=>a.run(auth=>queue.listDonations(auth));
 const [{designation_id:designationId}]=await admin('SELECT designation_id FROM fundraising_designations WHERE tenant_id=$1',[a.tenantId]);
 const record=id=>a.run(auth=>queue.record(auth,id,{partyId,designationId}));
 const audits=()=>admin("SELECT target_id FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action='giving.donation.dismiss'",[a.tenantId]);
 await assert.rejects(dismiss(b),{code:C.NOT_FOUND});
 // Without a signed-in administrator, as the signed request runs, the table refuses.
 await fails(a.raw("UPDATE online_donations SET status='dismissed' WHERE donation_id=$1",[donationId]),['23514']);
 const both=await Promise.all([dismiss(a),dismiss(a)]);
 assert.deepEqual(both,[{donationId,status:'dismissed'},{donationId,status:'dismissed'}]);
 assert.deepEqual((await audits()).map(row=>row.target_id),[donationId],'audited once');
 const seen=await list();
 assert.deepEqual([seen.reported.items,seen.dismissed.items.map(row=>[row.donationId,row.reportedBy,row.status])],[[],[[donationId,'Acme Forms','dismissed']]]);
 assert.deepEqual(await a.send(),{donationId,status:'dismissed',replayed:true});
 await assert.rejects(a.send({amountMinor:2501}),conflict);
 await assert.rejects(record(donationId),conflict);
 for(const status of ['reported','reserved','paid'])await fails(a.raw('UPDATE online_donations SET status=$2 WHERE donation_id=$1',[donationId,status]),['23514'],status);
 // A recording that read the report just before it was dismissed still makes no gift.
 const late=await a.send({id:'late'});
 const slow=createDonationQueue({repository:{...repository,donationToRecord:async(...args)=>{const found=await repository.donationToRecord(...args);await dismiss(a,late.donationId);return found;}},createGift:fundraising.createGift});
 await assert.rejects(a.run(auth=>slow.record(auth,late.donationId,{partyId,designationId})),conflict);
 assert.deepEqual(await admin('SELECT count(*)::int n FROM fundraising_gifts WHERE tenant_id=$1',[a.tenantId]),[{n:0}]);
 // The other way round: what is recorded cannot be dismissed.
 const kept=await a.send({id:'kept'});assert.equal((await record(kept.donationId)).created,true);
 await assert.rejects(dismiss(a,kept.donationId),conflict);
 assert.equal((await audits()).length,2);
 await restoresEqual(await backup(f,a.tenantId));
});

test('dismissed reports take no place among the 100 shown',async t=>{
 const {f,charity}=await setup(t),a=await charity(),queue=createDonationQueue({repository:createGivingRepository(f.deps),createGift:()=>assert.fail('no gift')});
 const ids=[];for(let n=0;n<103;n++)ids.push((await a.send({id:'txn-'+n})).donationId);
 const list=()=>a.run(auth=>queue.listDonations(auth)),{reported}=await list();
 assert.deepEqual([reported.items.length,reported.more],[100,true]);
 for(const id of ids.slice(0,3))await a.run(auth=>queue.dismiss(auth,id));
 const seen=await list();
 assert.deepEqual([seen.reported.items.map(row=>row.donationId),seen.reported.more],[ids.slice(3),false],'the newest three are reached');
 assert.equal(seen.dismissed.items.length,3);
});

test('an upgrade keeps earlier donations, and a backup restores reported ones only with their event',async t=>{
 const {f,charity,admin}=await setup(t,{upTo:102}),a=await charity(),account=unique('acct_');
 const giving=createGivingRepository(f.deps),reserve=slug=>giving.reserve({tenantId:a.tenantId,slug,donorName:'Sam Lee',donorEmail:'sam@example.invalid',amountMinor:2500});
 await a.run(auth=>giving.connectAccount(auth,{account}));
 const {slug}=await a.run(auth=>giving.createPage(auth,{slug:unique('give-'),title:'Appeal',designationId:null,minimumMinor:500,maximumMinor:100000,dailyLimit:20,status:'open'}));
 const {donationId}=await reserve(slug);
 await a.raw("INSERT INTO crm_connections(tenant_id,credential_id,key_hash,enabled,expires_at) VALUES($1,$2,$3,true,now()+interval '1 day')",[a.tenantId,randomUUID(),'a'.repeat(64)]);
 assert.deepEqual((await f.migrate()).applied.map(entry=>entry.version),MIGRATIONS.slice(102).map(entry=>entry.version));
 assert.equal((await admin('SELECT status FROM online_donations WHERE donation_id=$1',[donationId]))[0].status,'reserved');
 assert.deepEqual(await admin('SELECT enabled,donations_enabled FROM crm_connections WHERE tenant_id=$1',[a.tenantId]),[{enabled:true,donations_enabled:false}],'an existing credential gains nothing');
 await reserve(slug);await a.send();
 await a.raw('UPDATE crm_connections SET donations_enabled=true');
 // A release still running from before this migration never names the column when it rotates or revokes.
 const reset=`UPDATE crm_connections SET donations_enabled=true,enabled=true,key_hash='${'a'.repeat(64)}'`;
 for(const change of ["credential_id=gen_random_uuid()","enabled=false,key_hash=NULL"]){
  await a.raw(reset);
  await a.raw(`UPDATE crm_connections SET ${change}`);
  assert.equal((await admin('SELECT donations_enabled FROM crm_connections WHERE tenant_id=$1',[a.tenantId]))[0].donations_enabled,false,change);
 }
 await a.raw(reset);
 const saved=await backup(f,a.tenantId);
 await refusesDamaged(saved,data=>{data.crm_connections[0].donations_enabled=true;},/requires disabled connections/);
 await refusesDamaged(saved,data=>{data.online_donation_events=[];},/requires its provider event/);
 // A backup made before this migration does not know the permission: it comes back off.
 const older=structuredClone(saved.dump);delete older.tenantData.crm_connections[0].donations_enabled;
 await saved.target.importTenant(older);
 assert.deepEqual((await saved.target.exportTenant()).tenantData,saved.dump.tenantData);
});

test('over HTTP: issue a credential, sign, send, and find the donation in the staff queue',async t=>{
 const root=fileURLToPath(new URL('../../',import.meta.url));
 const {origin,accounts,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),{includePayments:true,includeFundraising:true});
 const url=localDatabaseUrl();url.pathname='/'+database;
 const db=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});t.after(()=>db.end());
 const {tenantId,owner,viewer}=accounts.desktop;
 await db.withAdminSession(s=>s.query("INSERT INTO fundraising_settings(tenant_id,base_currency) VALUES($1,'USD') ON CONFLICT DO NOTHING",[tenantId]));
 const call=(method,path,headers={},body)=>new Promise((resolve,reject)=>{
  // The harness signs its own certificate, for its loopback listener only.
  assert.equal(new URL(origin).hostname,'127.0.0.1');
  const request=httpsRequest(origin+path,{method,rejectUnauthorized:false,headers:{'Content-Type':'application/json',...headers}},res=>{
   let raw='';res.setEncoding('utf8').on('data',data=>{raw+=data;}).on('end',()=>resolve({status:res.statusCode,data:JSON.parse(raw),cookie:res.headers['set-cookie']?.[0]?.split(';')[0]}));});
  request.on('error',reject);request.end(typeof body==='object'?JSON.stringify(body):body);
 });
 const login=async({email,password,secret})=>{
  const challenge=await call('POST','/api/auth/login',{Origin:origin},{email,password});
  const done=challenge.data.mfaRequired?await call('POST','/api/auth/mfa/verify',{Origin:origin},{challengeToken:challenge.data.challengeToken,code:totp(secret)}):challenge;
  assert.equal(done.status,200);return {Origin:origin,Cookie:done.cookie,'X-CSRF-Token':done.data.csrfToken};
 };
 const staff=await login(owner),reader=await login(viewer);
 const {credential}=(await call('POST','/api/crm/connection',staff,{action:'issue',expectedVersion:0})).data;
 const post=(over={},timestamp=String(Math.floor(Date.now()/1000)))=>{const body=JSON.stringify({...gift,...over});
  return call('POST','/api/v1/donations',{'Wimblo-Key':credential.slice(0,credential.lastIndexOf('.')),'Wimblo-Timestamp':timestamp,
   'Wimblo-Signature':createHmac('sha256',credential).update(timestamp+'.'+body).digest('hex')},body);};
 const refused=await post();assert.deepEqual([refused.status,refused.data.code],[403,'DONATIONS_NOT_ALLOWED']);
 assert.equal((await call('POST','/api/crm/connection',reader,{action:'enableDonations',expectedVersion:1})).status,403);
 assert.equal((await call('POST','/api/crm/connection',staff,{action:'enableDonations',expectedVersion:1})).status,200);
 const first=await post();assert.equal(first.status,201,JSON.stringify(first.data));
 assert.deepEqual([(await post()).data,(await post({amountMinor:9900})).status],[{...first.data,replayed:true},409]);
 assert.equal((await post({id:'old'},String(Math.floor(Date.now()/1000)-600))).status,401);
 const queue=await call('GET','/api/giving/donations',staff);
 assert.deepEqual([queue.status,queue.data.reported.items.map(row=>[row.donationId,row.reportedBy])],[200,[[first.data.donationId,'Acme Forms']]]);
 assert.equal((await call('GET','/api/giving/donations',reader)).status,403);
 const dismiss=headers=>call('POST',`/api/giving/donations/${first.data.donationId}/dismiss`,headers,{});
 assert.equal((await dismiss(reader)).status,403);
 assert.deepEqual((await dismiss(staff)).data,{donationId:first.data.donationId,status:'dismissed'});
 assert.equal((await post()).data.status,'dismissed');
 await call('POST','/api/crm/connection',staff,{action:'revoke',expectedVersion:2});
 assert.equal((await post({id:'after'})).status,401);
});
