import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createFundraisingReceiptService,buildReceiptSnapshot,receiptSnapshotSha256,formatReceiptNumber} from '../server/production/fundraisingReceipts.js';
import {PERSISTENCE_CODES,canonicalJson,sha256} from '../server/persistence/index.js';

const NOW='2026-12-11T15:00:00.000Z';
const clock=()=>new Date(NOW);
const T=randomUUID(),ACTOR=randomUUID(),OTHER_ACTOR=randomUUID();
const PARTY=randomUUID(),GIFT=randomUUID(),GIFT2=randomUUID(),D1=randomUUID(),D2=randomUUID();
const tagOf=sql=>/\/\*([\w:-]+)\*\//.exec(sql)?.[1];
const rows=list=>({rows:list,rowCount:list.length});

const profileRow=(over={})=>({profile_version:1,organization_name:'Hope Foundation',address:'1 Main St, Springfield',tax_identifier:'12-3456789',signature_label:'Treasurer',custom_footer:'Thank you.',approved_by_identity_id:ACTOR,approved_at:'2026-12-01T00:00:00.000Z',...over});
const policyRow=(over={})=>({policy_version:1,jurisdiction_code:'US-CA',receipt_wording:'Synthetic receipt wording for tests only.',statement_wording:'Synthetic statement wording for tests only.',
  statement_title:'Giving statement',include_receipted_gifts:true,effective_from:'2026-01-01',approval_reference:'SYNTHETIC-TEST',approved_by_identity_id:ACTOR,approved_at:'2026-01-01T00:00:00.000Z',...over});
const giftRow=(over={})=>({gift_id:GIFT,party_id:PARTY,gift_date:'2026-12-01',amount_cents:'10000',currency:'USD',gift_type:'cash',payment_method:'check',status:'posted',external_ref:'CHK-1001',version:1,...over});
const allocRows=()=>[{designation_id:D2,amount_cents:'4000'},{designation_id:D1,amount_cents:'6000'}];
const partyRow=(over={})=>({party_id:PARTY,display_name:'Ada Lovelace',party_type:'person',status:'active',...over});

function fakeDb(overrides={}){
  const state={profiles:[profileRow()],policies:[policyRow()],gifts:new Map([[GIFT,giftRow()]]),allocations:new Map([[GIFT,allocRows()]]),parties:new Map([[PARTY,partyRow()]]),receipts:new Map(),counter:null,events:[],hooks:{},...overrides};
  const calls=[];
  const snapshotState=()=>structuredClone({profiles:state.profiles,receipts:state.receipts,counter:state.counter,events:state.events});
  const restore=saved=>{state.profiles=saved.profiles;state.receipts=saved.receipts;state.counter=saved.counter;state.events=saved.events;};
  const receiptOut=r=>({...r,snapshot:JSON.parse(r.snapshot)});
  const respond=(sql,v)=>{
    const t=tagOf(sql);
    switch(t){
      case 'membership:active':return rows([{active:true}]);
      case 'gate:tenant':return rows([{}]);
      case 'policy:in-force':return rows(state.policies.slice(-1));
      case 'policy:latest':return rows([{version:state.policies.at(-1)?.policy_version??0}]);
      case 'policy:insert':{
        const row={policy_version:v[1],jurisdiction_code:v[2],receipt_wording:v[3],statement_wording:v[4],statement_title:v[5],include_receipted_gifts:v[6],effective_from:v[7],approval_reference:v[8],approved_by_identity_id:v[9],approved_at:v[10]};
        state.policies.push(row);return rows([row]);
      }
      case 'profile:latest':{const p=[...state.profiles].sort((a,b)=>b.profile_version-a.profile_version)[0];return rows(p?[p]:[]);}
      case 'profile:insert':{
        if(state.profiles.some(p=>p.profile_version===v[1]))throw Object.assign(new Error('duplicate key'),{code:'23505'});
        const row={profile_version:v[1],organization_name:v[2],address:v[3],tax_identifier:v[4],signature_label:v[5],custom_footer:v[6],approved_by_identity_id:v[7],approved_at:v[8]};
        state.profiles.push(row);return rows([row]);
      }
      case 'gift:lock':{const g=state.gifts.get(v[1]);return rows(g?[g]:[]);}
      case 'allocation:list':return rows(state.allocations.get(v[1])??[]);
      case 'party:get':{const p=state.parties.get(v[1]);return rows(p?[p]:[]);}
      case 'receipt:insert':{
        const row={receipt_id:v[1],gift_id:v[2],party_id:v[3],status:'prepared',receipt_number:null,profile_version:v[4],snapshot:v[5],snapshot_sha256:v[6],monetary_cents:String(v[7]),currency:v[8],issue_date:null,issue_channel:null,prior_receipt_id:v[9],reissue_reason:v[10],void_reason:null,version:1,created_at:v[12]};
        state.receipts.set(row.receipt_id,row);return rows([receiptOut(row)]);
      }
      case 'receipt:get':case 'receipt:lock':case 'receipt:lock-prior':{const r=state.receipts.get(v[1]);return rows(r?[receiptOut(r)]:[]);}
      case 'receipt:list':{
        const [,status,party,gift,limit]=v;
        const list=[...state.receipts.values()].filter(r=>(!status||r.status===status)&&(!party||r.party_id===party)&&(!gift||r.gift_id===gift)).slice(0,limit);
        return rows(list.map(receiptOut));
      }
      case 'receipt:active-for-gift':{const r=[...state.receipts.values()].find(x=>x.gift_id===v[1]&&x.status==='issued');return rows(r?[{receipt_id:r.receipt_id,receipt_number:r.receipt_number}]:[]);}
      case 'receipt:annual-for-gift':{const a=(state.annualCover??[]).find(x=>x.giftId===v[1]&&['prepared','issued'].includes(x.status));return rows(a?[{annual_receipt_id:a.annualReceiptId}]:[]);}
      case 'receipt:issued-replacement':{const r=[...state.receipts.values()].find(x=>x.prior_receipt_id===v[1]&&x.status==='issued');return rows(r?[{receipt_id:r.receipt_id}]:[]);}
      case 'counter:ensure':if(!state.counter)state.counter={prefix:'R-',next_number:1};return {rows:[],rowCount:0};
      case 'counter:next':{const was=state.counter.next_number;state.counter.next_number+=1;return rows([{prefix:state.counter.prefix,assigned_number:String(was)}]);}
      case 'receipt:issue':{
        state.hooks.beforeIssueUpdate?.();
        const r=state.receipts.get(v[1]);
        if(!r||r.version!==v[2]||r.status!=='prepared')return rows([]);
        if([...state.receipts.values()].some(x=>x.gift_id===r.gift_id&&x.status==='issued'))throw Object.assign(new Error('duplicate key value violates unique constraint'),{code:'23505'});
        Object.assign(r,{status:'issued',receipt_number:v[3],issue_date:v[4],issue_channel:'print',version:r.version+1});
        return rows([receiptOut(r)]);
      }
      case 'receipt:void':{
        const r=state.receipts.get(v[1]);
        if(!r||r.version!==v[2]||r.status!=='issued')return rows([]);
        Object.assign(r,{status:'voided',void_reason:v[3],version:r.version+1});
        return rows([receiptOut(r)]);
      }
      case 'event:insert':state.events.push({event_id:v[1],target_type:v[2],target_id:v[3],action:v[4],actor_identity_id:v[5],details:JSON.parse(v[6]),at:v[7]});return {rows:[],rowCount:1};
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
      assert.equal(tenant,T);
      const saved=snapshotState();
      await session.query('BEGIN');
      try{const out=await fn(session);await session.query('COMMIT');return out;}
      catch(error){restore(saved);await session.query('ROLLBACK');throw error;}
    }
  };
  return {state,calls,pool,tags:()=>calls.filter(c=>c.tag).map(c=>c.tag),mark:()=>calls.length,since:from=>calls.slice(from)};
}

