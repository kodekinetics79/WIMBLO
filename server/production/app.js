import express from 'express';
import helmet from 'helmet';
import {join} from 'node:path';
import {createHash,createHmac} from 'node:crypto';
import {hashPassword as passwordHash,verifyPassword} from './passwordHash.js';
import {createControlRepository} from './controlRepository.js';
import {createIdentityService} from './identityService.js';
import {createGlobalMfaService} from './mfaService.js';
import {createSessionService} from './sessionService.js';
import {createModuleService,requireModule} from './moduleService.js';
import {createCrmRepository} from './crmRepository.js';
import {createCrmService} from './crmService.js';
import {createCrmReportingService} from './crmReportingService.js';
import {createCrmImportService} from './crmImportService.js';
import {createJobRepository} from './jobRepository.js';
import {installCrmRoutes} from './crmRoutes.js';
import {installProductionAuthRoutes} from './authRoutes.js';
import {installModuleRoutes} from './moduleRoutes.js';
import {createFundraisingRepository} from './fundraisingRepository.js';
import {createFundraisingService} from './fundraisingService.js';
import {installFundraisingRoutes} from './fundraisingRoutes.js';
import {createFundraisingSummary} from './fundraisingSummary.js';
import {createFundraisingReceiptService} from './fundraisingReceipts.js';
import {installFundraisingReceiptRoutes} from './fundraisingReceiptRoutes.js';
import {createAnnualReceiptService} from './fundraisingAnnualReceipts.js';
import {createGrantsRepository} from './grantsRepository.js';
import {createGrantsService,giftReaderFor} from './grantsService.js';
import {installGrantsRoutes} from './grantsRoutes.js';
import {createGrantsSummary} from './grantsSummary.js';
import {createSensitiveAuditService} from './sensitiveAuditService.js';
import {installOperatorAuditRoutes} from './operatorAuditRoutes.js';
import {createMembershipRepository} from './membershipRepository.js';
import {createMembershipService} from './membershipService.js';
import {installMembershipRoutes} from './membershipRoutes.js';
import {createServiceRepository} from './serviceRepository.js';
import {createServiceService} from './serviceService.js';
import {installServiceRoutes} from './serviceRoutes.js';

const nowMs=clock=>{const value=clock();const date=value instanceof Date?value:new Date(value);if(Number.isNaN(date.getTime()))throw new TypeError('Production clock is invalid.');return date.getTime();};
const derivedSecret=(secret,purpose)=>createHmac('sha256',secret).update(`wimblo/${purpose}/v1`).digest('base64url');

// shortcut: counters live in this process, so every limit multiplies by the instance count. render.yaml pins numInstances: 1; move the counters to the database before raising it.
function createRateLimit({clock,limit=10,windowMs=5*60_000,maxKeys=10_000,keyFor=req=>req.ip||'unknown',rejectAtCapacity=false}){
 const buckets=new Map();
 return (req,res,next)=>{
  const time=nowMs(clock),key=String(keyFor(req));let bucket=buckets.get(key);
  if(bucket?.resetAt<=time){buckets.delete(key);bucket=null;}
  if(!bucket){for(const [candidate,value] of buckets)if(value.resetAt<=time)buckets.delete(candidate);if(buckets.size>=maxKeys){if(rejectAtCapacity){res.setHeader('RateLimit-Limit',String(limit));res.setHeader('RateLimit-Remaining','0');res.setHeader('RateLimit-Reset',String(Math.ceil((time+windowMs)/1000)));res.setHeader('Retry-After',String(Math.max(1,Math.ceil(windowMs/1000))));return res.status(429).json({error:'Too many authentication attempts.',code:'RATE_LIMITED'});}buckets.delete(buckets.keys().next().value);}bucket={count:0,resetAt:time+windowMs};buckets.set(key,bucket);}
  bucket.count++;
  res.setHeader('RateLimit-Limit',String(limit));res.setHeader('RateLimit-Remaining',String(Math.max(0,limit-bucket.count)));res.setHeader('RateLimit-Reset',String(Math.ceil(bucket.resetAt/1000)));
  if(bucket.count>limit){res.setHeader('Retry-After',String(Math.max(1,Math.ceil((bucket.resetAt-time)/1000))));return res.status(429).json({error:'Too many authentication attempts.',code:'RATE_LIMITED'});}
  next();
 };
}

