import {createHash} from 'node:crypto';
import {z} from 'zod';
import {PERSISTENCE_CODES as codes,persistenceFail} from '../persistence/contract.js';
import {isSalesCurrency} from '../../shared/salesMoney.js';

const id=z.string().uuid().toLowerCase();
const period=z.object({
 month:z.string().regex(/^(?!0000)\d{4}-(?:0[1-9]|1[0-2])$/),
 currency:z.string(),currencyScale:z.union([z.literal(0),z.literal(3)]).optional()
}).strict();
const validScale=input=>isSalesCurrency(input.currency,input.currencyScale);
const filterSchema=period.extend({
 currencyScale:z.enum(['0','3']).transform(Number).optional()
}).refine(validScale);
const command=period.extend({
 teamId:id,teamVersion:z.number().int().positive().max(2147483647),
 targetCents:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
 expectedVersion:z.number().int().min(0).max(2147483646),requestId:id,
 rosterToken:z.string().regex(/^[a-f0-9]{64}$/).optional()
}).strict().refine(validScale).refine(input=>(input.expectedVersion===0)===(input.rosterToken!==undefined));
const invalid=()=>persistenceFail(codes.INVALID,'Invalid sales target request.');
const denied=()=>persistenceFail(codes.ISOLATION,'Sales targets are unavailable.');
const conflict=()=>persistenceFail(codes.CONFLICT,'The team or target changed. Review the current target and roster.');
function parse(schema,value){
 const result=schema.safeParse(value);
 if(!result.success)invalid();
 return result.data;
}

// Eligibility can change without an edit to the team. Compare reviewed and live
// member sets at creation without returning individual identities to the client.
function rosterToken(tenantId,team){
 return createHash('sha256').update(JSON.stringify([tenantId,team.team_id,team.member_ids])).digest('hex');
}

async function teams(db,tenantId){
 const {rows}=await db.query(`/*targets:teams*/ SELECT team_id,name,version,member_ids
  FROM public.wimblo_sales_teams() ORDER BY lower(name),team_id LIMIT 101`);
 if(rows.length>100)conflict();
 return rows.map(row=>({...row,token:rosterToken(tenantId,row)}));
}

// Attribute a deal to its current owner on each team's original roster. Never
// roll up overlapping teams. A change of ownership must not reset the win date.
async function report(db,tenantId,{month,currency,currencyScale}){
 const {rows}=await db.query(`/*targets:report*/
  WITH latest AS (
   SELECT DISTINCT ON (team_id) team_id,team_name,team_version,member_ids,version,target_cents
   FROM sales_team_targets WHERE tenant_id=$1 AND month=$2::date AND currency=$3
   AND currency_scale IS NOT DISTINCT FROM $4::smallint ORDER BY team_id,version DESC
  ), deals AS (
   SELECT o.owner_identity_id,o.status,o.amount_cents,o.probability
   FROM opportunities o WHERE o.tenant_id=$1 AND o.currency=$3 AND o.currency_scale IS NOT DISTINCT FROM $4::smallint AND o.owner_identity_id IS NOT NULL
   AND ((o.status='open' AND o.expected_close_date >= $2::date AND o.expected_close_date < $2::date+interval '1 month')
    OR (o.status='won' AND (
     SELECT date_trunc('month',e.at AT TIME ZONE 'UTC')::date
     FROM opportunity_stage_events e WHERE e.tenant_id=o.tenant_id AND e.opportunity_id=o.opportunity_id
      AND e.to_stage_id=o.stage_id ORDER BY e.at DESC LIMIT 1
    )=$2::date))
  )
  SELECT t.team_id,t.team_name,t.team_version,cardinality(t.member_ids) AS members,t.version,t.target_cents,
    count(*) FILTER (WHERE d.status='open') AS open_count,
    count(*) FILTER (WHERE d.status='won') AS won_count,
    coalesce(sum(d.amount_cents) FILTER (WHERE d.status='won'),0)::text AS won,
    coalesce(sum(d.amount_cents) FILTER (WHERE d.status='open'),0)::text AS open,
    round(coalesce(sum(d.amount_cents::numeric*d.probability) FILTER (WHERE d.status='open'),0)/100)::text AS weighted
   FROM latest t LEFT JOIN deals d ON d.owner_identity_id=ANY(t.member_ids)
   GROUP BY t.team_id,t.team_name,t.team_version,t.version,t.target_cents,cardinality(t.member_ids)
   ORDER BY lower(t.team_name),t.team_id`,[tenantId,month+'-01',currency,currencyScale??null]);
 return rows.map(row=>({
  teamId:row.team_id,teamName:row.team_name,teamVersion:row.team_version,memberCount:row.members,
  version:row.version,targetCents:Number(row.target_cents),wonCents:row.won,openCents:row.open,
  weightedCents:row.weighted,wonCount:Number(row.won_count),openCount:Number(row.open_count)
 }));
}

