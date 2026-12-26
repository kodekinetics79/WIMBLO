import express from 'express';
import {z} from 'zod';
import {OBJECT_MAX_BYTES} from '../persistence/objectStore.js';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {parseDocumentInput as parse,documentUploadSchema,validateDocumentUpload} from './crmDocumentService.js';
import {DOCUMENT_CATEGORIES,DOCUMENT_STATUSES,DOCUMENT_VISIBILITIES} from './grantsRules.js';

const id=z.string().uuid().transform(value=>value.toLowerCase());
const ids=z.object({grantId:id}).strict();
const query=documentUploadSchema.pick({fileName:true,contentType:true}).extend({
 requestId:id,title:z.string().trim().min(1).max(250).regex(/^[^\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+$/u),
 category:z.enum(DOCUMENT_CATEGORIES),docStatus:z.enum(DOCUMENT_STATUSES),
 visibility:z.enum(DOCUMENT_VISIBILITIES),evidenceDate:z.iso.date().refine(value=>!value.startsWith('0000'))
}).strict();

// The guards may finish the HTTP response themselves on revocation.
function recheck(req,res,guards){
 return async()=>{
  for(const guard of guards)await new Promise((resolve,reject)=>{
   let settled=false;
   function done(error){
    if(settled)return;
    settled=true;
    res.off('finish',denied);res.off('close',denied);
    error?reject(error):resolve();
   }
   function denied(){done(Object.assign(new Error('Session expired.'),{status:res.statusCode>=400?res.statusCode:401}));}
   if(res.headersSent||res.writableEnded||res.destroyed)return denied();
   res.once('finish',denied);res.once('close',denied);
   try{Promise.resolve(guard(req,res,done)).then(()=>{if(res.headersSent||res.writableEnded)denied();},done);}catch(error){done(error);}
  });
  return req.productionSession;
 };
}
export function installGrantEvidenceRoutes(app,{service,requireTenantSession,requireCsrf,requireRecentAuthentication,clock}){
 const base='/api/grants/:grantId/evidence',write=[requireTenantSession,requireCsrf,requireRecentAuthentication],read=[requireTenantSession,requireRecentAuthentication];
 const raw=express.raw({type:'application/octet-stream',limit:OBJECT_MAX_BYTES,inflate:false});
 app.post(base,...write,raw,async(req,res)=>{
  if(!req.is('application/octet-stream'))persistenceFail(C.INVALID,'Upload a binary file.');
  const {grantId}=parse(ids,req.params),metadata=parse(query,req.query);
  if(metadata.evidenceDate>clock().toISOString().slice(0,10))persistenceFail(C.INVALID,'Choose an evidence date through today.');
  validateDocumentUpload({...metadata,subjectId:grantId,tenantId:req.productionSession.tenantId,bytes:req.body});
  const result=await service.upload({grantId,metadata,bytes:req.body,auth:req.productionSession,refresh:recheck(req,res,write)});
  res.status(result.replayed?200:201).json(result);
 });
 // No step-up: opening a grant must not ask for authentication just to draw its controls.
 app.get(base,requireTenantSession,async(req,res)=>{
  parse(z.object({}).strict(),req.query);
  res.set('Cache-Control','private, no-store').json(await service.availability({...parse(ids,req.params),auth:req.productionSession}));
 });
 app.get(base+'/:documentId',...read,async(req,res)=>{
  parse(z.object({}).strict(),req.query);
  const result=await service.download({...parse(ids.extend({documentId:id}),req.params),auth:req.productionSession,refresh:recheck(req,res,read)});
  const name=encodeURIComponent(result.fileName).replace(/[!'()*]/g,char=>'%'+char.charCodeAt(0).toString(16).toUpperCase());
  res.set({'Content-Type':result.contentType,'Content-Disposition':"attachment; filename=\"download\"; filename*=UTF-8''"+name,
   'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff',
   'Content-Security-Policy':"default-src 'none'; sandbox",'Content-Length':String(result.bytes.length)});
  res.end(result.bytes);
 });
}
