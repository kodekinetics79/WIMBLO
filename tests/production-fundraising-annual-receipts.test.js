import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createAnnualReceiptService,buildAnnualReceiptSnapshot} from '../server/production/fundraisingAnnualReceipts.js';
import {createFundraisingReceiptService,receiptSnapshotSha256} from '../server/production/fundraisingReceipts.js';
import {PERSISTENCE_CODES,canonicalJson,sha256} from '../server/persistence/index.js';

const NOW='2026-12-11T15:00:00.000Z';
const clock=()=>new Date(NOW);
const T=randomUUID(),ACTOR=randomUUID();
const PARTY=randomUUID(),OTHER_PARTY=randomUUID();
const gid=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const tagOf=sql=>/\/\*([\w:-]+)\*\//.exec(sql)?.[1];
const rows=list=>({rows:list,rowCount:list.length});

const profileRow=(over={})=>({profile_version:1,organization_name:'Hope Foundation',address:'1 Main St, Springfield',tax_identifier:'12-3456789',signature_label:'Treasurer',custom_footer:'Thank you.',approved_by_identity_id:ACTOR,approved_at:'2026-12-01T00:00:00.000Z',...over});
const policyRow=(over={})=>({policy_version:1,jurisdiction_code:'US-CA',receipt_wording:'Synthetic receipt wording for tests only.',statement_wording:'Synthetic statement wording for tests only.',
  statement_title:'Giving statement',include_receipted_gifts:true,effective_from:'2026-01-01',approval_reference:'SYNTHETIC-TEST',approved_by_identity_id:ACTOR,approved_at:'2026-01-01T00:00:00.000Z',...over});
const payroll=(n,over={})=>({gift_id:gid(n),party_id:PARTY,gift_date:`2026-0${1+n%9}-1${n%9}`,amount_cents:String(10000+n),currency:'USD',gift_type:'employee_giving',payment_method:'payroll',status:'posted',...over});
const partyRow=(over={})=>({party_id:PARTY,display_name:'Ada Lovelace',party_type:'person',status:'active',...over});

// A scripted in-memory database. It answers each tagged statement the way the SQL is written, so the service logic runs for real.
function fakeDb(overrides={}){
  const state={
    profiles:[profileRow()],policies:[policyRow()],parties:new Map([[PARTY,partyRow()]]),gifts:new Map([1,2,3].map(n=>[gid(n),payroll(n)])),
    annual:new Map(),annualGifts:[],individual:[],counter:null,events:[],hooks:{},...overrides
  };
  const calls=[];
  const saved=()=>structuredClone({annual:[...state.annual],annualGifts:state.annualGifts,counter:state.counter,events:state.events,individual:state.individual});
  const restore=s=>{state.annual=new Map(s.annual);state.annualGifts=s.annualGifts;state.counter=s.counter;state.events=s.events;state.individual=s.individual;};
  const eligible=v=>[...state.gifts.values()].filter(g=>g.party_id===v[1]&&g.status==='posted'&&g.gift_type==='employee_giving'&&g.payment_method==='payroll'&&g.gift_date>=v[2]&&g.gift_date<=v[3]&&(!v[4]||g.currency===v[4]));
  const out=r=>({...r});
  const respond=(sql,v)=>{
    switch(tagOf(sql)){
      case 'fr-annual:membership':return rows([{active:true}]);
      case 'gate:tenant':return rows([{}]);
      case 'policy:in-force':return rows(state.policies.slice(-1));
      case 'fr-annual:profile':{const p=[...state.profiles].sort((a,b)=>b.profile_version-a.profile_version)[0];return rows(p?[p]:[]);}
      case 'fr-annual:party-lock':case 'fr-annual:party-get':{const p=state.parties.get(v[1]);return rows(p?[p]:[]);}
      case 'fr-annual:eligible-summary':{
        const by=new Map();for(const g of eligible(v))by.set(g.currency,[...(by.get(g.currency)??[]),g]);
        return rows([...by].sort(([a],[b])=>a<b?-1:1).map(([currency,list])=>({currency,gift_count:list.length,total_cents:String(list.reduce((s,g)=>s+Number(g.amount_cents),0))})));
      }
      case 'fr-annual:eligible-gifts':return rows(eligible(v).sort((a,b)=>a.gift_id<b.gift_id?-1:1).slice(0,10001).map(g=>({gift_id:g.gift_id,gift_date:g.gift_date,amount_cents:g.amount_cents,currency:g.currency})));
      case 'fr-annual:conflicts-annual':{
        const ids=new Set(eligible(v).map(g=>g.gift_id)),by=new Map();
        for(const row of state.annualGifts){const r=state.annual.get(row.annual_receipt_id);if(ids.has(row.gift_id)&&['prepared','issued'].includes(r.status))by.set(r.annual_receipt_id,{annual_receipt_id:r.annual_receipt_id,status:r.status,gift_count:(by.get(r.annual_receipt_id)?.gift_count??0)+1});}
        return rows([...by.values()]);
      }
      case 'fr-annual:conflicts-individual':{
        const ids=new Set(eligible(v).map(g=>g.gift_id)),wanted=sql.match(/i\.status[^)]*?('[^)]*')/)[1],hit=state.individual.filter(r=>ids.has(r.gift_id)&&wanted.includes(`'${r.status}'`));
        const by=new Map();for(const r of hit)by.set(r.status,(by.get(r.status)??0)+1);
        return rows([...by].map(([status,gift_count])=>({status,gift_count})));
      }
      case 'fr-annual:issued-year':{const r=[...state.annual.values()].find(x=>x.party_id===v[1]&&x.calendar_year===v[2]&&x.currency===v[3]&&x.status==='issued');return rows(r?[{annual_receipt_id:r.annual_receipt_id,receipt_number:r.receipt_number}]:[]);}
      case 'fr-annual:insert':{
        const row={annual_receipt_id:v[1],party_id:v[2],calendar_year:v[3],currency:v[4],status:'prepared',receipt_number:null,profile_version:v[5],snapshot:JSON.parse(v[6]),snapshot_sha256:v[7],monetary_cents:String(v[8]),gift_count:v[9],issue_date:null,issue_channel:null,prior_receipt_id:v[10],reissue_reason:v[11],void_reason:null,version:1,created_at:new Date(v[13]),created_at_text:v[13]};
        state.annual.set(row.annual_receipt_id,row);return rows([out(row)]);
      }
      case 'fr-annual:gifts-insert':
        v[2].forEach((giftId,i)=>state.annualGifts.push({annual_receipt_id:v[1],gift_id:giftId,amount_cents:String(v[3][i]),currency:v[4]}));
        return {rows:[],rowCount:v[2].length};
      case 'fr-annual:lock':case 'fr-annual:get':case 'fr-annual:lock-prior':{const r=state.annual.get(v[1]);return rows(r?[out(r)]:[]);}
      case 'fr-annual:gifts-lock':return rows(state.annualGifts.filter(x=>x.annual_receipt_id===v[1]).sort((a,b)=>a.gift_id<b.gift_id?-1:1).map(x=>({gift_id:x.gift_id,amount_cents:x.amount_cents})));
      case 'fr-annual:gifts-list':return rows(state.annualGifts.filter(x=>x.annual_receipt_id===v[1]).sort((a,b)=>a.gift_id<b.gift_id?-1:1).map(x=>({gift_id:x.gift_id,gift_date:state.gifts.get(x.gift_id).gift_date,amount_cents:x.amount_cents,currency:x.currency})));
      case 'fr-annual:overlap-annual':{
        const mine=new Set(state.annualGifts.filter(x=>x.annual_receipt_id===v[1]).map(x=>x.gift_id));
        const hit=state.annualGifts.find(x=>x.annual_receipt_id!==v[1]&&mine.has(x.gift_id)&&state.annual.get(x.annual_receipt_id).status==='issued');
        return rows(hit?[{annual_receipt_id:hit.annual_receipt_id}]:[]);
      }
      case 'fr-annual:overlap-individual':{
        const mine=new Set(state.annualGifts.filter(x=>x.annual_receipt_id===v[1]).map(x=>x.gift_id));
        const hit=state.individual.find(r=>mine.has(r.gift_id)&&r.status==='issued');return rows(hit?[{receipt_id:hit.receipt_id}]:[]);
      }
      case 'fr-annual:replacement-issued':{const r=[...state.annual.values()].find(x=>x.prior_receipt_id===v[1]&&x.status==='issued');return rows(r?[{annual_receipt_id:r.annual_receipt_id}]:[]);}
      case 'fr-annual:counter-ensure':if(!state.counter)state.counter={prefix:'R-',next_number:1};return {rows:[],rowCount:0};
      case 'fr-annual:counter-next':{const was=state.counter.next_number;state.counter.next_number+=1;return rows([{prefix:state.counter.prefix,assigned_number:String(was)}]);}
      case 'fr-annual:issue':{
        state.hooks.beforeIssueUpdate?.();
        const r=state.annual.get(v[1]);if(!r||r.version!==v[2]||r.status!=='prepared')return rows([]);
        if([...state.annual.values()].some(x=>x.party_id===r.party_id&&x.calendar_year===r.calendar_year&&x.currency===r.currency&&x.status==='issued'))throw Object.assign(new Error('duplicate key value violates unique constraint'),{code:'23505'});
        Object.assign(r,{status:'issued',receipt_number:v[3],issue_date:v[4],issue_channel:'print',version:r.version+1});return rows([out(r)]);
      }
      case 'fr-annual:void':{
        const r=state.annual.get(v[1]);if(!r||r.version!==v[2]||!['prepared','issued'].includes(r.status))return rows([]);
        Object.assign(r,{status:'voided',void_reason:v[3],version:r.version+1});return rows([out(r)]);
      }
      case 'fr-annual:list':{
        const [,status,party,year,afterAt,afterId,limit]=v;
        const list=[...state.annual.values()].filter(r=>(!status||r.status===status)&&(!party||r.party_id===party)&&(!year||r.calendar_year===year))
          .sort((a,b)=>a.created_at_text<b.created_at_text?1:a.created_at_text>b.created_at_text?-1:a.annual_receipt_id<b.annual_receipt_id?1:-1)
          .filter(r=>!afterAt||r.created_at_text<afterAt||(r.created_at_text===afterAt&&r.annual_receipt_id<afterId)).slice(0,limit);
        return rows(list.map(r=>{const {snapshot,...rest}=r;return {...rest,party_name:snapshot.recipient.displayName};}));
      }
      case 'fr-annual:events':return rows(state.events.filter(e=>e.target_id===v[1]).map(e=>({event_id:e.event_id,target_type:e.target_type,target_id:e.target_id,action:e.action,actor_identity_id:e.actor_identity_id,details:e.details,at:e.at})));
      case 'fr-annual:event':state.events.push({event_id:v[1],target_type:v[2],target_id:v[3],action:v[4],actor_identity_id:v[5],details:JSON.parse(v[6]),at:v[7]});return {rows:[],rowCount:1};
      default:throw new Error(`Unexpected statement: ${sql}`);
    }
  };
  const session={async query(sql,values=[]){
    const text=String(sql).trim();
    calls.push({sql:text,values,tag:tagOf(text)});
    if(['BEGIN','COMMIT','ROLLBACK'].includes(text))return {rows:[],rowCount:0};
    return respond(text,values);
  }};
  const pool={
    async withTenantSession(tenant,fn){assert.equal(tenant,T);return fn(session);},
    async withTransaction(tenant,fn){
      assert.equal(tenant,T);const before=saved();await session.query('BEGIN');
      try{const result=await fn(session);await session.query('COMMIT');return result;}
      catch(error){restore(before);await session.query('ROLLBACK');throw error;}
    }
  };
  return {state,calls,pool,tags:()=>calls.filter(c=>c.tag).map(c=>c.tag.replace('fr-annual:','')),mark:()=>calls.length,since:from=>calls.slice(from)};
}