function modules(config={}){
  const calls=[];
  const rules={fundraising:{read:true,write:true},core:{read:true,write:true},...config};
  return {calls,authorize:async({tenantId,code,action})=>{calls.push({tenantId,code,action});return {allowed:rules[code]?.[action]===true,state:'enabled',code,action};}};
}

function setup({db=fakeDb(),moduleConfig}={}){
  const moduleService=modules(moduleConfig);
  const service=createFundraisingReceiptService({tenantPool:db.pool,moduleService,clock});
  return {db,moduleService,service};
}

const base=(role='staff',actor=ACTOR)=>({tenantId:T,actorRole:role,actorIdentityId:actor});
const cashExtras={benefitsAssessment:'None provided',revenueClassification:'Contribution'};
const prepare=(service,over={})=>service.prepareReceipt({...base(),giftId:GIFT,profileVersion:1,...cashExtras,...over});
const issueInput=(receipt,over={})=>({...base(),receiptId:receipt.receiptId,expectedVersion:receipt.version,snapshotSha256:receipt.snapshotSha256,issueDate:'2026-12-10',channel:'print',printed:true,handSigned:true,...over});
const code=expected=>error=>{assert.equal(error.code,expected,`expected ${expected} but got ${error.code}: ${error.message}`);return true;};

test('prepare builds a deterministic snapshot in one transaction with the contract SQL order',async()=>{
  const {db,service}=setup();
  const receipt=await prepare(service);
  assert.deepEqual(db.tags(),['membership:active','gate:tenant','profile:latest','policy:in-force','gift:lock','receipt:annual-for-gift','allocation:list','party:get','receipt:insert','event:insert']);
  assert.equal(db.calls[0].sql,'BEGIN');assert.equal(db.calls.at(-1).sql,'COMMIT');
  assert.match(db.calls.find(c=>c.tag==='gift:lock').sql,/FOR SHARE/);
  assert.equal(receipt.status,'prepared');assert.equal(receipt.receiptNumber,null);assert.equal(receipt.issueDate,null);assert.equal(receipt.channel,null);
  assert.equal(receipt.giftId,GIFT);assert.equal(receipt.partyId,PARTY);assert.equal(receipt.profileVersion,1);assert.equal(receipt.monetaryCents,10000);assert.equal(receipt.currency,'USD');
  assert.equal(receipt.priorReceiptId,null);assert.equal(receipt.voidReason,null);assert.equal(receipt.version,1);
  assert.deepEqual(Object.keys(receipt).sort(),['channel','createdAt','giftId','issueDate','monetaryCents','currency','partyId','priorReceiptId','profileVersion','receiptId','receiptNumber','snapshot','snapshotSha256','status','version','voidReason'].sort());
  assert.equal(receipt.snapshotSha256,sha256(canonicalJson(receipt.snapshot)));
  assert.equal(receipt.snapshot.recipient.displayName,'Ada Lovelace');
  assert.deepEqual(receipt.snapshot.gift.allocations,[{designationId:D1,amountCents:6000},{designationId:D2,amountCents:4000}].sort((x,y)=>x.designationId<y.designationId?-1:1));
  const insert=db.calls.find(c=>c.tag==='receipt:insert');
  assert.equal(insert.values[0],T);assert.equal(insert.values[2],GIFT);assert.equal(insert.values[3],PARTY);assert.equal(insert.values[4],1);
  assert.equal(insert.values[6],receipt.snapshotSha256);assert.equal(insert.values[7],10000);assert.equal(insert.values[8],'USD');assert.equal(insert.values[11],ACTOR);
  assert.equal(db.state.events.length,1);
  assert.deepEqual({t:db.state.events[0].target_type,id:db.state.events[0].target_id,a:db.state.events[0].action,actor:db.state.events[0].actor_identity_id},{t:'receipt',id:receipt.receiptId,a:'receipt.prepared',actor:ACTOR});
  assert.equal(db.state.events[0].details.snapshotSha256,receipt.snapshotSha256);assert.equal(db.state.events[0].details.giftId,GIFT);
});

test('a gift recorded on a record that was later merged is receipted to that record, under its name',async()=>{
  const {db,service}=setup({db:fakeDb({parties:new Map([[PARTY,partyRow({status:'merged',display_name:'Ada Earlier'})]])})});
  const receipt=await prepare(service);
  assert.deepEqual([receipt.partyId,receipt.snapshot.recipient.displayName],[PARTY,'Ada Earlier']);
  assert.deepEqual(db.calls.filter(call=>call.tag==='party:get').map(call=>call.values[1]),[PARTY],'only the gift\'s own person is read');
});

test('snapshot is deterministic regardless of allocation order or object key order and its hash is pinned',()=>{
  const profile={profileVersion:1,organizationName:'Hope Foundation',address:'1 Main St',taxIdentifier:'12-3456789',signatureLabel:'Treasurer',customFooter:'',approvedByIdentityId:'00000000-0000-4000-8000-000000000001',approvedAt:'2026-12-01T00:00:00.000Z'};
  const party={partyId:'00000000-0000-4000-8000-000000000002',displayName:'Ada Lovelace',partyType:'person'};
  const gift={giftId:'00000000-0000-4000-8000-000000000003',giftDate:'2026-12-01',giftType:'cash',paymentMethod:'check',externalRef:null,amountCents:10000,currency:'USD'};
  const a1={designationId:'00000000-0000-4000-8000-0000000000a1',amountCents:6000},a2={designationId:'00000000-0000-4000-8000-0000000000a2',amountCents:4000};
  const request={giftId:gift.giftId,profileVersion:1,benefitsAssessment:'None provided',revenueClassification:'Contribution'};
  const one=buildReceiptSnapshot({profile,party,gift,allocations:[a1,a2],request});
  const two=buildReceiptSnapshot({request:{...request},allocations:[a2,a1],gift:{...gift},party:{...party},profile:{...profile}});
  assert.equal(canonicalJson(one),canonicalJson(two));
  assert.equal(receiptSnapshotSha256(one),receiptSnapshotSha256(two));
  assert.equal(receiptSnapshotSha256(one),sha256(canonicalJson(one)));
  assert.match(receiptSnapshotSha256(one),/^[a-f0-9]{64}$/);
  assert.equal(receiptSnapshotSha256(one),'1665f94d76367996d683780a16159b15ed98da0eaea8f8f483ee6ef84d99b5a0','golden hash changed: the receipt snapshot layout is a frozen contract');
  assert.notEqual(receiptSnapshotSha256(buildReceiptSnapshot({profile:{...profile,address:'2 Other St'},party,gift,allocations:[a1,a2],request})),receiptSnapshotSha256(one));
});