function defaultServices({config,controlPool,tenantPool,clock}){
 const repository=createControlRepository({pool:controlPool,clock:()=>new Date(nowMs(clock))});
 const controlRepository=createControlRepository({pool:controlPool,clock:()=>new Date(nowMs(clock))});
 const identityService=createIdentityService({repository,passwordHash,verifyPassword,invitationSecret:derivedSecret(config.sessionSecret,'invitation-signing'),clock:()=>new Date(nowMs(clock))});
 const auditService=createSensitiveAuditService({tenantPool,clock:()=>new Date(nowMs(clock))});
 const moduleService=createModuleService({tenantPool,auditService,clock:()=>new Date(nowMs(clock))});
 const jobRepository=createJobRepository({tenantPool,clock:()=>new Date(nowMs(clock))});
 const crmRepository=createCrmRepository({tenantPool,jobRepository,auditService,clock:()=>new Date(nowMs(clock))});
 const fundraisingRepository=createFundraisingRepository({tenantPool,jobRepository,auditService,clock:()=>new Date(nowMs(clock))});
 const grantsRepository=createGrantsRepository({tenantPool,jobRepository,auditService,clock:()=>new Date(nowMs(clock))});
 const membershipRepository=createMembershipRepository({tenantPool,auditService,clock:()=>new Date(nowMs(clock))});
 const serviceRepository=createServiceRepository({tenantPool,auditService,clock:()=>new Date(nowMs(clock))});
 const fundraisingService=createFundraisingService({repository:fundraisingRepository,moduleService,summary:createFundraisingSummary({tenantPool,moduleService,clock:()=>new Date(nowMs(clock))})});
 return {
  controlRepository,
  identityService,
  mfaService:createGlobalMfaService({repository,key:config.mfaEncryptionKey,clock:()=>nowMs(clock),issuer:'Wimblo'}),
  sessionService:createSessionService({repository,clock:()=>nowMs(clock),cookieName:config.cookieName}),
  moduleService,
  auditService,
  crmRepository,
  fundraisingRepository,
  fundraisingService,
  grantsRepository,
  membershipRepository,
  membershipService:createMembershipService({repository:membershipRepository,moduleService}),
  serviceRepository,
  serviceService:createServiceService({repository:serviceRepository,moduleService}),
  // Grants reads gifts only through the fundraising service (which authorizes fundraising itself); without it, links are forbidden and reconciliation is unavailable.
  grantsService:createGrantsService({repository:grantsRepository,moduleService,giftReader:giftReaderFor(fundraisingService),summary:createGrantsSummary({tenantPool,moduleService,clock:()=>new Date(nowMs(clock))}),clock:()=>new Date(nowMs(clock))}),
  fundraisingReceiptInstaller:(router,{guards})=>installFundraisingReceiptRoutes(router,{receiptService:createFundraisingReceiptService({tenantPool,moduleService,auditService,clock:()=>new Date(nowMs(clock))}),annualReceiptService:createAnnualReceiptService({tenantPool,moduleService,auditService,clock:()=>new Date(nowMs(clock))}),guards}),
  crmService:createCrmService({repository:crmRepository,moduleService,memberDirectory:identityService}),
  crmReportingService:createCrmReportingService({tenantPool,moduleService,auditService,clock:()=>new Date(nowMs(clock))}),
  crmImportService:createCrmImportService({tenantPool,moduleService,reconciliationSecret:derivedSecret(config.sessionSecret,'crm-import-reconciliation'),auditService,clock:()=>new Date(nowMs(clock))})
 };
}

const READY_CACHE_MS=5_000,SAFE_CODE=/^[A-Z0-9_]{1,64}$/;
const ipKey=req=>`ip:${req.ip||'unknown'}`;
const accountKey=req=>{const email=req.body?.email;return typeof email==='string'&&email.trim()?`account:${email.trim().toLowerCase().slice(0,320)}`:ipKey(req);};
const challengeKey=req=>{const token=req.body?.challengeToken;return typeof token==='string'&&token?`challenge:${createHash('sha256').update(token.slice(0,4096)).digest('base64url')}`:ipKey(req);};
const stderrSink=line=>process.stderr.write(`${JSON.stringify(line)}\n`);
const BULK_PATHS=['/api/crm/exports','/api/crm/reports/execute','/api/crm/imports','/api/crm/imports/*path'];

