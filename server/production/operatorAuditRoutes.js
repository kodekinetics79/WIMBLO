import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {roleCheck} from './recentSignIn.js';

const fail=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const operatorRoles=new Set(['owner','admin']);

export function installOperatorAuditRoutes(app,{auditService,requireTenantSession,requireRecentAuthentication}={}){
 if(!app||typeof app.get!=='function'||!auditService||typeof auditService.list!=='function')throw new TypeError('Operator audit route requires an app, audit service and session guards.');
 if(typeof requireTenantSession!=='function'||typeof requireRecentAuthentication!=='function')throw new TypeError('Operator audit route requires tenant and recent-authentication guards.');
 const operator=roleCheck((req,res,next)=>{if(!operatorRoles.has(req.productionSession?.membership?.role))return persistenceFail(PERSISTENCE_CODES.ISOLATION,'Operator audit access is required.');next();});
 app.get('/api/operator/audit',requireTenantSession,requireRecentAuthentication,operator,async(req,res)=>{
  const limit=req.query.limit===undefined?50:Number(req.query.limit),cursor=req.query.cursor===undefined?null:req.query.cursor;
  if(!Number.isSafeInteger(limit)||limit<1||limit>100)fail('Audit limit must be between 1 and 100.');
  if(cursor!==null&&(typeof cursor!=='string'||!cursor||cursor.length>1000))fail('Audit cursor is invalid.');
  res.json(await auditService.list({tenantId:req.productionSession.tenantId,limit,cursor}));
 });
 return auditService;
}