test('number format is the prefix plus eight zero padded digits',()=>{
  assert.equal(formatReceiptNumber('R-',1),'R-00000001');
  assert.equal(formatReceiptNumber('ABC-',12345678),'ABC-12345678');
  assert.equal(formatReceiptNumber('R-',123456789),'R-123456789');
  assert.equal(formatReceiptNumber('R-',99999999),'R-99999999');
});

test('profile reads return null before approval and approval is owner or admin only with optimistic versions',async()=>{
  const db=fakeDb({profiles:[]});const {service,moduleService}=setup({db});
  assert.equal(await service.getReceiptProfile(base('viewer')),null);
  assert.deepEqual(moduleService.calls.map(c=>`${c.code}:${c.action}`),['fundraising:read','core:read']);
  const body={organizationName:' Hope Foundation ',address:'1 Main St',taxIdentifier:'12-3456789',signatureLabel:'Treasurer',customFooter:'',approved:true};
  for(const role of ['staff','viewer','stranger'])await assert.rejects(()=>service.approveReceiptProfile({...base(role),...body,expectedProfileVersion:0}),code(PERSISTENCE_CODES.ISOLATION));
  assert.equal(db.state.profiles.length,0);
  await assert.rejects(()=>service.approveReceiptProfile({...base('owner'),...body,expectedProfileVersion:3}),code(PERSISTENCE_CODES.CONFLICT));
  await assert.rejects(()=>service.approveReceiptProfile({...base('owner'),...body,approved:false,expectedProfileVersion:0}),code(PERSISTENCE_CODES.INVALID));
  const first=await service.approveReceiptProfile({...base('owner'),...body,expectedProfileVersion:0});
  assert.equal(first.profileVersion,1);assert.equal(first.organizationName,'Hope Foundation');assert.equal(first.approvedByIdentityId,ACTOR);assert.equal(first.approvedAt,NOW);
  const second=await service.approveReceiptProfile({...base('admin'),...body,address:'9 New Rd',expectedProfileVersion:1});
  assert.equal(second.profileVersion,2);
  await assert.rejects(()=>service.approveReceiptProfile({...base('admin'),...body,expectedProfileVersion:1}),code(PERSISTENCE_CODES.CONFLICT));
  assert.deepEqual(db.state.events.map(e=>[e.target_type,e.action,e.details.profileVersion]),[['settings','receipt_profile.approved',1],['settings','receipt_profile.approved',2]]);
  assert.equal((await service.getReceiptProfile(base('staff'))).profileVersion,2);
});

test('full lifecycle: prepare, issue with a gapless number, void, reissue, issue replacement, list and get',async()=>{
  const {db,service}=setup();
  const prepared=await prepare(service);
  const mark=db.mark();
  const issued=await service.issueReceipt(issueInput(prepared));
  assert.deepEqual(db.since(mark).filter(c=>c.tag).map(c=>c.tag),['membership:active','gate:tenant','receipt:get','gift:lock','receipt:lock','profile:latest','policy:in-force','allocation:list','party:get','receipt:active-for-gift','receipt:annual-for-gift','counter:ensure','counter:next','receipt:issue','event:insert']);
  assert.match(db.since(mark).find(c=>c.tag==='gift:lock').sql,/FOR UPDATE/);
  assert.match(db.since(mark).find(c=>c.tag==='receipt:lock').sql,/FOR UPDATE/);
  assert.equal(issued.status,'issued');assert.equal(issued.receiptNumber,'R-00000001');assert.equal(issued.issueDate,'2026-12-10');assert.equal(issued.channel,'print');assert.equal(issued.version,2);
  assert.equal(issued.snapshotSha256,prepared.snapshotSha256);
  const issueUpdate=db.calls.find(c=>c.tag==='receipt:issue');
  assert.deepEqual(issueUpdate.values,[T,prepared.receiptId,1,'R-00000001','2026-12-10',ACTOR,NOW].slice(0,issueUpdate.values.length));
  assert.match(issueUpdate.sql,/printed=true/);assert.match(issueUpdate.sql,/hand_signed=true/);
  const issueEvent=db.state.events.at(-1);
  assert.deepEqual({t:issueEvent.target_type,a:issueEvent.action,id:issueEvent.target_id},{t:'receipt',a:'receipt.issued',id:prepared.receiptId});
  assert.equal(issueEvent.details.receiptNumber,'R-00000001');assert.equal(issueEvent.details.issueDate,'2026-12-10');assert.equal(issueEvent.details.giftId,GIFT);

  const voided=await service.voidReceipt({...base(),receiptId:prepared.receiptId,expectedVersion:2,reason:'  Wrong donor name  '});
  assert.equal(voided.status,'voided');assert.equal(voided.voidReason,'Wrong donor name');assert.equal(voided.version,3);assert.equal(voided.receiptNumber,'R-00000001');
  assert.equal(db.state.events.at(-1).action,'receipt.voided');assert.equal(db.state.events.at(-1).details.reason,'Wrong donor name');

  const mark2=db.mark();
  const replacement=await service.reissueReceipt({...base(),receiptId:prepared.receiptId,reason:'Corrected name',profileVersion:1,...cashExtras});
  assert.deepEqual(db.since(mark2).filter(c=>c.tag).map(c=>c.tag),['membership:active','gate:tenant','receipt:get','gift:lock','receipt:lock','receipt:annual-for-gift','receipt:issued-replacement','profile:latest','policy:in-force','allocation:list','party:get','receipt:insert','event:insert']);
  assert.equal(replacement.status,'prepared');assert.equal(replacement.priorReceiptId,prepared.receiptId);
  const reissueInsert=db.since(mark2).find(c=>c.tag==='receipt:insert');
  assert.equal(reissueInsert.values[9],prepared.receiptId);assert.equal(reissueInsert.values[10],'Corrected name');
  assert.deepEqual({a:db.state.events.at(-1).action,p:db.state.events.at(-1).details.priorReceiptId},{a:'receipt.reissue_prepared',p:prepared.receiptId});

  const second=await service.issueReceipt(issueInput(replacement));
  assert.equal(second.receiptNumber,'R-00000002');assert.equal(second.priorReceiptId,prepared.receiptId);
  assert.equal(db.state.counter.next_number,3);

  const listed=await service.listReceipts({...base('viewer'),giftId:GIFT});
  assert.deepEqual(listed.map(r=>r.receiptId).sort(),[prepared.receiptId,replacement.receiptId].sort());
  assert.equal((await service.listReceipts({...base('viewer'),status:'issued'})).length,1);
  const fetched=await service.getReceipt({...base('viewer'),receiptId:replacement.receiptId});
  assert.equal(fetched.receiptNumber,'R-00000002');
  await assert.rejects(()=>service.getReceipt({...base('viewer'),receiptId:randomUUID()}),code(PERSISTENCE_CODES.NOT_FOUND));
  assert.equal(db.state.events.every(e=>e.target_type==='receipt'),true);
});

