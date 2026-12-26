import {PERSISTENCE_CODES} from '../persistence/contract.js';
import {createCrmCrossReports,crossReportNeedsRecentSignIn,parseCrossReport} from './crmCrossReports.js';

const context=req=>({tenantId:req.productionSession.tenantId,actorRole:req.productionSession.membership.role,
 actorIdentityId:req.productionSession.identityId,auditSession:req.productionSession});
// The shared error handler hides every message, so the two answers a reader can act on are written here.
const answer=(res,error)=>{
 if(error?.code===PERSISTENCE_CODES.TIMEOUT)return res.status(503).json({error:'The report took too long. Shorten the dates.',code:'REPORT_TIMEOUT'});
 if(error?.detail?.tooLarge===true)return res.status(422).json({error:'The report is too large to export. Shorten the dates.',code:'REPORT_TOO_LARGE'});
 throw error;
};

export function installCrmCrossReportRoutes(app,{tenantPool,moduleService,auditService,clock,service,requireTenantSession,requireCsrf,requireRecentAuthentication}){
 const reports=service??createCrmCrossReports({tenantPool,moduleService,auditService,clock});
 // Body first, then the recent sign-in, as the other report routes do. A file always needs one.
 const checked=(needsRecent)=>[requireTenantSession,requireCsrf,
  (req,res,next)=>{parseCrossReport(req.params.key,req.body);next();},
  (req,res,next)=>needsRecent(req.params.key)?requireRecentAuthentication(req,res,next):next()];
 app.get('/api/crm/cross-reports',requireTenantSession,async(req,res)=>{
  res.set('Cache-Control','private, no-store');
  res.json(await reports.list(context(req)));
 });
 app.post('/api/crm/cross-reports/:key/run',...checked(crossReportNeedsRecentSignIn),async(req,res)=>{
  res.set('Cache-Control','private, no-store');
  try{res.json(await reports.run({...context(req),key:req.params.key,body:req.body}));}catch(error){answer(res,error);}
 });
 app.post('/api/crm/cross-reports/:key/export',...checked(()=>true),async(req,res)=>{
  try{
   const file=await reports.exportCsv({...context(req),key:req.params.key,body:req.body});
   res.setHeader('Content-Type','text/csv; charset=utf-8');res.setHeader('Content-Disposition',`attachment; filename="${file.filename}"`);
   res.setHeader('Cache-Control','private, no-store');res.setHeader('X-Content-Type-Options','nosniff');res.send(file.csv);
  }catch(error){answer(res,error);}
 });
}