function modules(config={}){
  const calls=[];
  const rules={fundraising:{read:true,write:true},core:{read:true,write:true},...config};
  return {calls,authorize:async({tenantId,code,action})=>{calls.push({tenantId,code,action});return {allowed:rules[code]?.[action]===true,state:'enabled',code,action};}};
}
function setup({db=fakeDb(),moduleConfig,clk=clock}={}){
  const moduleService=modules(moduleConfig);
  return {db,moduleService,service:createAnnualReceiptService({tenantPool:db.pool,moduleService,clock:clk})};
}
const base=(role='staff')=>({tenantId:T,actorRole:role,actorIdentityId:ACTOR});
const prepare=(service,over={})=>service.prepareAnnualReceipt({...base(),partyId:PARTY,calendarYear:2026,profileVersion:1,...over});
const issueInput=(receipt,over={})=>({...base(),annualReceiptId:receipt.annualReceiptId,expectedVersion:receipt.version,preparationDigest:receipt.snapshotSha256,issueDate:'2026-12-10',channel:'print',printed:true,handSigned:true,...over});
const code=expected=>error=>{assert.equal(error.code,expected,`expected ${expected} but got ${error.code}: ${error.message}`);return true;};
const {INVALID,CONFLICT,NOT_FOUND,ISOLATION}=PERSISTENCE_CODES;

test('preview is read-only and returns the eligible gifts per currency with no blockers',async()=>{
  const {db,service}=setup();
  const result=await service.previewAnnualReceipt({...base('viewer'),partyId:PARTY,calendarYear:2026});
  assert.deepEqual(result,{partyId:PARTY,calendarYear:2026,eligible:[{currency:'USD',giftCount:3,totalCents:30006}],blockers:[]});
  assert.deepEqual(db.tags(),['party-get','eligible-summary','issued-year','conflicts-annual','conflicts-individual','policy:in-force']);
  assert.equal(db.calls.some(c=>/\b(INSERT|UPDATE|DELETE)\b/i.test(c.sql)||/FOR (UPDATE|SHARE|NO KEY)/.test(c.sql)),false,'a preview never writes or locks');
  assert.equal(db.calls.some(c=>c.sql==='BEGIN'),false,'a preview is a read session, not a transaction');
  assert.equal(db.state.annual.size,0);assert.equal(db.state.events.length,0);
});

test('preview eligibility: only posted payroll employee gifts of that party, year and currency count',async()=>{
  const db=fakeDb({gifts:new Map([
    [gid(1),payroll(1)],[gid(2),payroll(2,{status:'voided'})],[gid(3),payroll(3,{status:'refunded'})],[gid(4),payroll(4,{payment_method:'check'})],[gid(5),payroll(5,{gift_type:'cash'})],
    [gid(6),payroll(6,{party_id:OTHER_PARTY})],[gid(7),payroll(7,{gift_date:'2025-12-31'})],[gid(8),payroll(8,{gift_date:'2027-01-01'})],[gid(9),payroll(9,{gift_date:'2026-01-01'})],[gid(10),payroll(10,{gift_date:'2026-12-31'})]
  ])});
  const {service}=setup({db});
  const result=await service.previewAnnualReceipt({...base(),partyId:PARTY,calendarYear:2026});
  assert.deepEqual(result.eligible,[{currency:'USD',giftCount:3,totalCents:10001+10009+10010}]);
  const sql=db.calls.find(c=>c.tag==='fr-annual:eligible-summary').sql;
  for(const needle of ["status='posted'","gift_type='employee_giving'","payment_method='payroll'",'g.party_id=ANY(','SELECT $2::uuid','gift_date>=$3::date','gift_date<=$4::date'])assert.ok(sql.includes(needle),needle);
  assert.deepEqual(db.calls.find(c=>c.tag==='fr-annual:eligible-summary').values,[T,PARTY,'2026-01-01','2026-12-31',null]);
  assert.deepEqual(db.calls.find(c=>c.tag==='fr-annual:eligible-summary').values.length,5);
});

test('preview with several currencies lists each and blocks until one is named; naming one narrows the answer',async()=>{
  const db=fakeDb({gifts:new Map([[gid(1),payroll(1)],[gid(2),payroll(2,{currency:'EUR'})],[gid(3),payroll(3,{currency:'EUR'})]])});
  const {service}=setup({db});
  const open=await service.previewAnnualReceipt({...base(),partyId:PARTY,calendarYear:2026});
  assert.deepEqual(open.eligible,[{currency:'EUR',giftCount:2,totalCents:20005},{currency:'USD',giftCount:1,totalCents:10001}]);
  assert.deepEqual(open.blockers.map(b=>b.code),['MULTIPLE_CURRENCIES']);
  assert.match(open.blockers[0].message,/EUR, USD/);
  const named=await service.previewAnnualReceipt({...base(),partyId:PARTY,calendarYear:2026,currency:'EUR'});
  assert.deepEqual(named.eligible,[{currency:'EUR',giftCount:2,totalCents:20005}]);assert.deepEqual(named.blockers,[]);
});

