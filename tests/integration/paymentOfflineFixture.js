// One workspace with memberships, assessed dues and hand-recorded payments, for the offline payment tests.
import {randomUUID} from 'node:crypto';
import {createMembershipService} from '../../server/production/membershipService.js';
import {createMembershipDuesService} from '../../server/production/membershipDues.js';
import {createOfflinePaymentService} from '../../server/production/paymentOffline.js';
import {createPaymentService} from '../../server/production/paymentService.js';
import {createPaymentSettlementService} from '../../server/production/paymentSettlements.js';
import {createPaymentSourceService} from '../../server/production/paymentSources.js';
import {createTestPaymentProvider,disabledPaymentProvider} from '../../server/production/providers/paymentProvider.js';
import {funds} from './partyMergeFixture.js';
import {oldSchemaMembership} from './membershipSeed.js';

export const today=new Date().toISOString().slice(0,10);
export const date=offset=>new Date(Date.parse(today+'T00:00:00.000Z')+offset*86400000).toISOString().slice(0,10);
export const reason='Recorded for the offline payment tests';
export const STATUS='SELECT id,part,status FROM public.wimblo_crm_payment_status($1,$2::uuid[],$3::text[])';

export async function offlineWorkspace(f){
 const w=await f.world({modules:['core','membership','payments']}),deps={...f.deps,controlRepository:w.controlRepository},provider=createTestPaymentProvider();
 const {membership,dues}=f.upTo<92?oldSchemaMembership(w):
  {membership:createMembershipService(deps),dues:createMembershipDuesService(deps)};
 // The offline service runs with the provider production has: disabled.
 const offline=createOfflinePaymentService({...deps,provider:disabledPaymentProvider});
 const payments=createPaymentService({...deps,provider}),settlements=createPaymentSettlementService({...deps,provider}),sources=createPaymentSourceService({...deps,provider});
 const money=await funds(f,w);
 const call=fn=>w.run(fn);
 const body=extra=>({requestId:randomUUID(),...extra});
 const newPlan=async()=>(await call(auth=>membership.savePlan({auth,body:body({expectedVersion:0,name:`Plan ${randomUUID()}`,description:'Members',active:true,graceDays:0})}))).planId;
 const term=enrollmentId=>call(auth=>membership.get({auth,enrollmentId})).then(r=>r.enrollment);
 const decide=(item,action,expectedVersion,amountMinor,currency='USD',currencyScale=2)=>call(auth=>dues.record({auth,enrollmentId:item.id,termVersion:item.termVersion,
  body:body({action,expectedTermVersion:item.termVersion,expectedVersion,amountMinor,currency,currencyScale,reason})}));
 // One enrolled person with assessed dues.
 const owing=async(partyId,amountMinor=5000,{currency='USD',currencyScale=2,planId}={})=>{
  const plan=planId??await newPlan();
  const {enrollmentId}=await call(async auth=>membership.mutate({auth,action:'enroll',body:body({planId:plan,planVersion:1,partyId,partyVersion:await w.partyVersion(partyId),startsOn:date(-10),endsOn:date(40),reason})}));
  const termVersion=(await term(enrollmentId)).version;
  const item={kind:'dues',id:enrollmentId,part:String(termVersion),termVersion,partyId};
  await decide(item,'assess',0,amountMinor,currency,currencyScale);
  return item;
 };
 const cancel=async item=>{
  const {version}=await term(item.id);
  return call(auth=>membership.mutate({auth,action:'cancel',enrollmentId:item.id,body:body({expectedVersion:version,reason})}));
 };
 const fields=(item,extra)=>({requestId:randomUUID(),kind:'dues',sourceId:item.id,termVersion:item.termVersion,duesVersion:1,amountMinor:5000,
  currency:'USD',currencyScale:2,method:'cash',reference:null,receivedOn:today,confirmDuplicate:true,...extra});
 const record=(item,extra={})=>call(auth=>offline.record({auth,body:fields(item,extra)}));
 const correct=(paid,expectedVersion,extra={})=>call(auth=>offline.correct({auth,paymentId:paid.paymentId,
  body:{requestId:randomUUID(),expectedVersion,amountMinor:5000,method:'cash',reference:null,receivedOn:today,reason,confirmDuplicate:true,...extra}}));
 const giveBack=(paid,expectedVersion,amountMinor,extra={})=>call(auth=>offline.returnMoney({auth,paymentId:paid.paymentId,
  body:{requestId:randomUUID(),expectedVersion,amountMinor,returnedOn:today,reason,...extra}}));
 const voided=(paid,expectedVersion)=>call(auth=>offline.voidPayment({auth,paymentId:paid.paymentId,body:{requestId:randomUUID(),expectedVersion,reason}}));
 const list=item=>call(auth=>offline.list({auth,sourceId:item.id,termVersion:item.termVersion}));
 const history=paid=>call(auth=>offline.history({auth,paymentId:paid.paymentId}));
 const statuses=items=>w.q(STATUS,['dues',items.map(i=>i.id),items.map(i=>i.part)])
  .then(rows=>items.map(i=>rows.find(r=>r.id===i.id&&r.part===i.part)?.status));
 const status=item=>statuses([item]).then(rows=>rows[0]);
 const asOwner=fn=>f.owner.withTransaction(w.tenantId,fn);
 const moduleState=(module,state)=>asOwner(s=>s.query('UPDATE wimblo_platform.tenant_modules SET state=$3 WHERE tenant_id=$1 AND module_key=$2',[w.tenantId,module,state]));
 // A captured, matched and posted provider payment: what a source can be linked to.
 const paidByProvider=async(partyId,amountMinor=5000)=>{
  const {intentId}=await call(async auth=>payments.mutate({auth,action:'prepare',body:body({partyId,partyVersion:await w.partyVersion(partyId),amountMinor,currency:'USD',currencyScale:2})}));
  await call(auth=>payments.mutate({auth,action:'simulate',intentId,body:body({expectedVersion:1})}));
  const settle=(action,settlementId,extra)=>call(auth=>settlements.mutate({auth,action,settlementId,body:body(extra)}));
  const {settlementId}=await settle('create',null,{currency:'USD',currencyScale:2,grossMinor:amountMinor,feeMinor:100,refundMinor:0,lossMinor:0,netMinor:amountMinor-100});
  await settle('match',settlementId,{expectedVersion:1,intentId,intentVersion:2});
  await settle('post',settlementId,{expectedVersion:2,intentVersion:2});
  return settlementId;
 };
 const candidates=settlementId=>call(auth=>sources.candidates({auth,settlementId,kind:'dues'})).then(r=>r.candidates.map(c=>c.sourceId));
 const link=async(settlementId,item,linked=true)=>{
  const {version}=await call(auth=>sources.get({auth,settlementId}));
  return call(auth=>sources.record({auth,settlementId,body:{requestId:randomUUID(),expectedVersion:version,kind:'dues',sourceId:item.id,termVersion:item.termVersion,sourceVersion:1,linked}}));
 };
 return {...w,deps,offline,membership,money,newPlan,owing,decide,cancel,fields,record,correct,giveBack,voided,list,history,
  statuses,status,asOwner,moduleState,paidByProvider,candidates,link,call,body};
}
