import {hasManagerGrant} from './crmManagerGrants.js';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {roleCheck} from './recentSignIn.js';

export function installCrmDirectoryRoutes(app,{directoryService,requireTenantSession,requireCsrf,requireRecentAuthentication}={}){
 const guards=[requireTenantSession,requireCsrf,requireRecentAuthentication];
 if(guards.some(guard=>typeof guard!=='function'))throw new TypeError('Directory routes require tenant, CSRF and recent authentication guards.');
 const methods=['list','listViews','saveView','removeView','preview','confirm'];
 if(methods.some(method=>typeof directoryService?.[method]!=='function'))throw new TypeError('Directory service is required.');
 const roles=allowed=>roleCheck((req,res,next)=>{
  if(!allowed.includes(req.productionSession?.membership?.role))persistenceFail(C.ISOLATION,'Directory operation is unavailable.');
  next();
 });
 const read=[requireTenantSession,roles(['owner','admin','staff','viewer'])];
 const personal=[...read,requireCsrf];
 const reviewed=[...guards,roleCheck((req,res,next)=>{
  if(!['owner','admin'].includes(req.productionSession?.membership?.role)&&!hasManagerGrant(req.productionSession,'bulk')){
   persistenceFail(C.ISOLATION,'Directory operation is unavailable.');
  }
  next();
 })];

 function handler(method,status=200){
  return async(req,res)=>{
   const input=req.method==='POST'?req.body:req.query;
   if(!input||typeof input!=='object'||Array.isArray(input)||Object.hasOwn(input,'auditSession')||
      Object.hasOwn(input,'viewId')||(method!=='list'&&Object.keys(req.query).length)){
    persistenceFail(C.INVALID,'Invalid directory request.');
   }
   const result=await directoryService[method]({...input,...req.params,auditSession:req.productionSession});
   res.status(status).json(result);
  };
 }
 const path='/api/crm/directory';
 app.get(path,...read,handler('list'));
 app.get(path+'/views',...read,handler('listViews'));
 app.post(path+'/views',...personal,handler('saveView',201));
 app.post(path+'/views/:viewId/remove',...personal,handler('removeView'));
 app.post(path+'/bulk/preview',...reviewed,handler('preview'));
 app.post(path+'/bulk/confirm',...reviewed,handler('confirm'));
}
