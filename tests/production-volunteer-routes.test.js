import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {installVolunteerRoutes} from '../server/production/volunteerRoutes.js';

const tenantId=randomUUID(),identityId=randomUUID(),profileId=randomUUID(),opportunityId=randomUUID(),shiftId=randomUUID(),reservationId=randomUUID(),claimId=randomUUID(),accessLinkId=randomUUID();
const sessionRole=value=>(req,res,next)=>{req.productionSession={tenantId,identityId,membership:{role:value}};next();};
const pass=(req,res,next)=>next(),refuse=(req,res,next)=>next(Object.assign(new Error('middleware refused'),{status:403}));
const moduleFor=(state='enabled')=>(code,action)=>(req,res,next)=>{req.app.locals.moduleCall={tenantId,code,action};if(state==='disabled')return res.status(403).json({error:'Capability unavailable.',code:'MODULE_UNAVAILABLE',state});if(state==='suspended'&&action==='write')return res.status(403).json({error:'Capability unavailable.',code:'MODULE_UNAVAILABLE',state});next();};
const stub=()=>{
 const calls=[];
 const methods=['listWorkspace','createProfile','createOpportunity','createShift','reserve','cancelReservation','promoteReservation','issueAccessLink','revokeAccessLink','recordClaim','decideClaim','recordTime','configureReminders','selfService','selfReserve','selfCancel','selfClaim','selfConsent'];
 return {calls,service:Object.fromEntries(methods.map(name=>[name,async input=>{calls.push([name,input]);return {name,input};}]))};
};
function build({role='staff',csrf=pass,recent=pass,status='enabled',service}={}){
 const s=service||stub(),app=express();app.locals.moduleService={authorize:async()=>({allowed:true})};app.use(express.json());
 installVolunteerRoutes(app,{volunteerService:s.service,requireTenantSession:sessionRole(role),requireCsrf:csrf,requireRecentAuthentication:recent,requireModule:moduleFor(status)});
 app.use((error,req,res,next)=>{if(res.headersSent)return next(error);const status=error.status||500;res.status(status).json({error:status>=500?'Internal service error.':error.message,code:error.status===403?'REQUEST_REFUSED':'INVALID'});});
 return {app,...s};
}
async function request(app,path,{method='GET',body,headers={}}={}){
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');try{const response=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method,headers:{'Content-Type':'application/json',...headers},body:body===undefined?undefined:JSON.stringify(body)});let json=null;try{json=await response.json();}catch{}return {status:response.status,json};}finally{await new Promise(resolve=>server.close(resolve));}
}

test('authenticated staff routes exist behind the volunteer and core module gates',async()=>{
 const {app}=build();const staffBodies={
  [`/api/volunteer/workspace`]:undefined,
  [`/api/volunteer/profiles`]:{partyId:profileId,status:'active'},
  [`/api/volunteer/opportunities`]:{name:'Food pantry',description:'Sort food',location:'Main hall',slug:'food-pantry'},
  [`/api/volunteer/shifts`]:{opportunityId,timezone:'America/New_York',startsAt:'2026-12-18T09:00:00-05:00',endsAt:'2026-12-18T12:00:00-05:00',capacity:3,status:'open'},
  [`/api/volunteer/shifts/${shiftId}/reservations`]:{profileId},
  [`/api/volunteer/reservations/${reservationId}/cancel`]:{expectedVersion:1,reason:'Schedule changed'},
  [`/api/volunteer/reservations/${reservationId}/promote`]:{expectedVersion:1,reason:'Staff promotion'},
  [`/api/volunteer/claims/${claimId}/decision`]:{expectedVersion:1,status:'approved',startedAt:'2026-12-18T09:00:00-05:00',endedAt:'2026-12-18T12:00:00-05:00',reason:null},
  [`/api/volunteer/time`]:{profileId,startsAt:'2026-12-18T09:00:00-05:00',endsAt:'2026-12-18T12:00:00-05:00',reason:'Manual completed interval'},
  [`/api/volunteer/shifts/${shiftId}/reminders`]:{expectedVersion:1,enabled:true,leadMinutes:[1440]}
 };
 for(const [path,body] of Object.entries(staffBodies)){const response=await request(app,path,{method:path==='/api/volunteer/workspace'?'GET':'POST',body});assert.notEqual(response.status,404,path);assert.ok([200,201].includes(response.status),`${path}: ${response.status} ${JSON.stringify(response.json)}`);}
});

test('admin-only self-service link issue and revoke refuse staff at the route before service',async()=>{
 const {app,calls}=build({role:'staff'}),issue=await request(app,'/api/volunteer/access-links',{method:'POST',body:{profileId,expiresInHours:24,maxUses:3}});
 assert.equal(issue.status,403);assert.equal(calls.length,0);
 const admin=build({role:'admin'});assert.equal((await request(admin.app,'/api/volunteer/access-links',{method:'POST',body:{profileId,expiresInHours:24,maxUses:3}})).status,201);
 assert.equal((await request(admin.app,`/api/volunteer/access-links/${accessLinkId}/revoke`,{method:'POST',body:{expectedVersion:1,reason:'Volunteer left'}})).status,200);
});

test('viewer is read-only, helper has no workspace route, and suspended writes are refused before service',async()=>{
 const viewer=build({role:'viewer'});assert.equal((await request(viewer.app,'/api/volunteer/workspace')).status,200);assert.equal((await request(viewer.app,'/api/volunteer/profiles',{method:'POST',body:{partyId:profileId,status:'active'}})).status,403);
 const helper=build({role:'helper'});assert.equal((await request(helper.app,'/api/volunteer/workspace')).status,403);
 const suspended=build({role:'staff',status:'suspended'}),response=await request(suspended.app,'/api/volunteer/profiles',{method:'POST',body:{partyId:profileId,status:'active'}});assert.equal(response.status,403);assert.equal(suspended.calls.length,0);
});

test('strict bodies cannot override tenant or actor and CSRF/recent auth run before module gate',async()=>{
 const {app,calls}=build({role:'staff'});
 assert.equal((await request(app,'/api/volunteer/profiles',{method:'POST',body:{partyId:profileId,status:'active',tenantId:randomUUID()}})).status,400);
 assert.equal((await request(app,'/api/volunteer/profiles',{method:'POST',body:{partyId:profileId,status:'active',actorIdentityId:randomUUID()}})).status,400);
 assert.equal(calls.length,0);
 for(const [key,value] of [['csrf',refuse],['recent',refuse]]){const blocked=build({role:'staff',[key]:value});assert.equal((await request(blocked.app,'/api/volunteer/profiles',{method:'POST',body:{partyId:profileId,status:'active'}})).status,403);assert.equal(blocked.calls.length,0);}
});

test('public self-service has no session requirement and returns no workspace data',async()=>{
 const {app,calls}=build();
 const token='v'.repeat(48),response=await request(app,'/api/volunteer/self',{headers:{'X-Volunteer-Token':token}});
 assert.ok([200,400,403].includes(response.status));
 assert.equal(response.status,200);
 assert.equal(calls.length,1);assert.equal(calls[0][0],'selfService');assert.equal(calls[0][1].token,token);
 assert.equal(calls[0][1].tenantId,undefined);assert.equal(calls[0][1].actorIdentityId,undefined);
});