test('eligibility matrix ported from the legacy receipts register',async()=>{
  const expectRefused=async(label,{gift={},allocations,party,profiles,input={},status})=>{
    const db=fakeDb({gifts:new Map([[GIFT,giftRow(gift)]]),...(allocations?{allocations:new Map([[GIFT,allocations]])}:{}),...(party?{parties:new Map([[PARTY,partyRow(party)]])}:{}),...(profiles?{profiles}:{})});
    const {service}=setup({db});
    await assert.rejects(()=>prepare(service,input),code(status),label);
    assert.equal(db.state.receipts.size,0,`${label}: nothing may be stored`);
    assert.equal(db.state.events.length,0,`${label}: no history for a refused prepare`);
    assert.equal(db.calls.at(-1).sql,'ROLLBACK',label);
  };
  await expectRefused('voided gift',{gift:{status:'voided'},status:PERSISTENCE_CODES.CONFLICT});
  await expectRefused('refunded gift',{gift:{status:'refunded'},status:PERSISTENCE_CODES.CONFLICT});
  await expectRefused('fee payment',{gift:{gift_type:'fee_payment'},status:PERSISTENCE_CODES.CONFLICT});
  await expectRefused('allocations short',{allocations:[{designation_id:D1,amount_cents:'9999'}],status:PERSISTENCE_CODES.INVALID});
  await expectRefused('allocations over',{allocations:[{designation_id:D1,amount_cents:'10001'}],status:PERSISTENCE_CODES.INVALID});
  await expectRefused('no allocations',{allocations:[],status:PERSISTENCE_CODES.INVALID});
  await expectRefused('zero allocation',{allocations:[{designation_id:D1,amount_cents:'10000'},{designation_id:D2,amount_cents:'0'}],status:PERSISTENCE_CODES.INVALID});
  await expectRefused('in-kind type with cash method',{gift:{gift_type:'in_kind',payment_method:'check'},input:{noncashDescription:'Laptop',benefitsAssessment:undefined,revenueClassification:undefined},status:PERSISTENCE_CODES.INVALID});
  // A merged record is no longer refused here: staff may receipt its existing gift, in the gift's own person.
  await expectRefused('no approved profile',{profiles:[],status:PERSISTENCE_CODES.CONFLICT});
  await expectRefused('stale profile version',{profiles:[profileRow({profile_version:1}),profileRow({profile_version:2})],status:PERSISTENCE_CODES.CONFLICT});
  await expectRefused('unknown profile version',{input:{profileVersion:7},status:PERSISTENCE_CODES.CONFLICT});
  await expectRefused('cash without assessment',{input:{benefitsAssessment:undefined,revenueClassification:undefined},status:PERSISTENCE_CODES.INVALID});
  await expectRefused('cash without classification',{input:{revenueClassification:undefined},status:PERSISTENCE_CODES.INVALID});
  await expectRefused('cash exchange payment',{input:{revenueClassification:'Exchange payment'},status:PERSISTENCE_CODES.CONFLICT});
  await expectRefused('cash benefits provided without description',{input:{benefitsAssessment:'Provided'},status:PERSISTENCE_CODES.INVALID});
  await expectRefused('cash benefits provided without value',{input:{benefitsAssessment:'Provided',benefitsDescription:'Dinner'},status:PERSISTENCE_CODES.INVALID});
  await expectRefused('cash none provided with a value',{input:{benefitValueCents:0},status:PERSISTENCE_CODES.INVALID});
  await expectRefused('cash with noncash description',{input:{noncashDescription:'Laptop'},status:PERSISTENCE_CODES.INVALID});
  await expectRefused('grant with extras',{gift:{gift_type:'grant'},input:{benefitsAssessment:undefined,revenueClassification:undefined,benefitsDescription:'x'},status:PERSISTENCE_CODES.INVALID});
  await expectRefused('employee giving with cash assessment',{gift:{gift_type:'employee_giving',payment_method:'payroll'},status:PERSISTENCE_CODES.INVALID});
  await expectRefused('in-kind without description',{gift:{gift_type:'in_kind',payment_method:'in_kind'},input:{benefitsAssessment:undefined,revenueClassification:undefined},status:PERSISTENCE_CODES.INVALID});
  await expectRefused('in-kind with benefit value',{gift:{gift_type:'in_kind',payment_method:'in_kind'},input:{benefitsAssessment:undefined,revenueClassification:undefined,noncashDescription:'Laptop',benefitValueCents:5},status:PERSISTENCE_CODES.INVALID});
  await expectRefused('sponsorship without benefits description',{gift:{gift_type:'sponsorship'},input:{benefitsAssessment:undefined,revenueClassification:undefined,benefitValueCents:0},status:PERSISTENCE_CODES.INVALID});
  await expectRefused('sponsorship without benefit value',{gift:{gift_type:'sponsorship'},input:{benefitsAssessment:undefined,revenueClassification:undefined,benefitsDescription:'Logo'},status:PERSISTENCE_CODES.INVALID});
  await expectRefused('sponsorship with noncash',{gift:{gift_type:'sponsorship'},input:{benefitsAssessment:undefined,revenueClassification:undefined,benefitsDescription:'Logo',benefitValueCents:0,noncashDescription:'x'},status:PERSISTENCE_CODES.INVALID});

  const missing=fakeDb({gifts:new Map()});
  await assert.rejects(()=>prepare(setup({db:missing}).service),code(PERSISTENCE_CODES.NOT_FOUND));
  const noParty=fakeDb({parties:new Map()});
  await assert.rejects(()=>prepare(setup({db:noParty}).service),code(PERSISTENCE_CODES.NOT_FOUND));
});

