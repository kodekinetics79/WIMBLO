import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {sha256} from '../../server/persistence/contract.js';
import {normalizeGiftInput} from '../../server/production/fundraisingRules.js';
import {inspectGiftImport,postGiftImport} from '../../server/production/fundraisingImportLedger.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const base='/api/fundraising';
async function login(t,origin,{email,password,secret}){
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const {challengeToken}=await (await client.post('/api/auth/login',{data:{email,password}})).json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}});
 assert.equal(verified.status(),200);
 const {csrfToken}=await verified.json();
 return async(path,data,expected=201,method='POST')=>{
  const response=await client.fetch(path,{method,data,headers:{'X-CSRF-Token':csrfToken}});
  assert.equal(response.status(),expected,method+' '+path);
  return response.json();
 };
}

test('migration 74 refuses forged split facts at direct SQL insertion and retains corrected and legacy history on owner restore',async t=>{
 const {origin,accounts,tenantPool,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),{includeFundraising:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a,{identityId}=a.owner;
 const [owner,other]=await Promise.all([login(t,origin,a.owner),login(t,origin,b.owner)]);
 for(const actor of [owner,other])await actor(base+'/settings',{baseCurrency:'USD',fiscalYearStartMonth:7,acknowledgementTaskEnabled:false,expectedVersion:0},200,'PUT');
 const {party:{partyId}}=await owner('/api/crm/people',{firstName:'Guard',lastName:'Donor',displayName:'Guard Donor',status:'active'});
 const fund=async(actor,name,accountCode)=>(await actor(base+'/designations',{name,accountCode})).designation.designationId;
 const one=await fund(owner,'Education','4000'),two=await fund(owner,'Services','4001'),three=await fund(owner,'Outreach','4002'),foreign=await fund(other,'Foreign','4000');
 const {campaign:{campaignId}}=await owner(base+'/campaigns',{name:'Original appeal',campaignType:'annual'});
 const bind=(db,actor=identityId)=>db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
 const fixture=async(split=true)=>{
  const batchId=randomUUID(),reviewToken=sha256(randomUUID()),sourceHash=sha256(randomUUID()),stamp=new Date().toISOString();
  const gift=normalizeGiftInput({externalRef:'guard-'+randomUUID(),partyId,giftDate:'2025-07-05',amountCents:125,currency:'USD',giftType:'cash',
   paymentMethod:'check',giftKind:'one_time',campaignId,allocations:split?[{designationId:one,amountCents:100},{designationId:two,amountCents:25}]:[{designationId:one,amountCents:125}]});
  return tenantPool.withTransaction(tenantId,async db=>{
   await bind(db);
   const review=await inspectGiftImport(db,{tenantId,gifts:[gift]});
   // This deliberately stops short of the normal immutable batch insert, so
   // individual guard failures cannot be masked by the duplicate-batch check.
   const giftIds=await postGiftImport(db,{tenantId,identityId,gifts:[gift],batchId,stamp});
   return {batchId,reviewToken,sourceHash,summary:{...review,committed:true,count:1,totalCents:125,currency:'USD',
    receiptCount:0,reviewToken,replayed:false,batchId,giftIds}};
  });
 };
 const insert=(db,fixture,summary=fixture.summary)=>db.query(
  'INSERT INTO fundraising_gift_imports(tenant_id,batch_id,actor_identity_id,source_sha256,review_token,summary) VALUES($1,$2,$3,$4,$5,$6::jsonb)',
  [tenantId,fixture.batchId,identityId,fixture.sourceHash,fixture.reviewToken,JSON.stringify(summary)]);
 const attempt=(fixture,summary=fixture.summary,actor=identityId)=>tenantPool.withTransaction(tenantId,async db=>{
  await bind(db,actor);return insert(db,fixture,summary);
 });
 const reject=(promise,code='23514')=>assert.rejects(promise,e=>e.detail?.pgCode===code);
 const pending=await fixture();
 const modified=mutate=>{
  const doc=structuredClone(pending.summary);
  mutate(doc.rows[0],doc);
  if(Array.isArray(doc.rows[0].allocations))doc.rows[0].allocations.sort((a,b)=>a.designationId.localeCompare(b.designationId));
  return doc;
 };
 const matchTotals=(row,doc)=>{doc.designations=row.allocations.map(a=>({...a}));};
 for(const forge of [
  // Equal total, wrong amounts; exact expected/actual sets must differ.
  (row,doc)=>{row.allocations[0].amountCents--;row.allocations[1].amountCents++;matchTotals(row,doc);},
  // Equal total, extra known or foreign designation replacing a real line.
  (row,doc)=>{row.allocations[1].designationId=three;matchTotals(row,doc);},
  (row,doc)=>{row.allocations[1].designationId=foreign;matchTotals(row,doc);},
  (row,doc)=>{const first=row.allocations[0];row.allocations=[{...first,amountCents:125}];matchTotals(row,doc);},
  (row,doc)=>{row.allocations[1].designationId=row.allocations[0].designationId;matchTotals(row,doc);},
  (row,doc)=>{row.designationId=one;row.designationName='Education';},
  (row,doc)=>{row.allocations[0].name='Forged historical label';matchTotals(row,doc);},
  (row,doc)=>{doc.designations[0].name='False aggregate label';},
  (row,doc)=>{row.campaignName='False campaign';},
  (row,doc)=>{doc.designations.push({...doc.designations[0]});}
 ])await reject(attempt(pending,modified(forge)));
 await reject(attempt(pending,pending.summary,a.viewer.identityId),'42501');
 await attempt(pending);
 // Legacy scalar form still inserts through the exact same updated guard.
 const legacy=await fixture(false);assert.equal('allocations' in legacy.summary.rows[0],false);
 await attempt(legacy);

 // Correction advances the live version and changes the allocation breakdown;
 // a runtime insert is refused, but owner restore can retain the original
 // reviewed facts without comparing them to the later corrected ledger.
 const corrected=await fixture();
 const [giftId]=corrected.summary.giftIds;
 await owner(base+'/gifts/'+giftId+'/corrections',{expectedVersion:1,reason:'Guard restoration fixture',
   allocations:[{designationId:one,amountCents:90},{designationId:two,amountCents:35}]},200);
 await reject(attempt(corrected));
 const url=localDatabaseUrl();url.pathname='/'+database;
 const restore=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
 try{
  const bad=structuredClone(corrected.summary);bad.designations[0].name='Forged aggregate';
  await reject(restore.withAdminSession(db=>insert(db,corrected,bad)));
  await restore.withAdminSession(db=>insert(db,corrected));
 }finally{await restore.end();}
 const history=await owner(base+'/gift-imports/'+corrected.batchId,undefined,200,'GET');
 assert.deepEqual(history.original.rows,corrected.summary.rows);
 assert.equal(history.current.rows[0].changed,true);
 assert.equal(history.current.postedCents,125);
 assert.equal(history.current.rows[0].allocations.find(a=>a.designationId===one).amountCents,90);
});


test('migration 76 binds historical-pledge inserts to the trusted actor, freezes the creator and leaves owner restore available',async t=>{
 const {origin,accounts,tenantPool,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),{includeFundraising:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a,{identityId}=a.owner;
 const login=async(account)=>{
  const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
  t.after(()=>client.dispose());
  const {challengeToken}=await (await client.post('/api/auth/login',{data:{email:account.email,password:account.password}})).json();
  const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(account.secret)}});
  assert.equal(verified.status(),200);
  const {csrfToken}=await verified.json();
  return async(path,data,method='POST')=>{
   const response=await client.fetch(path,{method,data,headers:{'X-CSRF-Token':csrfToken}});
   assert.ok(response.ok(),`${method} ${path}: ${response.status()}`);
   return response.json();
  };
 };
 const call=await login(a.owner),foreign=await login(b.owner);
 await call(base+'/settings',{baseCurrency:'USD',fiscalYearStartMonth:7,acknowledgementTaskEnabled:false,expectedVersion:0},'PUT');
 const {party:{partyId}}=await call('/api/crm/people',{firstName:'Actor',lastName:'Guard',displayName:'Actor Guard',status:'active'});
 const source=sha256(randomUUID()),externalRef='TRUSTED-'+randomUUID();
 const pledgeId=randomUUID();
 const insert=(db,actor,id=pledgeId,ref=externalRef,digest=source)=>{return db.query(
  `/*historical-pledge:insert*/ INSERT INTO fundraising_pledges(tenant_id,pledge_id,party_id,name,amount_cents,currency,start_date,installments,frequency,status,created_by_identity_id,
    import_source_sha256,import_external_ref,import_idempotency_key,pledge_request_sha256)
   VALUES($1,$2,$3,'Trusted historical actor',10000,'USD','2024-01-31',4,'quarterly','active',$4,$5,$6,$7,$8)`,
  [tenantId,id,partyId,actor,digest,ref,'pledge-import:'+ref,sha256('request-'+ref)]);};
 const attempt=(actor=identityId,bind=true)=>tenantPool.withTransaction(tenantId,async db=>{
  if(bind)await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
  return insert(db,actor);
 });
 const reject=async(promise,code='42501')=>assert.rejects(promise,error=>error.detail?.pgCode===code);
 await reject(attempt(a.viewer.identityId));
 await reject(attempt(identityId,false));
 await reject(attempt(b.owner.identityId));
 await tenantPool.withTransaction(tenantId,async db=>db.query("UPDATE wimblo_platform.tenant_modules SET state='suspended' WHERE tenant_id=$1 AND module_key='fundraising'",[tenantId]));
 await reject(attempt());
 await tenantPool.withTransaction(tenantId,async db=>db.query("UPDATE wimblo_platform.tenant_modules SET state='enabled' WHERE tenant_id=$1 AND module_key='fundraising'",[tenantId]));
 await attempt();
 await assert.rejects(tenantPool.withTransaction(tenantId,db=>db.query(
  'UPDATE fundraising_pledges SET created_by_identity_id=$3 WHERE tenant_id=$1 AND pledge_id=$2',[tenantId,pledgeId,a.viewer.identityId]
 )),error=>error.detail?.pgCode==='23514');
 const url=localDatabaseUrl();url.pathname='/'+database;
 const restore=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
 try{await restore.withTransaction(tenantId,db=>insert(db,identityId,randomUUID(),'RESTORE-'+randomUUID(),sha256(randomUUID())));}finally{await restore.end();}
 const {rows}=await tenantPool.withTenantSession(tenantId,db=>db.query('SELECT created_by_identity_id FROM fundraising_pledges WHERE tenant_id=$1 ORDER BY created_at',[tenantId]));
 assert.ok(rows.length>=2);assert.ok(rows.every(row=>row.created_by_identity_id===identityId));
});
