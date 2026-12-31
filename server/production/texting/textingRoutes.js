import express from 'express';
import {z} from 'zod';
import {MAX_SMS} from '../../../shared/sms.js';
import {PERSISTENCE_CODES as C,persistenceFail} from '../../persistence/contract.js';
import {id,version,parse} from '../marketingRoutePolicy.js';
import {roleCheck} from '../recentSignIn.js';
import {twiml} from './textingWebhooks.js';

const text=(max,{lines=false}={})=>z.string().refine(value=>value.isWellFormed())
 .refine(value=>!(lines?/[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e]/:/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e]/).test(value))
 .transform(value=>value.trim()).pipe(z.string().max(max));
const message=text(MAX_SMS,{lines:true}).pipe(z.string().min(1));
const phone=z.string().regex(/^\+[1-9][0-9]{6,14}$/);
const minute=z.number().int().min(0).max(1439);
const sid=prefix=>z.union([z.literal(''),z.string().regex(new RegExp(`^${prefix}[0-9a-fA-F]{32}$`))]);
const settings=z.object({expectedVersion:z.number().int().min(0).max(2147483646),enabled:z.boolean(),accountSid:sid('AC'),
 authToken:z.string().regex(/^[\x21-\x7e]{8,200}$/).optional(),fromNumber:text(30),messagingServiceSid:sid('MG'),
 countryCode:z.string().regex(/^[1-9][0-9]{0,2}$/),quietStart:minute,quietEnd:minute,dailyLimit:z.number().int().min(1).max(100000),
 priceMicros:z.number().int().min(0).max(10000000),helpReply:text(320)}).strict();
const consent=z.object({contactId:id,action:z.enum(['grant','withdraw']),reason:text(300).pipe(z.string().min(1))}).strict();
const send=z.object({requestId:id,contactId:id.optional(),phone:phone.optional(),body:message}).strict()
 .refine(value=>Boolean(value.contactId)!==Boolean(value.phone));
const audience={audienceId:id,version,body:message};
const preview=z.object(audience).strict();
const start=z.object({requestId:id,name:text(100).pipe(z.string().min(1)),...audience,expectedCount:z.number().int().min(1)}).strict();
const paged=z.object({page:z.string().regex(/^[1-9]\d{0,5}$/).transform(Number).optional().default(1)}).strict();

const allow=(...roles)=>roleCheck((req,res,next)=>{
 if(!roles.includes(req.productionSession?.membership?.role))persistenceFail(C.ISOLATION,'Texting access is unavailable.');
 next();
});

export function installTextingRoutes(app,{service,requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule}){
 const anyone=allow('owner','admin','staff'),admin=allow('owner','admin');
 const read=[requireTenantSession,anyone,requireModule('core','read')];
 const write=[requireTenantSession,requireCsrf,anyone,requireModule('core','write')];
 const campaignRead=[requireTenantSession,anyone,requireModule('marketing','read')];
 const campaignWrite=[requireTenantSession,requireCsrf,requireRecentAuthentication,admin,requireModule('marketing','write')];
 const auth=req=>({auth:req.productionSession});
 app.get('/api/texting/settings',...read,async(req,res)=>res.json(await service.settings(auth(req))));
 app.put('/api/texting/settings',requireTenantSession,requireCsrf,requireRecentAuthentication,admin,requireModule('core','write'),
  async(req,res)=>res.json(await service.saveSettings({...auth(req),body:parse(settings,req.body)})));
 app.get('/api/texting/people/:partyId',...read,async(req,res)=>res.json(await service.person({...auth(req),partyId:parse(id,req.params.partyId)})));
 app.post('/api/texting/consent',...write,async(req,res)=>res.json(await service.consent({...auth(req),body:parse(consent,req.body)})));
 app.post('/api/texting/messages',...write,async(req,res)=>res.json(await service.send({...auth(req),body:parse(send,req.body)})));
 app.get('/api/texting/inbox',...read,async(req,res)=>res.json(await service.inbox({...auth(req),...parse(paged,req.query)})));
 // The number goes in the body so it never appears in an address or a log.
 app.post('/api/texting/threads',...write,async(req,res)=>res.json(await service.thread({...auth(req),body:parse(z.object({phone}).strict(),req.body)})));
 app.get('/api/texting/campaigns',...campaignRead,async(req,res)=>res.json(await service.campaigns({...auth(req),...parse(paged,req.query)})));
 app.post('/api/texting/campaigns/preview',...campaignWrite,async(req,res)=>res.json(await service.preview({...auth(req),body:parse(preview,req.body)})));
 app.post('/api/texting/campaigns',...campaignWrite,async(req,res)=>res.json(await service.start({...auth(req),body:parse(start,req.body)})));
 app.post('/api/texting/campaigns/:campaignId/continue',...campaignWrite,async(req,res)=>res.json(await service.next({...auth(req),campaignId:parse(id,req.params.campaignId)})));
}

// Public, signed by the provider. Installed before the JSON parser: the provider posts a form.
export function installTextingWebhookRoutes(app,{webhooks,statusLimit,inboundLimits}){
 const form=express.urlencoded({extended:false,limit:'32kb',parameterLimit:100});
 const request=req=>({params:Object.fromEntries(Object.entries(req.body??{}).filter(([,value])=>typeof value==='string')),signature:req.get('x-twilio-signature')});
 const answer=(res,result)=>result?res.type('text/xml').send(twiml(result.reply)):res.status(403).json({error:'The request was not accepted.',code:'FORBIDDEN'});
 app.post('/sms-hooks/:tenantId/inbound',...inboundLimits,form,async(req,res)=>answer(res,await webhooks.inbound(req.params.tenantId,request(req))));
 app.post('/sms-hooks/:tenantId/status/:messageId',statusLimit,form,async(req,res)=>answer(res,await webhooks.status(req.params.tenantId,req.params.messageId,request(req))));
}