test('eligible gift types: in-kind is valued at zero, sponsorship allows an explicit zero benefit value, cash with disclosed benefits',async()=>{
  const inKind=fakeDb({gifts:new Map([[GIFT,giftRow({gift_type:'in_kind',payment_method:'in_kind'})]])});
  const kind=await setup({db:inKind}).service.prepareReceipt({...base(),giftId:GIFT,profileVersion:1,noncashDescription:'Ten laptops'});
  assert.equal(kind.monetaryCents,0);assert.equal(kind.snapshot.noncashDescription,'Ten laptops');assert.equal(kind.snapshot.benefits,null);
  assert.equal(inKind.calls.find(c=>c.tag==='receipt:insert').values[7],0);

  const sponsor=fakeDb({gifts:new Map([[GIFT,giftRow({gift_type:'sponsorship',payment_method:'check'})]])});
  const sp=await setup({db:sponsor}).service.prepareReceipt({...base(),giftId:GIFT,profileVersion:1,benefitsDescription:'Logo on banner',benefitValueCents:0});
  assert.equal(sp.monetaryCents,10000);assert.deepEqual(sp.snapshot.benefits,{description:'Logo on banner',valueCents:0});assert.equal(sp.snapshot.noncashDescription,null);

  const cash=await prepare(setup().service,{benefitsAssessment:'Provided',benefitsDescription:'Gala dinner',benefitValueCents:5000});
  assert.equal(cash.snapshot.benefits.assessment,'Provided');assert.equal(cash.snapshot.benefits.valueCents,5000);assert.equal(cash.snapshot.benefits.description,'Gala dinner');
  const none=await prepare(setup().service);
  assert.equal(none.snapshot.benefits.valueCents,0);assert.equal(none.snapshot.benefits.assessment,'None provided');
  // The organization's approved receipt wording is frozen with the receipt, so no fixed tax line is added beside it.
  assert.equal('taxDeductibility' in none.snapshot,false);
});

test('a draft reviewed before the fixed tax line was removed still issues exactly as reviewed',async()=>{
  const {db,service}=setup();
  const prepared=await prepare(service),row=db.state.receipts.get(prepared.receiptId);
  const earlier={...prepared.snapshot,taxDeductibility:'Not determined'};
  Object.assign(row,{snapshot:JSON.stringify(earlier),snapshot_sha256:receiptSnapshotSha256(earlier)});
  const issued=await service.issueReceipt(issueInput({...prepared,snapshotSha256:row.snapshot_sha256}));
  assert.equal(issued.status,'issued');assert.deepEqual(issued.snapshot,earlier);assert.equal(issued.snapshotSha256,row.snapshot_sha256);
});

test('issue refuses a digest mismatch, stale version, repeated issue, future or early dates and wrong channel confirmations',async()=>{
  const {db,service}=setup();
  const prepared=await prepare(service);
  const mark=db.mark();
  await assert.rejects(()=>service.issueReceipt(issueInput(prepared,{snapshotSha256:'0'.repeat(64)})),code(PERSISTENCE_CODES.CONFLICT));
  await assert.rejects(()=>service.issueReceipt(issueInput(prepared,{expectedVersion:9})),code(PERSISTENCE_CODES.CONFLICT));
  await assert.rejects(()=>service.issueReceipt(issueInput(prepared,{issueDate:'2026-12-12'})),code(PERSISTENCE_CODES.INVALID));
  await assert.rejects(()=>service.issueReceipt(issueInput(prepared,{issueDate:'2026-11-30'})),code(PERSISTENCE_CODES.INVALID));
  await assert.rejects(()=>service.issueReceipt(issueInput(prepared,{issueDate:'2026-02-30'})),code(PERSISTENCE_CODES.INVALID));
  await assert.rejects(()=>service.issueReceipt(issueInput(prepared,{issueDate:'12/10/2026'})),code(PERSISTENCE_CODES.INVALID));
  await assert.rejects(()=>service.issueReceipt(issueInput(prepared,{channel:'email'})),code(PERSISTENCE_CODES.INVALID));
  await assert.rejects(()=>service.issueReceipt(issueInput(prepared,{printed:false})),code(PERSISTENCE_CODES.INVALID));
  await assert.rejects(()=>service.issueReceipt(issueInput(prepared,{handSigned:false})),code(PERSISTENCE_CODES.INVALID));
  await assert.rejects(()=>service.issueReceipt(issueInput(prepared,{handSigned:undefined})),code(PERSISTENCE_CODES.INVALID));
  await assert.rejects(()=>service.issueReceipt(issueInput(prepared,{snapshotSha256:'XYZ'})),code(PERSISTENCE_CODES.INVALID));
  assert.equal(db.since(mark).some(c=>c.tag==='counter:next'),false,'a refused issue must never consume a receipt number');
  assert.equal(db.state.counter,null);
  assert.equal(db.state.receipts.get(prepared.receiptId).status,'prepared');
  const today=await service.issueReceipt(issueInput(prepared,{issueDate:'2026-12-11'}));
  assert.equal(today.issueDate,'2026-12-11');
  await assert.rejects(()=>service.issueReceipt(issueInput(today,{expectedVersion:today.version})),code(PERSISTENCE_CODES.CONFLICT));
  assert.equal(db.state.counter.next_number,2);
});

test('issue is refused when the stored snapshot no longer matches its hash or the sources changed after preparation',async()=>{
  const tampered=setup();
  const prepared=await prepare(tampered.service);
  const row=tampered.db.state.receipts.get(prepared.receiptId);
  row.snapshot=JSON.stringify({...JSON.parse(row.snapshot),monetaryCents:999999});
  await assert.rejects(()=>tampered.service.issueReceipt(issueInput(prepared)),code(PERSISTENCE_CODES.UNAVAILABLE));
  await assert.rejects(()=>tampered.service.getReceipt({...base('viewer'),receiptId:prepared.receiptId}),code(PERSISTENCE_CODES.UNAVAILABLE));

  const changedGift=setup();
  const p2=await prepare(changedGift.service);
  changedGift.db.state.gifts.set(GIFT,giftRow({amount_cents:'12000'}));
  changedGift.db.state.allocations.set(GIFT,[{designation_id:D1,amount_cents:'12000'}]);
  await assert.rejects(()=>changedGift.service.issueReceipt(issueInput(p2)),code(PERSISTENCE_CODES.CONFLICT));
  assert.equal(changedGift.db.state.counter,null);

  const voidedGift=setup();
  const p3=await prepare(voidedGift.service);
  voidedGift.db.state.gifts.set(GIFT,giftRow({status:'voided'}));
  await assert.rejects(()=>voidedGift.service.issueReceipt(issueInput(p3)),code(PERSISTENCE_CODES.CONFLICT));

  const newProfile=setup();
  const p4=await prepare(newProfile.service);
  newProfile.db.state.profiles.push(profileRow({profile_version:2}));
  await assert.rejects(()=>newProfile.service.issueReceipt(issueInput(p4)),code(PERSISTENCE_CODES.CONFLICT));

  const renamed=setup();
  const p5=await prepare(renamed.service);
  renamed.db.state.parties.set(PARTY,partyRow({display_name:'Ada King'}));
  await assert.rejects(()=>renamed.service.issueReceipt(issueInput(p5)),code(PERSISTENCE_CODES.CONFLICT));
});

