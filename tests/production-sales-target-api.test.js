import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {installSalesTargetRoutes} from '../server/production/salesTargets.js';

const period={month:'2027-02',currency:'USD'};
const target={rosterToken:'a'.repeat(64),...period,teamId:randomUUID(),teamVersion:1,expectedVersion:0,targetCents:12345,requestId:randomUUID()};

function fixture(){
 const routes={},events=[],tenantId=randomUUID(),identityId=randomUUID();
 const auth={tenantId,identityId,membership:{role:'owner'}};
 const team={team_id:target.teamId,version:1,name:'Services',member_ids:[randomUUID()]};
 const state={team,events,auth,allowed:true,role:'owner',transactions:0};
 const db={query:async(sql,args)=>{
  if(sql.includes('/*targets:lock*/'))return {rows:[]};
  if(sql.includes('/*targets:access*/')){
   assert.deepEqual(args.slice(0,2),[tenantId,identityId]);
   assert.match(sql,/FOR SHARE/);
   return {rows:[{role:state.role}]};
  }
  if(sql.includes('/*targets:teams*/'))return {rows:[team]};
  if(sql.includes('/*targets:report*/'))return {rows:[]};
  if(sql.includes('/*targets:receipt*/'))return {rows:state.stored?[state.stored]:[]};
  if(sql.includes('/*targets:current*/'))return {rows:[]};
  if(sql.includes('/*targets:save*/')){
   assert.deepEqual(args,[tenantId,team.team_id,team.name,1,team.member_ids,'2027-02-01','USD',12345,1,target.requestId,identityId,null]);
   state.stored={member_ids:team.member_ids,team_id:team.team_id,team_version:1,request_id:target.requestId,actor_identity_id:identityId,
    month:'2027-02',currency:'USD',version:1,target_cents:'12345'};
   return {rows:[state.stored]};
  }
  assert.fail(sql);
 }};
 const guard=()=>{},recent=()=>{},csrf=()=>{};
 const register=method=>(path,...handlers)=>{
  assert.equal(path,'/api/crm/sales-targets');
  routes[method]=handlers.pop();
  assert.deepEqual(handlers,method==='post'?[guard,csrf,recent]:[guard,recent]);
 };
 installSalesTargetRoutes({get:register('get'),post:register('post')},{
  tenantPool:{withTransaction:async(id,fn)=>{state.transactions++;assert.equal(id,tenantId);return fn(db);}},
  moduleService:{authorize:async(scope,session)=>{
   assert.equal(session,db);assert.equal(scope.code,'sales');return {allowed:state.allowed};
  }},
  auditService:{
   assertActor:async(session,id,actor)=>assert.deepEqual([session,id,actor],[db,tenantId,identityId]),
   recordInTransaction:async(session,event)=>{assert.equal(session,db);events.push(event);}
  },
  requireTenantSession:guard,requireCsrf:csrf,requireRecentAuthentication:recent
 });
 state.call=async(body,query=body?{}:period)=>{
  const result={status:200};
  const res={set(){return this;},status(code){result.status=code;return this;},json(data){result.body=data;}};
  await routes[body?'post':'get']({body,query,is:()=>true,productionSession:auth},res);
  return result;
 };
 return state;
}

test('target inputs require a real calendar month, exact cents, supported currency and strict keys',async()=>{
 const f=fixture();
 for(const patch of [{rosterToken:undefined},{month:'0000-01'},{month:'2027-13'},{month:'2027-1'},{currency:'KWD'},{currency:'JPY'},{currency:'usd'},
  {targetCents:0},{targetCents:0.5},{targetCents:Number.MAX_SAFE_INTEGER+1},{expectedVersion:-1},{teamVersion:0},{memberIds:[]}]){
  await assert.rejects(f.call({...target,...patch}),{status:400});
 }
 await assert.rejects(f.call(undefined,{...period,tenantId:randomUUID()}),{status:400});
 await assert.rejects(f.call(target,{force:'true'}),{status:400});
 assert.equal(f.transactions,0);
});

test('team targets require a matching live role and module grant',async()=>{
 const f=fixture();
 for(const role of ['viewer','staff']){
  f.auth.membership.role=role;
  await assert.rejects(f.call(),{status:403});
  await assert.rejects(f.call(target),{status:403});
 }
 assert.equal(f.transactions,0);
 f.auth.membership.role='owner';f.role='staff';
 await assert.rejects(f.call(),{status:403});
 f.role='owner';f.allowed=false;
 await assert.rejects(f.call(target),{status:403});
 assert.equal(f.events.length,0);
});

test('target replay binds actor and reviewed terms without duplicate audit or member disclosure',async()=>{
 const f=fixture();
 const list=(await f.call()).body;
 const {rosterToken}=list.teams[0];
 assert.match(rosterToken,/^[a-f0-9]{64}$/);
 const reviewed={...target,rosterToken};
 assert.deepEqual(list,{...period,teams:[{teamId:target.teamId,name:'Services',version:1,memberCount:1,rosterToken}],targets:[]});
 const first=await f.call(reviewed);
 assert.equal(first.status,201);
 assert.deepEqual(first.body,{...period,teamId:target.teamId,targetCents:12345,version:1,requestId:target.requestId});
 assert.deepEqual(await f.call(reviewed),{status:200,body:first.body});
 for(const patch of [{rosterToken:'b'.repeat(64)},{targetCents:2},{currency:'CAD'},{month:'2027-01'},{teamId:randomUUID()},{teamVersion:2},{expectedVersion:1,rosterToken:undefined}]){
  await assert.rejects(f.call({...reviewed,...patch}),{status:409});
 }
 f.stored.actor_identity_id=randomUUID();
 await assert.rejects(f.call(reviewed),{status:409});
 assert.equal(f.events.length,1);
 assert.equal(f.events[0].action,'sales.target.created');
 assert.deepEqual(f.events[0].details,{version:1});
});

test('a role change invalidates a reviewed roster even without a team edit',async()=>{
 const f=fixture();
 const {rosterToken}=(await f.call()).body.teams[0];
 f.team.member_ids=[randomUUID()];
 await assert.rejects(f.call({...target,rosterToken}),{status:409});
 assert.equal(f.events.length,0);
});
