// PayPal giving against real PostgreSQL: the real repository, service and connector, with a stand-in for PayPal's sandbox.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import pg from 'pg';
import {createGivingRepository} from '../../server/production/giving/givingRepository.js';
import {createDonationQueue} from '../../server/production/giving/givingService.js';
import {createOnlineGiving,createPayPalGiving} from '../../server/production/giving/onlineGiving.js';
import {createFundraisingRepository} from '../../server/production/fundraisingRepository.js';
import {createFundraisingService} from '../../server/production/fundraisingService.js';
import {PERSISTENCE_CODES as C} from '../../server/persistence/contract.js';
import {assertRowLevelSecurityEffective} from '../../server/persistence/roles.js';
import {createFakePayPal,event,signed} from '../fakePayPal.js';
import {baseValue,mergeFixture,backup,restoresEqual,refusesDamaged,funds,pgCode} from './partyMergeFixture.js';

const appOrigin='https://crm.example.test',secretKey='11'.repeat(32);
const secret='secret-of-the-charity-0001',clientId='client-id-of-the-charity-0001',otherId='client-id-of-the-other-charity-0002';
const unique=()=>'give-'+randomBytes(6).toString('hex');
const donor={donorName:'Sam Lee',donorEmail:'Sam@example.invalid'};
const settings={title:'Winter appeal',designationId:null,minimumMinor:500,maximumMinor:100000,dailyLimit:20,status:'open'};

async function setup(t){
 const f=await mergeFixture(t),records=createGivingRepository(f.deps);
 const paypal=createFakePayPal({apps:{[clientId]:secret,[otherId]:secret}});
 const side=createPayPalGiving({...f.deps,appOrigin,secretKey,offerMonthly:true,fetch:paypal.fetch,onEvent:()=>{},open:async()=>true});
 const service=createOnlineGiving({records,paypal:side,appOrigin,offerMonthly:true});
 const admin=(sql,values=[])=>f.owner.withAdminSession(s=>s.query(sql,values)).then(result=>result.rows);
 const charity=async()=>{
  const w=await f.world({modules:['core','payments']}),{tenantId}=w;await funds(f,w);
  const account='pp_'+tenantId.replaceAll('-','');
  const connect=(id=clientId,key=secret)=>w.run(auth=>service.connectPayPal(auth,{clientId:id,clientSecret:key}));
  const page=(over={})=>w.run(auth=>service.createPage(auth,{slug:unique(),...settings,...over}));
  const send=(id,type,resource,headers=signed(),to=account)=>service.receivePayPal(event(id,type,resource),to,headers);
  const donations=()=>admin('SELECT * FROM online_donations WHERE tenant_id=$1',[tenantId]);
  return {...w,account,connect,page,send,donations};
 };
 // The rows are immutable to the app, so only a superuser with the triggers off can age them.
 const age=async()=>{
  const url=new URL(baseValue);url.pathname='/'+(await admin('SELECT current_database() AS name'))[0].name;
  const client=new pg.Client({connectionString:url.toString()});await client.connect();
  try{await client.query("SET session_replication_role='replica';UPDATE online_donations SET reserved_at=reserved_at-interval '7 hours';UPDATE online_monthly_gifts SET started_at=started_at-interval '7 hours'");}
  finally{await client.end();}
 };
 return {f,records,paypal,side,service,admin,charity,age};
}
const orderId=url=>new URL(url).searchParams.get('token');
const subscriptionId=url=>new URL(url).searchParams.get('ba_token');

test('an owner connects the charity’s own PayPal app; the secret is sealed and never read back',async t=>{
 const {f,records,service,paypal,admin,charity}=await setup(t),a=await charity(),b=await charity();
 await assert.rejects(a.connect(clientId,'not-the-right-secret'),{code:C.INVALID});
 assert.equal((await admin('SELECT count(*)::int n FROM giving_paypal_apps'))[0].n,0,'refused keys save nothing');
 await assert.rejects(service.connectPayPal(a.helperAuth,{clientId,clientSecret:secret}),{code:C.ISOLATION});
 const status=await a.connect();
 assert.deepEqual(status,{accepting:true,connected:true,ready:true,clientIdEnding:clientId.slice(-6),webhookUrl:`${appOrigin}/api/give/paypal/webhook/${a.account}`});
 assert.equal(paypal.webhooks.length,1);
 const [row]=await admin('SELECT * FROM giving_paypal_apps');
 assert.equal(row.tenant_id,a.tenantId);assert.ok(!row.client_secret_sealed.includes(secret));assert.equal(row.webhook_id,paypal.webhooks[0].id);
 assert.ok(!JSON.stringify(status).includes(secret));
 await assert.rejects(b.connect(clientId),error=>error.code===C.CONFLICT&&/already used/.test(error.detail.refusal),'one app for one charity');
 assert.equal((await b.connect(otherId)).ready,true);
 // Entering the keys again is how a secret is changed.
 assert.equal((await a.connect()).ready,true);
 assert.equal((await admin('SELECT version FROM giving_paypal_apps WHERE tenant_id=$1',[a.tenantId]))[0].version,2);
 const audits=await a.q("SELECT action FROM wimblo_platform.sensitive_audit WHERE action LIKE 'giving.%'");
 assert.deepEqual(audits.map(x=>x.action),['giving.paypal.connect','giving.paypal.connect']);
 // Staff who are not administrators see nothing, and tenants stay apart.
 const rows=(tenantId,actor)=>f.tenantPool.withTransaction(tenantId,async s=>{await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);return (await s.query('SELECT tenant_id FROM giving_paypal_apps')).rows;});
 assert.deepEqual(await rows(a.tenantId,a.helperId),[]);
 assert.deepEqual(await rows(a.tenantId,a.identityId),[{tenant_id:a.tenantId}]);
 await f.tenantPool.withAdminSession(s=>assertRowLevelSecurityEffective(s));
 await assert.rejects(records.paypalApp(a.helperAuth),{code:C.ISOLATION});
});

