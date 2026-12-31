import {alsoNeeded,alsoShown,functionFor,onlyReads,stopsAccess} from './functionCatalog.js';

const REFUSALS={
 off:['FUNCTION_OFF','This has been turned off for your workspace.'],
 read_only:['FUNCTION_READ_ONLY','This is read-only for your workspace, so nothing can be changed.']
};

export function createFunctionControls({controlPool}){
 // shortcut: one indexed read per request, so a change applies at once; cache per workspace if it shows up in latency.
 const modes=tenantId=>controlPool.withAdminSession(async session=>Object.fromEntries(
  (await session.query('SELECT function_key,mode FROM wimblo_platform.function_controls($1)',[tenantId])).rows.map(row=>[row.function_key,row.mode])));
 const mode=async(tenantId,key)=>(await modes(tenantId))[key]??'on';
 // Wraps a sign-in guard: once the workspace is known, the route's function is checked. A failed read refuses the request.
 const gate=guard=>(req,res,next)=>guard(req,res,async error=>{
  if(error)return next(error);
  try{
   const tenantId=req.productionSession?.tenantId,path=req.baseUrl+req.path,found=tenantId&&functionFor(path);
   if(!found||stopsAccess(req.method,path,req.body))return next();
   const saved=await modes(tenantId),reading=onlyReads(req.method,path);
   for(const key of [found.key,...alsoShown(path),...(reading?[]:alsoNeeded(path))]){
    const current=saved[key]??'on';
    if(current==='on'||(current==='read_only'&&reading))continue;
    const [code,message]=REFUSALS[current]??REFUSALS.off;
    return res.status(403).json({error:message,code,function:key});
   }
   next();
  }catch(failure){next(failure);}
 });
 // For work with no signed-in member: public pages, signed requests and background follow-ups.
 const on=async(tenantId,key)=>await mode(tenantId,key)==='on';
 return Object.freeze({modes,mode,on,gate});
}
