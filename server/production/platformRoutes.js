// The platform console's API. A separate realm from workspace sign-in: its own cookie, its own session table, and no
// route here can read a workspace's business data. Every query runs as the control role.
import {createHash,randomBytes} from 'node:crypto';
import {z} from 'zod';
import {PERSISTENCE_CODES} from '../persistence/contract.js';
import {cookieValue} from './authRoutes.js';
import {FUNCTIONS,FUNCTION_KEYS} from './functionCatalog.js';

export const PLATFORM_COOKIE='wimblo_platform_session';
const SESSION_MS=60*60*1000;
const sha=value=>createHash('sha256').update(value).digest('hex');
const csrfFor=token=>createHash('sha256').update('wimblo-platform-csrf-v1:'+token).digest('base64url');
const cookie=(value,maxAge)=>`${PLATFORM_COOKIE}=${value}; Path=/api/platform; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Strict`;

const statusChange=z.strictObject({
 status:z.enum(['active','suspended','legal_hold']),
 expectedVersion:z.number().int().positive(),
 reason:z.string().trim().min(3).max(500)
});
const controlChange=z.strictObject({mode:z.enum(['on','read_only','off']),reason:z.string().trim().min(3).max(500)});
const OUTCOMES={
 missing:[404,'NOT_FOUND','That workspace does not exist.'],
 conflict:[409,'VERSION_CONFLICT','The workspace changed since this page loaded. Reload and try again.'],
 transition:[409,'TRANSITION_REFUSED','That status change is not allowed from the current status.'],
 invalid:[400,'INVALID','Give a reason of 3 to 500 characters.'],
 refused:[401,'SIGNED_OUT','Sign in again.']
};

