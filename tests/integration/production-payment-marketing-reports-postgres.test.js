import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createCrmReportingService} from '../../server/production/crmReportingService.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';
import {SIGN_IN_AGAIN_MESSAGE} from '../../shared/signInAgain.js';

// The payment, settlement, hand-recorded payment and marketing campaign report datasets against the module screens' own APIs, over HTTPS and PostgreSQL.
// The answer to an old sign-in: it is not the answer to a missing role.
const signInAgain={error:SIGN_IN_AGAIN_MESSAGE,code:'SIGN_IN_AGAIN'};
const root=fileURLToPath(new URL('../../',import.meta.url));
// Each person may make 20 report requests in five minutes. When the file reaches that, the app's clock moves past the
// window and the sign-ins move with it, as in the cross-module reports file.
// One pass over 6,000 rows takes under a tenth of a second; a join that loops over them takes seconds.
const LIMIT_MS=600;
const WINDOW_MS=5*60_000+1_000;
let ahead=0,moveSignIns=async()=>{};
const clock=()=>new Date(Date.now()+ahead);
async function login(t,origin,{email,password,secret}){
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const {challengeToken}=await (await client.post('/api/auth/login',{data:{email,password}})).json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret,clock().getTime())}});
 assert.equal(verified.status(),200);
 const {csrfToken}=await verified.json();
 return async(url,data,expected=200,method=data?'POST':'GET')=>{
  const send=()=>client.fetch(url,{method,data,headers:{'X-CSRF-Token':csrfToken},timeout:60_000});
  let response=await send();
  if(response.status()===429){ahead+=WINDOW_MS;await moveSignIns();response=await send();}
  const text=await response.text();
  assert.equal(response.status(),expected,url+' '+text);
  return response.headers()['content-type']?.startsWith('text/csv')?text:JSON.parse(text);
 };
}

const DATASETS={
 payment_records:['recordType','status','partyId','originalAmountText','originalAmountMinor','currency','currencyScale','createdAt'],
 settlements:['recordType','status','grossText','feeText','refundText','lossText','netText','grossMinor','netMinor','currency','currencyScale','createdAt','postedAt'],
 offline_payments:['recordType','status','paidFor','partyId','eventName','termVersion','method','reference','amountText','amountMinor','returnedText','returnedMinor',
  'netText','netMinor','currency','currencyScale','receivedOn','returnedOn','recordedAt'],
 marketing_campaigns:['emailDelivery','name','status','recipientCount','approvedAt','testRunAt','changedAt']
};
// The column of each dataset that the server adds whatever the caller asks for.
const FIXED={payment_records:'recordType',settlements:'recordType',offline_payments:'recordType',marketing_campaigns:'emailDelivery'};
const PAYMENT=['payment_records','settlements','offline_payments'];
// The settlement net columns are headed in words in the file; every other column by its key.
const HEADERS={netText:'Net as entered (text)',netMinor:'Net as entered (smallest currency unit)'};
const headerLine=(dataset,columns=DATASETS[dataset])=>columns.map(column=>(dataset==='settlements'&&HEADERS[column])||column).join(',');
// MARK goes into typed text that must never leave. NAME goes into campaign names, which leave in the name column only.
const MARK='ZQMARK',NAME='ZQNAME';
const settlementWords=status=>({unmatched:'Unmatched',matched:'Matched',posted:'Posted'})[status]+', test only, no money moved';
const definition=(dataset,extra={})=>({dataset,columns:DATASETS[dataset],...extra});
const run=(api,dataset,extra,expected)=>api('/api/crm/reports/execute',{definition:definition(dataset,extra)},expected);
const count=async(api,dataset,from,to,expected=200)=>(await api(`/api/crm/dashboard?dataset=${dataset}&from=${from}&to=${to}`,undefined,expected)).dashboard?.total;
const exported=(api,dataset,extra,expected)=>api('/api/crm/exports',{definition:definition(dataset,extra)},expected);
const sorted=rows=>rows.map(row=>JSON.stringify(row,Object.keys(row).sort())).sort();
const same=(actual,expected,message)=>assert.deepEqual(sorted(actual),sorted(expected),message);
// A service result holds Date objects; this is what the route sends.
const wire=rows=>JSON.parse(JSON.stringify(rows));
const days=sinceNow=>new Date(Date.now()+sinceNow*86_400_000).toISOString().slice(0,10);
const words=status=>status==='simulated'?'Test only, no money moved':status;
// Exact minor units to text, without going through a floating point number.
const money=(currency,minor,scale)=>{
 const digits=String(minor).padStart(scale+1,'0');
 return currency+' '+(scale?digits.slice(0,-scale)+'.'+digits.slice(-scale):digits);
};

