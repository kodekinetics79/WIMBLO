// Volunteer applications in the database. The public side has no signed-in person: it never sets an actor, and the
// triggers of migration 109 decide what it may write. Approving makes or links the CRM record in the same transaction.
import {randomBytes,randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES as C,persistenceFail} from '../../persistence/contract.js';
import {requireUnmerged} from '../partyGroup.js';
import {normalizeContact} from '../crmRepository.js';

const missing=()=>persistenceFail(C.NOT_FOUND,'The application was not found.');
// Each sentence is written for the staff member who reads it.
const conflict=message=>persistenceFail(C.CONFLICT,message,{refusal:message});
const denied=()=>persistenceFail(C.ISOLATION,'Volunteer applications are unavailable.');
const active=`p.party_type='person' AND p.status='active' AND p.import_retired_at IS NULL AND NOT person.is_deceased`;
const PENDING=50,APPROVED=20;
const iso=value=>new Date(value).toISOString();
const applicant=row=>({applicationId:row.application_id,firstName:row.first_name,lastName:row.last_name,email:row.email,
 phone:row.phone,message:row.message,receivedAt:iso(row.created_at)});
const newSlug=name=>{
 // Readable, and not guessable from the name alone.
 const words=name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g,'-').slice(0,60).replace(/^-+|-+$/g,'');
 return (words||'volunteer')+'-'+randomBytes(6).toString('hex');
};

