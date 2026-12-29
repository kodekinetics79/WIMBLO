import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {isSalesCurrency} from '../../shared/salesMoney.js';
import {roleCheck} from './recentSignIn.js';

const id=z.string().uuid().transform(value=>value.toLowerCase());
const version=z.number().int().min(1).max(2147483646);
const paging=z.object({page:z.string().regex(/^[1-9]\d{0,6}$/).transform(Number).optional().default(1)}).strict();
const directory=paging.extend({
 q:z.string().refine(s=>s.isWellFormed()).regex(/^[^\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]*$/u).trim().max(200).optional().default('')
});
const prepare=z.object({
 requestId:id,partyId:id,partyVersion:version,amountMinor:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
 currency:z.string().regex(/^[A-Z]{3}$/),currencyScale:z.union([z.literal(0),z.literal(2),z.literal(3)])
}).strict().refine(row=>isSalesCurrency(row.currency,row.currencyScale));
const change=z.object({requestId:id,expectedVersion:version}).strict();

const adjust=change.extend({amountMinor:z.number().int().positive().max(Number.MAX_SAFE_INTEGER)});

function parse(schema,input){
 const result=schema.safeParse(input);
 if(!result.success)persistenceFail(C.INVALID,'Check the amount, currency and source.');
 return result.data;
}
const admin=roleCheck((req,res,next)=>{
 if(!['owner','admin'].includes(req.productionSession?.membership?.role))persistenceFail(C.ISOLATION,'Payments requires administrator access.');
 next();
});
function noQuery(req,res,next){
 if(Object.keys(req.query).length)persistenceFail(C.INVALID,'Unexpected payment parameters.');
 next();
}
export function paymentGuards({requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule}){
 const read=[requireTenantSession,requireRecentAuthentication,admin,requireModule('payments','read')];
 const write=[requireTenantSession,requireCsrf,requireRecentAuthentication,admin,requireModule('payments','write'),noQuery];
 // Ends something the provider still charges for, so it also works while Payments is suspended or retiring.
 const stop=[requireTenantSession,requireCsrf,requireRecentAuthentication,admin,requireModule('payments','read'),noQuery];
 return {read,write,stop};
}

export function installPaymentRoutes(app,{service,...guards}){
 const {read,write}=paymentGuards(guards);
 const path='/api/payments/intents',item=path+'/:intentId';
 const context=req=>({auth:req.productionSession,intentId:parse(id,req.params.intentId)});
 app.get(path,...read,async(req,res)=>res.json(await service.list({auth:req.productionSession,...parse(directory,req.query)})));
 app.get(item,...read,async(req,res)=>res.json(await service.get({...context(req),...parse(paging,req.query)})));
 app.post(path,...write,async(req,res)=>res.json(await service.mutate({auth:req.productionSession,action:'prepare',body:parse(prepare,req.body)})));
 for(const action of ['refund','dispute']){
  app.post(item+'/'+action,...write,async(req,res)=>res.json(await service.mutate({...context(req),action,body:parse(adjust,req.body)})));
 }
 for(const action of ['cancel','simulate','release','loss']){
  app.post(item+'/'+action,...write,async(req,res)=>res.json(await service.mutate({...context(req),action,body:parse(change,req.body)})));
 }
}