async function save(db,auth,input,auditService){
 const {tenantId,identityId}=auth;
 const {teamId,month,currency,requestId,expectedVersion,teamVersion,targetCents}=input;
 const version=expectedVersion+1;
 const body={teamId,month,currency,requestId,version,targetCents,...(input.currencyScale===undefined?{}:{currencyScale:input.currencyScale})};
 const {rows:[prior]}=await db.query(`/*targets:receipt*/ SELECT team_id,team_version,member_ids,
  to_char(month,'YYYY-MM') AS month,currency,currency_scale,target_cents,version,actor_identity_id
  FROM sales_team_targets WHERE tenant_id=$1 AND request_id=$2`,[tenantId,requestId]);
 if(prior){
  if((prior.currency_scale??null)!==(input.currencyScale??null)||prior.actor_identity_id!==identityId||prior.team_id!==teamId||prior.team_version!==teamVersion||
     prior.month!==month||prior.currency!==currency||Number(prior.target_cents)!==targetCents||
     prior.version!==version||(!expectedVersion&&input.rosterToken!==rosterToken(tenantId,prior)))conflict();
  return {body,status:200};
 }
 const team=(await teams(db,tenantId)).find(row=>row.team_id===teamId);
 if(!team)conflict();
 const {rows:[current]}=await db.query(`/*targets:current*/ SELECT currency_scale,team_name,team_version,member_ids,target_cents,version
  FROM sales_team_targets WHERE tenant_id=$1 AND team_id=$2 AND month=$3::date AND currency=$4
  ORDER BY version DESC LIMIT 1`,[tenantId,teamId,month+'-01',currency]);
 if((current&&(current.currency_scale??null)!==(input.currencyScale??null))||(current?.version??0)!==expectedVersion||(current?.team_version??team.version)!==teamVersion||
    (current&&Number(current.target_cents)===targetCents)||
    (!current&&(!team.member_ids.length||team.token!==input.rosterToken)))conflict();
 const {rows:[created]}=await db.query(`/*targets:save*/ INSERT INTO sales_team_targets
  (tenant_id,team_id,team_name,team_version,member_ids,month,currency,target_cents,version,request_id,actor_identity_id,currency_scale)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING RETURNING version`,
  [tenantId,teamId,current?.team_name??team.name,teamVersion,current?.member_ids??team.member_ids,
   month+'-01',currency,targetCents,version,requestId,identityId,input.currencyScale??null]);
 if(!created)conflict();
 await auditService.recordInTransaction(db,{
  auditSession:auth,tenantId,actorIdentityId:identityId,
  action:current?'sales.target.updated':'sales.target.created',
  targetType:'sales_team_target',targetId:requestId,details:{version}
 });
 return {body,status:201};
}

export function installSalesTargetRoutes(app,{
 tenantPool,moduleService,auditService,requireTenantSession,requireCsrf,requireRecentAuthentication
}){
 if(!tenantPool?.withTransaction||!moduleService?.authorize||!auditService?.assertActor||!auditService?.recordInTransaction)
  throw new TypeError('Sales targets require tenant transactions, authorization and audit.');
 const path='/api/crm/sales-targets';
 const run=(auth,action,execute)=>{
  const role=auth?.membership?.role;
  if(!['owner','admin'].includes(role))denied();
  const {tenantId,identityId}=auth;
  return tenantPool.withTransaction(tenantId,async db=>{
   // Same lock order as Core's team editor, before actor and module row locks.
   await db.query("/*targets:lock*/ SELECT pg_advisory_xact_lock(hashtextextended('wimblo:membership:' || $1::text,0))",[tenantId]);
   await auditService.assertActor(db,tenantId,identityId,auth);
   const {rows:[access]}=await db.query(`/*targets:access*/ SELECT public.wimblo_crm_customization_role($2::uuid) AS role
    FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='sales'
    AND (state='enabled' OR ($3='read' AND state IN ('suspended','retiring'))) FOR SHARE`,
    [tenantId,identityId,action]);
   if(access?.role!==role||!(await moduleService.authorize({tenantId,code:'sales',action},db))?.allowed)denied();
   return execute(db,auth);
  });
 };
 app.get(path,requireTenantSession,requireRecentAuthentication,async(req,res)=>{
  const filter=parse(filterSchema,req.query);
  const result=await run(req.productionSession,'read',async(db,{tenantId})=>{
   const active=await teams(db,tenantId);
   const targets=await report(db,tenantId,filter);
   return {...filter,teams:active.map(row=>({
    teamId:row.team_id,name:row.name,version:row.version,memberCount:row.member_ids.length,rosterToken:row.token
   })),targets};
  });
  res.set('Cache-Control','no-store').json(result);
 });
 app.post(path,requireTenantSession,requireCsrf,requireRecentAuthentication,async(req,res)=>{
  if(Object.keys(req.query).length||!req.is('application/json'))invalid();
  const input=parse(command,req.body);
  const result=await run(req.productionSession,'write',(db,auth)=>save(db,auth,input,auditService));
  res.set('Cache-Control','no-store').status(result.status).json(result.body);
 });
}