test('preview blockers: nothing eligible, too many, merged identity, an issued receipt, gifts in other receipts',async()=>{
  const none=await setup({db:fakeDb({gifts:new Map()})}).service.previewAnnualReceipt({...base(),partyId:PARTY,calendarYear:2026});
  assert.deepEqual([none.eligible,none.blockers.map(b=>b.code)],[[],['NO_ELIGIBLE_GIFTS']]);
  const many=await setup({db:fakeDb({gifts:new Map(Array.from({length:10001},(_,i)=>[gid(i+1),payroll(i+1,{gift_date:'2026-03-03'})]))})}).service.previewAnnualReceipt({...base(),partyId:PARTY,calendarYear:2026});
  assert.deepEqual(many.blockers.map(b=>b.code),['TOO_MANY_GIFTS']);assert.match(many.blockers[0].message,/10,000/);
  const merged=await setup({db:fakeDb({parties:new Map([[PARTY,partyRow({status:'merged'})]])})}).service.previewAnnualReceipt({...base(),partyId:PARTY,calendarYear:2026});
  assert.deepEqual(merged.blockers.map(b=>b.code),['PARTY_MERGED']);

  const busy=setup();
  const prepared=await prepare(busy.service);
  const dup=await busy.service.previewAnnualReceipt({...base(),partyId:PARTY,calendarYear:2026});
  assert.deepEqual(dup.blockers.map(b=>b.code),['GIFTS_IN_ANNUAL_RECEIPT']);
  const issued=await busy.service.issueAnnualReceipt(issueInput(prepared));
  assert.deepEqual((await busy.service.previewAnnualReceipt({...base(),partyId:PARTY,calendarYear:2026})).blockers.map(b=>b.code),['ALREADY_ISSUED','GIFTS_IN_ANNUAL_RECEIPT']);
  assert.equal(issued.status,'issued');

  const individual=setup({db:fakeDb()});
  individual.db.state.individual.push({receipt_id:randomUUID(),gift_id:gid(1),status:'prepared'});
  assert.deepEqual((await individual.service.previewAnnualReceipt({...base(),partyId:PARTY,calendarYear:2026})).blockers,[],'a prepared individual receipt cannot be voided, so it must not block');
  individual.db.state.individual[0].status='issued';
  assert.deepEqual((await individual.service.previewAnnualReceipt({...base(),partyId:PARTY,calendarYear:2026})).blockers.map(b=>b.code),['GIFTS_IN_INDIVIDUAL_RECEIPT']);
  await assert.rejects(()=>service_missing(),code(NOT_FOUND));
  function service_missing(){return setup({db:fakeDb({parties:new Map()})}).service.previewAnnualReceipt({...base(),partyId:PARTY,calendarYear:2026});}
});

test('year, currency and ids are validated before any SQL: 1900..9998, not after the current UTC year',async()=>{
  const {db,service}=setup();
  for(const year of [1899,9999,2027,0,-2026,2026.5,'2026',null,undefined,NaN])await assert.rejects(()=>service.previewAnnualReceipt({...base(),partyId:PARTY,calendarYear:year}),code(INVALID),String(year));
  for(const year of [1899,2027,'x'])await assert.rejects(()=>prepare(service,{calendarYear:year}),code(INVALID),String(year));
  for(const currency of ['usd','US','USDX',5,'U$D'])await assert.rejects(()=>prepare(service,{currency}),code(INVALID),String(currency));
  await assert.rejects(()=>prepare(service,{partyId:'nope'}),code(INVALID));
  await assert.rejects(()=>prepare(service,{profileVersion:0}),code(INVALID));
  await assert.rejects(()=>prepare(service,{profileVersion:1.5}),code(INVALID));
  await assert.rejects(()=>prepare(service,{tenantId:'nope'}),code(INVALID));
  await assert.rejects(()=>prepare(service,{actorIdentityId:'nope'}),code(INVALID));
  await assert.rejects(()=>service.getAnnualReceipt({...base(),annualReceiptId:'nope'}),code(INVALID));
  await assert.rejects(()=>service.listAnnualReceipts({...base(),status:'archived'}),code(INVALID));
  await assert.rejects(()=>service.listAnnualReceipts({...base(),limit:101}),code(INVALID));
  await assert.rejects(()=>service.listAnnualReceipts({...base(),calendarYear:1800}),code(INVALID));
  await assert.rejects(()=>service.listAnnualReceipts({...base(),cursor:'garbage'}),code(INVALID));
  assert.equal(db.calls.length,0);
  const current=await service.previewAnnualReceipt({...base(),partyId:PARTY,calendarYear:2026});
  assert.equal(current.calendarYear,2026);
  assert.equal((await service.previewAnnualReceipt({...base(),partyId:PARTY,calendarYear:1900})).eligible.length,0);
  const late=setup({clk:()=>new Date('2027-01-01T00:00:00.000Z')});
  assert.equal((await late.service.previewAnnualReceipt({...base(),partyId:PARTY,calendarYear:2027})).calendarYear,2027);
});

test('prepare builds one snapshot from the eligible gifts, stores the gift rows and one event in a single transaction',async()=>{
  const {db,service}=setup();
  const receipt=await prepare(service);
  assert.deepEqual(db.tags(),['membership','gate:tenant','profile','policy:in-force','party-lock','eligible-summary','issued-year','conflicts-annual','conflicts-individual','eligible-gifts','insert','gifts-insert','event']);
  assert.equal(db.calls[0].sql,'BEGIN');assert.equal(db.calls.at(-1).sql,'COMMIT');
  assert.match(db.calls.find(c=>c.tag==='fr-annual:party-lock').sql,/FOR NO KEY UPDATE/);
  assert.equal(receipt.status,'prepared');assert.equal(receipt.receiptNumber,null);assert.equal(receipt.issueDate,null);assert.equal(receipt.channel,null);
  assert.deepEqual([receipt.partyId,receipt.partyName,receipt.calendarYear,receipt.currency,receipt.giftCount,receipt.monetaryCents,receipt.profileVersion,receipt.version],[PARTY,'Ada Lovelace',2026,'USD',3,30006,1,1]);
  assert.deepEqual(Object.keys(receipt).sort(),['annualReceiptId','calendarYear','channel','createdAt','currency','giftCount','issueDate','monetaryCents','partyId','partyName','priorReceiptId','profileVersion','receiptNumber','snapshot','snapshotSha256','status','version','voidReason'].sort());
  assert.equal(receipt.snapshotSha256,sha256(canonicalJson(receipt.snapshot)));assert.equal(receipt.snapshotSha256,receiptSnapshotSha256(receipt.snapshot));
  assert.deepEqual(Object.keys(receipt.snapshot).sort(),['calendarYear','currency','giftCount','gifts','kind','policy','preparedAt','profile','recipient','totalCents']);
  assert.equal(receipt.snapshot.kind,'annual_employee');assert.deepEqual(receipt.snapshot.recipient,{partyId:PARTY,displayName:'Ada Lovelace'});
  assert.deepEqual(receipt.snapshot.gifts.map(g=>g.giftId),[gid(1),gid(2),gid(3)]);
  assert.deepEqual(receipt.snapshot.gifts[0],{giftId:gid(1),giftDate:'2026-02-11',amountCents:10001});
  assert.equal(receipt.snapshot.preparedAt,NOW);assert.equal(receipt.snapshot.profile.organizationName,'Hope Foundation');assert.equal(receipt.snapshot.totalCents,30006);
  const insert=db.calls.find(c=>c.tag==='fr-annual:insert');
  assert.deepEqual([insert.values[0],insert.values[2],insert.values[3],insert.values[4],insert.values[5],insert.values[7],insert.values[8],insert.values[9],insert.values[10],insert.values[11],insert.values[12]],[T,PARTY,2026,'USD',1,receipt.snapshotSha256,30006,3,null,null,ACTOR]);
  const gifts=db.calls.find(c=>c.tag==='fr-annual:gifts-insert');
  assert.deepEqual([gifts.values[0],gifts.values[1],gifts.values[2],gifts.values[3],gifts.values[4]],[T,receipt.annualReceiptId,[gid(1),gid(2),gid(3)],[10001,10002,10003],'USD']);
  assert.equal(db.state.annualGifts.length,3);
  assert.deepEqual({t:db.state.events[0].target_type,id:db.state.events[0].target_id,a:db.state.events[0].action,actor:db.state.events[0].actor_identity_id},{t:'receipt',id:receipt.annualReceiptId,a:'receipt.prepared',actor:ACTOR});
  assert.deepEqual(db.state.events[0].details,{receiptKind:'annual',partyId:PARTY,calendarYear:2026,currency:'USD',giftCount:3,totalCents:30006,profileVersion:1,snapshotSha256:receipt.snapshotSha256});
});

