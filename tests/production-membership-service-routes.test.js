import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {installMembershipRoutes} from '../server/production/membershipRoutes.js';
import {installServiceRoutes} from '../server/production/serviceRoutes.js';
import {requireModule} from '../server/production/moduleService.js';

const tenantId=randomUUID(),identityId=randomUUID(),id=randomUUID();
const pass=(req,res,next)=>next();
const refuse=(req,res)=>res.status(403).json({error:'refused',code:'MIDDLEWARE_REFUSED'});
const session=(role='staff')=>(req,res,next)=>{req.productionSession={tenantId,identityId,membership:{role,status:'active'}};req.tenantId=tenantId;next();};
const modulesFor=(states={})=>({calls:[],authorize:async({tenantId:tenant,code,action})=>{const state=states[code]??'enabled',allowed=state==='enabled'||(['suspended','retiring'].includes(state)&&['read','export'].includes(action));return {allowed,state,code,action};}});
async function request(app,path,{method='GET',body,headers={}}={}){const server=app.listen(0,'127.0.0.1');await once(server,'listening');try{const response=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method,headers:{'Content-Type':'application/json',...headers},body:body===undefined?undefined:JSON.stringify(body)});return {status:response.status,json:await response.json().catch(()=>null)};}finally{await new Promise(resolve=>server.close(resolve));}}
const stub=(names)=>{const calls=[];return {calls,service:Object.fromEntries(names.map(name=>[name,async input=>{calls.push([name,input]);return {marker:name};}]))};};
function build(kind,service,{role='staff',csrf=pass,recent=pass,states={},modules=modulesFor(states)}={}){const app=express();app.locals.moduleService=modules;app.use(express.json());const install=kind==='membership'?installMembershipRoutes:installServiceRoutes;const opts={[`${kind}Service`]:service,requireTenantSession:session(role),requireCsrf:csrf,requireRecentAuthentication:recent,requireModule};install(app,opts);app.use((error,req,res,next)=>res.status(error.status||500).json({error:'refused',code:error.code||'INTERNAL_ERROR'}));return {app,modules};}

const membershipMethods=['listPlans','createPlan','updatePlan','listTerms','enroll','getTerm','transitionTerm','createRenewalOffer','respondRenewal','linkPayment','reconcilePayment'];
const serviceMethods=['listQueues','createQueue','updateQueue','listPolicies','createPolicy','updatePolicy','listCases','createCase','getCase','updateCase','assignCase','addNote','transitionCase'];

test('membership routes are mounted under session, module, role, csrf and recent-auth gates',async()=>{
 const f=stub(membershipMethods),{app}=build('membership',f.service,{role:'admin'});
 assert.equal((await request(app,'/api/membership/plans')).status,200);
 // Membership uses the same production envelope as other packs; this fixture supplies a service stub rather than a repository.
 assert.equal((await request(app,'/api/membership/plans',{method:'POST',body:{name:'Gold',feeCents:100,currency:'USD',termUnit:'year',termCount:1}})).status,201);
 const disabled=build('membership',stub(membershipMethods).service,{role:'admin',states:{membership:'disabled'}}).app;
 assert.equal((await request(disabled,'/api/membership/plans')).status,403);
 assert.equal((await request(build('membership',stub(membershipMethods).service,{csrf:refuse}).app,'/api/membership/plans',{method:'POST',body:{}})).status,403);
 assert.equal((await request(build('membership',stub(membershipMethods).service,{recent:refuse}).app,'/api/membership/plans',{method:'POST',body:{}})).status,403);
});

test('service routes use the same gate order and expose no delete',async()=>{
 const f=stub(serviceMethods),{app}=build('service',f.service);
 assert.equal((await request(app,'/api/service/cases')).status,200);
 assert.equal((await request(app,'/api/service/cases',{method:'POST',body:{queueId:id,partyId:id,subject:'Help',category:'support',description:'Please help',slaPolicyId:id,slaPolicyVersion:1,priority:'normal'}})).status,201);
 assert.equal((await request(app,`/api/service/cases/${id}`,{method:'DELETE'})).status,404);
 assert.equal((await request(build('service',stub(serviceMethods).service,{states:{service:'suspended'}}).app,'/api/service/cases',{method:'POST',body:{}})).status,403);
});