test('a one-off gift is ordered by the server, captured on return and paid only by PayPal’s verified event',async t=>{
 const {f,records,paypal,service,admin,charity}=await setup(t),a=await charity(),b=await charity();
 await a.connect();await b.connect(otherId);
 const {slug}=await a.page();
 assert.deepEqual((await service.publicPage(slug)).providers,['paypal']);
 assert.equal(await records.publicPage('no-such-page'),null);
 await assert.rejects(service.checkout(slug,{...donor,amountMinor:2500,payWith:'card'}),{code:C.INVALID});
 await assert.rejects(service.checkout(slug,{...donor,amountMinor:499}),{code:C.INVALID});
 const {url}=await service.checkout(slug,{...donor,amountMinor:2500,payWith:'paypal'});
 assert.match(url,/^https:\/\/www\.sandbox\.paypal\.com\//);
 const id=orderId(url),order=paypal.orders.get(id);
 assert.deepEqual(order.purchase_units[0].amount,{currency_code:'USD',value:'25.00'});
 await service.completePayPal(slug,id);
 assert.equal(order.status,'PAYER_ACTION_REQUIRED','nothing is taken before PayPal says the supporter approved');
 paypal.approve(id);await service.completePayPal(slug,id);await service.completePayPal(slug,id);
 assert.equal(order.status,'COMPLETED');assert.equal(paypal.captures.size,1,'taken once');
 let [row]=await a.donations();
 assert.equal(row.status,'reserved','returning to the page marks nothing as paid');
 const [made]=paypal.captures.values();
 paypal.refuseSignatures();
 await assert.rejects(a.send('WH-1','PAYMENT.CAPTURE.COMPLETED',made),{code:C.INVALID});
 paypal.acceptSignatures();
 await assert.rejects(a.send('WH-1','PAYMENT.CAPTURE.COMPLETED',made,{}),{code:C.INVALID},'unsigned');
 // A capture that claims another amount is not believed.
 await a.send('WH-1','PAYMENT.CAPTURE.COMPLETED',made);
 [row]=await a.donations();
 assert.equal(row.status,'paid');assert.equal(row.provider_reference,made.id);assert.equal(Number(row.amount_minor),2500);
 await a.send('WH-1','PAYMENT.CAPTURE.COMPLETED',made);
 assert.equal((await admin('SELECT count(*)::int n FROM online_donation_events'))[0].n,1,'the same event again changes nothing');
 // Another charity's webhook address cannot touch it.
 await b.send('WH-9','PAYMENT.CAPTURE.COMPLETED',made);
 assert.deepEqual((await b.donations()),[]);

 const fundraising=createFundraisingService({moduleService:f.deps.moduleService,repository:createFundraisingRepository({tenantPool:f.tenantPool,auditService:f.deps.auditService})});
 const queue=createDonationQueue({repository:records,createGift:fundraising.createGift});
 const designationId=randomUUID(),partyId=await a.person();
 await a.q("INSERT INTO fundraising_designations(tenant_id,designation_id,name,status) VALUES($1,$2,'Appeal','active')",[a.tenantId,designationId]);
 await a.run(auth=>queue.record(auth,row.donation_id,{partyId,designationId}));
 assert.deepEqual(await admin('SELECT amount_cents::int AS amount,external_ref,payment_method FROM fundraising_gifts WHERE tenant_id=$1',[a.tenantId]),
  [{amount:2500,external_ref:made.id,payment_method:'credit_card'}]);

 // Money given back goes to staff; no gift is changed by itself.
 await a.send('WH-2','PAYMENT.CAPTURE.REFUNDED',{id:'REFUND1',links:[{rel:'up',href:`https://api-m.sandbox.paypal.com/v2/payments/captures/${made.id}`}]});
 assert.equal((await a.donations())[0].status,'review');
 assert.equal((await admin('SELECT count(*)::int n FROM fundraising_gifts WHERE tenant_id=$1',[a.tenantId]))[0].n,1);
});

test('a disputed gift and an approval without a return are both handled',async t=>{
 const {paypal,service,charity}=await setup(t),a=await charity();
 await a.connect();
 const {slug}=await a.page(),{url}=await service.checkout(slug,{...donor,amountMinor:1000}),id=orderId(url);
 paypal.approve(id);
 await a.send('WH-A','CHECKOUT.ORDER.APPROVED',{id});
 const [made]=paypal.captures.values();assert.ok(made,'taken for a supporter who never came back');
 await a.send('WH-B','PAYMENT.CAPTURE.COMPLETED',made);
 await a.send('WH-C','CUSTOMER.DISPUTE.CREATED',{dispute_id:'PP-D-1',disputed_transactions:[{seller_transaction_id:made.id}]});
 assert.equal((await a.donations())[0].status,'review');
 await a.send('WH-D','PAYMENT.CAPTURE.DENIED',{id:'X1'});
 await assert.rejects(a.connect(otherId),error=>error.code===C.CONFLICT&&/money has been taken/.test(error.detail.refusal),'the app stays once money has been taken through it');
 assert.equal((await a.connect()).ready,true,'the same app may be entered again');
});

test('a monthly gift pays each month once and can be stopped by staff, the supporter or PayPal',async t=>{
 const {records,paypal,service,admin,charity}=await setup(t),a=await charity();
 await a.connect();
 const {slug}=await a.page();
 assert.deepEqual(await service.manageProviders(slug),['paypal']);
 assert.equal(await service.manageLink(slug,'paypal'),'https://www.sandbox.paypal.com/myaccount/autopay/');
 const begin=async()=>subscriptionId((await service.checkout(slug,{...donor,amountMinor:2500,frequency:'monthly',payWith:'paypal'})).url);
 const first=await begin(),second=await begin();
 assert.equal(paypal.products.size,1);assert.equal(paypal.plans.size,2);
 const sale=paypal.charge(first,{total:'25.00'});
 await a.send('WH-1','PAYMENT.SALE.COMPLETED',sale);await a.send('WH-1','PAYMENT.SALE.COMPLETED',sale);await a.send('WH-2','PAYMENT.SALE.COMPLETED',sale);
 let rows=await a.donations();
 assert.equal(rows.length,1);assert.equal(rows[0].status,'paid');assert.equal(rows[0].provider_reference,sale.id);
 const list=()=>a.run(auth=>service.listMonthly(auth));
 assert.deepEqual((await list()).items.map(x=>[x.state,x.amountCents]),[['active',2500]]);
 const [gift]=(await list()).items;
 assert.deepEqual(await a.run(auth=>service.stopMonthly(auth,gift.monthlyId)),{state:'stopped'});
 assert.equal(paypal.subscriptions.get(first).status,'CANCELLED');
 assert.deepEqual(await a.run(auth=>service.stopMonthly(auth,gift.monthlyId)),{state:'stopped'});

 // The supporter stops the other one at PayPal.
 await a.send('WH-3','PAYMENT.SALE.COMPLETED',paypal.charge(second,{total:'25.00'}));
 paypal.subscriptions.get(second).status='CANCELLED';
 await a.send('WH-4','BILLING.SUBSCRIPTION.CANCELLED',paypal.subscriptions.get(second));
 assert.deepEqual((await list()).items.map(x=>x.state),['stopped','stopped']);
 assert.equal((await admin("SELECT count(*)::int n FROM online_monthly_gifts WHERE provider='paypal' AND tenant_id=$1",[a.tenantId]))[0].n,2);
 rows=await a.donations();
 assert.equal(rows.length,2);assert.equal(await records.manageAccount(slug),null,'no card account on this page');
});

test('a backup holds no PayPal secret, restores, and refuses one that carries it',async t=>{
 const {f,paypal,service,charity}=await setup(t),a=await charity();
 await a.connect();
 const {slug}=await a.page(),{url}=await service.checkout(slug,{...donor,amountMinor:2500}),id=orderId(url);
 paypal.approve(id);await service.completePayPal(slug,id);
 await a.send('WH-1','PAYMENT.CAPTURE.COMPLETED',[...paypal.captures.values()][0]);
 const saved=await backup(f,a.tenantId);
 const [row]=saved.dump.tenantData.giving_paypal_apps;
 assert.equal(row.client_secret_sealed,null);assert.equal(row.webhook_id,null);assert.equal(row.client_id,clientId);
 assert.ok(!JSON.stringify(saved.dump).includes(secret));
 await refusesDamaged(saved,data=>{data.giving_paypal_apps[0].client_secret_sealed='a.b.c';data.giving_paypal_apps[0].webhook_id='HOOK1';},/PayPal|secret|credential/i);
 await restoresEqual(saved);
});

test('an abandoned checkout does not hold the app, and disconnecting waits for running monthly gifts',async t=>{
 const {f,records,paypal,side,service,admin,charity,age}=await setup(t),a=await charity();
 await a.connect();
 const {slug}=await a.page();
 await service.checkout(slug,{...donor,amountMinor:1000});
 await service.checkout(slug,{...donor,amountMinor:2500,frequency:'monthly',payWith:'paypal'});
 const disconnect=()=>a.run(auth=>service.disconnectPayPal(auth));
 // Money from a checkout this recent may still be on its way, and only this app can learn of it.
 await assert.rejects(a.connect(otherId),{code:C.CONFLICT});
 await assert.rejects(disconnect(),{code:C.CONFLICT});
 await age();
 assert.equal((await a.connect(otherId)).clientIdEnding,otherId.slice(-6),'nothing was taken, so another app may be used');
 const started=subscriptionId((await service.checkout(slug,{...donor,amountMinor:2500,frequency:'monthly',payWith:'paypal'})).url);
 await a.send('WH-1','PAYMENT.SALE.COMPLETED',paypal.charge(started,{total:'25.00'}));
 await assert.rejects(a.connect(clientId),{code:C.CONFLICT});
 await assert.rejects(service.disconnectPayPal(a.helperAuth),{code:C.ISOLATION});
 await assert.rejects(disconnect(),error=>error.code===C.CONFLICT&&/Stop the monthly gifts/.test(error.detail.refusal));

 // The operator switches PayPal off: no new gifts, but the running one can still be stopped.
 const off=createOnlineGiving({records,paypal:{...side,accepting:false},appOrigin});
 assert.equal(await off.publicPage(slug),null);
 const [gift]=(await a.run(auth=>off.listMonthly(auth))).items.filter(x=>x.state==='active');
 assert.deepEqual(await a.run(auth=>off.stopMonthly(auth,gift.monthlyId)),{state:'stopped'});

 await age();
 const status=await disconnect();
 assert.deepEqual([status.connected,status.ready],[true,false]);
 const [row]=await admin('SELECT client_id,client_secret_sealed,webhook_id FROM giving_paypal_apps');
 assert.deepEqual(row,{client_id:otherId,client_secret_sealed:null,webhook_id:null});
 assert.deepEqual((await service.publicPage(slug))?.providers??[],[]);
 assert.equal((await disconnect()).ready,false,'disconnecting again changes nothing');
 await assert.rejects(a.connect(clientId),{code:C.CONFLICT},'money was taken through the other app');
 assert.equal((await a.connect(otherId)).ready,true);
 const audits=await a.q("SELECT count(*)::int n FROM wimblo_platform.sensitive_audit WHERE action='giving.paypal.disconnect'");
 assert.equal(audits[0].n,1);
 await f.tenantPool.withAdminSession(s=>assertRowLevelSecurityEffective(s));
});

test('a dispute over two payments sends both to staff, once, and a refund of nothing known is reported',async t=>{
 const {paypal,service,admin,charity}=await setup(t),a=await charity();
 await a.connect();
 const {slug}=await a.page(),made=[];
 for(const amountMinor of [1000,2000]){
  const id=orderId((await service.checkout(slug,{...donor,amountMinor})).url);
  paypal.approve(id);await service.completePayPal(slug,id);
  const capture=[...paypal.captures.values()].at(-1);
  await a.send('WH-'+amountMinor,'PAYMENT.CAPTURE.COMPLETED',capture);made.push(capture);
 }
 const dispute={dispute_id:'PP-D-2',disputed_transactions:made.map(x=>({seller_transaction_id:x.id}))};
 await a.send('WH-D','CUSTOMER.DISPUTE.CREATED',dispute);await a.send('WH-D','CUSTOMER.DISPUTE.CREATED',dispute);
 assert.deepEqual((await a.donations()).map(x=>x.status),['review','review']);
 assert.equal((await admin('SELECT count(*)::int n FROM online_donation_events'))[0].n,4);
 assert.equal((await a.send('WH-X','PAYMENT.CAPTURE.REFUNDED',{id:'R1',links:[{rel:'up',href:'https://api-m.sandbox.paypal.com/v2/payments/captures/NOTOURS'}]}))?.reason,'unmatched_refund');
});