export function createProductionApp({config,controlPool,tenantPool,clock=()=>new Date(),services=null,log=stderrSink}={}){
 if(!config||config.processRole!=='web')throw new TypeError('Production application requires the web process role.');
 if(!controlPool||typeof controlPool.healthy!=='function'||!tenantPool||typeof tenantPool.healthy!=='function')throw new TypeError('Production application requires isolated control and tenant pools.');
 const renderProxy=config.network?.trustedProxyProvider==='render';
 if(!renderProxy&&(!Array.isArray(config.network?.trustedProxyCidrs)||!config.network.trustedProxyCidrs.length))throw new TypeError('Production application requires an explicit trusted proxy allowlist.');
 const app=express(),resolved=services||defaultServices({config,controlPool,tenantPool,clock});
 app.disable('x-powered-by');app.set('trust proxy',renderProxy?1:config.network.trustedProxyCidrs);
 // Render shortcut: trust exactly the one platform hop, so req.ip is the address that hop appended, never a client-supplied leftmost value.
 app.use(helmet({contentSecurityPolicy:{directives:{defaultSrc:["'self'"],baseUri:["'none'"],frameAncestors:["'none'"],objectSrc:["'none'"],scriptSrc:["'self'"],styleSrc:["'self'"],imgSrc:["'self'",'data:'],connectSrc:["'self'"]}},crossOriginEmbedderPolicy:{policy:'require-corp'}}));
 const emit=(req,res,event,status,code)=>{
  if(res.locals.securityLogged)return;res.locals.securityLogged=true;const route=req.route?.path;
  try{
   log({level:status>=500?'error':'warn',event,status,code,method:req.method,route:typeof route==='string'?route:null,
    tenantId:req.productionSession?.tenantId??null,timestamp:new Date(nowMs(clock)).toISOString()});
  }catch{}
 };
 // shortcut: /health is static and probed by Render without X-Forwarded-Proto, so it stays ahead of the HTTPS gate.
 app.get('/health',(req,res)=>{res.setHeader('Cache-Control','no-store');res.json({status:'ok',service:'wimblo-web'});});
 app.use((req,res,next)=>{const forwarded=req.get('X-Forwarded-Proto');if(forwarded!==undefined&&!/^(?:http|https)$/.test(forwarded))return res.status(400).json({error:'HTTPS is required.',code:'HTTPS_REQUIRED'});if(!req.secure)return res.status(400).json({error:'HTTPS is required.',code:'HTTPS_REQUIRED'});res.setHeader('Cache-Control','no-store');next();});
 app.use((req,res,next)=>{
  const origin=req.get('Origin');
  if(origin&&origin!==config.appOrigin){emit(req,res,'origin_refused',403,'ORIGIN_REFUSED');return res.status(403).json({error:'Origin is not allowed.',code:'ORIGIN_REFUSED'});}
  if(origin===config.appOrigin){res.setHeader('Access-Control-Allow-Origin',config.appOrigin);res.setHeader('Access-Control-Allow-Credentials','true');res.vary('Origin');}
  if(req.method==='OPTIONS'){res.setHeader('Access-Control-Allow-Methods','GET,POST,PATCH');res.setHeader('Access-Control-Allow-Headers','Content-Type,X-CSRF-Token,Idempotency-Key,X-Source-System,If-Match,X-Source-SHA256');return res.status(204).end();}
  next();
 });
 const bulkIpLimit=createRateLimit({clock,limit:60,rejectAtCapacity:true,keyFor:ipKey});
 const bulkIdentityLimit=createRateLimit({clock,limit:20,rejectAtCapacity:true,keyFor:req=>`identity:${req.productionSession?.identityId||req.ip||'unknown'}`});
 app.post(BULK_PATHS,bulkIpLimit);
 app.use('/api/crm/imports',express.text({limit:'1mb',type:'text/csv'}));
 app.use(express.json({limit:'64kb',strict:true,type:'application/json'}));
 let readyResult=null,readyUntil=0,readyProbe=null;
 const probeReady=()=>{
  if(readyResult!==null&&nowMs(clock)<readyUntil)return Promise.resolve(readyResult);
  const probe=async()=>{try{const [control,tenant]=await Promise.all([controlPool.healthy(),tenantPool.healthy()]);return Boolean(control&&tenant);}catch{return false;}};
  readyProbe??=probe().then(ok=>{readyResult=ok;readyUntil=nowMs(clock)+READY_CACHE_MS;return ok;}).finally(()=>{readyProbe=null;});
  return readyProbe;
 };
 app.get('/ready',async(req,res)=>(await probeReady())?res.json({status:'ready'}):res.status(503).json({status:'unavailable'}));
 app.use(['/api/auth/login','/api/auth/mfa/verify'],createRateLimit({clock}));
 app.use('/api/auth/login',createRateLimit({clock,rejectAtCapacity:true,keyFor:accountKey}));
 app.use('/api/auth/mfa/verify',createRateLimit({clock,rejectAtCapacity:true,keyFor:challengeKey}));
 const mfaConfirmationRateLimit=createRateLimit({clock,rejectAtCapacity:true,keyFor:req=>req.productionSession?.identityId?`identity:${req.productionSession.identityId}`:`ip:${req.ip||'unknown'}`});
 const auth=installProductionAuthRoutes(app,{identityService:resolved.identityService,mfaService:resolved.mfaService,sessionService:resolved.sessionService,appOrigin:config.appOrigin,mfaConfirmationRateLimit});
 app.post(BULK_PATHS,auth.requireTenantSession,bulkIdentityLimit);
 app.locals.moduleService=resolved.moduleService;if(resolved.auditService)installOperatorAuditRoutes(app,{auditService:resolved.auditService,requireTenantSession:auth.requireTenantSession,requireRecentAuthentication:auth.requireRecentAuthentication});installModuleRoutes(app,{moduleService:resolved.moduleService,requireTenantSession:auth.requireTenantSession,requireCsrf:auth.requireCsrf,requireRecentAuthentication:auth.requireRecentAuthentication});
 if(resolved.fundraisingService)installFundraisingRoutes(app,{fundraisingService:resolved.fundraisingService,requireTenantSession:auth.requireTenantSession,requireCsrf:auth.requireCsrf,requireRecentAuthentication:auth.requireRecentAuthentication,requireModule,receiptInstaller:resolved.fundraisingReceiptInstaller??null});
 if(resolved.grantsService)installGrantsRoutes(app,{grantsService:resolved.grantsService,requireTenantSession:auth.requireTenantSession,requireCsrf:auth.requireCsrf,requireRecentAuthentication:auth.requireRecentAuthentication,requireModule});
 if(resolved.membershipService)installMembershipRoutes(app,{membershipService:resolved.membershipService,requireTenantSession:auth.requireTenantSession,requireCsrf:auth.requireCsrf,requireRecentAuthentication:auth.requireRecentAuthentication,requireModule});
 if(resolved.serviceService)installServiceRoutes(app,{serviceService:resolved.serviceService,requireTenantSession:auth.requireTenantSession,requireCsrf:auth.requireCsrf,requireRecentAuthentication:auth.requireRecentAuthentication,requireModule});
 if(resolved.crmService)installCrmRoutes(app,{crmService:resolved.crmService,crmReportingService:resolved.crmReportingService,crmImportService:resolved.crmImportService,requireTenantSession:auth.requireTenantSession,requireCsrf:auth.requireCsrf,requireRecentAuthentication:auth.requireRecentAuthentication});
 if(typeof config.root==='string')app.use(express.static(join(config.root,'dist'),{dotfiles:'deny',fallthrough:true,index:'index.html'}));
 app.use((req,res)=>res.status(404).json({error:'Not found.',code:'NOT_FOUND'}));
 app.use((error,req,res,next)=>{if(res.headersSent)return next(error);const candidate=error?.type==='entity.too.large'?413:error?.status,status=Number.isInteger(candidate)&&candidate>=400&&candidate<=599?candidate:500;const safe=status===413?{error:'Request body is too large.',code:'BODY_TOO_LARGE'}:status===429?{error:'Too many requests.',code:'RATE_LIMITED'}:status>=500?{error:'Internal service error.',code:'INTERNAL_ERROR'}:{error:'Request was refused.',code:'REQUEST_REFUSED'};const route=req.route?.path,event=status>=500?'server_error':route==='/api/auth/login'?'login_failed':route==='/api/auth/mfa/verify'?'mfa_failed':res.locals.denial==='csrf'?'csrf_rejected':status===403?'authorization_denied':null;
  if(event)emit(req,res,event,status,SAFE_CODE.test(error?.code)?error.code:safe.code);
  res.status(status).json(safe);});
 return app;
}