test('Payment and marketing reports match the module screens',{timeout:900_000},async t=>{
 const {origin,accounts,tenantPool,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includePayments:true,paymentsTestOnly:true,includeMembership:true,includeMarketing:true,marketingTestOnly:true,includeStaff:true,clock});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,other]=await Promise.all([a.owner,a.staff,a.viewer,b.owner].map(user=>login(t,origin,user)));
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const command=(expectedVersion=0)=>({requestId:randomUUID(),expectedVersion});
 const adminUrl=localDatabaseUrl();adminUrl.pathname='/'+database;
 const admin=createPostgresPool({connectionString:adminUrl.toString(),max:1,statementTimeoutMs:120_000});
 t.after(()=>admin.end());
 const privileged=(sql,...params)=>admin.withAdminSession(db=>db.query(sql,params));
 moveSignIns=()=>privileged("UPDATE wimblo_platform.opaque_sessions SET recent_authenticated_at=recent_authenticated_at+$1*interval '1 millisecond' WHERE revoked_at IS NULL",WINDOW_MS);

 // People whose every typed field carries the marker.
 const person=async name=>{
  const {party:{partyId}}=await owner('/api/crm/people',{firstName:`${MARK}${name}`,lastName:MARK,displayName:`${MARK} ${name}`,status:'active'},201);
  const {contact:{contactId}}=await owner(`/api/crm/parties/${partyId}/contacts`,
   {type:'email',value:`${MARK.toLowerCase()}-${name.toLowerCase()}@example.invalid`,isPrimary:true},201);
  await owner(`/api/marketing/contacts/${contactId}/decisions`,
   {...command(),action:'grant',partyVersion:1,contactVersion:1,reason:`${MARK} consent note`});
  return partyId;
 };
 const ada=await person('Ada'),bea=await person('Bea');

 // Payments: a refunded capture whose settlement is matched, unmatched, matched again and posted;
 // a matched capture; a prepared and a cancelled intent; a settlement with no capture. Three currency scales.
 const intents='/api/payments/intents',settlements='/api/payments/settlements';
 const prepare=(partyId,amountMinor,currency,currencyScale)=>owner(intents,{requestId:randomUUID(),partyId,partyVersion:1,amountMinor,currency,currencyScale});
 const act=(intentId,action,expectedVersion,extra={})=>owner(`${intents}/${intentId}/${action}`,{...command(expectedVersion),...extra});
 const settle=(currency,currencyScale,grossMinor,feeMinor=0,refundMinor=0,api=owner,lossMinor=0)=>api(settlements,
  {requestId:randomUUID(),currency,currencyScale,grossMinor,feeMinor,refundMinor,lossMinor,netMinor:grossMinor-feeMinor-refundMinor-lossMinor});
 const move=(settlementId,action,expectedVersion,extra={})=>owner(`${settlements}/${settlementId}/${action}`,{...command(expectedVersion),...extra});
 const kwd=await prepare(ada,12345,'KWD',3);
 await act(kwd.intentId,'simulate',1);
 await act(kwd.intentId,'refund',2,{amountMinor:1500});
 const jpy=await prepare(bea,777,'JPY',0);
 await act(jpy.intentId,'simulate',1);
 await prepare(ada,Number.MAX_SAFE_INTEGER,'USD',2);
 const dropped=await prepare(bea,5,'KWD',3);
 await act(dropped.intentId,'cancel',1);
 const posted=await settle('KWD',3,12345,45,1500),match={intentId:kwd.intentId,intentVersion:3};
 await move(posted.settlementId,'match',1,match);
 await move(posted.settlementId,'unmatch',2);
 await move(posted.settlementId,'match',3,match);
 await move(posted.settlementId,'post',4,{intentVersion:3});
 const matched=await settle('JPY',0,777,7);
 await move(matched.settlementId,'match',1,{intentId:jpy.intentId,intentVersion:2});
 await settle('USD',2,Number.MAX_SAFE_INTEGER,5,0,owner,250);

 // Money recorded by hand, through the screens' own API: a cheque partly returned, voided cash, and a transfer
 // corrected to the largest exact amount, with a reference that looks like a formula.
 const reason=`${MARK} typed reason`,offline='/api/payments/offline';
 const term=async(partyId,amountMinor,currency,currencyScale)=>{
  const {planId}=await owner('/api/membership/plans',{...command(),name:`Plan ${currency}`,description:'Local',graceDays:0,active:true});
  const {enrollmentId}=await owner('/api/membership/enrollments',{requestId:randomUUID(),partyId,partyVersion:1,planId,planVersion:1,startsOn:days(-5),endsOn:days(30),reason});
  await owner(`/api/membership/enrollments/${enrollmentId}/dues/1`,{...command(),expectedTermVersion:1,action:'assess',amountMinor,currency,currencyScale,reason});
  return {partyId,enrollmentId,currency,currencyScale};
 };
 const receive=async(item,amountMinor,method,reference)=>({...item,...await owner(offline,{requestId:randomUUID(),kind:'dues',sourceId:item.enrollmentId,
  termVersion:1,duesVersion:1,amountMinor,currency:item.currency,currencyScale:item.currencyScale,method,reference,receivedOn:days(-2),confirmDuplicate:false})});
 const cheque=await receive(await term(ada,12345,'KWD',3),10000,'cheque','CHQ-0042');
 await owner(`${offline}/${cheque.paymentId}/return`,{...command(1),amountMinor:1500,returnedOn:days(-1),reason});
 const cash=await receive(await term(bea,500,'JPY',0),500,'cash',null);
 await owner(`${offline}/${cash.paymentId}/void`,{...command(1),reason});
 const transfer=await receive(await term(bea,Number.MAX_SAFE_INTEGER,'USD',2),Number.MAX_SAFE_INTEGER-1,'transfer','=1+1');
 await owner(`${offline}/${transfer.paymentId}/correct`,{...command(1),amountMinor:Number.MAX_SAFE_INTEGER,method:'transfer',reference:'=1+1',
  receivedOn:days(-2),reason,confirmDuplicate:false});

 // Marketing: a draft, an approved campaign, a test run one, and one test run and then edited again.
 const {audienceId}=await owner('/api/marketing/audiences',{...command(),name:`${MARK} everyone`,partyType:'all',tag:null,list:null});
 const {templateId}=await owner('/api/marketing/templates',{...command(),name:`${MARK} template`,subject:`${MARK} subject`,body:`${MARK} body`});
 await owner(`/api/marketing/templates/${templateId}/approve`,command(1));
 const definitions={audienceId,audienceVersion:1,templateId,templateVersion:2};
 const campaigns='/api/marketing/campaigns';
 const draft=name=>owner(campaigns,{...command(),name,...definitions});
 const approve=async name=>{
  const {campaignId}=await draft(name);
  const {sourceDigest,eligibleCount}=await owner(`/api/marketing/audiences/${audienceId}/preview?version=1&page=1`);
  return owner(`${campaigns}/${campaignId}/approve`,{...command(1),sourceDigest,eligibleCount});
 };
 const testRun=({campaignId,version,sourceDigest})=>owner(`${campaigns}/${campaignId}/test-run`,{...command(version),sourceDigest});
 await draft(`=${NAME} Draft appeal`);
 await approve(`${NAME} Approved appeal`);
 const tested=await approve(`${NAME} Tested appeal`);
 await testRun(tested);
 const revised=await approve(`${NAME} Revised appeal`);
 await testRun(revised);
 await owner(`${campaigns}/${revised.campaignId}`,{...command(2),name:`${NAME} Revised appeal, edited`,...definitions});

 // What the module screens say.
 const moduleIntents=(await owner(intents)).intents.map(row=>({recordType:'Test only',status:words(row.status),partyId:row.partyId,
  originalAmountText:money(row.currency,row.amountMinor,row.currencyScale),originalAmountMinor:row.amountMinor,currency:row.currency,currencyScale:row.currencyScale,createdAt:row.createdAt}));
 const moduleSettlements=(await owner(settlements)).settlements.map(row=>({recordType:'Test only',status:settlementWords(row.status),
  ...Object.fromEntries(['gross','fee','refund','loss','net'].map(part=>[part+'Text',money(row.currency,row[part+'Minor'],row.currencyScale)])),
  grossMinor:row.grossMinor,netMinor:row.netMinor,currency:row.currency,currencyScale:row.currencyScale,createdAt:row.createdAt,postedAt:row.status==='posted'?row.updatedAt:null}));
 const moduleCampaigns=[];
 for(const row of (await owner(campaigns)).campaigns){
  const approved=row.status==='approved';
  const seen=approved?(await owner(`${campaigns}/${row.campaignId}/test-run?version=${row.version}`)).run:null;
  const [saved]=await rows('SELECT at FROM marketing_campaigns WHERE tenant_id=$1 AND campaign_id=$2 AND version=$3',row.campaignId,row.version);
  moduleCampaigns.push({emailDelivery:seen?'Test run, no email sent':'No email sent',name:row.name,status:row.status,recipientCount:row.recipientCount,
   approvedAt:approved?saved.at.toISOString():null,testRunAt:seen?.at??null,changedAt:saved.at.toISOString()});
 }
 const moduleOffline=[];
 for(const item of [cheque,cash,transfer]){
  const [row]=(await owner(`${offline}?kind=dues&sourceId=${item.enrollmentId}&termVersion=1`)).payments;
  const net=row.status==='void'?0:row.amountMinor-row.returnedMinor,text=minor=>money(row.currency,minor,row.currencyScale);
  moduleOffline.push({recordType:'Recorded by hand',status:row.status==='void'?'Void':'Received',paidFor:'Membership dues',partyId:item.partyId,eventName:null,termVersion:1,
   method:{cash:'Cash',cheque:'Cheque',transfer:'Bank transfer'}[row.method],reference:row.reference,amountText:text(row.amountMinor),amountMinor:row.amountMinor,
   returnedText:text(row.returnedMinor),returnedMinor:row.returnedMinor,netText:text(net),netMinor:net,currency:row.currency,currencyScale:row.currencyScale,
   receivedOn:row.receivedOn,returnedOn:row.returnedOn,recordedAt:row.recordedAt});
 }
 const expected={payment_records:moduleIntents,settlements:moduleSettlements,offline_payments:moduleOffline,marketing_campaigns:moduleCampaigns};

 const modules=createModuleService({tenantPool});
 const service=createCrmReportingService({tenantPool,moduleService:modules,auditService:{run:async({tenantId,write})=>({result:await tenantPool.withTransaction(tenantId,write)})}});
 const caller=(account,id,signedInAgo=0,actorRole='owner')=>({tenantId:id,actorIdentityId:account.identityId,actorRole,
  auditSession:{tenantId:id,identityId:account.identityId,membership:{role:actorRole},recentAuthenticatedAt:new Date(Date.now()-signedInAgo).toISOString()}});
 // The owner's preview without the route: HTTPS allows one identity only 20 report runs and exports in five minutes.
 const shown=async(dataset,extra)=>wire((await service.executeReport({...caller(a.owner,tenantId),definition:definition(dataset,extra)})).rows);

 await t.test('preview and dashboard equal the module screens, with exact money',async()=>{
  assert.deepEqual(moduleIntents.map(row=>row.status).sort(),['Test only, no money moved','Test only, no money moved','cancelled','prepared']);
  assert.deepEqual(moduleSettlements.map(row=>row.status).sort(),['matched','posted','unmatched'].map(settlementWords).sort());
  assert.deepEqual(moduleCampaigns.map(row=>`${row.name}:${row.status}:${row.recipientCount}:${Boolean(row.testRunAt)}`).sort(),
   [`=${NAME} Draft appeal:draft:null:false`,`${NAME} Approved appeal:approved:2:false`,`${NAME} Revised appeal, edited:draft:null:false`,`${NAME} Tested appeal:approved:2:true`]);
  for(const dataset of Object.keys(DATASETS)){
   same((await run(owner,dataset)).rows,expected[dataset],dataset);
   assert.equal(await count(owner,dataset,days(-1),days(1)),expected[dataset].length,dataset);
   assert.equal(await count(owner,dataset,days(-10),days(-2)),0,dataset);
  }
  const amounts=moduleIntents.map(row=>row.originalAmountText);
  for(const text of ['KWD 12.345','JPY 777','USD 90071992547409.91','KWD 0.005'])assert.ok(amounts.includes(text),text);
  const usd=(await run(owner,'payment_records',{filters:[{field:'originalAmountMinor',operator:'eq',value:Number.MAX_SAFE_INTEGER}]})).rows;
  assert.deepEqual(usd.map(row=>row.originalAmountText),['USD 90071992547409.91']);
  const corrected=(await run(owner,'settlements',{filters:[{field:'status',operator:'eq',value:'Posted, test only, no money moved'}]})).rows;
  assert.deepEqual(corrected.map(row=>[row.grossText,row.feeText,row.refundText,row.netText]),[['KWD 12.345','KWD 0.045','KWD 1.500','KWD 10.800']]);
  // Every status filters by the words the report prints.
  for(const dataset of Object.keys(DATASETS))for(const status of new Set(expected[dataset].map(row=>row.status)))
   same(await shown(dataset,{filters:[{field:'status',operator:'eq',value:status}]}),expected[dataset].filter(row=>row.status===status),`${dataset} ${status}`);
  // A loss is taken off the net, and minor units sort and filter.
  const lost=await shown('settlements',{filters:[{field:'netMinor',operator:'gte',value:1_000_000}]});
  assert.deepEqual(lost.map(row=>[row.lossText,row.netText,row.netMinor]),[['USD 2.50','USD 90071992547407.36',Number.MAX_SAFE_INTEGER-255]]);
  const ordered=await shown('settlements',{sort:{field:'grossMinor',direction:'asc'}});
  assert.deepEqual(ordered.map(row=>row.grossMinor),[777,12345,Number.MAX_SAFE_INTEGER]);
  assert.deepEqual((await run(owner,'payment_records',{filters:[{field:'currencyScale',operator:'gte',value:40000}]})).rows,[]);
 });

 await t.test('money recorded by hand is exact, takes off what was returned and counts nothing for a void one',async()=>{
  assert.deepEqual(moduleOffline.map(row=>[row.status,row.method,row.amountText,row.returnedText,row.netText]),[
   ['Received','Cheque','KWD 10.000','KWD 1.500','KWD 8.500'],['Void','Cash','JPY 500','JPY 0','JPY 0'],
   ['Received','Bank transfer','USD 90071992547409.91','USD 0.00','USD 90071992547409.91']]);
  const held=await shown('offline_payments',{filters:[{field:'netMinor',operator:'gte',value:1}],sort:{field:'netMinor',direction:'asc'}});
  assert.deepEqual(held.map(row=>row.netMinor),[8500,Number.MAX_SAFE_INTEGER]);
  assert.deepEqual((await shown('offline_payments',{filters:[{field:'returnedOn',operator:'eq',value:days(-1)}]})).map(row=>row.reference),['CHQ-0042']);
  assert.deepEqual((await shown('offline_payments',{filters:[{field:'partyId',operator:'eq',value:ada}]})).map(row=>row.netText),['KWD 8.500']);
 });

 await t.test('exports say the same words and carry no name, email, typed text, digest or reference',async()=>{
  const forbidden=[new RegExp(MARK,'i'),/@/,/\bpaid\b/i,/simulated/i,/\b[a-f0-9]{64}\b/,
   ...[a.owner.identityId,tested.sourceDigest,posted.requestId,tested.campaignId,kwd.intentId,posted.settlementId,cheque.paymentId,cheque.enrollmentId].map(value=>new RegExp(value))];
  for(const dataset of Object.keys(DATASETS)){
   const file=await exported(owner,dataset);
   assert.equal(file.split('\r\n')[0],headerLine(dataset),dataset);
   assert.equal(file.trim().split('\r\n').length-1,expected[dataset].length,dataset);
   const onScreen=JSON.stringify((await service.executeReport({...caller(a.owner,tenantId),definition:definition(dataset)})).rows);
   for(const pattern of forbidden){assert.doesNotMatch(file,pattern,dataset);assert.doesNotMatch(onScreen,pattern,dataset);}
   if(dataset==='payment_records'){
    assert.match(file,/Test only,"Test only, no money moved",[0-9a-f-]{36},KWD 12\.345,12345,KWD,3,/);
    assert.match(file,/USD 90071992547409\.91,9007199254740991,USD,2,/);
   }
   if(dataset==='settlements')assert.match(file,/Test only,"Posted, test only, no money moved",KWD 12\.345,KWD 0\.045,KWD 1\.500,KWD 0\.000,KWD 10\.800,12345,10800,KWD,3,/);
   if(dataset==='offline_payments'){
    assert.match(file,/Recorded by hand,Received,Membership dues,[0-9a-f-]{36},,1,Cheque,CHQ-0042,KWD 10\.000,10000,KWD 1\.500,1500,KWD 8\.500,8500,KWD,3,/);
    assert.match(file,/Bank transfer,'=1\+1,USD 90071992547409\.91,9007199254740991,USD 0\.00,0,/);
    assert.match(file,/Recorded by hand,Void,Membership dues,[0-9a-f-]{36},,1,Cash,,JPY 500,500,JPY 0,0,JPY 0,0,JPY,0,/);
    assert.doesNotMatch(file,/test/i);
   }
   if(dataset==='marketing_campaigns'){
    assert.match(file,/No email sent,'=ZQNAME Draft appeal,draft,,,,\d{4}-/);
    assert.match(file,/"Test run, no email sent",ZQNAME Tested appeal,approved,2,/);
    assert.doesNotMatch(file.replace(/no email sent/gi,''),/sent/i);
    // The typed campaign name leaves in its own column and nowhere else.
    assert.doesNotMatch(await exported(owner,dataset,{columns:DATASETS[dataset].filter(column=>column!=='name')}),new RegExp(NAME));
   }else assert.doesNotMatch(file,new RegExp(NAME),dataset);
  }
 });

 await t.test('the server keeps the fixed column whatever columns the caller asks for',async()=>{
  for(const [dataset,column,value] of [['payment_records','status',/^Test only$/],['settlements','netText',/^Test only$/],['offline_payments','netText',/^Recorded by hand$/],['marketing_campaigns','testRunAt',/no email sent$/i]]){
   const asked={columns:[column]},fixed=FIXED[dataset];
   assert.equal((await exported(owner,dataset,asked)).split('\r\n')[0],headerLine(dataset,[fixed,column]));
   for(const row of await shown(dataset,asked))assert.match(row[fixed],value,dataset);
  }
 });

 await t.test('a sign-in that is no longer recent is refused over HTTPS',async()=>{
  const owned=[tenantId,a.owner.identityId],where='WHERE tenant_id=$1 AND identity_id=$2 AND revoked_at IS NULL';
  const {rows:[original]}=await privileged(`SELECT recent_authenticated_at::text AS stamp FROM wimblo_platform.opaque_sessions ${where}`,...owned);
  const set=at=>privileged(`UPDATE wimblo_platform.opaque_sessions SET recent_authenticated_at=$3::timestamptz ${where}`,...owned,at);
  await set(new Date(Date.now()-3_600_000).toISOString());
  try{
   for(const dataset of Object.keys(DATASETS)){
    for(const refused of [await run(owner,dataset,{},403),await exported(owner,dataset,{},403),
     await owner(`/api/crm/dashboard?dataset=${dataset}&from=${days(-1)}&to=${days(1)}`,undefined,403)])
     assert.deepEqual(refused,signInAgain,dataset);
   }
  }finally{await set(original.stamp);}
  assert.equal((await run(owner,'payment_records')).rows.length,4);
 });

 await t.test('each role gets what the design gives it, a stale sign-in gets nothing, and nothing can be saved',async()=>{
  for(const api of [staff,viewer])for(const dataset of PAYMENT){
   await run(api,dataset,{},403);
   await count(api,dataset,days(-1),days(1),403);
   await exported(api,dataset,{},403);
  }
  assert.equal((await run(staff,'marketing_campaigns')).rows.length,4);
  assert.equal(await count(staff,'marketing_campaigns',days(-1),days(1)),4);
  await exported(staff,'marketing_campaigns',{},403);
  await run(viewer,'marketing_campaigns',{},403);
  await count(viewer,'marketing_campaigns',days(-1),days(1),403);
  await exported(viewer,'marketing_campaigns',{},403);
  for(const dataset of Object.keys(DATASETS)){
   const body={name:'Kept',definition:definition(dataset)};
   await owner('/api/crm/reports',body,400);
   await staff('/api/crm/reports',body,dataset==='marketing_campaigns'?400:403);
   await viewer('/api/crm/reports',body,403);
   const stale={...caller(a.owner,tenantId,16*60_000),definition:definition(dataset)};
   // The service marks the refusal; the HTTPS answer built from that mark is asserted above.
   const old={status:403,detail:{signInAgain:true}};
   await assert.rejects(()=>service.executeReport(stale),old,dataset);
   await assert.rejects(()=>service.exportReport(stale),old,dataset);
   await assert.rejects(()=>service.dashboard({...stale,dataset,from:days(-1),to:days(1)}),old,dataset);
  }
  for(const api of [owner,staff,viewer])assert.deepEqual((await api('/api/crm/reports')).reports,[]);
 });

 await t.test('another tenant sees none of it',async()=>{
  for(const dataset of Object.keys(DATASETS)){
   assert.deepEqual((await run(other,dataset)).rows,[],dataset);
   assert.equal(await count(other,dataset,days(-1),days(1)),0,dataset);
   assert.equal(await exported(other,dataset),headerLine(dataset)+'\r\n',dataset);
  }
  await settle('USD',2,100,0,0,other);
  assert.deepEqual((await run(other,'settlements')).rows.map(row=>row.netText),['USD 1.00']);
  for(const dataset of Object.keys(DATASETS))same(await shown(dataset),expected[dataset],dataset);
 });

 await t.test('a paused module keeps its records readable and a disabled one is refused',async()=>{
  const change=(method,code,expectedVersion,extra={})=>modules[method]({tenantId,code,expectedVersion,reason:'Local reporting check',actorIdentityId:a.owner.identityId,...extra});
  const input=dataset=>({...caller(a.owner,tenantId),definition:definition(dataset)});
  // Core cannot be paused while Membership, which this file enables for the hand payments, is still on.
  for(const code of ['payments','marketing','membership'])await change('suspend',code,1);
  // The module screens still read while paused, and so do the reports.
  await owner(settlements);await owner(campaigns);
  for(const dataset of Object.keys(DATASETS)){
   same(wire((await service.executeReport(input(dataset))).rows),expected[dataset],dataset);
   assert.equal((await service.exportReport(input(dataset))).rowCount,expected[dataset].length,dataset);
  }
  // By decision the reports stay readable while Core is paused too.
  await change('suspend','core',1);
  for(const dataset of Object.keys(DATASETS)){
   same(wire((await service.executeReport(input(dataset))).rows),expected[dataset],dataset);
   assert.equal((await service.exportReport(input(dataset))).rowCount,expected[dataset].length,dataset);
   assert.equal((await service.dashboard({...input(dataset),dataset,from:days(-1),to:days(1)})).total,expected[dataset].length,dataset);
  }
  await change('enable','core',2);
  for(const code of ['payments','marketing']){
   await change('beginRetirement',code,2,{dependencyReview:true,exportReview:true});
   await change('disable',code,3);
  }
  await owner(settlements,undefined,403);await owner(campaigns,undefined,403);
  for(const dataset of Object.keys(DATASETS)){
   await assert.rejects(()=>service.executeReport(input(dataset)),{status:403},dataset);
   await assert.rejects(()=>service.exportReport(input(dataset)),{status:403},dataset);
   await assert.rejects(()=>service.dashboard({...input(dataset),dataset,from:days(-1),to:days(1)}),{status:403},dataset);
  }
 });

 await t.test('50,000 rows per source over two years finish inside the statement timeout',async()=>{
  const theirs=b.tenantId;
  // Seeded directly as the database owner, with triggers and foreign keys off; table checks still apply.
  // Every record has two revisions, so the report has to find the latest.
  await admin.withAdminSession(async db=>{
   await db.query("SET session_replication_role='replica'");
   const at="now()-interval '730 days'+n*(interval '730 days'/50000)",id=(kind,n)=>`md5('${kind}'||(${n}))::uuid`;
   const insert=(table,columns,select,where='true')=>db.query(`INSERT INTO ${table}(tenant_id,${columns}) SELECT $1,${select} FROM generate_series(1,50000) n WHERE ${where}`,[theirs]);
   for(const [version,status] of [[1,'prepared'],[2,'simulated']])
    await insert('payment_intents','intent_id,version,party_id,party_version,amount_minor,currency,currency_scale,status,actor_identity_id,request_id,at',
     `${id('i','n')},${version},${id('p','n')},1,n,'USD',2,'${status}',${id('actor',1)},${id('i'+version,'n')},${at}`);
   for(const [version,action,status,intent] of [[1,'create','unmatched','NULL,NULL,NULL'],[2,'post','posted',`${id('i','n')},2,${id('g','n')}`]])
    await insert('payment_settlements','settlement_id,version,action,status,intent_id,intent_version,posting_id,currency,currency_scale,gross_minor,fee_minor,refund_minor,loss_minor,net_minor,actor_identity_id,request_id,at',
     `${id('s','n')},${version},'${action}','${status}',${intent},'USD',2,n+1,1,0,0,n,${id('actor',1)},${id('s'+version,'n')},${at}`);
   for(const [version,status,approval] of [[1,'draft','NULL,NULL'],[2,'approved',"2,repeat('a',64)"]])
    await insert('marketing_campaigns','campaign_id,version,name,audience_id,audience_version,template_id,template_version,status,recipient_count,source_digest,actor_identity_id,request_id,at',
     `${id('c','n')},${version},'Campaign '||n,${id('audience',1)},1,${id('template',1)},1,'${status}',${approval},${id('actor',1)},${id('c'+version,'n')},${at}`);
   await insert('marketing_test_runs','run_id,campaign_id,campaign_version,simulated_count,source_digest,actor_identity_id,request_id,at',
    `${id('m','n')},${id('c','n')},2,2,repeat('a',64),${id('actor',1)},${id('mq','n')},${at}`,'n%2=0');
   await insert('membership_terms','enrollment_id,version,action,plan_id,plan_version,party_id,party_version,starts_on,ends_on,reason,actor_identity_id,request_id',
    `${id('e','n')},1,'enroll',${id('plan',1)},1,${id('p','n')},1,current_date-30,current_date+30,'Seeded',${id('actor',1)},${id('e','n')}`);
   for(const [version,action,reason] of [[1,'record','NULL'],[2,'correct',"'Seeded correction'"]])
    await insert('payment_offline_events','payment_id,version,action,status,kind,enrollment_id,term_version,dues_version,amount_minor,currency,currency_scale,method,received_on,reason,actor_identity_id,request_id,at',
     `${id('h','n')},${version},'${action}','received','dues',${id('e','n')},1,1,n,'USD',2,'cash',current_date-30,${reason},${id('actor',1)},${id('h'+version,'n')},${at}`);
   for(const table of ['membership_terms','payment_offline_events','payment_intents','payment_settlements','marketing_campaigns','marketing_test_runs'])await db.query('ANALYZE '+table);
  });
  const forStaff=await service.executeReport({...caller(b.owner,theirs,0,'staff'),definition:definition('marketing_campaigns')});
  assert.equal(forStaff.rows.length,100);assert.equal(forStaff.truncated,true);
  const timed=async(label,work)=>{const start=performance.now(),result=await work();t.diagnostic(`${label}: ${Math.round(performance.now()-start)} ms`);return result;};
  const from=days(-365),to=days(0);
  for(const dataset of Object.keys(DATASETS)){
   const sort={field:{marketing_campaigns:'approvedAt',offline_payments:'recordedAt'}[dataset]??'createdAt',direction:'desc'};
   const preview=await timed(`${dataset} preview, sorted`,()=>service.executeReport({...caller(b.owner,theirs),definition:definition(dataset,{sort})}));
   assert.equal(preview.rows.length,1000,dataset);assert.equal(preview.truncated,true);
   const {total}=await timed(`${dataset} dashboard, one year`,()=>service.dashboard({...caller(b.owner,theirs),dataset,from,to}));
   assert.ok(total>20_000&&total<30_000,`${dataset} ${total}`);
   // Export refuses more than 10,000 rows, so this asks for about eighty days of the two years.
   const file=await timed(`${dataset} export, sorted`,()=>service.exportReport({...caller(b.owner,theirs),definition:definition(dataset,{sort,dateRange:{from:days(-80),to}})}));
   assert.ok(file.rowCount>4000,dataset);
  }
 });
});

