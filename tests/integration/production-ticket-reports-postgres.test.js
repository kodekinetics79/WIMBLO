// What the reports say about priced event tickets, their credits and the money recorded by hand for them (migration 89).
import test from 'node:test';
import assert from 'node:assert/strict';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createCrmReportingService} from '../../server/production/crmReportingService.js';
import {createCrmCrossReports} from '../../server/production/crmCrossReports.js';
import {mergeFixture,baseValue,reason} from './partyMergeFixture.js';
import {offlineWorkspace} from './paymentOfflineFixture.js';
import {ticketTools,today} from './eventTicketFixture.js';

const MAX=Number.MAX_SAFE_INTEGER,LIMIT_MS=5000;
const range={from:today,to:today};
const COLUMNS={
 offline_payments:['recordType','status','paidFor','partyId','eventName','termVersion','netText','netMinor','currency'],
 event_registrations:['eventName','ticketName','status','partyId','priceText','priceMinor','creditText','creditMinor','dueText','dueMinor','currency','currencyScale']
};
const caller=(w,actorRole='owner')=>({tenantId:w.tenantId,actorIdentityId:w.identityId,actorRole,auditSession:w.context(w.identityId,actorRole)});
const services=f=>({datasets:createCrmReportingService(f.deps),crossed:createCrmCrossReports(f.deps)});
const report=(reports,w,dataset,extra={})=>reports.datasets.executeReport({...caller(w),definition:{dataset,columns:COLUMNS[dataset],...extra}}).then(r=>r.rows);
const crossed=(reports,w,key='tickets_paid',role)=>reports.crossed.run({...caller(w,role),key,body:range});
const ticketRow=row=>[row.personName,row.eventName,row.registrationStatus,row.priceText,row.creditText,row.dueText,row.heldText,row.currency,row.currencyScale];
const sorted=rows=>rows.map(row=>JSON.stringify(row)).sort().map(row=>JSON.parse(row));