test('numbering is tenant-gapless through one counter UPDATE and honours a configured prefix',async()=>{
  const {db,service}=setup();
  db.state.gifts.set(GIFT2,giftRow({gift_id:GIFT2,external_ref:null}));db.state.allocations.set(GIFT2,allocRows());
  const a=await service.issueReceipt(issueInput(await prepare(service)));
  const b=await service.issueReceipt(issueInput(await prepare(service,{giftId:GIFT2})));
  assert.deepEqual([a.receiptNumber,b.receiptNumber],['R-00000001','R-00000002']);
  const ensure=db.calls.find(c=>c.tag==='counter:ensure'),next=db.calls.find(c=>c.tag==='counter:next');
  assert.match(ensure.sql,/INSERT INTO fundraising_receipt_counters\(tenant_id,prefix,next_number\)/);assert.match(ensure.sql,/ON CONFLICT \(tenant_id\) DO NOTHING/);assert.deepEqual(ensure.values,[T]);
  assert.match(next.sql,/UPDATE fundraising_receipt_counters\s+SET next_number=next_number\+1\s+WHERE tenant_id=\$1\s+RETURNING/);assert.deepEqual(next.values,[T]);
  assert.equal(db.calls.filter(c=>/fundraising_receipt_counters/.test(c.sql)&&!/INSERT/.test(c.sql)&&!/UPDATE/.test(c.sql)).length,0,'the counter is never read separately');

  const custom=setup();
  custom.db.state.counter={prefix:'ACME-',next_number:41};
  const c=await custom.service.issueReceipt(issueInput(await prepare(custom.service)));
  assert.equal(c.receiptNumber,'ACME-00000041');assert.equal(custom.db.state.counter.next_number,42);
});

test('one issued receipt per gift: pre-check conflict and unique violation 23505 mapped to CONFLICT with the number rolled back',async()=>{
  const {db,service}=setup();
  const first=await prepare(service),second=await prepare(service);
  await service.issueReceipt(issueInput(first));
  const mark=db.mark();
  await assert.rejects(()=>service.issueReceipt(issueInput(second)),code(PERSISTENCE_CODES.CONFLICT));
  assert.equal(db.since(mark).some(c=>c.tag==='counter:next'||c.tag==='receipt:issue'),false,'the pre-check refuses before any number is drawn');
  assert.equal(db.state.counter.next_number,2,'the pre-check refusal consumes no number');

  const race=setup();
  const a=await prepare(race.service),b=await prepare(race.service);
  // The pre-check sees no issued receipt; a competing issue lands before our UPDATE and the partial unique index fires.
  race.db.state.hooks.beforeIssueUpdate=()=>{race.db.state.hooks.beforeIssueUpdate=null;Object.assign(race.db.state.receipts.get(a.receiptId),{status:'issued',receipt_number:'R-00000099',version:2});};
  await assert.rejects(()=>race.service.issueReceipt(issueInput(b)),code(PERSISTENCE_CODES.CONFLICT));
  assert.equal(race.db.calls.at(-1).sql,'ROLLBACK');
  assert.equal(race.db.state.counter,null,'the counter row and increment are rolled back with the failed transaction');
  assert.equal(race.db.state.receipts.get(b.receiptId).status,'prepared');
  assert.equal(race.db.state.events.some(e=>e.action==='receipt.issued'),false);
});

test('void and reissue chain rules',async()=>{
  const {service}=setup();
  const prepared=await prepare(service);
  await assert.rejects(()=>service.voidReceipt({...base(),receiptId:prepared.receiptId,expectedVersion:1,reason:'Too early'}),code(PERSISTENCE_CODES.CONFLICT));
  await assert.rejects(()=>service.reissueReceipt({...base(),receiptId:prepared.receiptId,reason:'Not voided',profileVersion:1,...cashExtras}),code(PERSISTENCE_CODES.CONFLICT));
  const issued=await service.issueReceipt(issueInput(prepared));
  for(const reason of [undefined,'','   ','x'.repeat(2001)])await assert.rejects(()=>service.voidReceipt({...base(),receiptId:issued.receiptId,expectedVersion:2,reason}),code(PERSISTENCE_CODES.INVALID));
  await assert.rejects(()=>service.voidReceipt({...base(),receiptId:issued.receiptId,expectedVersion:1,reason:'Stale'}),code(PERSISTENCE_CODES.CONFLICT));
  const voided=await service.voidReceipt({...base(),receiptId:issued.receiptId,expectedVersion:2,reason:'Mistake'});
  await assert.rejects(()=>service.voidReceipt({...base(),receiptId:issued.receiptId,expectedVersion:3,reason:'Again'}),code(PERSISTENCE_CODES.CONFLICT));
  await assert.rejects(()=>service.voidReceipt({...base(),receiptId:randomUUID(),expectedVersion:1,reason:'Missing'}),code(PERSISTENCE_CODES.NOT_FOUND));

  await assert.rejects(()=>service.reissueReceipt({...base(),receiptId:voided.receiptId,reason:'',profileVersion:1,...cashExtras}),code(PERSISTENCE_CODES.INVALID));
  await assert.rejects(()=>service.reissueReceipt({...base(),receiptId:voided.receiptId,reason:'Need cash assessment again',profileVersion:1}),code(PERSISTENCE_CODES.INVALID));
  await assert.rejects(()=>service.reissueReceipt({...base(),receiptId:voided.receiptId,reason:'Old profile',profileVersion:5,...cashExtras}),code(PERSISTENCE_CODES.CONFLICT));
  const replacement=await service.reissueReceipt({...base(),receiptId:voided.receiptId,reason:'Fix',profileVersion:1,...cashExtras});
  assert.equal(replacement.priorReceiptId,voided.receiptId);assert.equal(replacement.giftId,GIFT);
  const issuedReplacement=await service.issueReceipt(issueInput(replacement));
  assert.equal(issuedReplacement.status,'issued');
  await assert.rejects(()=>service.reissueReceipt({...base(),receiptId:voided.receiptId,reason:'Again',profileVersion:1,...cashExtras}),code(PERSISTENCE_CODES.CONFLICT));

  // A second prepared replacement for the same voided original cannot be issued while the first replacement is active, nor after.
  const later=setup();
  const p=await prepare(later.service);
  const i=await later.service.issueReceipt(issueInput(p));
  const v=await later.service.voidReceipt({...base(),receiptId:i.receiptId,expectedVersion:2,reason:'Oops'});
  const r1=await later.service.reissueReceipt({...base(),receiptId:v.receiptId,reason:'First',profileVersion:1,...cashExtras});
  const r2=await later.service.reissueReceipt({...base(),receiptId:v.receiptId,reason:'Second',profileVersion:1,...cashExtras});
  await later.service.issueReceipt(issueInput(r1));
  await assert.rejects(()=>later.service.issueReceipt(issueInput(r2)),code(PERSISTENCE_CODES.CONFLICT));
});

test('a prepared replacement cannot be issued until its original is voided',async()=>{
  const {db,service}=setup();
  const prepared=await prepare(service);
  const issued=await service.issueReceipt(issueInput(prepared));
  const replacement=await prepare(service);
  Object.assign(db.state.receipts.get(replacement.receiptId),{prior_receipt_id:issued.receiptId});
  await assert.rejects(()=>service.issueReceipt(issueInput(replacement)),code(PERSISTENCE_CODES.CONFLICT));
});

