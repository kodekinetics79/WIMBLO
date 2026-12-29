import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createProductionHarness} from '../e2e/production-harness.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
async function login(t,origin,{email,password,secret}){
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const {challengeToken}=await (await client.post('/api/auth/login',{data:{email,password}})).json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}});
 assert.equal(verified.status(),200);
 const {csrfToken}=await verified.json();
 return async(url,data,expected=200)=>{
  const response=await client.fetch(url,{method:data?'POST':'GET',data,headers:{'X-CSRF-Token':csrfToken}});
  const status=response.status(),body=await response.json();
  assert.equal(status,expected,url+' '+JSON.stringify(body));
  if(status>=400&&status<500)assert.deepEqual(body,{error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'});
  return body;
 };
}

const base='/api/volunteer/opportunities';
const ROWS=120;

test('120 rows with one sort value page without gaps or repeats, and cursors stay where they were issued',async t=>{
 const {origin,accounts,tenantPool}=await createProductionHarness(root,cleanup=>t.after(cleanup),{includeVolunteer:true,includeStaff:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,viewer,other]=await Promise.all([a.owner,a.viewer,b.owner].map(user=>login(t,origin,user)));
 const actor=a.owner.identityId;
 const write=fn=>tenantPool.withTransaction(tenantId,async db=>{
  await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
  await fn(db);
 });
 const activity=(db,opportunityId,action,shiftId=null,signupId=null)=>db.query(`INSERT INTO volunteer_activities
  (tenant_id,opportunity_id,activity_id,shift_id,signup_id,actor_identity_id,action,at) VALUES ($1,$2,$3,$4,$5,$6,$7,now())`,
  [tenantId,opportunityId,randomUUID(),shiftId,signupId,actor,action]);

 // One transaction each, so every opportunity, shift and activity shares one timestamp.
 const opportunityIds=Array.from({length:ROWS},randomUUID);
 await write(async db=>{
  for(const id of opportunityIds){
   await db.query(`INSERT INTO volunteer_opportunities
    (tenant_id,opportunity_id,name,description,location,status,version,created_by_identity_id,created_at)
    VALUES ($1,$2,'Tied day','Help','Hall','open',1,$3,now())`,[tenantId,id,actor]);
   await activity(db,id,'created');
  }
 });
 const opportunityId=opportunityIds[0],path=base+'/'+opportunityId,shiftIds=Array.from({length:ROWS},randomUUID);
 await write(async db=>{
  for(const id of shiftIds){
   await db.query(`INSERT INTO volunteer_shifts
    (tenant_id,opportunity_id,shift_id,name,starts_at,ends_at,capacity,created_by_identity_id,created_at)
    VALUES ($1,$2,$3,'Tied shift','2025-07-01T10:00:00Z','2025-07-01T11:00:00Z',200,$4,now())`,[tenantId,opportunityId,id,actor]);
   await activity(db,opportunityId,'shift_added',id);
  }
 });
 const partyIds=[];
 for(let index=0;index<ROWS;index++){
  const name='Person '+String(index).padStart(3,'0');
  partyIds.push((await owner('/api/crm/people',{firstName:name,lastName:'Local',displayName:name,status:'active'},201)).party.partyId);
 }
 const shiftId=shiftIds[0],signupIds=partyIds.map(()=>randomUUID());
 await write(async db=>{
  for(const [index,partyId] of partyIds.entries()){
   await db.query(`INSERT INTO volunteer_signups
    (tenant_id,opportunity_id,shift_id,signup_id,party_id,status,version,created_by_identity_id,created_at)
    VALUES ($1,$2,$3,$4,$5,'confirmed',1,$6,now())`,[tenantId,opportunityId,shiftId,signupIds[index],partyId,actor]);
   await activity(db,opportunityId,'confirmed',shiftId,signupIds[index]);
  }
 });

 const walk=async(url,limit,client=owner)=>{
  const seen=[];let cursor=null,pages=0;
  do{
   const query=new URLSearchParams({...(limit?{limit}:{}),...(cursor?{cursor}:{})}).toString();
   const page=await client(url+(query?'?'+query:''));
   assert.ok(page.items.length<=(limit??50));
   seen.push(...page.items);cursor=page.nextCursor;pages++;
   assert.ok(pages<=ROWS+2,'the cursor never ends');
  }while(cursor);
  return seen;
 };
 const unique=(items,key,expected)=>{
  const keys=items.map(key);
  assert.equal(keys.length,expected);
  assert.equal(new Set(keys).size,expected);
  return keys;
 };
 const lists={
  opportunities:[base,item=>item.opportunityId,opportunityIds],
  shifts:[path+'/shifts',item=>item.shiftId,shiftIds],
  signups:[path+'/shifts/'+shiftId+'/signups',item=>item.signupId,signupIds],
  hours:[path+'/hours',item=>item.signup.signupId,signupIds],
  reminders:[path+'/reminders',item=>item.shiftId,shiftIds]
 };
 await t.test('every list pages all tied rows once, 50 at a time by default',async()=>{
  for(const [name,[url,key,expected]] of Object.entries(lists)){
   for(const limit of [undefined,7,100]){
    assert.deepEqual(unique(await walk(url,limit),key,expected.length).sort(),[...expected].sort(),name);
   }
   assert.equal((await owner(url)).items.length,50,name);
  }
  const history=await walk(path+'/history',33);
  unique(history,item=>item.activityId,1+ROWS*2);
  assert.equal(history.find(item=>item.signupId===signupIds[0]).displayName,'Person 000');
 });

 await t.test('signups search and filter on the server',async()=>{
  const url=path+'/shifts/'+shiftId+'/signups';
  assert.deepEqual((await owner(url+'?q=person%20119')).items.map(item=>item.signupId),[signupIds[119]]);
  assert.deepEqual((await owner(url+'?q='+signupIds[5])).items.map(item=>item.signupId),[signupIds[5]]);
  assert.deepEqual((await owner(url+'?status=cancelled')).items,[]);
  assert.equal((await viewer(url+'?limit=1')).items[0].hoursLocked,false);
 });

 await t.test('a cursor from another list, filter, parent or tenant, a malformed one and a bad limit are refused',async()=>{
  const cursors={};
  for(const [name,[url]] of Object.entries(lists))cursors[name]=(await owner(url+'?limit=1')).nextCursor;
  cursors.history=(await owner(path+'/history?limit=1')).nextCursor;
  const targets={...Object.fromEntries(Object.entries(lists).map(([name,[url]])=>[name,url])),history:path+'/history'};
  for(const [from,cursor] of Object.entries(cursors)){
   for(const [to,url] of Object.entries(targets))await owner(url+'?limit=1&cursor='+cursor,undefined,from===to?200:400);
  }
  const roster=path+'/shifts/'+shiftId+'/signups';
  await owner(roster+'?status=confirmed&cursor='+cursors.signups,undefined,400);
  await owner(path+'/shifts/'+shiftIds[1]+'/signups?cursor='+cursors.signups,undefined,400);
  await other(base+'?cursor='+cursors.opportunities,undefined,400);
  for(const url of Object.values(targets)){
   await owner(url+'?cursor=not-a-cursor',undefined,400);
   await owner(url+'?limit=101',undefined,400);
   await owner(url+'?limit=1&limit=2',undefined,400);
   await owner(url+'?offset=1',undefined,400);
  }
  for(const url of [path,path+'/shifts',path+'/history',roster,path+'/hours'])await other(url,undefined,404);
  await viewer(path+'/hours',undefined,403);
  await viewer(path+'/reminders',undefined,403);
 });

 await t.test('different sort values page in their exact order, when later rows have smaller ids',async()=>{
  const {tenantId,owner:{identityId:actor}}=b;
  const write=fn=>tenantPool.withTransaction(tenantId,async db=>{
   await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
   await fn(db);
  });
  const id=(group,n)=>group+'0000000-0000-4000-8000-00000000000'+n;
  // Three groups of three in list order. Each later group has smaller ids than
  // the one before, and each is inserted out of id order.
  const groups=times=>times.flatMap((at,index)=>[1,2,3].map(n=>({id:id('cba'[index],n),at})));
  const shuffled=rows=>[4,0,8,2,6,1,7,3,5].map(index=>rows[index]);
  const activity=(db,opportunityId,activityId,action,at,shiftId=null,signupId=null)=>db.query(`INSERT INTO volunteer_activities
   (tenant_id,opportunity_id,activity_id,shift_id,signup_id,actor_identity_id,action,at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
   [tenantId,opportunityId,activityId,shiftId,signupId,actor,action,at]);
  // Newest first, two of them one microsecond apart.
  const opportunities=groups(['2025-03-01T00:00:00.000002Z','2025-03-01T00:00:00.000001Z','2025-02-01T00:00:00Z']);
  await write(async db=>{
   for(const row of shuffled(opportunities)){
    await db.query(`INSERT INTO volunteer_opportunities
     (tenant_id,opportunity_id,name,description,location,status,version,created_by_identity_id,created_at)
     VALUES ($1,$2,'Mixed day','Help','Hall','open',1,$3,$4)`,[tenantId,row.id,actor,row.at]);
    await activity(db,row.id,randomUUID(),'created',row.at);
   }
  });
  const opportunityId=opportunities[0].id,path=base+'/'+opportunityId;
  const shifts=groups(['2025-07-01T08:00:00Z','2025-07-02T08:00:00Z','2025-07-03T08:00:00Z']);
  const history=groups(['2025-04-03T00:00:00Z','2025-04-02T00:00:00Z','2025-04-01T00:00:00Z']);
  await write(async db=>{
   for(const row of shuffled(shifts)){
    await db.query(`INSERT INTO volunteer_shifts
     (tenant_id,opportunity_id,shift_id,name,starts_at,ends_at,capacity,created_by_identity_id,created_at)
     VALUES ($1,$2,$3,'Mixed shift',$4::timestamptz,$4::timestamptz+interval '1 hour',200,$5,now())`,[tenantId,opportunityId,row.id,row.at,actor]);
   }
   for(const [index,row] of shuffled(history).entries())await activity(db,opportunityId,row.id,'shift_added',row.at,shifts[index].id);
  });
  // The shift with the larger id is filled first, so its queue numbers are smaller.
  const [first,second]=[shifts[6].id,shifts[0].id];
  assert.ok(first<second);
  const signups=[];
  for(const [index,shiftId] of [second,second,second,first,first,first].entries()){
   const name='Mixed '+index;
   const {party}=await other('/api/crm/people',{firstName:name,lastName:'Local',displayName:name,status:'active'},201);
   signups.push({id:randomUUID(),shiftId,partyId:party.partyId});
  }
  await write(async db=>{
   for(const row of signups){
    await db.query(`INSERT INTO volunteer_signups
     (tenant_id,opportunity_id,shift_id,signup_id,party_id,status,version,created_by_identity_id,created_at)
     VALUES ($1,$2,$3,$4,$5,'confirmed',1,$6,now())`,[tenantId,opportunityId,row.shiftId,row.id,row.partyId,actor]);
   }
   for(const [index,row] of signups.entries()){
    await activity(db,opportunityId,id('0',index),'confirmed','2025-03-20T00:00:00Z',row.shiftId,row.id);
   }
  });
  const ids=rows=>rows.map(row=>row.id);
  const latest=[...history.map(row=>row.id),...signups.map((row,index)=>id('0',index))];
  const expected={
   opportunities:[base,item=>item.opportunityId,ids(opportunities)],
   shifts:[path+'/shifts',item=>item.shiftId,ids(shifts)],
   reminders:[path+'/reminders',item=>item.shiftId,ids(shifts)],
   history:[path+'/history',item=>item.activityId,latest],
   hours:[path+'/hours',item=>item.signup.signupId,[...ids(signups.slice(3)),...ids(signups.slice(0,3))]],
   signups:[path+'/shifts/'+second+'/signups',item=>item.signupId,ids(signups.slice(0,3))]
  };
  for(const [name,[url,key,order]] of Object.entries(expected)){
   for(const limit of [1,2,4]){
    let found=(await walk(url,limit,other)).map(key);
    // The opportunity's own `created` entry has a random id and the oldest time.
    if(name==='history'){assert.equal(found.length,order.length+1,name);found=found.slice(0,-1);}
    assert.deepEqual(found,order,name+' by '+limit);
   }
  }
 });

 await t.test('record the plans for the orderings that have no matching index',async()=>{
  await tenantPool.withTenantSession(tenantId,async db=>{
   await db.query('ANALYZE volunteer_shifts').catch(()=>{});
   for(const [label,sql] of [
    ['shifts',`SELECT shift_id FROM volunteer_shifts WHERE tenant_id=$1 AND opportunity_id=$2 ORDER BY starts_at,shift_id LIMIT 51`],
    ['history',`SELECT activity_id FROM volunteer_activities WHERE tenant_id=$1 AND opportunity_id=$2 ORDER BY at DESC,activity_id LIMIT 51`]]){
    const {rows}=await db.query('EXPLAIN '+sql,[tenantId,opportunityId]);
    t.diagnostic(label+':\n'+rows.map(row=>row['QUERY PLAN']).join('\n'));
   }
  });
 });
});