test('ticket reports in PostgreSQL',{timeout:600_000},async t=>{
 const f=await mergeFixture(t),reports=services(f);
 // One workspace with both kinds of hand-recorded payment.
 const base=await offlineWorkspace(f);
 await base.run(()=>f.moduleService.enable({tenantId:base.tenantId,code:'events',expectedVersion:0,reason,actorIdentityId:base.identityId}));
 const w={...base,...ticketTools(f,base)};
 // A superuser connection, for what the application cannot write: event names and bulk rows.
 const url=new URL(baseValue);
 url.pathname='/'+(await f.owner.withAdminSession(db=>db.query('SELECT current_database() AS name'))).rows[0].name;
 const admin=createPostgresPool({connectionString:url.toString(),max:1,statementTimeoutMs:300_000});
 f.closing.push(()=>admin.end());
 const unguarded=work=>admin.withAdminSession(async db=>{
  await db.query("SET session_replication_role='replica'");
  try{return await work(db);}finally{await db.query("SET session_replication_role='origin'");}
 });
 const yen=priceMinor=>({priceMinor,currency:'JPY',currencyScale:0});
 const title=(ev,name)=>unguarded(db=>db.query('UPDATE event_sessions SET name=$2 WHERE event_id=$1',[ev.eventId,name]));
 const gala=await w.event([w.usd(5000),w.free,{...w.usd(5000),capacity:1}]),tokyo=await w.event([yen(3000)]),grand=await w.event([w.usd(MAX)]);
 await title(tokyo,'Tokyo night');await title(grand,'Grand ball');
 const ada=await w.person('Ada Lovelace'),bea=await w.person('Bea Ng');

 const twice=await w.register(gala,{partyId:ada});
 await w.checkIn(twice);
 await w.credit(twice,500);
 await w.payment(twice,2000);await w.payment(twice,1000);
 const japan=await w.register(tokyo,{partyId:ada});
 await w.payment(japan,1000,{currency:'JPY',currency_scale:0});
 const left=await w.register(gala,{partyId:bea});
 await w.payment(left,5000);await w.cancel(left);
 const huge=await w.register(grand,{partyId:bea});
 // Nothing owed and nothing held: each of these is left out.
 const gone=await w.register(gala);await w.cancel(gone);
 await w.register(gala,{ticket:gala.tickets[1]});
 // The only seat of its ticket, so the next booking waits.
 const forgiven=await w.register(gala,{ticket:gala.tickets[2]});await w.credit(forgiven,5000);
 await w.register(gala,{ticket:gala.tickets[2],status:'waitlisted'});
 const mistake=await w.register(gala);const typed=await w.payment(mistake,100);
 await w.revise(typed,{action:'void',status:'void'});await w.cancel(mistake);
 const owing=await w.owing(bea,4000);
 await w.record(owing,{amountMinor:4000});

 await t.test('hand-recorded ticket payments appear in offline_payments with their event',async()=>{
  const rows=await report(reports,w,'offline_payments');
  const seen=sorted(rows.map(row=>[row.paidFor,row.eventName,row.partyId,row.termVersion,row.netText,row.status,row.recordType]));
  const ticket=(event,party,net,status='Received')=>['Event ticket',event,party,null,net,status,'Recorded by hand'];
  assert.deepEqual(seen,sorted([
   ticket('Gala',ada,'USD 20.00'),ticket('Gala',ada,'USD 10.00'),ticket('Tokyo night',ada,'JPY 1000'),ticket('Gala',bea,'USD 50.00'),
   ticket('Gala',mistake.partyId,'USD 0.00','Void'),
   ['Membership dues',null,bea,owing.termVersion,'USD 40.00','Received','Recorded by hand']]));
  const filtered=await report(reports,w,'offline_payments',{filters:[{field:'paidFor',operator:'eq',value:'Event ticket'},{field:'partyId',operator:'eq',value:bea}]});
  assert.deepEqual(filtered.map(row=>[row.eventName,row.netMinor]),[['Gala',5000]]);
 });

 await t.test('event registrations show price, credits and amount owed in exact text',async()=>{
  const rows=await report(reports,w,'event_registrations');
  const of=reg=>{const [row]=rows.filter(r=>r.partyId===reg.partyId&&r.priceMinor===reg.ticket.priceMinor&&r.status===(reg===left?'cancelled':r.status));
   return [row.priceText,row.priceMinor,row.creditText,row.creditMinor,row.dueText,row.dueMinor,row.currency,row.currencyScale];};
  assert.deepEqual(of(twice),['USD 50.00',5000,'USD 5.00',500,'USD 45.00',4500,'USD',2]);
  assert.deepEqual(of(japan),['JPY 3000',3000,'JPY 0',0,'JPY 3000',3000,'JPY',0]);
  assert.deepEqual(of(left),['USD 50.00',5000,'USD 0.00',0,'USD 0.00',0,'USD',2]);
  assert.deepEqual(of(huge),['USD 90071992547409.91',MAX,'USD 0.00',0,'USD 90071992547409.91',MAX,'USD',2]);
  assert.deepEqual(of(forgiven),['USD 50.00',5000,'USD 50.00',5000,'USD 0.00',0,'USD',2]);
  assert.deepEqual(rows.filter(row=>row.currency===null).map(row=>[row.priceText,row.priceMinor,row.creditText,row.creditMinor,row.dueText,row.dueMinor,row.currencyScale]),
   [[null,0,null,0,null,0,null]]);
  assert.equal(rows.length,9,'one row a registration');
  // A reversed credit is owed again.
  await w.credit(twice,500,{version:2,reverses:1});
  const [after]=await report(reports,w,'event_registrations',{filters:[{field:'partyId',operator:'eq',value:ada},{field:'currency',operator:'eq',value:'USD'}]});
  assert.deepEqual([after.creditMinor,after.dueMinor],[0,5000]);
  await w.credit(twice,500,{version:3});
 });

 await t.test('tickets_paid puts owed and held side by side, one row per registration with two payments',async()=>{
  const {rows}=await crossed(reports,w);
  assert.deepEqual(sorted(rows.map(ticketRow)),sorted([
   ['Ada Lovelace','Gala','checked_in','USD 50.00','USD 5.00','USD 45.00','USD 30.00','USD',2],
   ['Ada Lovelace','Tokyo night','confirmed','JPY 3000','JPY 0','JPY 3000','JPY 1000','JPY',0],
   ['Bea Ng','Gala','cancelled','USD 50.00','USD 0.00','USD 0.00','USD 50.00','USD',2],
   ['Bea Ng','Grand ball','confirmed','USD 90071992547409.91','USD 0.00','USD 90071992547409.91','USD 0.00','USD',2]]));
  const first=rows.find(row=>row.heldMinor===3000);
  assert.deepEqual([first.priceMinor,first.creditMinor,first.dueMinor,first.personId,first.ticketName,first.recordType],[5000,500,4500,ada,'Ticket 0','Recorded by hand']);
  const file=await reports.crossed.exportCsv({...caller(w),key:'tickets_paid',body:range});
  assert.equal(file.csv.split('\r\n')[0],'personName,personId,eventName,ticketName,registrationStatus,priceText,priceMinor,creditText,creditMinor,dueText,dueMinor,heldText,heldMinor,currency,currencyScale,recordType');
  assert.equal(file.rowCount,4);
 });

 await t.test('tickets_paid never adds two currencies',async()=>{
  const {rows}=await crossed(reports,w);
  assert.deepEqual(rows.filter(row=>row.personId===ada).map(row=>[row.currency,row.dueMinor,row.heldMinor]).sort(),[['JPY',3000,1000],['USD',4500,3000]]);
  for(const row of rows)for(const text of [row.priceText,row.creditText,row.dueText,row.heldText])assert.ok(text.startsWith(row.currency+' '),text);
 });

 await t.test('tickets_paid is refused to staff and when Payments is off',async()=>{
  const refused={code:'PERSISTENCE_TENANT_ISOLATION'},listed=async role=>(await reports.crossed.list(caller(w,role))).reports.map(r=>r.key);
  for(const role of ['staff','viewer']){
   assert.ok(!(await listed(role)).includes('tickets_paid'),role);
   await assert.rejects(()=>crossed(reports,w,'tickets_paid',role),refused,role);
  }
  assert.ok((await listed('admin')).includes('tickets_paid'));
  try{
   await w.moduleState('payments','disabled');
   assert.ok(!(await listed('owner')).includes('tickets_paid'));
   await assert.rejects(()=>crossed(reports,w),refused);
   await assert.rejects(()=>reports.crossed.exportCsv({...caller(w),key:'tickets_paid',body:range}),refused);
   // Paused, not off: still readable, and said so.
   await w.moduleState('payments','suspended');
   assert.equal((await crossed(reports,w)).sourceStates.payments,'suspended');
  }finally{await w.moduleState('payments','enabled');}
 });

 await t.test('dues_settled ignores ticket payments',async()=>{
  const {rows}=await crossed(reports,w,'dues_settled');
  assert.deepEqual(rows.map(row=>[row.personName,row.enrollmentId,row.netSettledText,row.netSettledMinor,row.recordType]),
   [['Bea Ng',owing.id,'USD 40.00',4000,'Recorded by hand']]);
 });

 await t.test("a merged person's tickets appear under the surviving record",async()=>{
  const spare=await w.person('A. Lovelace duplicate'),other=await w.event([w.usd(700)]);
  const booked=await w.register(other,{partyId:spare});
  await w.payment(booked,200);
  await w.merge(spare,ada);
  const {rows}=await crossed(reports,w);
  const mine=rows.find(row=>row.priceMinor===700);
  assert.deepEqual([mine.personName,mine.personId,mine.dueMinor,mine.heldMinor],['Ada Lovelace',ada,700,200]);
  assert.equal(rows.filter(row=>row.personId===spare).length,0);
  // The datasets keep the recorded record, and filtering by the survivor finds it.
  for(const dataset of ['event_registrations','offline_payments']){
   const found=await report(reports,w,dataset,{filters:[{field:'partyId',operator:'eq',value:ada}]});
   assert.ok(found.length>=3,dataset);
  }
 });

 await t.test('10,000 registrations on statistics older than the rows stay under 5 seconds',async()=>{
  const bigBase=await f.world({modules:['core','events','membership','payments']}),big={...bigBase,...ticketTools(f,bigBase)};
  const tables=['parties','crm_party_merges','event_sessions','event_ticket_types','event_registrations','event_registration_credits','payment_offline_events'];
  // Statistics are taken before the rows arrive and nothing refreshes them.
  await f.owner.withAdminSession(async db=>{
   for(const table of tables){await db.query(`ALTER TABLE ${table} SET (autovacuum_enabled=false)`);await db.query(`ANALYZE ${table}`);}
  });
  const eventId='11111111-1111-4111-8111-111111111111',ticket='22222222-2222-4222-8222-222222222222';
  const id=kind=>`md5('${kind}'||n)::uuid`;
  await unguarded(async db=>{
    const insert=(table,columns,select,where='true')=>db.query(`INSERT INTO ${table}(tenant_id,${columns}) SELECT $1,${select} FROM generate_series(1,10000) n WHERE ${where}`,[big.tenantId]);
    await db.query("INSERT INTO event_sessions(tenant_id,event_id,name,location,starts_at,ends_at,capacity,created_by_identity_id) VALUES($1,$2,'Big','Hall','2027-01-01','2027-01-02',10000,$3)",[big.tenantId,eventId,big.identityId]);
    await db.query("INSERT INTO event_ticket_types(tenant_id,event_id,ticket_type_id,name,capacity,price_minor,currency,currency_scale) VALUES($1,$2,$3,'General',10000,5000,'USD',2)",[big.tenantId,eventId,ticket]);
    await insert('parties','party_id,party_type,display_name,status',`${id('p')},'person','Guest '||n,'active'`);
    await insert('event_registrations','event_id,registration_id,ticket_type_id,party_id,status,queue_number',`'${eventId}',${id('r')},'${ticket}',${id('p')},'confirmed',n`);
    await insert('event_registration_credits','event_id,registration_id,version,action,amount_minor,reason,actor_identity_id,request_id',
     `'${eventId}',${id('r')},1,'credit',100,'Seeded',${id('actor')},${id('c')}`,'n%2=0');
    for(const [version,action,why] of [[1,'record','NULL'],[2,'correct',"'Seeded correction'"]])
     await insert('payment_offline_events','payment_id,version,action,status,kind,event_id,registration_id,amount_minor,currency,currency_scale,method,received_on,reason,actor_identity_id,request_id',
      `${id('h')},${version},'${action}','received','registration','${eventId}',${id('r')},1000,'USD',2,'cash',current_date,${why},${id('actor')},${id('h'+version)}`);
  });
  const timed=async(label,work)=>{const start=performance.now(),result=await work(),ms=Math.round(performance.now()-start);
   t.diagnostic(`${label}: ${ms} ms`);assert.ok(ms<LIMIT_MS,`${label} took ${ms} ms`);return result;};
  const screen=await timed('tickets_paid run',()=>crossed(reports,big));
  assert.equal(screen.rows.length,1000);assert.equal(screen.truncated,true);
  const file=await timed('tickets_paid export',()=>reports.crossed.exportCsv({...caller(big),key:'tickets_paid',body:range}));
  assert.equal(file.rowCount,10000);
  for(const [dataset,field] of [['event_registrations','dueMinor'],['offline_payments','netMinor']]){
   const rows=await timed(`${dataset} preview, sorted`,()=>report(reports,big,dataset,{sort:{field,direction:'desc'}}));
   assert.equal(rows.length,1000,dataset);
   const {total}=await timed(`${dataset} dashboard`,()=>reports.datasets.dashboard({...caller(big),dataset,...range}));
   assert.equal(total,10000,dataset);
  }
  await timed('dues_settled run, ticket rows only',()=>crossed(reports,big,'dues_settled'));
 });
});