export function createVolunteerApplicationRepository({tenantPool,moduleService,auditService,crmRepository}){
 const look=async(db,slug)=>(await db.query('/*volunteer-apply:page*/ SELECT * FROM public.wimblo_crm_volunteer_page($1)',[slug])).rows[0];
 // Same locks and checks as the rest of the volunteer records (volunteerRepository.js).
 async function run(auth,mode,fn){
  const {tenantId,identityId}=auth,role=auth.membership.role;
  return tenantPool.withTransaction(tenantId,async db=>{
   await db.query('SELECT public.wimblo_crm_write_gate()');
   for(const namespace of ['membership','module'])
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('wimblo:' || $2::text || ':' || $1::text,0))",[tenantId,namespace]);
   await auditService.assertActor(db,tenantId,identityId,auth);
   const {rows:[current]}=await db.query(`/*volunteer-apply:actor*/ SELECT public.wimblo_crm_customization_role($2::uuid) AS role
    FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='volunteer'
    AND (state='enabled' OR ($3='read' AND state IN ('suspended','retiring'))) FOR SHARE`,[tenantId,identityId,mode]);
   if(current?.role!==role)denied();
   if(!(await moduleService.authorize({tenantId,code:'core',action:mode},db))?.allowed||
      !(await moduleService.authorize({tenantId,code:'volunteer',action:mode},db))?.allowed)denied();
   return fn(db,tenantId,identityId);
  });
 }
 const audit=(db,auth,action,targetId,details={})=>auditService.recordInTransaction(db,{tenantId:auth.tenantId,
  actorIdentityId:auth.identityId,auditSession:auth,transactionKey:randomUUID(),action:'volunteer.'+action,
  targetType:'volunteer_application',targetId,details});
 // An email or phone belongs to one record in a workspace, whatever that record's or the contact's state.
 const taken=async(db,tenantId,type,value)=>(await db.query(`/*volunteer-apply:taken*/ SELECT 1 FROM contact_points
   WHERE tenant_id=$1 AND type=$2 AND normalized_value=$3`,[tenantId,type,normalizeContact(type,value)])).rows.length>0;
 // Which of the email and phone sent are not on the person's record, for each {partyId,email,phone}.
 async function notOnRecord(db,tenantId,sent){
  const {rows}=await db.query(`/*volunteer-apply:on-record*/ SELECT r.party_id,c.type,c.normalized_value
    FROM unnest($2::uuid[]) r(party_id)
    JOIN contact_points c ON c.tenant_id=$1 AND c.party_id=ANY(public.wimblo_crm_party_group(r.party_id))
    WHERE c.status='active' AND c.import_retired_at IS NULL`,[tenantId,sent.map(item=>item.partyId)]);
  return sent.map(item=>['email','phone'].filter(type=>item[type]&&!rows.some(row=>
   row.party_id===item.partyId&&row.type===type&&row.normalized_value===normalizeContact(type,item[type]))));
 }
 // Locked until the decision commits, so two people deciding at once cannot make two records.
 async function locked(db,tenantId,applicationId){
  const {rows:[row]}=await db.query(`/*volunteer-apply:lock*/ SELECT * FROM volunteer_applications
   WHERE tenant_id=$1 AND application_id=$2 FOR UPDATE`,[tenantId,applicationId]);
  if(!row)missing();
  return row;
 }
 async function waiting(db,tenantId,applicationId){
  const row=await locked(db,tenantId,applicationId);
  if(row.status!=='new')conflict('Someone already decided this application. Reload the list.');
  return row;
 }

 return Object.freeze({
  async publicPage(slug){
   const row=await tenantPool.withAdminSession(db=>look(db,slug));
   return row?{tenantId:row.tenant_id,name:row.name}:null;
  },
  // Nothing here looks the address up among the records. The database drops a fourth waiting application from an address.
  async submit({tenantId,slug,firstName,lastName,email,phone,message}){
   return tenantPool.withTransaction(tenantId,async db=>{
    await db.query('SELECT public.wimblo_crm_write_gate()');
    if((await look(db,slug))?.tenant_id!==tenantId)persistenceFail(C.NOT_FOUND,'Volunteer applications are not open.');
    const result=await db.query(`/*volunteer-apply:submit*/ INSERT INTO volunteer_applications
      (tenant_id,application_id,status,first_name,last_name,email,phone,message,created_at,consented_at)
     VALUES ($1,$2,'new',$3,$4,$5,$6,$7,transaction_timestamp(),transaction_timestamp())`,[tenantId,randomUUID(),firstName,lastName,email,phone,message]);
    return {stored:result.rowCount===1};
   });
  },
  list:({auth,offset=0,approvedOffset=0})=>run(auth,'read',async(db,tenantId)=>{
   const {rows:[page]}=await db.query(`/*volunteer-apply:settings*/ SELECT status,public_slug,version,daily_limit FROM volunteer_application_pages WHERE tenant_id=$1`,[tenantId]);
   const {rows}=await db.query(`/*volunteer-apply:waiting*/ SELECT * FROM volunteer_applications
     WHERE tenant_id=$1 AND status='new' ORDER BY created_at,application_id LIMIT $2 OFFSET $3`,[tenantId,PENDING+1,offset]);
   const shown=rows.slice(0,PENDING);
   const {rows:matches}=await db.query(`/*volunteer-apply:matches*/ SELECT DISTINCT c.normalized_value AS email,p.party_id,p.display_name
     FROM contact_points c
     JOIN parties p ON p.tenant_id=c.tenant_id AND p.party_id=(public.wimblo_crm_party_group(c.party_id))[1]
     JOIN people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
     WHERE c.tenant_id=$1 AND c.type='email' AND c.status='active' AND c.import_retired_at IS NULL
      AND c.normalized_value=ANY($2::text[]) AND ${active}
     ORDER BY c.normalized_value,p.display_name,p.party_id`,[tenantId,shown.map(row=>row.email)]);
   // Once the details are removed, the name is the linked record's.
   const {rows:approved}=await db.query(`/*volunteer-apply:approved*/ SELECT a.*,p.display_name
     FROM volunteer_applications a JOIN parties p ON p.tenant_id=a.tenant_id AND p.party_id=a.party_id
     WHERE a.tenant_id=$1 AND a.status='approved' ORDER BY a.decided_at DESC,a.application_id LIMIT $2 OFFSET $3`,[tenantId,APPROVED+1,approvedOffset]);
   const missingFor=await notOnRecord(db,tenantId,approved.slice(0,APPROVED).map(row=>({partyId:row.party_id,email:row.email,phone:row.phone})));
   return {
    page:page?{status:page.status,slug:page.public_slug,version:page.version,dailyLimit:page.daily_limit}:null,
    applications:shown.map(row=>({...applicant(row),
     matches:matches.filter(match=>match.email===row.email).slice(0,5).map(match=>({partyId:match.party_id,displayName:match.display_name}))})),
    more:rows.length>PENDING,
    approved:approved.slice(0,APPROVED).map((row,index)=>({notAdded:missingFor[index],applicationId:row.application_id,name:row.email===null?row.display_name:row.first_name+' '+row.last_name,
     partyId:row.party_id,decidedAt:iso(row.decided_at),email:row.email,phone:row.phone,message:row.message,detailsRemoved:row.email===null})),
    approvedMore:approved.length>APPROVED
   };
  }),
  setPage:({auth,status,expectedVersion,dailyLimit,newAddress})=>run(auth,'write',async(db,tenantId,actor)=>{
   const {rows:[page]}=await db.query(`/*volunteer-apply:settings-lock*/ SELECT version,public_slug,daily_limit,status FROM volunteer_application_pages WHERE tenant_id=$1 FOR UPDATE`,[tenantId]);
   if((page?.version??0)!==expectedVersion)conflict('The application page changed. Reload before trying again.');
   let slug=page?.public_slug;
   const limit=dailyLimit??page?.daily_limit??100;
   if(!page||newAddress){
    const {rows:[{name}]}=await db.query('/*volunteer-apply:name*/ SELECT name FROM tenants WHERE tenant_id=$1',[tenantId]);
    slug=newSlug(name);
   }
   if(page)await db.query(`/*volunteer-apply:page-set*/ UPDATE volunteer_application_pages
     SET status=$2,public_slug=$3,daily_limit=$4,version=version+1,actor_identity_id=$5,updated_at=now() WHERE tenant_id=$1`,[tenantId,status,slug,limit,actor]);
   else await db.query(`/*volunteer-apply:page-create*/ INSERT INTO volunteer_application_pages(tenant_id,public_slug,status,daily_limit,actor_identity_id)
     VALUES ($1,$2,$3,$4,$5)`,[tenantId,slug,status,limit,actor]);
   if(page?.status!==status)await audit(db,auth,'application_page_'+status,tenantId);
   if(page&&newAddress)await audit(db,auth,'application_page_address_replaced',tenantId);
   if(page&&dailyLimit!==undefined)await audit(db,auth,'application_page_limit_changed',tenantId,{dailyLimit});
   return {page:{status,slug,version:expectedVersion+1,dailyLimit:limit}};
  }),
  approve:({auth,applicationId,partyId})=>run(auth,'write',async(db,tenantId,actor)=>{
   const application=await waiting(db,tenantId,applicationId),created=!partyId;
   let record=partyId;
   if(created){
    if(await taken(db,tenantId,'email',application.email))
     conflict('A record already has this email address, so a new one cannot be made with it. Use Find an existing record to approve them onto it, or remove the address from that record first.');
    record=randomUUID();
    await crmRepository.createPersonIn(db,{tenantId,partyId:record,actorIdentityId:actor,
     firstName:application.first_name,lastName:application.last_name,displayName:application.first_name+' '+application.last_name});
    // Only a new record gets their email and phone. The address is unproven and the donor portal signs in whoever holds
    // one on a record, so nothing is ever added to a record that already exists.
    for(const [type,value] of [['email',application.email],['phone',application.phone]])
     if(value&&!(await taken(db,tenantId,type,value)))await crmRepository.createContactIn(db,{tenantId,partyId:record,actorIdentityId:actor,type,value,isPrimary:true});
   }else{
    await requireUnmerged(db,tenantId,record);
    const {rows}=await db.query(`/*volunteer-apply:person*/ SELECT 1 FROM parties p
     JOIN people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
     WHERE p.tenant_id=$1 AND p.party_id=$2 AND ${active} FOR UPDATE OF p`,[tenantId,record]);
    if(!rows.length)conflict('Choose an active person record.');
   }
   await db.query(`/*volunteer-apply:approve*/ UPDATE volunteer_applications SET status='approved',party_id=$3,
     decided_by_identity_id=$4,decided_at=transaction_timestamp() WHERE tenant_id=$1 AND application_id=$2`,[tenantId,applicationId,record,actor]);
   await audit(db,auth,'application_approved',applicationId,{partyId:record,createdRecord:created});
   const [notAdded]=await notOnRecord(db,tenantId,[{partyId:record,email:application.email,phone:application.phone}]);
   return {applicationId,partyId:record,createdRecord:created,...(notAdded.length?{notAdded}:{})};
  }),
  removeDetails:({auth,applicationId})=>run(auth,'write',async(db,tenantId)=>{
   const row=await locked(db,tenantId,applicationId);
   if(row.status!=='approved')conflict('Details can be removed here only from an approved application. Decline a waiting one instead.');
   if(row.email===null)conflict('These details were already removed. Reload the list.');
   await db.query(`/*volunteer-apply:remove*/ UPDATE volunteer_applications SET first_name=NULL,last_name=NULL,email=NULL,phone=NULL,message=NULL
     WHERE tenant_id=$1 AND application_id=$2`,[tenantId,applicationId]);
   await audit(db,auth,'application_details_removed',applicationId);
   return {applicationId,removed:true};
  }),
  // Everything the applicant wrote goes. What stays is that an application arrived and who declined it.
  decline:({auth,applicationId})=>run(auth,'write',async(db,tenantId,actor)=>{
   await waiting(db,tenantId,applicationId);
   await db.query(`/*volunteer-apply:decline*/ UPDATE volunteer_applications SET status='declined',first_name=NULL,last_name=NULL,
     email=NULL,phone=NULL,message=NULL,decided_by_identity_id=$3,decided_at=transaction_timestamp()
     WHERE tenant_id=$1 AND application_id=$2`,[tenantId,applicationId,actor]);
   await audit(db,auth,'application_declined',applicationId);
   return {applicationId,declined:true};
  })
 });
}