export function installPlatformRoutes(app,{passwordResetService=null,controlPool,identityService,mfaService,sso=null,appOrigin,securityEvent=()=>{},refusedEvent=()=>{},clock=Date.now}){
 const query=(sql,values)=>controlPool.withAdminSession(async session=>(await session.query(sql,values)).rows);
 const now=()=>new Date(typeof clock==='function'?clock():Date.now());
 const record=(action,identityId,actorIdentityId)=>query(
  `INSERT INTO wimblo_platform.control_audit(identity_id,actor_identity_id,action,target_type,target_id,details)
   VALUES($1::uuid,$2,$3,'identity',($1::uuid)::text,'{}'::jsonb)`,[identityId,actorIdentityId,action]);
 // An operator is granted, active, and a member of no workspace. Checked on every request, so revocation is immediate.
 const OPERATOR=`FROM wimblo_platform.platform_operators o
   JOIN wimblo_platform.global_identities i ON i.identity_id=o.identity_id AND i.status='active'
  WHERE o.revoked_at IS NULL AND NOT EXISTS(SELECT 1 FROM wimblo_platform.memberships m WHERE m.identity_id=o.identity_id AND m.status='active')`;
 const isOperator=async identityId=>(await query(`SELECT 1 ${OPERATOR} AND o.identity_id=$1`,[identityId])).length===1;
 const refuse=(res,status,code,error)=>res.status(status).json({error,code});
 const signedOut=res=>refuse(res,401,'SIGNED_OUT','Sign in again.');
 const badCredentials=(req,res,event='login_failed')=>{
  refusedEvent(req,res,event,401,'INVALID_CREDENTIALS');
  return refuse(res,401,'INVALID_CREDENTIALS','Email, password or code is not correct.');
 };

 const operator=async(req,res,next)=>{
  res.setHeader('Cache-Control','no-store');
  const token=cookieValue(req.headers.cookie,PLATFORM_COOKIE);
  if(!token)return signedOut(res);
  const [found]=await query(
   `SELECT o.identity_id,i.display_name,i.normalized_email FROM wimblo_platform.operator_sessions s
      JOIN (SELECT o.identity_id,i.security_version ${OPERATOR}) live ON live.identity_id=s.identity_id AND live.security_version=s.security_version
      JOIN wimblo_platform.platform_operators o ON o.identity_id=s.identity_id
      JOIN wimblo_platform.global_identities i ON i.identity_id=s.identity_id
     WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>$2`,[sha(token),now()]);
  if(!found)return signedOut(res);
  req.operator={identityId:found.identity_id,displayName:found.display_name,email:found.normalized_email,token};
  next();
 };
 const csrf=(req,res,next)=>{
  if(req.get('Origin')===appOrigin&&req.get('X-CSRF-Token')===csrfFor(req.operator.token))return next();
  refusedEvent(req,res,'csrf_rejected',403,'CSRF_REFUSED');
  return refuse(res,403,'CSRF_REFUSED','Reload the page and try again.');
 };
 const session=req=>({csrfToken:csrfFor(req.operator.token),operator:{displayName:req.operator.displayName,email:req.operator.email}});

 app.post('/api/platform/login',async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  const account=await identityService.authenticatePassword(req.body||{}).catch(error=>{
   if(error?.code===PERSISTENCE_CODES.INVALID)return null;
   throw error;
  });
  if(!account){
   // Recorded only for an address that is an operator, so the log never collects arbitrary typed input.
   const [known]=await query(`SELECT o.identity_id ${OPERATOR} AND i.normalized_email=$1`,[String(req.body?.email??'').trim().toLowerCase()]);
   if(known)await record('platform.sign_in_failed',known.identity_id,null);
   return badCredentials(req,res);
  }
  if(!await isOperator(account.identityId))return badCredentials(req,res);
  res.json(await mfaService.createChallenge(account.identityId));
 });

 app.post('/api/platform/verify',async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  // A challenge single sign-on issued, cancelled or not, never stands in for the operator's password.
  if(await sso?.challengeBinding(req.body?.challengeToken))return badCredentials(req,res,'mfa_failed');
  const verified=await mfaService.verifyChallenge(req.body?.challengeToken,req.body?.code)
   .catch(async error=>{
    securityEvent(req,res,error);
    // The challenge id names the operator, so a wrong or locked code is recorded against them.
    const id=z.string().uuid().safeParse(String(req.body?.challengeToken??'').split('.')[0]);
    if(id.success){
     const [known]=await query(`SELECT o.identity_id ${OPERATOR} AND o.identity_id=(SELECT identity_id FROM wimblo_platform.mfa_challenges WHERE challenge_id=$1)`,[id.data]);
     if(known)await record('platform.sign_in_failed',known.identity_id,null);
    }
    throw error;
   });
  const {identityId,securityVersion}=verified.identity;
  if(!await isOperator(identityId))return badCredentials(req,res,'mfa_failed');
  const token=randomBytes(32).toString('base64url');
  await query(`INSERT INTO wimblo_platform.operator_sessions(token_hash,identity_id,security_version,expires_at) VALUES($1,$2,$3,$4)`,
   [sha(token),identityId,securityVersion,new Date(now().getTime()+SESSION_MS)]);
  await record('platform.sign_in',identityId,identityId);
  res.setHeader('Set-Cookie',cookie(token,SESSION_MS/1000));
  res.json(session({operator:{token,displayName:verified.identity.displayName,email:verified.identity.normalizedEmail}}));
 });

 app.get('/api/platform/me',operator,(req,res)=>res.json(session(req)));

 app.post('/api/platform/logout',operator,csrf,async(req,res)=>{
  await query('UPDATE wimblo_platform.operator_sessions SET revoked_at=now() WHERE token_hash=$1',[sha(req.operator.token)]);
  await record('platform.sign_out',req.operator.identityId,req.operator.identityId);
  res.setHeader('Set-Cookie',cookie('',0));res.json({ok:true});
 });

 app.get('/api/platform/workspaces',operator,async(req,res)=>{
  const rows=await query('SELECT * FROM wimblo_platform.platform_workspaces($1)',[req.operator.identityId]);
  res.json({workspaces:rows.map(row=>({tenantId:row.tenant_id,name:row.name,status:row.status,lifecycleVersion:row.lifecycle_version,
   createdAt:row.created_at,members:row.members,modules:row.modules}))});
 });

 app.post('/api/platform/workspaces/:tenantId/status',operator,csrf,async(req,res)=>{
  const body=statusChange.safeParse(req.body),target=z.string().uuid().safeParse(req.params.tenantId);
  if(!target.success)return refuse(res,...OUTCOMES.missing);
  if(!body.success)return refuse(res,400,'INVALID','Choose a status and give a reason of 3 to 500 characters.');
  const {status,expectedVersion,reason}=body.data;
  const [{outcome}]=await query('SELECT wimblo_platform.platform_set_workspace_status($1,$2,$3,$4,$5) AS outcome',
   [req.operator.identityId,target.data,expectedVersion,status,reason]);
  if(outcome!=='updated')return refuse(res,...OUTCOMES[outcome]);
  res.json({tenantId:target.data,status,lifecycleVersion:expectedVersion+1});
 });

 const MEMBER_OUTCOMES={
  stale:[403,'SIGN_IN_AGAIN','Sign out and sign in again. Changing a member needs a sign-in from the last 15 minutes.'],
  missing:[404,'NOT_FOUND','There is no such member or workspace.'],
  conflict:[409,'CONFLICT','This member has changed. Reload the list and try again.'],
  operator_member:[409,'OPERATOR_MEMBER','That person is a Wimblo operator. Only the workspace can bring them back.'],
 last_owner:[409,'LAST_OWNER','This is the last active owner of the workspace. It needs another active owner first.'],
  invalid:[400,'INVALID','Give a reason of 3 to 500 characters.'],
  refused:OUTCOMES.refused
 };
 const memberReason=z.strictObject({reason:z.string().trim().min(3).max(500)});
 const MEMBER_ACTIONS={'reset-link':'reset_link',deactivate:'deactivate',reactivate:'reactivate','end-sessions':'end_sessions'};
 const resetAvailable=Boolean(passwordResetService?.emailEnabled);

 // A POST because it takes a reason and is recorded, in the platform log and where the workspace's owners can read it.
 app.post('/api/platform/workspaces/:tenantId/members',operator,csrf,async(req,res)=>{
  const body=memberReason.safeParse(req.body),target=z.string().uuid().safeParse(req.params.tenantId);
  if(!target.success)return refuse(res,...MEMBER_OUTCOMES.missing);
  if(!body.success)return refuse(res,...MEMBER_OUTCOMES.invalid);
  const [{result}]=await query('SELECT wimblo_platform.platform_workspace_members($1,$2,$3) AS result',[req.operator.identityId,target.data,body.data.reason]);
  if(result.outcome!=='listed')return refuse(res,...MEMBER_OUTCOMES[result.outcome]);
  res.json({members:result.members,resetAvailable});
 });

 app.post('/api/platform/workspaces/:tenantId/members/:memberId/:action',operator,csrf,async(req,res)=>{
  const body=memberReason.safeParse(req.body),ids=z.tuple([z.string().uuid(),z.string().uuid()]).safeParse([req.params.tenantId,req.params.memberId]);
  const action=Object.hasOwn(MEMBER_ACTIONS,req.params.action)?MEMBER_ACTIONS[req.params.action]:null;
  if(!ids.success||!action)return refuse(res,...MEMBER_OUTCOMES.missing);
  if(!body.success)return refuse(res,...MEMBER_OUTCOMES.invalid);
  if(action==='reset_link'&&!resetAvailable)return refuse(res,409,'NOT_SENT','Email delivery is not set up, so no reset link can be sent.');
  const [{result}]=await query('SELECT wimblo_platform.platform_member_action($1,$2,$3,$4,$5,$6) AS result',
   [req.operator.identityId,sha(req.operator.token),...ids.data,action,body.data.reason]);
  if(result.outcome!=='updated')return refuse(res,...MEMBER_OUTCOMES[result.outcome]);
  if(action!=='reset_link')return res.json({ok:true});
  const {sent}=await passwordResetService.sendForOperator({email:result.email,actorIdentityId:req.operator.identityId});
  if(!sent)return refuse(res,409,'NOT_SENT','No new link was sent. The member needs two-step verification, a link sent in the last 30 minutes still works, and only a few can be sent a day.');
  res.json({sent:true});
 });

 app.get('/api/platform/workspaces/:tenantId/functions',operator,async(req,res)=>{
  const target=z.string().uuid().safeParse(req.params.tenantId);
  if(!target.success)return refuse(res,...OUTCOMES.missing);
  const workspaces=await query('SELECT * FROM wimblo_platform.platform_workspaces($1)',[req.operator.identityId]);
  if(!workspaces.some(row=>row.tenant_id===target.data.toLowerCase()))return refuse(res,...OUTCOMES.missing);
  const saved=new Map((await query('SELECT function_key,mode FROM wimblo_platform.function_controls($1)',[target.data])).map(row=>[row.function_key,row.mode]));
  res.json({tenantId:target.data,functions:FUNCTIONS.map(({key,module,label})=>({key,module,label,mode:saved.get(key)??'on'}))});
 });

 app.post('/api/platform/workspaces/:tenantId/functions/:key',operator,csrf,async(req,res)=>{
  const body=controlChange.safeParse(req.body),target=z.string().uuid().safeParse(req.params.tenantId);
  if(!target.success)return refuse(res,...OUTCOMES.missing);
  if(!FUNCTION_KEYS.has(req.params.key))return refuse(res,404,'NOT_FOUND','There is no such function.');
  if(!body.success)return refuse(res,400,'INVALID','Choose on, read-only or off and give a reason of 3 to 500 characters.');
  const [{outcome}]=await query('SELECT wimblo_platform.platform_set_function_control($1,$2,$3,$4,$5) AS outcome',
   [req.operator.identityId,target.data,req.params.key,body.data.mode,body.data.reason]);
  if(outcome!=='updated')return refuse(res,...OUTCOMES[outcome]);
  res.json({tenantId:target.data,key:req.params.key,mode:body.data.mode});
 });

 // Platform actions and workspace creation only; other control events belong to the workspaces themselves.
 // shortcut: newest 100 entries, no paging; add a cursor when an operator needs older history here.
 app.get('/api/platform/activity',operator,async(req,res)=>{
  const rows=await query(
   `SELECT a.audit_id,a.at,a.action,a.tenant_id,i.display_name AS actor,s.display_name AS subject,
      a.details->>'from' AS from_status,a.details->>'to' AS to_status,a.details->>'reason' AS reason,a.details->>'function' AS function_key
     FROM wimblo_platform.control_audit a
     LEFT JOIN wimblo_platform.global_identities i ON i.identity_id=a.actor_identity_id
     LEFT JOIN wimblo_platform.global_identities s ON a.target_type='identity' AND s.identity_id=a.identity_id
    WHERE a.action LIKE 'platform.%' OR a.action IN ('tenant.provisioned','production.bootstrap')
    ORDER BY a.audit_id DESC LIMIT 100`);
  res.json({events:rows.map(row=>({id:String(row.audit_id),at:row.at,action:row.action,tenantId:row.tenant_id,actor:row.actor,subject:row.subject,
   from:row.from_status,to:row.to_status,reason:row.reason,function:row.function_key,functionLabel:FUNCTIONS.find(item=>item.key===row.function_key)?.label}))});
 });
}
