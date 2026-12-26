import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {installPaymentStatusRoutes} from '../server/production/paymentStatusRoutes.js';
import {createPaymentStatusService} from '../server/production/paymentStatus.js';
import {PAYMENT_STATUS_CODES,paymentStatusWords} from '../shared/paymentStatus.js';

test('every status code has words for dues, and for gifts except part paid',()=>{
 assert.deepEqual([...PAYMENT_STATUS_CODES],['unpaid','part_paid','paid','refund_due','nothing_due','settled_zero','disputed','review','unavailable']);
 assert.deepEqual(PAYMENT_STATUS_CODES.map(code=>paymentStatusWords('dues',code)),['Not paid','Part paid','Paid','Holding more than is owed',
  'Nothing owed','Settled, nothing held','Payment disputed','Payment needs review','Payment status unavailable']);
 assert.deepEqual(PAYMENT_STATUS_CODES.map(code=>paymentStatusWords('gift',code)),['No payment linked',null,'Payment linked',
  'Payments holds more than the gift amount','Nothing owed','Settled, nothing held','Payment disputed','Payments holds less than the gift amount: needs review','Payment status unavailable']);
 assert.equal(paymentStatusWords('dues','other'),null);
});

test('status is read in one tenant transaction with the actor bound, and only asked records come back',async()=>{
 const identityId=randomUUID(),tenantId=randomUUID(),ids=[randomUUID(),randomUUID()],log=[];
 const db={async query(sql,args){log.push(args);return {rows:[{id:ids[0],part:'2',status:'part_paid'}]};}};
 const service=createPaymentStatusService({tenantPool:{withTransaction:async(tenant,work)=>{assert.equal(tenant,tenantId);return work(db);}},
  auditService:{assertActor:async(_db,tenant,actor)=>log.push([tenant,actor])}});
 const auth={identityId,tenantId,tenant:{status:'active'},membership:{status:'active',role:'owner'}};
 assert.deepEqual(await service.read({auth,kind:'dues',asked:[{id:ids[0],part:'2'},{id:ids[1],part:'1'}]}),[{id:ids[0],part:'2',status:'part_paid'}]);
 assert.deepEqual(log,[[tenantId,identityId],['dues',ids,['2','1']]]);
 await assert.rejects(service.read({auth:{...auth,membership:{status:'active',role:'staff'}},kind:'dues',asked:[]}),error=>error.status===403);
 await assert.rejects(service.read({auth:{...auth,membership:{status:'active',role:'helper'}},kind:'gift',asked:[]}),error=>error.status===403);
});

test('the status route takes 1 to 100 exact records and guards the source module',async t=>{
 const app=express(),auth={identityId:randomUUID(),tenantId:randomUUID(),membership:{role:'owner'}},calls=[];
 const gate=name=>(req,res,next)=>{if(req.get('x-deny')===name)return res.sendStatus(403);req.productionSession=auth;next();};
 installPaymentStatusRoutes(app,{service:{read:async input=>{calls.push(input);return [];}},requireModule:(code,action)=>gate(code+'.'+action),requireTenantSession:gate('session')});
 app.use((error,req,res,next)=>res.sendStatus(error.status||500));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const get=async(query,deny='')=>{const response=await fetch(`http://127.0.0.1:${server.address().port}/api/payment-status?${query}`,{headers:{'x-deny':deny}});await response.text();return response.status;};
 const uuid=randomUUID(),dues=count=>'kind=dues&ids='+Array.from({length:count},()=>`${randomUUID()}:1`).join(',');
 assert.equal(await get(dues(100)),200);assert.equal(calls.at(-1).asked.length,100);
 assert.equal(await get(`kind=gift&ids=${uuid}`),200);assert.deepEqual(calls.at(-1).asked,[{id:uuid,part:null}]);
 assert.equal(await get(dues(1),'membership.read'),403);assert.equal(await get(`kind=gift&ids=${uuid}`,'fundraising.read'),403);
 assert.equal(await get(dues(1),'session'),403);
 const before=calls.length;
 for(const bad of ['kind=dues&ids=',dues(101),`kind=gift&ids=${uuid}:1`,`kind=dues&ids=${uuid}`,`kind=dues&ids=${uuid}:0`,
  `kind=dues&ids=${uuid}:1,`,'kind=gift&ids=nope',`kind=ticket&ids=${uuid}`,`ids=${uuid}`,`kind=gift&ids=${uuid}&x=1`])
  assert.equal(await get(bad),400,bad);
 for(const role of ['staff','viewer']){
  auth.membership.role=role;
  assert.equal(await get(dues(1)),403);assert.equal(await get(`kind=gift&ids=${uuid}`),200);
 }
 auth.membership.role='helper';assert.equal(await get(`kind=gift&ids=${uuid}`),403);
 assert.equal(calls.length,before+2);
});