test('role matrix: viewers read only, staff run the lifecycle, strangers do nothing',async()=>{
  const {db,service}=setup();
  const prepared=await prepare(service);
  const issued=await service.issueReceipt(issueInput(prepared));
  for(const role of ['viewer','stranger',undefined,'']){
    const mark=db.mark();
    await assert.rejects(()=>prepare(service,{actorRole:role}),code(PERSISTENCE_CODES.ISOLATION));
    await assert.rejects(()=>service.issueReceipt(issueInput(prepared,{actorRole:role})),code(PERSISTENCE_CODES.ISOLATION));
    await assert.rejects(()=>service.voidReceipt({tenantId:T,actorRole:role,actorIdentityId:ACTOR,receiptId:issued.receiptId,expectedVersion:2,reason:'x'}),code(PERSISTENCE_CODES.ISOLATION));
    await assert.rejects(()=>service.reissueReceipt({tenantId:T,actorRole:role,actorIdentityId:ACTOR,receiptId:issued.receiptId,reason:'x',profileVersion:1,...cashExtras}),code(PERSISTENCE_CODES.ISOLATION));
    assert.equal(db.since(mark).length,0,`${role}: a refused role must not reach the database`);
  }
  for(const role of ['viewer','staff','admin','owner']){
    assert.equal((await service.getReceipt({...base(role),receiptId:issued.receiptId})).receiptNumber,'R-00000001');
    assert.equal((await service.listReceipts({...base(role)})).length,1);
    assert.ok(await service.getReceiptProfile(base(role)));
  }
  await assert.rejects(()=>service.getReceipt({...base('stranger'),receiptId:issued.receiptId}),code(PERSISTENCE_CODES.ISOLATION));
  await assert.rejects(()=>service.listReceipts({...base('stranger')}),code(PERSISTENCE_CODES.ISOLATION));
  for(const role of ['staff','admin','owner']){
    const p=await prepare(service,{actorRole:role});
    assert.equal(p.status,'prepared');
  }
});

test('both fundraising and core must authorize: reads need read, writes need write',async()=>{
  const cases=[
    ['fundraising disabled',{fundraising:{read:false,write:false}}],
    ['core disabled',{core:{read:false,write:false}}]
  ];
  for(const [label,config] of cases){
    const {db,service}=setup({moduleConfig:config});
    await assert.rejects(()=>prepare(service),code(PERSISTENCE_CODES.ISOLATION),label);
    await assert.rejects(()=>service.getReceipt({...base(),receiptId:randomUUID()}),code(PERSISTENCE_CODES.ISOLATION),label);
    await assert.rejects(()=>service.listReceipts(base()),code(PERSISTENCE_CODES.ISOLATION),label);
    await assert.rejects(()=>service.getReceiptProfile(base()),code(PERSISTENCE_CODES.ISOLATION),label);
    assert.equal(db.calls.length,0,`${label}: no SQL may run`);
  }
  const suspended=setup({moduleConfig:{fundraising:{read:true,write:false}}});
  await assert.rejects(()=>prepare(suspended.service),code(PERSISTENCE_CODES.ISOLATION));
  await assert.rejects(()=>suspended.service.issueReceipt(issueInput({receiptId:randomUUID(),version:1,snapshotSha256:'a'.repeat(64)})),code(PERSISTENCE_CODES.ISOLATION));
  await assert.rejects(()=>suspended.service.voidReceipt({...base(),receiptId:randomUUID(),expectedVersion:1,reason:'x'}),code(PERSISTENCE_CODES.ISOLATION));
  await assert.rejects(()=>suspended.service.reissueReceipt({...base(),receiptId:randomUUID(),reason:'x',profileVersion:1}),code(PERSISTENCE_CODES.ISOLATION));
  await assert.rejects(()=>suspended.service.approveReceiptProfile({...base('owner'),organizationName:'A',address:'B',taxIdentifier:'C',signatureLabel:'D',customFooter:'',approved:true,expectedProfileVersion:1}),code(PERSISTENCE_CODES.ISOLATION));
  assert.equal(suspended.db.calls.length,0);
  assert.equal(await suspended.service.getReceiptProfile(base('viewer')).then(p=>p.profileVersion),1,'reads keep working while the pack is suspended');
  assert.deepEqual(suspended.moduleService.calls.slice(-2).map(c=>[c.code,c.action,c.tenantId]),[['fundraising','read',T],['core','read',T]]);

  const writes=setup();
  await prepare(writes.service);
  assert.deepEqual(writes.moduleService.calls.map(c=>`${c.code}:${c.action}`),['fundraising:write','core:write']);
});

test('input validation rejects malformed identifiers before any SQL runs',async()=>{
  const {db,service}=setup();
  await assert.rejects(()=>prepare(service,{giftId:'not-a-uuid'}),code(PERSISTENCE_CODES.INVALID));
  await assert.rejects(()=>prepare(service,{profileVersion:0}),code(PERSISTENCE_CODES.INVALID));
  await assert.rejects(()=>prepare(service,{profileVersion:1.5}),code(PERSISTENCE_CODES.INVALID));
  await assert.rejects(()=>prepare(service,{benefitsAssessment:'Maybe'}),code(PERSISTENCE_CODES.INVALID));
  await assert.rejects(()=>prepare(service,{revenueClassification:'Other'}),code(PERSISTENCE_CODES.INVALID));
  await assert.rejects(()=>prepare(service,{noncashDescription:'bad\u0000text'}),code(PERSISTENCE_CODES.INVALID));
  await assert.rejects(()=>prepare(service,{benefitValueCents:-1}),code(PERSISTENCE_CODES.INVALID));
  await assert.rejects(()=>prepare(service,{tenantId:'nope'}),code(PERSISTENCE_CODES.INVALID));
  await assert.rejects(()=>prepare(service,{actorIdentityId:'nope'}),code(PERSISTENCE_CODES.INVALID));
  await assert.rejects(()=>service.getReceipt({...base(),receiptId:'nope'}),code(PERSISTENCE_CODES.INVALID));
  await assert.rejects(()=>service.listReceipts({...base(),status:'archived'}),code(PERSISTENCE_CODES.INVALID));
  await assert.rejects(()=>service.listReceipts({...base(),limit:101}),code(PERSISTENCE_CODES.INVALID));
  assert.equal(db.calls.length,0);
});