test('prepare refuses: no gifts, several currencies without a choice, over 10,000 gifts, stale profile, merged or missing party',async()=>{
  const refused=async(label,db,status,over={})=>{
    const {service}=setup({db});
    await assert.rejects(()=>prepare(service,over),code(status),label);
    assert.equal(db.state.annual.size,0,`${label}: nothing stored`);assert.equal(db.state.annualGifts.length,0);assert.equal(db.state.events.length,0);assert.equal(db.calls.at(-1).sql,'ROLLBACK',label);
  };
  await refused('no gifts',fakeDb({gifts:new Map()}),INVALID);
  await refused('only other party gifts',fakeDb({gifts:new Map([[gid(1),payroll(1,{party_id:OTHER_PARTY})]])}),INVALID);
  await refused('currency without gifts',fakeDb(),INVALID,{currency:'EUR'});
  await refused('no approved profile',fakeDb({profiles:[]}),CONFLICT);
  await refused('stale profile version',fakeDb({profiles:[profileRow({profile_version:1}),profileRow({profile_version:2})]}),CONFLICT);
  await refused('unknown profile version',fakeDb(),CONFLICT,{profileVersion:7});
  await refused('merged party',fakeDb({parties:new Map([[PARTY,partyRow({status:'merged'})]])}),CONFLICT);
  await refused('missing party',fakeDb({parties:new Map()}),NOT_FOUND);
  const multi=fakeDb({gifts:new Map([[gid(1),payroll(1)],[gid(2),payroll(2,{currency:'EUR'})]])});
  const {service}=setup({db:multi});
  await assert.rejects(()=>prepare(service),error=>{assert.equal(error.code,INVALID);assert.match(error.message,/EUR, USD/);return true;});
  assert.equal((await prepare(service,{currency:'EUR'})).currency,'EUR');
  assert.equal(multi.state.annualGifts.length,1,'only the chosen currency is receipted');
  await refused('over the cap',fakeDb({gifts:new Map(Array.from({length:10001},(_,i)=>[gid(i+1),payroll(i+1,{gift_date:'2026-03-03'})]))}),INVALID);
  const cap=fakeDb({gifts:new Map(Array.from({length:10000},(_,i)=>[gid(i+1),payroll(i+1,{gift_date:'2026-03-03'})]))});
  const full=await prepare(setup({db:cap}).service);
  assert.equal(full.giftCount,10000);assert.equal(cap.state.annualGifts.length,10000);
  await assert.rejects(()=>prepare(setup({db:fakeDb({gifts:new Map(Array.from({length:10001},(_,i)=>[gid(i+1),payroll(i+1,{gift_date:'2026-03-03'})]))})}).service),error=>{assert.match(error.message,/narrow/i);return true;});
});

test('a 10,000 gift snapshot stays under the 1 MB CHECK, with the largest profile text and name',()=>{
  const gifts=Array.from({length:10000},(_,i)=>({giftId:randomUUID(),giftDate:'2026-12-31',amountCents:99_990_000+i}));
  const snapshot=buildAnnualReceiptSnapshot({
    profile:{profileVersion:1,organizationName:'O'.repeat(250),address:'A'.repeat(2000),taxIdentifier:'T'.repeat(100),signatureLabel:'S'.repeat(250),customFooter:'F'.repeat(4000),approvedByIdentityId:randomUUID(),approvedAt:NOW},
    party:{partyId:PARTY,displayName:'N'.repeat(250)},calendarYear:2026,currency:'USD',gifts,preparedAt:NOW
  });
  const bytes=Buffer.byteLength(JSON.stringify(snapshot),'utf8'),canonical=Buffer.byteLength(canonicalJson(snapshot),'utf8');
  assert.equal(snapshot.giftCount,10000);
  assert.ok(bytes<1_000_000&&canonical<1_000_000,`10,000 gifts take ${bytes} bytes (canonical ${canonical})`);
  assert.ok((bytes-7000)/10000<=125,`about 120 bytes per gift, got ${(bytes-7000)/10000}`);
  assert.throws(()=>buildAnnualReceiptSnapshot({profile:snapshot.profile,party:snapshot.recipient,calendarYear:2026,currency:'USD',gifts:[...gifts,{giftId:randomUUID(),giftDate:'2026-12-31',amountCents:1}],preparedAt:NOW}),error=>error.code===INVALID,'10,001 gifts are refused');
});

test('the snapshot size limit is measured the way the database measures it (spaced jsonb text, multibyte text), so the service refuses before the CHECK does',()=>{
  const gifts=Array.from({length:10000},(_,i)=>({giftId:randomUUID(),giftDate:'2026-12-31',amountCents:99_990_000+i}));
  const wide=(char,n)=>char.repeat(n);
  const build=ch=>buildAnnualReceiptSnapshot({
    profile:{profileVersion:1,organizationName:wide(ch,250),address:wide(ch,2000),taxIdentifier:wide(ch,100),signatureLabel:wide(ch,250),customFooter:wide(ch,4000),approvedByIdentityId:randomUUID(),approvedAt:NOW},
    party:{partyId:PARTY,displayName:wide(ch,250)},calendarYear:2026,currency:'USD',gifts,preparedAt:NOW
  });
  assert.equal(build('A').giftCount,10000,'the largest ASCII snapshot still fits');
  // Compact JSON is under 1,000,000 bytes here, but jsonb text (a space after every colon and comma) plus 3-byte characters exceeds 1,048,576.
  assert.throws(()=>build('\u6f22'),error=>error.code===INVALID&&/storage limit/.test(error.message),'multibyte text that the database would refuse is refused by the service first');
});

test('snapshot is deterministic regardless of input order and its hash is pinned',()=>{
  const profile={profileVersion:1,organizationName:'Hope Foundation',address:'1 Main St',taxIdentifier:'12-3456789',signatureLabel:'Treasurer',customFooter:'',approvedByIdentityId:'00000000-0000-4000-8000-000000000001',approvedAt:'2026-12-01T00:00:00.000Z'};
  const party={partyId:'00000000-0000-4000-8000-000000000002',displayName:'Ada Lovelace'};
  const g1={giftId:gid(1),giftDate:'2026-02-11',amountCents:10001},g2={giftId:gid(2),giftDate:'2026-03-12',amountCents:10002};
  const one=buildAnnualReceiptSnapshot({profile,party,calendarYear:2026,currency:'USD',gifts:[g2,g1],preparedAt:NOW});
  const two=buildAnnualReceiptSnapshot({preparedAt:NOW,gifts:[g1,g2],currency:'USD',calendarYear:2026,party:{...party},profile:{...profile}});
  assert.equal(canonicalJson(one),canonicalJson(two));
  assert.deepEqual(one.gifts.map(g=>g.giftId),[gid(1),gid(2)]);assert.equal(one.totalCents,20003);assert.equal(one.giftCount,2);
  assert.equal(receiptSnapshotSha256(one),'413e82bf8d9d90e10ae8ffbfea0c4cb7fb91c78bbc5703066d8eb57cd81f6dc7','golden hash changed: the annual snapshot layout is a frozen contract');
  assert.notEqual(receiptSnapshotSha256(buildAnnualReceiptSnapshot({profile,party,calendarYear:2025,currency:'USD',gifts:[g1,g2],preparedAt:NOW})),receiptSnapshotSha256(one));
  assert.throws(()=>buildAnnualReceiptSnapshot({profile,party,calendarYear:2026,currency:'USD',gifts:[],preparedAt:NOW}),error=>error.code===INVALID);
  assert.throws(()=>buildAnnualReceiptSnapshot({profile,party,calendarYear:2026,currency:'USD',gifts:[g1,g1],preparedAt:NOW}),error=>error.code===INVALID);
  assert.throws(()=>buildAnnualReceiptSnapshot({profile,party,calendarYear:2026,currency:'USD',gifts:[{...g1,amountCents:0}],preparedAt:NOW}),error=>error.code===INVALID);
  assert.throws(()=>buildAnnualReceiptSnapshot({profile,party,calendarYear:2026,currency:'USD',gifts:[{...g1,amountCents:1e12},{...g2,amountCents:1}],preparedAt:NOW}),error=>error.code===INVALID,'the total may not pass 1e12');
});