// The generic report path leaves the planner as it is, so it must stay quick when a table has grown since its last
// ANALYZE: the statistics then say the organization has next to nothing there, and a join planned as a loop over the
// whole table for every row would grow with the square of the rows.
test('Payment reports stay quick on statistics older than the rows',{timeout:600_000},async t=>{
 const {accounts,tenantPool,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includePayments:true,paymentsTestOnly:true,includeMembership:true});
 const {desktop:a,mobile:b}=accounts,theirs=b.tenantId,SIZE=6000;
 const adminUrl=localDatabaseUrl();adminUrl.pathname='/'+database;
 const admin=createPostgresPool({connectionString:adminUrl.toString(),max:1,statementTimeoutMs:120_000});
 t.after(()=>admin.end());
 const tables=['payment_intents','payment_settlements','payment_offline_events','membership_terms'];
 const analyze=db=>Promise.all(tables.map(table=>db.query('ANALYZE '+table)));
 const seed=(tenantId,rows,statistics=false)=>admin.withAdminSession(async db=>{
  await db.query("SET session_replication_role='replica'");
  const at=`now()-interval '300 days'+n*(interval '300 days'/${SIZE})`,id=(kind,n)=>`md5('${tenantId}${kind}'||(${n}))::uuid`;
  const insert=(table,columns,select)=>db.query(`INSERT INTO ${table}(tenant_id,${columns}) SELECT $1,${select} FROM generate_series(1,${rows}) n`,[tenantId]);
  for(const [version,status] of [[1,'prepared'],[2,'simulated']])
   await insert('payment_intents','intent_id,version,party_id,party_version,amount_minor,currency,currency_scale,status,actor_identity_id,request_id,at',
    `${id('i','n')},${version},${id('p','n')},1,n,'USD',2,'${status}',${id('actor',1)},${id('i'+version,'n')},${at}`);
  for(const [version,action,status,intent] of [[1,'create','unmatched','NULL,NULL,NULL'],[2,'post','posted',`${id('i','n')},2,${id('g','n')}`]])
   await insert('payment_settlements','settlement_id,version,action,status,intent_id,intent_version,posting_id,currency,currency_scale,gross_minor,fee_minor,refund_minor,loss_minor,net_minor,actor_identity_id,request_id,at',
    `${id('s','n')},${version},'${action}','${status}',${intent},'USD',2,n+1,1,0,0,n,${id('actor',1)},${id('s'+version,'n')},${at}`);
  await insert('membership_terms','enrollment_id,version,action,plan_id,plan_version,party_id,party_version,starts_on,ends_on,reason,actor_identity_id,request_id',
   `${id('e','n')},1,'enroll',${id('plan',1)},1,${id('p','n')},1,current_date-30,current_date+30,'Seeded',${id('actor',1)},${id('e','n')}`);
  for(const [version,action,reason] of [[1,'record','NULL'],[2,'correct',"'Seeded correction'"]])
   await insert('payment_offline_events','payment_id,version,action,status,kind,enrollment_id,term_version,dues_version,amount_minor,currency,currency_scale,method,received_on,reason,actor_identity_id,request_id,at',
    `${id('h','n')},${version},'${action}','received','dues',${id('e','n')},1,1,n,'USD',2,'cash',current_date-30,${reason},${id('actor',1)},${id('h'+version,'n')},${at}`);
  if(statistics)await analyze(db);
 });
 // A few rows of another organization, analysed, and no automatic analysis from here on.
 await admin.withAdminSession(async db=>{for(const table of tables)await db.query(`ALTER TABLE ${table} SET (autovacuum_enabled=false)`);});
 await seed(a.tenantId,3,true);

 const service=createCrmReportingService({tenantPool,moduleService:createModuleService({tenantPool}),auditService:{run:async({tenantId,write})=>({result:await tenantPool.withTransaction(tenantId,write)})}});
 const caller={tenantId:theirs,actorIdentityId:b.owner.identityId,actorRole:'owner',
  auditSession:{tenantId:theirs,identityId:b.owner.identityId,membership:{role:'owner'},recentAuthenticatedAt:new Date().toISOString()}};
 const connection=async()=>(await tenantPool.withTenantSession(theirs,db=>db.query('SELECT pg_backend_pid() AS pid'))).rows[0].pid;
 // Every slow call is collected, so that one run names them all.
 const slow=[];
 const measure=async(stage,size,limited)=>{
  for(const dataset of PAYMENT){
   const sort={field:dataset==='offline_payments'?'recordedAt':'createdAt',direction:'desc'};
   const timed=async(label,work)=>{
    const start=performance.now(),result=await work(),spent=performance.now()-start;
    t.diagnostic(`${stage}, ${dataset} ${label}: ${Math.round(spent)} ms`);
    if(limited&&spent>=LIMIT_MS)slow.push(`${dataset} ${label} took ${Math.round(spent)} ms`);
    return result;
   };
   const preview=await timed('preview',()=>service.executeReport({...caller,definition:definition(dataset,{sort})}));
   assert.equal(preview.rows.length,Math.min(size,1000),dataset);
   const {total}=await timed('dashboard',()=>service.dashboard({...caller,dataset,from:days(-365),to:days(0)}));
   assert.equal(total,size,dataset);
   const file=await timed('export',()=>service.exportReport({...caller,definition:definition(dataset,{sort})}));
   assert.equal(file.rowCount,size,dataset);
  }
 };
 const before=await connection();
 // Warm-up, with its row checks: no time limit.
 await measure('before the growth',0,false);
 await seed(theirs,SIZE);
 await measure('after the growth, old statistics',SIZE,true);
 assert.deepEqual(slow,[],`each call takes less than ${LIMIT_MS} ms`);
 assert.equal(await connection(),before,'the same connection was used throughout');
});
