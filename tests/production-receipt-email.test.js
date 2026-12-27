import test from 'node:test';
import assert from 'node:assert/strict';
import {canonicalJson,sha256,PERSISTENCE_CODES} from '../server/persistence/contract.js';
import {createFundraisingDocumentService,EMAILS_PER_DOCUMENT_PER_DAY} from '../server/production/fundraisingDocuments.js';

const tenantId='11111111-1111-4111-8111-111111111111',actorIdentityId='22222222-2222-4222-8222-222222222222',documentId='33333333-3333-4333-8333-333333333333';
const contactId='44444444-4444-4444-8444-444444444444',content=Buffer.from('%PDF-synthetic'),snapshot={profile:{organizationName:'Harbor Trust'}};
const who={kind:'receipt',documentId,tenantId,actorIdentityId,actorRole:'staff'};

function fixture({status='issued',contacts=[{contact_id:contactId,email:'donor@example.test',is_primary:true}],sentToday=0,deliver,allowed=()=>true,kindRow={}}={}){
 const seen={events:[],sent:[],order:[]};
 const session={async query(sql,params){
  if(sql.includes('active_membership'))return {rows:[{active:true}]};
  if(sql.includes('FROM fundraising_receipts')||sql.includes('FROM fundraising_annual_receipts'))
   return {rows:[{status,receipt_number:'R-00000001',party_id:'party',snapshot,snapshot_sha256:sha256(canonicalJson(snapshot)),issued_on:'2026-03-01',...kindRow}]};
  if(sql.includes('FROM fundraising_document_files'))return {rows:[{content:content.toString('base64'),content_sha256:sha256(content),snapshot_sha256:sha256(canonicalJson(snapshot)),renderer_version:'v'}]};
  if(sql.includes('FROM contact_points'))return {rows:contacts};
  if(sql.includes('count(*)'))return {rows:[{count:sentToday}]};
  if(sql.includes('INSERT INTO fundraising_events')){seen.events.push({action:params.find(value=>String(value).startsWith('document.'))??sql.match(/'(document\.[a-z_]+)'/)?.[1],details:JSON.parse(params.find(value=>String(value).startsWith('{')))});seen.order.push('record');}
  return {rows:[]};
 }};
 const service=createFundraisingDocumentService({tenantPool:{withTransaction:async(tenant,work)=>work(session)},
  moduleService:{authorize:async({code,action})=>({allowed:allowed(code,action)})},
  deliver:deliver===null?null:async message=>{seen.order.push('send');seen.sent.push(message);if(deliver)await deliver(message);}});
 return {service,seen};
}
const actions=seen=>seen.events.map(event=>event.action);
const conflict=pattern=>error=>error.code===PERSISTENCE_CODES.CONFLICT&&pattern.test(error.message);

test('staff see the donor address on file, then the stored PDF goes to it and both are recorded',async()=>{
 const f=fixture();
 assert.equal(f.service.emailEnabled,true);
 assert.deepEqual(await f.service.recipient(who),{contactId,email:'donor@example.test'});
 assert.deepEqual(f.seen.events,[]);
 assert.deepEqual(await f.service.email({...who,contactId}),{email:'donor@example.test'});
 assert.deepEqual(f.seen.sent,[{email:'donor@example.test',organizationName:'Harbor Trust',receiptNumber:'R-00000001',content,filename:'receipt-R-00000001.pdf'}]);
 assert.deepEqual(f.seen.order,['record','send','record'],'the attempt is on record before anything leaves');
 assert.deepEqual(actions(f.seen),['document.email_requested','document.emailed']);
 assert.ok(!JSON.stringify(f.seen.events).includes('donor@example.test'),'history holds the contact ID, not the address');
});

test('nothing is sent without a usable address, or to one the sender did not confirm',async()=>{
 for(const contacts of [[],[{contact_id:contactId,email:'a@example.test, b@example.test',is_primary:true}],
  [{contact_id:contactId,email:'a@example.test',is_primary:false},{contact_id:documentId,email:'b@example.test',is_primary:false}]]){
  const f=fixture({contacts});
  assert.deepEqual(await f.service.recipient(who),{contactId:null,email:null});
  await assert.rejects(f.service.email({...who,contactId}),conflict(/email address/));
  assert.deepEqual([f.seen.sent,f.seen.events],[[],[]]);
 }
 const f=fixture();
 await assert.rejects(f.service.email({...who,contactId:documentId}),conflict(/changed/));
 assert.deepEqual([f.seen.sent,f.seen.events],[[],[]]);
});

test('a receipt that is not issued, a statement, a viewer and a suspended pack send nothing',async()=>{
 for(const [options,input] of [[{status:'voided'},{}],[{status:'prepared'},{}],[{},{kind:'statement'}],[{},{actorRole:'viewer'}],[{allowed:(code,action)=>action!=='write'},{}]]){
  const f=fixture(options);
  await assert.rejects(f.service.email({...who,contactId,...input}));
  assert.deepEqual([f.seen.sent,f.seen.events],[[],[]]);
 }
});

test('one receipt is emailed at most a few times a day',async()=>{
 const f=fixture({sentToday:EMAILS_PER_DOCUMENT_PER_DAY});
 await assert.rejects(f.service.email({...who,contactId}),conflict(/today/));
 assert.deepEqual(f.seen.sent,[]);
});

test('a send the provider refuses is recorded as failed and reported without its reason',async()=>{
 const f=fixture({deliver:async()=>{throw new Error('donor@example.test is suppressed');}});
 await assert.rejects(f.service.email({...who,contactId}),error=>error.code===PERSISTENCE_CODES.UNAVAILABLE&&!error.message.includes('suppressed'));
 assert.deepEqual(actions(f.seen),['document.email_requested','document.email_failed']);
});

test('without a mail setting the service says email is off',async()=>{
 const f=fixture({deliver:null});
 assert.equal(f.service.emailEnabled,false);
 await assert.rejects(f.service.email({...who,contactId}));
 assert.deepEqual(f.seen.events,[]);
});
