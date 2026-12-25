import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createProductionHarness} from '../e2e/production-harness.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const base='/api/fundraising';
const preview=base+'/gift-imports/preview',commit=base+'/gift-imports/commit';
const header='external_ref,party_id,gift_date,amount_cents,currency,payment_method,designation_id,pledge_id,receipt_status,campaign_id,split_allocations';

async function fixture(t){
 const {origin,accounts,tenantPool}=await createProductionHarness(root,cleanup=>t.after(cleanup));
 const {desktop:a}=accounts,{tenantId}=a;
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const {challengeToken}=await (await client.post('/api/auth/login',{data:{email:a.owner.email,password:a.owner.password}})).json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(a.owner.secret)}});
 assert.equal(verified.status(),200);
 const {csrfToken}=await verified.json();
 const call=async(url,data,expected=200,method=data?'POST':'GET')=>{
  const response=await client.fetch(url,{method,data,headers:{'X-CSRF-Token':csrfToken,'Idempotency-Key':randomUUID()}});
  const body=await response.json();
  assert.equal(response.status(),expected,method+' '+url+' '+JSON.stringify(body));
  return body;
 };
 await createModuleService({tenantPool}).enable({tenantId,code:'fundraising',expectedVersion:0,actorIdentityId:a.owner.identityId,reason:'Import proof fixture'});
 await call(base+'/settings',{baseCurrency:'USD',fiscalYearStartMonth:7,acknowledgementTaskEnabled:false,expectedVersion:0},200,'PUT');
 const donor=async name=>(await call('/api/crm/people',{firstName:name,lastName:'Donor',displayName:name+' Donor',status:'active'},201)).party.partyId;
 const fund=async(name,accountCode)=>(await call(base+'/designations',{name,accountCode},201)).designation.designationId;
 const campaign=async name=>(await call(base+'/campaigns',{name,campaignType:'annual'},201)).campaign;
 const partyId=await donor('Proof'),designationId=await fund('Community fund','4000');
 const line=(ref,{donorId=partyId,date='2025-07-05',amount=100,designation=designationId,campaignId='',split=''}={})=>
  [ref,donorId,date,amount,'USD','check',split?'':designation,'','none',campaignId,split].join(',');
 const batch=(...lines)=>({source:[header,...lines].join('\n'),expectedCount:lines.length,
  expectedCents:lines.reduce((sum,value)=>sum+Number(value.split(',')[3]),0)});
 const post=async input=>{const {reviewToken}=await call(preview,input);return call(commit,{...input,reviewToken},201);};
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const gift=async(id)=>(await rows('SELECT version,status FROM fundraising_gifts WHERE tenant_id=$1 AND gift_id=$2',id))[0];
 const manual=async({externalRef,date='2025-07-05',amount=100,donorId=partyId}={})=>(await call(base+'/gifts',{partyId:donorId,giftDate:date,amountCents:amount,currency:'USD',
  giftType:'cash',paymentMethod:'check',giftKind:'one_time',...(externalRef?{externalRef}:{}),allocations:[{designationId,amountCents:amount}]},201)).gift;
 return {call,partyId,designationId,donor,fund,campaign,line,batch,post,rows,gift,manual};
}

test('preview warns about likely duplicate gifts without changing the review token or commit',async t=>{
 const {call,donor,line,batch,manual,rows}=await fixture(t);
 const bare=await manual(),referenced=await manual({externalRef:'OLD-SYSTEM-7',amount:200});
 const voided=await manual({amount:300});
 await call(`${base}/gifts/${voided.giftId}/void`,{expectedVersion:voided.version,reason:'Entered in error'});
 const another=await donor('Other');
 const input=batch(line('NEW-1'),line('NEW-2',{amount:200}),line('NEW-3',{amount:300}),
  line('NEW-4',{amount:400}),line('NEW-5',{amount:400}),line('NEW-6',{donorId:another}),line('NEW-7',{date:'2025-07-06'}));
 const report=await call(preview,input);
 assert.deepEqual(report.duplicates,{total:4,matches:4,items:[
  {row:2,externalRef:'NEW-1',existingGiftId:bare.giftId},
  {row:3,externalRef:'NEW-2',existingGiftId:referenced.giftId},
  {row:5,externalRef:'NEW-4',existingGiftId:null},
  {row:6,externalRef:'NEW-5',existingGiftId:null}
 ]});
 const posted=await call(commit,{...input,reviewToken:report.reviewToken},201);
 assert.equal(Object.hasOwn(posted,'duplicates'),false);
 const [{summary}]=await rows('SELECT summary FROM fundraising_gift_imports WHERE tenant_id=$1');
 assert.equal(Object.hasOwn(summary,'duplicates'),false);
 // The warning is advisory: a second copy of the same money still posts after review, and is warned about.
 const many=batch(...Array.from({length:100},(_,i)=>line('MANY-'+i)));
 const bounded=await call(preview,many);
 assert.equal(bounded.duplicates.total,100,'rows in this file, not matched gifts');
 assert.equal(bounded.duplicates.matches,300);
 assert.equal(bounded.duplicates.items.length,100);
});