test('a gift may not be in two active annual receipts, nor in one when it has an issued individual receipt',async()=>{
  const {db,service}=setup();
  const first=await prepare(service);
  await assert.rejects(()=>prepare(service),code(CONFLICT));
  assert.equal(db.state.annual.size,1);
  await service.voidAnnualReceipt({...base(),annualReceiptId:first.annualReceiptId,expectedVersion:1,reason:'Wrong employee'});
  const again=await prepare(service);
  assert.equal(again.status,'prepared');

  const other=setup();
  other.db.state.individual.push({receipt_id:randomUUID(),gift_id:gid(2),status:'issued'});
  await assert.rejects(()=>prepare(other.service),error=>error.code===CONFLICT&&/issued individual receipt/.test(error.message)&&!/prepared/.test(error.message));
  assert.equal(other.db.state.annual.size,0);
  for(const status of ['prepared','voided']){
    const open=setup();
    open.db.state.individual.push({receipt_id:randomUUID(),gift_id:gid(2),status});
    assert.equal((await prepare(open.service)).status,'prepared',status);
  }
});

test('full lifecycle: prepare, issue with a number from the shared counter, void, reissue, issue the replacement; list and get',async()=>{
  const {db,service}=setup();
  const prepared=await prepare(service);
  const mark=db.mark();
  const issued=await service.issueAnnualReceipt(issueInput(prepared));
  assert.deepEqual(db.since(mark).filter(c=>c.tag).map(c=>c.tag.replace('fr-annual:','')),['membership','gate:tenant','lock','gifts-lock','profile','policy:in-force','party-get','eligible-gifts','issued-year','overlap-annual','overlap-individual','counter-ensure','counter-next','issue','event']);
  assert.match(db.since(mark).find(c=>c.tag==='fr-annual:lock').sql,/FOR UPDATE/);
  const lock=db.since(mark).find(c=>c.tag==='fr-annual:gifts-lock');
  assert.match(lock.sql,/ORDER BY a\.gift_id/);assert.match(lock.sql,/FOR UPDATE OF g/);
  assert.ok(db.since(mark).findIndex(c=>c.tag==='fr-annual:lock')<db.since(mark).findIndex(c=>c.tag==='fr-annual:gifts-lock'),'the receipt is locked before its gifts');
  assert.deepEqual([issued.status,issued.receiptNumber,issued.issueDate,issued.channel,issued.version,issued.snapshotSha256],['issued','R-00000001','2026-12-10','print',2,prepared.snapshotSha256]);
  const update=db.calls.find(c=>c.tag==='fr-annual:issue');
  assert.deepEqual(update.values.slice(0,6),[T,prepared.annualReceiptId,1,'R-00000001','2026-12-10',ACTOR]);
  assert.match(update.sql,/printed=true/);assert.match(update.sql,/hand_signed=true/);assert.match(update.sql,/status='prepared'/);
  const issueEvent=db.state.events.at(-1);
  assert.deepEqual({t:issueEvent.target_type,a:issueEvent.action,id:issueEvent.target_id,kind:issueEvent.details.receiptKind,n:issueEvent.details.receiptNumber,d:issueEvent.details.issueDate},{t:'receipt',a:'receipt.issued',id:prepared.annualReceiptId,kind:'annual',n:'R-00000001',d:'2026-12-10'});

  await assert.rejects(()=>prepare(service),code(CONFLICT),'prepare is refused while one is issued');
  const voided=await service.voidAnnualReceipt({...base(),annualReceiptId:prepared.annualReceiptId,expectedVersion:2,reason:'  Wrong address  '});
  assert.deepEqual([voided.status,voided.voidReason,voided.version,voided.receiptNumber],['voided','Wrong address',3,'R-00000001']);
  assert.deepEqual([db.state.events.at(-1).action,db.state.events.at(-1).details.reason,db.state.events.at(-1).details.receiptKind],['receipt.voided','Wrong address','annual']);

  const mark2=db.mark();
  const replacement=await service.reissueAnnualReceipt({...base(),annualReceiptId:prepared.annualReceiptId,expectedVersion:3,reason:'Corrected address',profileVersion:1});
  assert.deepEqual(db.since(mark2).filter(c=>c.tag).map(c=>c.tag.replace('fr-annual:','')),['membership','gate:tenant','lock','replacement-issued','profile','policy:in-force','party-lock','eligible-summary','issued-year','conflicts-annual','conflicts-individual','eligible-gifts','insert','gifts-insert','event']);
  assert.deepEqual([replacement.status,replacement.priorReceiptId,replacement.partyId,replacement.calendarYear,replacement.currency,replacement.giftCount],['prepared',prepared.annualReceiptId,PARTY,2026,'USD',3]);
  const insert=db.since(mark2).find(c=>c.tag==='fr-annual:insert');assert.deepEqual([insert.values[10],insert.values[11]],[prepared.annualReceiptId,'Corrected address']);
  assert.deepEqual([db.state.events.at(-1).action,db.state.events.at(-1).details.priorReceiptId],['receipt.reissue_prepared',prepared.annualReceiptId]);

  const second=await service.issueAnnualReceipt(issueInput(replacement));
  assert.deepEqual([second.receiptNumber,second.priorReceiptId],['R-00000002',prepared.annualReceiptId]);
  assert.equal(db.state.counter.next_number,3);
  await assert.rejects(()=>service.reissueAnnualReceipt({...base(),annualReceiptId:prepared.annualReceiptId,expectedVersion:3,reason:'Again',profileVersion:1}),code(CONFLICT));

  const listed=await service.listAnnualReceipts({...base('viewer'),partyId:PARTY,calendarYear:2026});
  assert.deepEqual(listed.annualReceipts.map(r=>r.annualReceiptId).sort(),[prepared.annualReceiptId,replacement.annualReceiptId].sort());
  assert.equal(listed.nextCursor,null);
  assert.equal(listed.annualReceipts.every(r=>r.snapshot===undefined&&r.partyName==='Ada Lovelace'&&/^[a-f0-9]{64}$/.test(r.snapshotSha256)),true,'the list is a summary without the bulky snapshot');
  assert.equal((await service.listAnnualReceipts({...base('viewer'),status:'issued'})).annualReceipts.length,1);
  const detail=await service.getAnnualReceipt({...base('viewer'),annualReceiptId:replacement.annualReceiptId});
  assert.deepEqual(detail.gifts,[{giftId:gid(1),giftDate:'2026-02-11',amountCents:10001,currency:'USD'},{giftId:gid(2),giftDate:'2026-03-12',amountCents:10002,currency:'USD'},{giftId:gid(3),giftDate:'2026-04-13',amountCents:10003,currency:'USD'}]);
  assert.deepEqual(detail.events.map(e=>e.action),['receipt.reissue_prepared','receipt.issued']);
  assert.deepEqual(Object.keys(detail.events[0]).sort(),['action','actorIdentityId','at','details','eventId','targetId','targetType']);
  assert.equal(detail.snapshot.kind,'annual_employee');assert.equal(detail.receiptNumber,'R-00000002');
  await assert.rejects(()=>service.getAnnualReceipt({...base('viewer'),annualReceiptId:randomUUID()}),code(NOT_FOUND));
});

