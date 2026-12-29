// Counts behind the "At a glance" charts on Home. Each is taken over every record of the organization, never a
// page of them, so a chart cannot show part of a list as the whole.
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {MEMBERSHIP_STATUS_SQL,replaced} from './membershipRepository.js';
import {roleCheck} from './recentSignIn.js';

// The roles that may open the membership and volunteer hour screens these counts come from.
const ROLES=new Set(['owner','admin','staff']);
const requireRole=auth=>{
 if(!ROLES.has(auth?.membership?.role))persistenceFail(PERSISTENCE_CODES.ISOLATION,'These totals are unavailable.');
};

// Each enrollment counts once, by its latest term. One that was followed by a later enrollment of the same person
// in the same plan has joined again, so it is not counted as lapsed, in grace or cancelled.
const MEMBERSHIPS=`/*home:memberships*/ SELECT m.status,count(*) AS count FROM (
  SELECT ${MEMBERSHIP_STATUS_SQL} AS status,t.enrollment_id,t.plan_id,t.party_id,t.ends_on
  FROM (SELECT DISTINCT ON (enrollment_id) * FROM membership_terms WHERE tenant_id=$1 ORDER BY enrollment_id,version DESC) t
  JOIN membership_terms first_term ON first_term.tenant_id=t.tenant_id AND first_term.enrollment_id=t.enrollment_id AND first_term.version=1
  JOIN membership_plans plan ON plan.tenant_id=t.tenant_id AND plan.plan_id=t.plan_id AND plan.version=t.plan_version
 ) m WHERE m.status IN ('active','scheduled') OR NOT ${replaced}
 GROUP BY m.status`;
// The latest decision on each signup, grouped by the month the shift started.
const HOURS=`/*home:volunteer-hours*/ SELECT to_char(starts_at AT TIME ZONE $2,'YYYY-MM') AS month,
  coalesce(sum(minutes) FILTER (WHERE action='approved'),0) AS approved,
  coalesce(sum(minutes) FILTER (WHERE action='submitted'),0) AS pending,count(*) AS records
 FROM (SELECT DISTINCT ON (opportunity_id,shift_id,signup_id) action,minutes,starts_at FROM volunteer_hour_events
  WHERE tenant_id=$1 ORDER BY opportunity_id,shift_id,signup_id,version DESC) latest
 GROUP BY 1`;

function usableZone(zone){
 if(!zone)return 'UTC';
 try{new Intl.DateTimeFormat('en-US',{timeZone:zone});return zone;}catch{return 'UTC';}
}
// The twelve calendar months ending with the current one in that zone.
function lastTwelveMonths(now,zone){
 const parts=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:zone,year:'numeric',month:'numeric'}).formatToParts(now).map(part=>[part.type,part.value]));
 return Array.from({length:12},(_,index)=>new Date(Date.UTC(Number(parts.year),Number(parts.month)-12+index,1)).toISOString().slice(0,7));
}

export function createHomeTotals({tenantPool,moduleService,clock=()=>new Date()}){
 async function read(auth){
  requireRole(auth);
  const {tenantId}=auth;
  return tenantPool.withTenantSession(tenantId,async session=>{
   const may=async(code,action)=>(await moduleService.authorize({tenantId,code,action},session)).allowed;
   const result={memberships:null,volunteerHours:null};
   if(!await may('core','read'))return result;
   if(await may('membership','read')){
    const {rows}=await session.query(MEMBERSHIPS,[tenantId]);
    const counts=Object.fromEntries(rows.map(row=>[row.status,Number(row.count)]));
    result.memberships=Object.fromEntries(['active','grace','scheduled','lapsed','cancelled'].map(status=>[status,counts[status]??0]));
   }
   // Hours are closed while the module is paused, as on the volunteer screen: only an enabled module allows writing.
   if(await may('volunteer','write')){
    const {rows:[core]}=await session.query(`/*home:zone*/ SELECT config->>'displayTimezone' AS zone
     FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='core'`,[tenantId]);
    const zone=usableZone(core?.zone);
    const {rows}=await session.query(HOURS,[tenantId,zone]);
    const byMonth=new Map(rows.map(row=>[row.month,row]));
    result.volunteerHours={months:lastTwelveMonths(clock(),zone).map(month=>({month,approvedMinutes:Number(byMonth.get(month)?.approved??0)})),
     pendingMinutes:rows.reduce((total,row)=>total+Number(row.pending),0),
     hasRecords:rows.some(row=>Number(row.records)>0)};
   }
   return result;
  });
 }
 return Object.freeze({read});
}

export function installHomeTotalsRoutes(app,{tenantPool,moduleService,clock,service,functionControls,requireTenantSession,requireRecentAuthentication}){
 const totals=service??createHomeTotals({tenantPool,moduleService,clock});
 const staff=roleCheck((req,res,next)=>{requireRole(req.productionSession);next();});
 app.get('/api/home/totals',requireTenantSession,requireRecentAuthentication,staff,async(req,res)=>{
  if(Object.keys(req.query).length)persistenceFail(PERSISTENCE_CODES.INVALID,'Unexpected parameters.');
  res.set('Cache-Control','private, no-store');
  const result=await totals.read(req.productionSession),saved=await functionControls?.modes(req.productionSession.tenantId);
  // A switched-off function's figures are not shown here either; Home has no panel for a part it is not given.
  if(saved?.['membership.memberships']==='off')result.memberships=null;
  if(saved?.['volunteer.hours']==='off')result.volunteerHours=null;
  res.json(result);
 });
}