test('a campaign renamed after review refuses the commit until the file is reviewed again',async t=>{
 const {call,campaign,line,batch,rows}=await fixture(t);
 const appeal=await campaign('Spring appeal');
 const input=batch(line('REN-1',{campaignId:appeal.campaignId}));
 const stale=await call(preview,input);
 await call(base+'/campaigns/'+appeal.campaignId,{expectedVersion:appeal.version,name:'Spring appeal 2025'},200,'PATCH');
 await call(commit,{...input,reviewToken:stale.reviewToken},409);
 assert.deepEqual(await rows('SELECT gift_id FROM fundraising_gifts WHERE tenant_id=$1'),[]);
 const fresh=await call(preview,input);
 assert.equal(fresh.rows[0].campaignName,'Spring appeal 2025');
 assert.equal((await call(commit,{...input,reviewToken:fresh.reviewToken},201)).giftIds.length,1);
});

test('closed campaigns accept historical gifts and historical pledges',async t=>{
 const {call,campaign,line,batch,post,partyId,designationId,rows}=await fixture(t);
 const appeal=await campaign('Closed appeal');
 await call(base+'/campaigns/'+appeal.campaignId,{expectedVersion:appeal.version,status:'completed'},200,'PATCH');
 const posted=await post(batch(line('OLD-1',{campaignId:appeal.campaignId})));
 assert.equal(posted.rows[0].campaignName,'Closed appeal');
 const created=await call(base+'/pledge-imports',{partyId,campaignId:appeal.campaignId,designationId,name:'Legacy commitment',amountCents:5000,
  startDate:'2025-01-01',installments:1,frequency:'annual',currency:'USD',externalRef:'LEGACY-P1',importSourceSha256:'a'.repeat(64)},201);
 assert.equal(created.pledge.campaignId,appeal.campaignId);
 assert.equal((await rows('SELECT pledge_id FROM fundraising_pledges WHERE tenant_id=$1 AND campaign_id=$2',appeal.campaignId)).length,1);
});

test('mixed attribution, split and fiscal-year batch keeps every summary grouping equal to the ledger',async t=>{
 const {call,campaign,fund,line,batch,post,designationId,gift}=await fixture(t);
 const appeal=await campaign('Mixed appeal'),other=await fund('Outreach fund','4001');
 const {giftIds:[attributed,plain,split,earlier]}=await post(batch(
  line('MIX-1',{amount:1000,campaignId:appeal.campaignId}),line('MIX-2',{amount:2000}),
  line('MIX-3',{amount:3000,split:`${designationId}:1000;${other}:2000`}),line('MIX-4',{amount:4000,date:'2024-07-05'})));
 const agree=async(totalCents,giftCount)=>{
  for(const groupBy of ['campaign','designation','fiscal_year','month']){
   const {summary:report}=await call(base+'/summary?groupBy='+groupBy);
   assert.equal(report.totals.totalCents,totalCents,groupBy+' total');
   assert.equal(report.totals.giftCount,giftCount,groupBy+' count');
   assert.equal(report.rows.reduce((sum,row)=>sum+row.totalCents,0),totalCents,groupBy+' rows');
  }
 };
 const act=async(id,path,body)=>call(`${base}/gifts/${id}/${path}`,{expectedVersion:(await gift(id)).version,reason:'Ledger proof',...body});
 await agree(10000,4);
 assert.equal((await call(base+'/summary?groupBy=fiscal_year')).summary.rows.length,2);
 await act(attributed,'corrections',{amountCents:1500,allocations:[{designationId,amountCents:1500}]});
 await agree(10500,4);
 await act(plain,'void');
 await agree(8500,3);
 await act(split,'refund',{refundDate:'2025-07-20'});
 await agree(5500,2);
 assert.equal((await gift(earlier)).status,'posted');
});

test('correcting amount and date leaves the import facts intact and moves current facts and report',async t=>{
 const {call,line,batch,post,designationId,gift}=await fixture(t);
 const posted=await post(batch(line('FIX-1',{amount:1000})));
 const [giftId]=posted.giftIds,path=base+'/gift-imports/'+posted.batchId,before=await call(path);
 await call(`${base}/gifts/${giftId}/corrections`,{expectedVersion:(await gift(giftId)).version,reason:'Bank statement differs',
  amountCents:1250,giftDate:'2025-06-28',allocations:[{designationId,amountCents:1250}]});
 const after=await call(path);
 assert.deepEqual(after.original,before.original);
 assert.equal(after.original.rows[0].amountCents,1000);
 assert.equal(after.original.rows[0].giftDate,'2025-07-05');
 assert.equal(after.current.rows[0].amountCents,1250);
 assert.equal(after.current.rows[0].giftDate,'2025-06-28');
 assert.equal(after.current.rows[0].changed,true);
 assert.equal(after.current.postedCents,1250);
 const {summary:report}=await call(base+'/summary?groupBy=month');
 assert.deepEqual(report.rows.map(row=>[row.key,row.totalCents]),[['2025-06',1250]]);
});