test('list paginates newest first with an opaque cursor bound to the tenant and the filter',async()=>{
  const db=fakeDb({gifts:new Map(Array.from({length:3},(_,i)=>[gid(i+1),payroll(i+1)]))});
  const {service}=setup({db});
  const ids=[];
  for(let year=2024;year<=2026;year++){
    for(const n of [1,2,3])db.state.gifts.set(gid(n),payroll(n,{gift_date:`${year}-05-05`}));
    ids.push((await prepare(service,{calendarYear:year})).annualReceiptId);
    db.state.annual.get(ids.at(-1)).created_at_text=`2026-12-0${ids.length} 10:00:00+00`;
    await service.voidAnnualReceipt({...base(),annualReceiptId:ids.at(-1),expectedVersion:1,reason:'free the gifts'});
  }
  const first=await service.listAnnualReceipts({...base('viewer'),limit:2});
  assert.deepEqual(first.annualReceipts.map(r=>r.annualReceiptId),[ids[2],ids[1]]);
  assert.equal(typeof first.nextCursor,'string');
  const second=await service.listAnnualReceipts({...base('viewer'),limit:2,cursor:first.nextCursor});
  assert.deepEqual(second.annualReceipts.map(r=>r.annualReceiptId),[ids[0]]);assert.equal(second.nextCursor,null);
  await assert.rejects(()=>service.listAnnualReceipts({...base('viewer'),limit:2,status:'voided',cursor:first.nextCursor}),code(INVALID),'a cursor cannot cross filters');
  const foreign=Buffer.from(JSON.stringify({...JSON.parse(Buffer.from(first.nextCursor,'base64url').toString()),tenantId:randomUUID()})).toString('base64url');
  await assert.rejects(()=>service.listAnnualReceipts({...base('viewer'),limit:2,cursor:foreign}),code(INVALID),'a cursor cannot cross tenants');
});

test('issue refuses a digest mismatch, stale version, repeated issue, bad dates and unconfirmed print or signature',async()=>{
  const {db,service}=setup();
  const prepared=await prepare(service);
  const mark=db.mark();
  await assert.rejects(()=>service.issueAnnualReceipt(issueInput(prepared,{preparationDigest:'0'.repeat(64)})),code(CONFLICT));
  await assert.rejects(()=>service.issueAnnualReceipt(issueInput(prepared,{expectedVersion:9})),code(CONFLICT));
  for(const bad of [{issueDate:'2026-12-12'},{issueDate:'2026-02-30'},{issueDate:'12/10/2026'},{issueDate:undefined},{channel:'email'},{printed:false},{handSigned:false},{handSigned:undefined},{preparationDigest:'XYZ'},{preparationDigest:undefined},{expectedVersion:0},{annualReceiptId:'nope'}])
    await assert.rejects(()=>service.issueAnnualReceipt(issueInput(prepared,bad)),code(INVALID),JSON.stringify(bad));
  await assert.rejects(()=>service.issueAnnualReceipt(issueInput(prepared,{issueDate:'2026-04-12'})),code(INVALID),'before the last gift date (2026-04-13)');
  assert.equal(db.since(mark).some(c=>c.tag==='fr-annual:counter-next'),false,'a refused issue never consumes a number');
  assert.equal(db.state.counter,null);assert.equal(db.state.annual.get(prepared.annualReceiptId).status,'prepared');
  const today=await service.issueAnnualReceipt(issueInput(prepared,{issueDate:'2026-12-11'}));
  assert.equal(today.issueDate,'2026-12-11');
  await assert.rejects(()=>service.issueAnnualReceipt(issueInput(today)),code(CONFLICT),'repeated issue');
  assert.equal(db.state.counter.next_number,2);
});

test('issue re-derives the gift set and refuses when it changed since preparation',async()=>{
  const mutate=async(label,change)=>{
    const {db,service}=setup();
    const prepared=await prepare(service);
    change(db.state);
    await assert.rejects(()=>service.issueAnnualReceipt(issueInput(prepared)),error=>{assert.equal(error.code,CONFLICT,label);assert.match(error.message,/changed since preparation/i,label);return true;});
    assert.equal(db.state.counter,null,`${label}: no number consumed`);assert.equal(db.state.annual.get(prepared.annualReceiptId).status,'prepared',label);
    assert.equal(db.state.events.some(e=>e.action==='receipt.issued'),false,label);
    assert.equal(db.calls.at(-1).sql,'ROLLBACK',label);
  };
  await mutate('amount corrected',s=>s.gifts.set(gid(2),payroll(2,{amount_cents:'99999'})));
  await mutate('date moved',s=>s.gifts.set(gid(2),payroll(2,{gift_date:'2026-07-07'})));
  await mutate('gift voided',s=>s.gifts.set(gid(2),payroll(2,{status:'voided'})));
  await mutate('gift refunded',s=>s.gifts.set(gid(3),payroll(3,{status:'refunded'})));
  await mutate('gift moved to another party',s=>s.gifts.set(gid(1),payroll(1,{party_id:OTHER_PARTY})));
  await mutate('gift method changed',s=>s.gifts.set(gid(1),payroll(1,{payment_method:'check'})));
  await mutate('a new payroll gift appeared',s=>s.gifts.set(gid(4),payroll(4)));
  await mutate('a gift moved out of the year',s=>s.gifts.set(gid(1),payroll(1,{gift_date:'2025-12-31'})));
});

test('issue also refuses a changed profile, a renamed employee, tampered storage and an unvoided prior receipt',async()=>{
  const profile=setup();
  const p1=await prepare(profile.service);
  profile.db.state.profiles.push(profileRow({profile_version:2}));
  await assert.rejects(()=>profile.service.issueAnnualReceipt(issueInput(p1)),code(CONFLICT));
  const renamed=setup();
  const p2=await prepare(renamed.service);
  renamed.db.state.parties.set(PARTY,partyRow({display_name:'Ada King'}));
  await assert.rejects(()=>renamed.service.issueAnnualReceipt(issueInput(p2)),code(CONFLICT));
  const merged=setup();
  const p3=await prepare(merged.service);
  merged.db.state.parties.set(PARTY,partyRow({status:'merged'}));
  await assert.rejects(()=>merged.service.issueAnnualReceipt(issueInput(p3)),code(CONFLICT));

  const tampered=setup();
  const p4=await prepare(tampered.service);
  tampered.db.state.annual.get(p4.annualReceiptId).snapshot={...tampered.db.state.annual.get(p4.annualReceiptId).snapshot,totalCents:999999};
  await assert.rejects(()=>tampered.service.issueAnnualReceipt(issueInput(p4)),code(PERSISTENCE_CODES.UNAVAILABLE));
  await assert.rejects(()=>tampered.service.getAnnualReceipt({...base('viewer'),annualReceiptId:p4.annualReceiptId}),code(PERSISTENCE_CODES.UNAVAILABLE));
  const rows=setup();
  const p5=await prepare(rows.service);
  rows.db.state.annualGifts.find(x=>x.gift_id===gid(1)).amount_cents='5';
  await assert.rejects(()=>rows.service.issueAnnualReceipt(issueInput(p5)),code(CONFLICT),'stored gift rows no longer match');

  const chain=setup();
  const first=await prepare(chain.service);
  const original=await chain.service.issueAnnualReceipt(issueInput(first));
  // A prepared replacement whose original was never voided (it cannot be reached through the API; the check is a backstop).
  const forged={...structuredClone(chain.db.state.annual.get(original.annualReceiptId)),annual_receipt_id:randomUUID(),status:'prepared',receipt_number:null,issue_date:null,issue_channel:null,version:1,prior_receipt_id:original.annualReceiptId,reissue_reason:'forged'};
  chain.db.state.annual.set(forged.annual_receipt_id,forged);
  for(const row of chain.db.state.annualGifts.filter(x=>x.annual_receipt_id===original.annualReceiptId))chain.db.state.annualGifts.push({...row,annual_receipt_id:forged.annual_receipt_id});
  await assert.rejects(()=>chain.service.issueAnnualReceipt(issueInput({annualReceiptId:forged.annual_receipt_id,version:1,snapshotSha256:forged.snapshot_sha256})),code(CONFLICT));
});

test('issue is refused while another issued annual receipt or an issued individual receipt covers one of the gifts',async()=>{
  const individual=setup();
  const p=await prepare(individual.service);
  individual.db.state.individual.push({receipt_id:randomUUID(),gift_id:gid(3),status:'issued'});
  await assert.rejects(()=>individual.service.issueAnnualReceipt(issueInput(p)),code(CONFLICT));
  assert.equal(individual.db.state.counter,null);

  const annual=setup();
  const a=await prepare(annual.service);
  // Another receipt for the same gifts slipped in (the race the prepare-time check cannot see) and was issued first.
  const rival={...structuredClone(annual.db.state.annual.get(a.annualReceiptId)),annual_receipt_id:randomUUID(),status:'issued',receipt_number:'R-00000099',party_id:randomUUID()};
  annual.db.state.annual.set(rival.annual_receipt_id,rival);
  annual.db.state.annualGifts.push({annual_receipt_id:rival.annual_receipt_id,gift_id:gid(2),amount_cents:'10002',currency:'USD'});
  await assert.rejects(()=>annual.service.issueAnnualReceipt(issueInput(a)),code(CONFLICT));
  assert.equal(annual.db.state.counter,null);

  const year=setup();
  const first=await prepare(year.service);
  year.db.state.annual.set('x',{...structuredClone(year.db.state.annual.get(first.annualReceiptId)),annual_receipt_id:'x',status:'issued',receipt_number:'R-00000050'});
  await assert.rejects(()=>year.service.issueAnnualReceipt(issueInput(first)),code(CONFLICT));
});