test('every statement carries an explicit tenant predicate and tenant-first bind',async()=>{
  const {db,service}=setup();
  db.state.profiles=[];
  await service.approveReceiptProfile({...base('owner'),organizationName:'Hope',address:'1 Main',taxIdentifier:'12',signatureLabel:'T',customFooter:'',approved:true,expectedProfileVersion:0});
  const prepared=await prepare(service);
  const issued=await service.issueReceipt(issueInput(prepared));
  const voided=await service.voidReceipt({...base(),receiptId:issued.receiptId,expectedVersion:2,reason:'Test'});
  const replacement=await service.reissueReceipt({...base(),receiptId:voided.receiptId,reason:'Test',profileVersion:1,...cashExtras});
  await service.issueReceipt(issueInput(replacement));
  await service.listReceipts({...base('viewer'),partyId:PARTY,status:'issued',giftId:GIFT});
  await service.getReceipt({...base('viewer'),receiptId:replacement.receiptId});
  await service.getReceiptProfile(base('viewer'));
  const business=db.calls.filter(c=>c.tag&&!['membership:active','gate:tenant'].includes(c.tag));
  assert.ok(business.length>25);
  for(const call of business){
    assert.equal(call.values[0],T,`${call.tag}: tenant must be the first bind`);
    const inserts=/^\/\*[\w:-]+\*\/\s*INSERT INTO\s+\w+\s*\(tenant_id,/.test(call.sql);
    assert.ok(inserts||/\btenant_id\s*=\s*\$1\b/.test(call.sql),`${call.tag}: statement lacks a tenant_id predicate`);
    if(/\bFROM\s+(\w+)/.test(call.sql)&&/\bJOIN\b/.test(call.sql))assert.fail(`${call.tag}: joins need their own tenant predicate review`);
  }
  for(const call of db.calls.filter(c=>c.tag==='membership:active'))assert.equal(call.values[0],T);
  assert.equal(db.state.events.length,db.calls.filter(c=>c.tag==='event:insert').length);
});

test('actor identity must be an active member of the tenant',async()=>{
  const db=fakeDb();
  const original=db.pool.withTransaction.bind(db.pool);
  db.pool.withTransaction=(tenant,fn)=>original(tenant,session=>fn({query:(sql,values)=>String(sql).includes('/*membership:active*/')?Promise.resolve(rows([{active:false}])):session.query(sql,values)}));
  const {service}=setup({db});
  await assert.rejects(()=>prepare(service,{actorIdentityId:OTHER_ACTOR}),code(PERSISTENCE_CODES.ISOLATION));
  assert.equal(db.state.receipts.size,0);
});

test('a failed write rolls back events and counter together',async()=>{
  const {db,service}=setup();
  const prepared=await prepare(service);
  const eventsBefore=db.state.events.length;
  db.state.hooks.beforeIssueUpdate=()=>{throw Object.assign(new Error('connection reset'),{code:'08006'});};
  await assert.rejects(()=>service.issueReceipt(issueInput(prepared)));
  assert.equal(db.state.events.length,eventsBefore);
  assert.equal(db.state.counter===null||db.state.counter.next_number===1,true);
  assert.equal(db.calls.at(-1).sql,'ROLLBACK');
});

test('a gift covered by a prepared or issued annual receipt cannot be receipted individually: prepare, issue and reissue all refuse before drawing a number',async()=>{
  const {db,service}=setup();
  const first=await prepare(service);
  const issued=await service.issueReceipt(issueInput(first));
  const voided=await service.voidReceipt({...base(),receiptId:issued.receiptId,expectedVersion:issued.version,reason:'Test'});
  const second=await prepare(service,{});
  const annualReceiptId=randomUUID();
  for(const status of ['prepared','issued']){
    db.state.annualCover=[{annualReceiptId,giftId:GIFT,status}];
    const mark=db.mark();
    await assert.rejects(()=>prepare(service),code(PERSISTENCE_CODES.CONFLICT));
    assert.equal(db.since(mark).some(c=>c.tag==='receipt:insert'),false,`prepare refuses before inserting (${status})`);
    const mark2=db.mark();
    await assert.rejects(()=>service.issueReceipt(issueInput(second)),code(PERSISTENCE_CODES.CONFLICT));
    assert.equal(db.since(mark2).some(c=>c.tag==='counter:next'||c.tag==='receipt:issue'),false,`issue refuses before a number is drawn (${status})`);
    const mark3=db.mark();
    await assert.rejects(()=>service.reissueReceipt({...base(),receiptId:voided.receiptId,reason:'Test',profileVersion:1,...cashExtras}),code(PERSISTENCE_CODES.CONFLICT));
    assert.equal(db.since(mark3).some(c=>c.tag==='receipt:insert'),false,`reissue refuses before inserting (${status})`);
  }
  db.state.annualCover=[{annualReceiptId,giftId:GIFT,status:'voided'}];
  await prepare(service);
  const check=db.calls.find(c=>c.tag==='receipt:annual-for-gift');
  assert.deepEqual(check.values,[T,GIFT]);
  assert.match(check.sql,/status IN \('prepared','issued'\)/);
  assert.doesNotMatch(check.sql,/\bJOIN\b/);
});

test('profile approval succeeds but warns, field by field, about printed text a PDF cannot draw',async()=>{
  const {db,service}=setup();
  db.state.profiles=[];
  const body={organizationName:'Hope',address:'1 Main',taxIdentifier:'12',signatureLabel:'Treasurer',customFooter:'',approved:true};
  const plain=await service.approveReceiptProfile({...base('owner'),...body,expectedProfileVersion:0});
  assert.deepEqual(plain.warnings,[]);
  const footer=await service.approveReceiptProfile({...base('owner'),...body,customFooter:'Thank you 😀',expectedProfileVersion:1});
  assert.equal(footer.profileVersion,2);assert.equal(footer.customFooter,'Thank you 😀');
  assert.equal(footer.warnings.length,1);assert.match(footer.warnings[0],/^Receipt footer .*PDF download is not available/);
  const every=await service.approveReceiptProfile({...base('owner'),...body,organizationName:'תקווה',address:'1 Main\n東京',taxIdentifier:'رقم',signatureLabel:'גזבר',customFooter:'תודה',expectedProfileVersion:2});
  assert.deepEqual(every.warnings.map(warning=>warning.split(' cannot ')[0]),['Organization name','Address','Tax identifier','Signature label','Receipt footer']);
});

test('policy approval succeeds but warns about wording a PDF cannot draw',async()=>{
  const {db,service}=setup();
  db.state.policies=[];
  const body={jurisdictionCode:'IL',receiptWording:'Thank you.',statementWording:'Thank you.',statementTitle:'Giving statement',includeReceiptedGifts:true,effectiveFrom:'2026-01-01',approvalReference:'SYN',approved:true};
  assert.deepEqual((await service.approveReceiptPolicy({...base('owner'),...body,expectedVersion:0})).warnings,[]);
  const saved=await service.approveReceiptPolicy({...base('owner'),...body,statementWording:'תודה',statementTitle:'感謝',expectedVersion:1});
  assert.equal(saved.policyVersion,2);assert.equal(saved.statementWording,'תודה');
  assert.deepEqual(saved.warnings.map(warning=>warning.split(' cannot ')[0]),['Statement wording','Statement title']);
});