test('database backstops map to CONFLICT with the number rolled back: unique violation 23505 and trigger refusal 23514',async()=>{
  for(const pg of ['23505','23514']){
    const {db,service}=setup();
    const prepared=await prepare(service);
    db.state.hooks.beforeIssueUpdate=()=>{throw Object.assign(new Error(pg==='23514'?'A gift is already covered by another issued receipt':'duplicate key'),{code:pg});};
    await assert.rejects(()=>service.issueAnnualReceipt(issueInput(prepared)),code(CONFLICT),pg);
    assert.equal(db.calls.at(-1).sql,'ROLLBACK');
    assert.equal(db.state.counter,null,'the counter row and increment roll back with the failed transaction');
    assert.equal(db.state.annual.get(prepared.annualReceiptId).status,'prepared');
    assert.equal(db.state.events.some(e=>e.action==='receipt.issued'),false);
  }
  const {db,service}=setup();
  const prepared=await prepare(service);
  db.state.hooks.beforeIssueUpdate=()=>{throw Object.assign(new Error('connection reset'),{code:'08006'});};
  await assert.rejects(()=>service.issueAnnualReceipt(issueInput(prepared)),error=>error.code==='08006');
  assert.equal(db.calls.at(-1).sql,'ROLLBACK');
});

test('numbering shares one gapless counter with individual receipts',async()=>{
  const db=fakeDb();
  const annual=setup({db}).service;
  const numbers=[];
  const issueOne=async()=>{const r=await prepare(annual,{calendarYear:2026});const out=await annual.issueAnnualReceipt(issueInput(r));numbers.push(out.receiptNumber);await annual.voidAnnualReceipt({...base(),annualReceiptId:out.annualReceiptId,expectedVersion:2,reason:'again'});};
  await issueOne();await issueOne();await issueOne();
  assert.deepEqual(numbers,['R-00000001','R-00000002','R-00000003']);
  const ensure=db.calls.find(c=>c.tag==='fr-annual:counter-ensure'),next=db.calls.find(c=>c.tag==='fr-annual:counter-next');
  assert.match(ensure.sql,/INSERT INTO fundraising_receipt_counters\(tenant_id,prefix,next_number\) VALUES\(\$1,'R-',1\) ON CONFLICT \(tenant_id\) DO NOTHING/);assert.deepEqual(ensure.values,[T]);
  assert.match(next.sql,/UPDATE fundraising_receipt_counters SET next_number=next_number\+1 WHERE tenant_id=\$1 RETURNING prefix,next_number-1 AS assigned_number/);assert.deepEqual(next.values,[T]);
  assert.equal(db.calls.filter(c=>/fundraising_receipt_counters/.test(c.sql)&&!/INSERT/.test(c.sql)&&!/UPDATE/.test(c.sql)).length,0,'the counter is never read separately');
  const custom=setup();custom.db.state.counter={prefix:'ACME-',next_number:41};
  assert.equal((await custom.service.issueAnnualReceipt(issueInput(await prepare(custom.service)))).receiptNumber,'ACME-00000041');
  const source=readFileSync(new URL('../server/production/fundraisingReceipts.js',import.meta.url),'utf8');
  const squash=sql=>sql.replace(/\/\*[\w:-]+\*\//,'').replace(/\s+/g,' ').trim();
  for(const tag of ['counter-ensure','counter-next']){
    const mine=squash(db.calls.find(c=>c.tag===`fr-annual:${tag}`).sql),theirs=source.match(new RegExp(`\`/\\*counter:${tag.slice(8)}\\*/([^\`]*)\``))?.[1];
    assert.ok(theirs,`the individual service has ${tag}`);
    assert.equal(mine,squash(theirs),`${tag} is the same statement as the individual receipts use`);
  }
  assert.equal(typeof createFundraisingReceiptService,'function');
});

test('void and reissue chain rules: draft void, wrong state, stale version, reasons, replacement already issued',async()=>{
  const {db,service}=setup();
  const prepared=await prepare(service);
  for(const reason of [undefined,'','   ','x'.repeat(2001)])await assert.rejects(()=>service.voidAnnualReceipt({...base(),annualReceiptId:prepared.annualReceiptId,expectedVersion:1,reason}),code(INVALID));
  await assert.rejects(()=>service.voidAnnualReceipt({...base(),annualReceiptId:prepared.annualReceiptId,expectedVersion:5,reason:'Stale'}),code(CONFLICT));
  await assert.rejects(()=>service.reissueAnnualReceipt({...base(),annualReceiptId:prepared.annualReceiptId,expectedVersion:1,reason:'Not voided',profileVersion:1}),code(CONFLICT));
  await assert.rejects(()=>service.voidAnnualReceipt({...base(),annualReceiptId:randomUUID(),expectedVersion:1,reason:'Missing'}),code(NOT_FOUND));
  const draft=await service.voidAnnualReceipt({...base(),annualReceiptId:prepared.annualReceiptId,expectedVersion:1,reason:'Discarded draft'});
  assert.deepEqual([draft.status,draft.receiptNumber,draft.voidReason],['voided',null,'Discarded draft']);
  await assert.rejects(()=>service.voidAnnualReceipt({...base(),annualReceiptId:prepared.annualReceiptId,expectedVersion:2,reason:'Again'}),code(CONFLICT));
  await assert.rejects(()=>service.issueAnnualReceipt(issueInput(draft)),code(CONFLICT),'a voided draft cannot be issued');

  const replacement=await service.reissueAnnualReceipt({...base(),annualReceiptId:prepared.annualReceiptId,expectedVersion:2,reason:'Prepared again',profileVersion:1});
  assert.equal(replacement.priorReceiptId,prepared.annualReceiptId);
  await assert.rejects(()=>service.reissueAnnualReceipt({...base(),annualReceiptId:prepared.annualReceiptId,expectedVersion:2,reason:'Twice',profileVersion:1}),code(CONFLICT),'the first replacement holds the gifts');
  await service.issueAnnualReceipt(issueInput(replacement));
  await assert.rejects(()=>service.reissueAnnualReceipt({...base(),annualReceiptId:prepared.annualReceiptId,expectedVersion:2,reason:'Third',profileVersion:1}),code(CONFLICT));
  await assert.rejects(()=>service.reissueAnnualReceipt({...base(),annualReceiptId:replacement.annualReceiptId,expectedVersion:2,reason:'',profileVersion:1}),code(INVALID));
  await assert.rejects(()=>service.reissueAnnualReceipt({...base(),annualReceiptId:replacement.annualReceiptId,expectedVersion:2,reason:'Old profile',profileVersion:5}),code(CONFLICT));
  assert.equal(db.state.annual.size,2);

  const stale=setup();
  const p=await prepare(stale.service);
  const i=await stale.service.issueAnnualReceipt(issueInput(p));
  const v=await stale.service.voidAnnualReceipt({...base(),annualReceiptId:i.annualReceiptId,expectedVersion:2,reason:'Oops'});
  await assert.rejects(()=>stale.service.reissueAnnualReceipt({...base(),annualReceiptId:v.annualReceiptId,expectedVersion:2,reason:'Stale version',profileVersion:1}),code(CONFLICT));
});

test('role matrix: viewers read only, staff admin and owner run the lifecycle, strangers do nothing',async()=>{
  const {db,service}=setup();
  const prepared=await prepare(service);
  const issued=await service.issueAnnualReceipt(issueInput(prepared));
  for(const role of ['viewer','stranger',undefined,'']){
    const mark=db.mark();
    await assert.rejects(()=>prepare(service,{actorRole:role}),code(ISOLATION));
    await assert.rejects(()=>service.issueAnnualReceipt(issueInput(prepared,{actorRole:role})),code(ISOLATION));
    await assert.rejects(()=>service.voidAnnualReceipt({tenantId:T,actorRole:role,actorIdentityId:ACTOR,annualReceiptId:issued.annualReceiptId,expectedVersion:2,reason:'x'}),code(ISOLATION));
    await assert.rejects(()=>service.reissueAnnualReceipt({tenantId:T,actorRole:role,actorIdentityId:ACTOR,annualReceiptId:issued.annualReceiptId,expectedVersion:3,reason:'x',profileVersion:1}),code(ISOLATION));
    assert.equal(db.since(mark).length,0,`${role}: a refused role must not reach the database`);
  }
  for(const role of ['viewer','staff','admin','owner']){
    assert.equal((await service.getAnnualReceipt({...base(role),annualReceiptId:issued.annualReceiptId})).receiptNumber,'R-00000001');
    assert.equal((await service.listAnnualReceipts({...base(role)})).annualReceipts.length,1);
    assert.equal((await service.previewAnnualReceipt({...base(role),partyId:PARTY,calendarYear:2026})).calendarYear,2026);
  }
  for(const call of [()=>service.getAnnualReceipt({...base('stranger'),annualReceiptId:issued.annualReceiptId}),()=>service.listAnnualReceipts(base('stranger')),()=>service.previewAnnualReceipt({...base('stranger'),partyId:PARTY,calendarYear:2026})])await assert.rejects(call,code(ISOLATION));
  const voided=await service.voidAnnualReceipt({...base('admin'),annualReceiptId:issued.annualReceiptId,expectedVersion:2,reason:'by admin'});
  assert.equal(voided.status,'voided');
  for(const role of ['staff','admin','owner']){
    const p=await prepare(service,{actorRole:role});
    assert.equal(p.status,'prepared');
    await service.voidAnnualReceipt({...base(role),annualReceiptId:p.annualReceiptId,expectedVersion:1,reason:'free'});
  }
});

test('both fundraising and core must authorize: reads need read, writes need write; a suspended pack still reads',async()=>{
  for(const [label,config] of [['fundraising disabled',{fundraising:{read:false,write:false}}],['core disabled',{core:{read:false,write:false}}]]){
    const {db,service}=setup({moduleConfig:config});
    await assert.rejects(()=>prepare(service),code(ISOLATION),label);
    await assert.rejects(()=>service.getAnnualReceipt({...base(),annualReceiptId:randomUUID()}),code(ISOLATION),label);
    await assert.rejects(()=>service.listAnnualReceipts(base()),code(ISOLATION),label);
    await assert.rejects(()=>service.previewAnnualReceipt({...base(),partyId:PARTY,calendarYear:2026}),code(ISOLATION),label);
    assert.equal(db.calls.length,0,`${label}: no SQL may run`);
  }
  const suspended=setup({moduleConfig:{fundraising:{read:true,write:false}}});
  await assert.rejects(()=>prepare(suspended.service),code(ISOLATION));
  await assert.rejects(()=>suspended.service.issueAnnualReceipt(issueInput({annualReceiptId:randomUUID(),version:1,snapshotSha256:'a'.repeat(64)})),code(ISOLATION));
  await assert.rejects(()=>suspended.service.voidAnnualReceipt({...base(),annualReceiptId:randomUUID(),expectedVersion:1,reason:'x'}),code(ISOLATION));
  await assert.rejects(()=>suspended.service.reissueAnnualReceipt({...base(),annualReceiptId:randomUUID(),expectedVersion:1,reason:'x',profileVersion:1}),code(ISOLATION));
  assert.equal(suspended.db.calls.length,0);
  assert.equal((await suspended.service.previewAnnualReceipt({...base(),partyId:PARTY,calendarYear:2026})).eligible.length,1,'reads keep working while the pack is suspended');
  assert.deepEqual(suspended.moduleService.calls.slice(-2).map(c=>[c.code,c.action,c.tenantId]),[['fundraising','read',T],['core','read',T]]);
  const writes=setup();await prepare(writes.service);
  assert.deepEqual(writes.moduleService.calls.map(c=>`${c.code}:${c.action}`),['fundraising:write','core:write']);
});

test('actor identity must be an active member of the tenant',async()=>{
  const db=fakeDb();const original=db.pool.withTransaction.bind(db.pool);
  db.pool.withTransaction=(tenant,fn)=>original(tenant,session=>fn({query:(sql,values)=>String(sql).includes('/*fr-annual:membership*/')?Promise.resolve(rows([{active:false}])):session.query(sql,values)}));
  const {service}=setup({db});
  await assert.rejects(()=>prepare(service),code(ISOLATION));
  assert.equal(db.state.annual.size,0);
});

test('every statement carries a statement marker, an explicit tenant predicate and a tenant-first bind',async()=>{
  const {db,service}=setup();
  const prepared=await prepare(service);
  await service.previewAnnualReceipt({...base('viewer'),partyId:PARTY,calendarYear:2026});
  const issued=await service.issueAnnualReceipt(issueInput(prepared));
  const voided=await service.voidAnnualReceipt({...base(),annualReceiptId:issued.annualReceiptId,expectedVersion:2,reason:'Test'});
  const replacement=await service.reissueAnnualReceipt({...base(),annualReceiptId:voided.annualReceiptId,expectedVersion:3,reason:'Test',profileVersion:1});
  await service.issueAnnualReceipt(issueInput(replacement));
  await service.listAnnualReceipts({...base('viewer'),partyId:PARTY,status:'issued',calendarYear:2026,limit:1});
  await service.getAnnualReceipt({...base('viewer'),annualReceiptId:replacement.annualReceiptId});
  const business=db.calls.filter(c=>!['BEGIN','COMMIT','ROLLBACK'].includes(c.sql)&&c.tag!=='gate:tenant');
  assert.ok(business.length>40);
  for(const call of business){
    assert.match(call.sql,/^\/\*(fr-annual|policy):[a-z-]+\*\//,`every statement is marked: ${call.sql.slice(0,60)}`);
    assert.equal(call.values[0],T,`${call.tag}: tenant must be the first bind`);
    if(call.tag!=='fr-annual:membership')assert.ok(/^\/\*[\w:-]+\*\/\s*INSERT INTO\s+\w+\s*\(tenant_id,/.test(call.sql)||/\btenant_id\s*=\s*\$1\b/.test(call.sql),`${call.tag}: statement lacks a tenant_id predicate`);
    const joins=(call.sql.match(/\bJOIN\b/g)??[]).length,scoped=(call.sql.match(/JOIN \w+ \w+ ON \w+\.tenant_id=\w+\.tenant_id/g)??[]).length;
    assert.equal(joins,scoped,`${call.tag}: every JOIN must be tenant-scoped`);
    // The merge group function reads only the session's tenant, so its one-time subquery carries no predicate of its own.
    const sql=call.sql.replace(/\(SELECT public\.wimblo_crm_party_group\(\$\d+::uuid\)\)/g,'');
    for(const subquery of sql.match(/\(SELECT[^()]*(?:\([^()]*\)[^()]*)*\)/g)??[])assert.match(subquery,/\btenant_id\s*=\s*\$1\b/,`${call.tag}: a subquery lacks its own tenant predicate`);
  }
  assert.equal(db.state.events.length,db.calls.filter(c=>c.tag==='fr-annual:event').length);
  assert.equal(db.state.events.every(e=>e.target_type==='receipt'&&e.details.receiptKind==='annual'),true);
});

test('a failed write rolls back receipt, gifts, events and counter together',async()=>{
  const {db,service}=setup();
  const prepared=await prepare(service);
  const eventsBefore=db.state.events.length;
  db.state.hooks.beforeIssueUpdate=()=>{throw Object.assign(new Error('connection reset'),{code:'08006'});};
  await assert.rejects(()=>service.issueAnnualReceipt(issueInput(prepared)));
  assert.equal(db.state.events.length,eventsBefore);assert.equal(db.state.counter===null||db.state.counter.next_number===1,true);assert.equal(db.calls.at(-1).sql,'ROLLBACK');
  const broken=setup();
  broken.db.state.hooks.beforeIssueUpdate=null;
  const original=broken.db.pool.withTransaction.bind(broken.db.pool);
  broken.db.pool.withTransaction=(tenant,fn)=>original(tenant,session=>fn({query:(sql,values)=>{if(String(sql).includes('/*fr-annual:event*/'))throw new Error('event store down');return session.query(sql,values);}}));
  await assert.rejects(()=>prepare(broken.service),/event store down/);
  assert.equal(broken.db.state.annual.size,0);assert.equal(broken.db.state.annualGifts.length,0,'a failed event rolls the receipt and its gifts back');
});
