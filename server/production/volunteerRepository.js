import {randomUUID,createHash} from 'node:crypto';
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import * as rules from './volunteerRules.js';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const conflict=message=>persistenceFail(PERSISTENCE_CODES.CONFLICT,message);
const notFound=message=>persistenceFail(PERSISTENCE_CODES.NOT_FOUND,message);
const denied=message=>persistenceFail(PERSISTENCE_CODES.ISOLATION,message);
const isUuid=value=>typeof value==='string'&&UUID.test(value);
const uuid=(value,label)=>{if(!isUuid(value))fail(`${label} must be a UUID.`);return value.toLowerCase();};
const expectedVersion=value=>{if(!Number.isSafeInteger(value)||value<1)fail('Expected version must be a positive integer.');return value;};
const isoDate=value=>{if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))fail('Date is invalid.');const d=new Date(`${value}T00:00:00Z`);if(Number.isNaN(d.getTime())||d.toISOString().slice(0,10)!==value)fail('Date is invalid.');return value;};
const isoInstant=value=>{if(typeof value!=='string')fail('Timestamp is invalid.');const d=new Date(value);if(Number.isNaN(d.getTime()))fail('Timestamp is invalid.');return d.toISOString();};
const nullable=(value)=>value===undefined?null:value;
const mapProfile=row=>({
 profileId:row.profile_id,partyId:row.party_id,displayName:row.display_name??null,status:row.status,availability:row.availability??{},
 backgroundCheckStatus:row.background_check_status??null,backgroundCheckOn:row.background_check_on??null,backgroundCheckExpiresOn:row.background_check_expires_on??null,
 emergencyContactName:row.emergency_contact_name??null,emergencyContactPhone:row.emergency_contact_phone??null,
 skills:(row.skills??[]).filter(Boolean),version:Number(row.version),createdAt:row.created_at,updatedAt:row.updated_at
});
const mapOpportunity=row=>({opportunityId:row.opportunity_id,name:row.name,description:row.description,location:row.location??null,slug:row.public_slug??null,status:row.status,version:Number(row.version),createdAt:row.created_at,updatedAt:row.updated_at});
const mapShift=row=>({shiftId:row.shift_id,opportunityId:row.opportunity_id,opportunityName:row.opportunity_name??null,timezone:row.timezone,startsAt:row.starts_at instanceof Date?row.starts_at.toISOString():row.starts_at,endsAt:row.ends_at instanceof Date?row.ends_at.toISOString():row.ends_at,capacity:Number(row.capacity),reservedCount:Number(row.reserved_count??0),waitlistedCount:Number(row.waitlisted_count??0),status:row.status,leadMinutes:row.reminder_lead_minutes??[],remindersEnabled:row.reminders_enabled===true,version:Number(row.version),createdAt:row.created_at,updatedAt:row.updated_at});
const mapReservation=row=>({reservationId:row.reservation_id,shiftId:row.shift_id,profileId:row.profile_id,profileName:row.display_name??null,status:row.status,source:row.source,waitlistPosition:row.waitlist_position===null||row.waitlist_position===undefined?null:Number(row.waitlist_position),version:Number(row.version),createdAt:row.created_at,updatedAt:row.updated_at});
const mapClaim=row=>({claimId:row.claim_id,profileId:row.profile_id,shiftId:row.shift_id,reservationId:row.reservation_id,startedAt:row.started_at,endedAt:row.ended_at,note:row.note??null,status:row.status,version:Number(row.version),createdAt:row.created_at,updatedAt:row.updated_at});
const mapTime=row=>({timeEntryId:row.time_entry_id,profileId:row.profile_id,shiftId:row.shift_id??null,claimId:row.claim_id??null,startsAt:row.starts_at,endsAt:row.ends_at,minutes:Number(row.minutes),source:row.source,reason:row.reason??null,recordedByIdentityId:row.recorded_by_identity_id,createdAt:row.created_at});
const mapReminder=row=>({reminderId:row.reminder_id,shiftId:row.shift_id,profileId:row.profile_id,reservationId:row.reservation_id,leadMinutes:Number(row.lead_minutes),dueAt:row.due_at,status:row.status,version:Number(row.version),createdAt:row.created_at,updatedAt:row.updated_at});
const mapEvent=row=>({eventId:row.event_id,targetType:row.target_type,targetId:row.target_id,action:row.action,actorType:row.actor_type,actorIdentityId:row.actor_identity_id,details:row.details??{},at:row.at});

export const tokenHash=token=>createHash('sha256').update(String(token)).digest('hex');

export function createVolunteerRepository({tenantPool,jobRepository=null,auditService=null,clock=()=>new Date()}={}){
 if(!tenantPool||typeof tenantPool.withTenantSession!=='function'||typeof tenantPool.withTransaction!=='function')fail('A tenant PostgreSQL pool is required.');
 if(typeof clock!=='function')fail('A clock function is required.');
 const now=()=>{const d=new Date(clock());if(Number.isNaN(d.getTime()))fail('Clock is invalid.');return d.toISOString();};

 async function audit(session,{tenantId,actorIdentityId,action,targetType,targetId,details={}}){
  if(auditService)await auditService.recordInTransaction(session,{tenantId,actorIdentityId,action,targetType,targetId,details});
 }
 async function membership(session,tenant,identity){
  if(auditService)await auditService.assertActor(session,tenant,identity);
  const {rows:[row]}=await session.query('/*vol:membership*/ SELECT wimblo_platform.active_membership($1,$2) AS active',[tenant,identity]);
  if(!row?.active)denied('An active tenant membership is required.');
 }
 async function event(session,{tenantId,actorType='staff',actorIdentityId,targetType,targetId,action,details={}}){
  await session.query('/*vol:event*/ INSERT INTO volunteer_events(tenant_id,event_id,target_type,target_id,action,actor_type,actor_identity_id,details,at) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)',[tenantId,randomUUID(),targetType,targetId,action,actorType,actorIdentityId,JSON.stringify(details),now()]);
 }
 async function profileFor(session,tenant,profileId){
  const {rows:[row]}=await session.query('/*vol:profile:get*/ SELECT p.profile_id,p.party_id,p.status,p.availability,p.background_check_status,p.background_check_on::text AS background_check_on,p.background_check_expires_on::text AS background_check_expires_on,p.emergency_contact_name,p.emergency_contact_phone,p.version,p.created_at,p.updated_at,party.display_name,ARRAY(SELECT s.skill FROM volunteer_profile_skills s WHERE s.tenant_id=$1 AND s.profile_id=$2 ORDER BY s.skill) AS skills FROM volunteer_profiles p JOIN parties party ON party.tenant_id=p.tenant_id AND party.party_id=p.party_id WHERE p.tenant_id=$1 AND p.profile_id=$2 FOR UPDATE OF p',[tenant,profileId]);
  return row?mapProfile(row):null;
 }
 async function shiftFor(session,tenant,shiftId,{lock=false}={}){
  const {rows:[row]}=await session.query(`/*vol:shift:get*/ SELECT s.*,o.name AS opportunity_name,(SELECT count(*)::int FROM volunteer_reservations r WHERE r.tenant_id=$1 AND r.shift_id=$2 AND r.status='reserved') AS reserved_count,(SELECT count(*)::int FROM volunteer_reservations r WHERE r.tenant_id=$1 AND r.shift_id=$2 AND r.status='waitlisted') AS waitlisted_count FROM volunteer_shifts s JOIN volunteer_opportunities o ON o.tenant_id=s.tenant_id AND o.opportunity_id=s.opportunity_id WHERE s.tenant_id=$1 AND s.shift_id=$2 ${lock?'FOR UPDATE OF s':''}`,[tenant,shiftId]);
  return row?mapShift(row):null;
 }
 async function reservationFor(session,tenant,reservationId,{lock=false}={}){
  const {rows:[row]}=await session.query(`/*vol:reservation:get*/ SELECT r.*,party.display_name FROM volunteer_reservations r JOIN volunteer_profiles p ON p.tenant_id=r.tenant_id AND p.profile_id=r.profile_id JOIN parties party ON party.tenant_id=p.tenant_id AND party.party_id=p.party_id WHERE r.tenant_id=$1 AND r.reservation_id=$2 ${lock?'FOR UPDATE OF r':''}`,[tenant,reservationId]);
  return row?mapReservation(row):null;
 }
 async function reservationEvent(session,{tenantId,reservation,toStatus,type,reason=null,actorIdentityId,actorType='staff',details={}}){
  await session.query('/*vol:reservation-event*/ INSERT INTO volunteer_reservation_events(tenant_id,event_id,reservation_id,shift_id,event_type,from_status,to_status,reason,actor_type,actor_identity_id,details,at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12)',[tenantId,randomUUID(),reservation.reservationId,reservation.shiftId,type,reservation.status,toStatus,reason,actorType,actorType==='staff'?actorIdentityId:null,JSON.stringify(details),now()]);
 }

 async function listWorkspace(tenantId){
  const tenant=uuid(tenantId,'Tenant ID');
  return tenantPool.withTenantSession(tenant,async session=>{
   const [profiles,opportunities,shifts,reservations,claims,time,reminders,events]=[
    await session.query('/*vol:profiles:list*/ SELECT p.profile_id,p.party_id,p.status,p.availability,p.background_check_status,p.background_check_on::text AS background_check_on,p.background_check_expires_on::text AS background_check_expires_on,p.emergency_contact_name,p.emergency_contact_phone,p.version,p.created_at,p.updated_at,party.display_name,ARRAY(SELECT s.skill FROM volunteer_profile_skills s WHERE s.tenant_id=$1 AND s.profile_id=p.profile_id ORDER BY s.skill) AS skills FROM volunteer_profiles p JOIN parties party ON party.tenant_id=p.tenant_id AND party.party_id=p.party_id WHERE p.tenant_id=$1 ORDER BY party.display_name,p.profile_id LIMIT 101',[tenant]),
    await session.query('/*vol:opportunities:list*/ SELECT * FROM volunteer_opportunities WHERE tenant_id=$1 ORDER BY name,opportunity_id LIMIT 101',[tenant]),
    await session.query('/*vol:shifts:list*/ SELECT s.*,o.name AS opportunity_name,(SELECT count(*)::int FROM volunteer_reservations r WHERE r.tenant_id=$1 AND r.shift_id=s.shift_id AND r.status=\'reserved\') AS reserved_count,(SELECT count(*)::int FROM volunteer_reservations r WHERE r.tenant_id=$1 AND r.shift_id=s.shift_id AND r.status=\'waitlisted\') AS waitlisted_count FROM volunteer_shifts s JOIN volunteer_opportunities o ON o.tenant_id=s.tenant_id AND o.opportunity_id=s.opportunity_id WHERE s.tenant_id=$1 ORDER BY s.starts_at,s.shift_id LIMIT 201',[tenant]),
    await session.query('/*vol:reservations:list*/ SELECT r.*,party.display_name FROM volunteer_reservations r JOIN volunteer_profiles p ON p.tenant_id=r.tenant_id AND p.profile_id=r.profile_id JOIN parties party ON party.tenant_id=p.tenant_id AND party.party_id=p.party_id WHERE r.tenant_id=$1 ORDER BY r.created_at DESC,r.reservation_id LIMIT 501',[tenant]),
    await session.query('/*vol:claims:list*/ SELECT * FROM volunteer_attendance_claims WHERE tenant_id=$1 ORDER BY created_at DESC,claim_id LIMIT 201',[tenant]),
    await session.query('/*vol:time:list*/ SELECT * FROM volunteer_time_entries WHERE tenant_id=$1 ORDER BY starts_at DESC,time_entry_id LIMIT 501',[tenant]),
    await session.query('/*vol:reminders:list*/ SELECT * FROM volunteer_reminders WHERE tenant_id=$1 ORDER BY due_at,reminder_id LIMIT 201',[tenant]),
    await session.query('/*vol:events:list*/ SELECT * FROM volunteer_events WHERE tenant_id=$1 ORDER BY at DESC,event_id DESC LIMIT 201',[tenant])
   ];
   return {profiles:profiles.rows.map(mapProfile),opportunities:opportunities.rows.map(mapOpportunity),shifts:shifts.rows.map(mapShift),reservations:reservations.rows.map(mapReservation),claims:claims.rows.map(mapClaim),timeEntries:time.rows.map(mapTime),reminders:reminders.rows.map(mapReminder),events:events.rows.map(mapEvent)};
  });
 }

 async function createProfile(input){
  const tenant=uuid(input.tenantId,'Tenant ID'),actor=uuid(input.actorIdentityId,'Actor'),pid=uuid(input.profileId??randomUUID(),'Profile ID'),field=rules.normalizeProfile(input);
  return tenantPool.withTransaction(tenant,async session=>{
   await membership(session,tenant,actor);
   if(field.backgroundCheckOn)isoDate(field.backgroundCheckOn);if(field.backgroundCheckExpiresOn)isoDate(field.backgroundCheckExpiresOn);
   const {rows:[party]}=await session.query("/*vol:party:person*/ SELECT 1 AS ok FROM parties WHERE tenant_id=$1 AND party_id=$2 AND party_type='person'",[tenant,field.partyId]);
   if(!party)fail('A volunteer profile must use an existing person party.');
   const {rows:[row]}=await session.query(`/*vol:profile:insert*/ INSERT INTO volunteer_profiles(tenant_id,profile_id,party_id,status,availability,background_check_status,background_check_on,background_check_expires_on,emergency_contact_name,emergency_contact_phone,created_by_identity_id,created_at,updated_at) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7::date,$8::date,$9,$10,$11,$12,$12) RETURNING *,ARRAY[]::text[] AS skills,NULL::text AS display_name`,[tenant,pid,field.partyId,field.status,JSON.stringify(field.availability),field.backgroundCheckStatus,field.backgroundCheckOn,field.backgroundCheckExpiresOn,field.emergencyContactName,field.emergencyContactPhone,actor,now()]);
   await event(session,{tenantId:tenant,actorIdentityId:actor,targetType:'profile',targetId:pid,action:'volunteer.profile.created',details:{partyId:field.partyId,status:field.status}});
   await audit(session,{tenantId:tenant,actorIdentityId:actor,action:'volunteer.profile.create',targetType:'volunteer_profile',targetId:pid,details:{partyId:field.partyId}});
   return mapProfile(row);
  });
 }

 async function createOpportunity(input){
  const tenant=uuid(input.tenantId,'Tenant ID'),actor=uuid(input.actorIdentityId,'Actor'),id=uuid(input.opportunityId??randomUUID(),'Opportunity ID'),field=rules.normalizeOpportunity(input);
  return tenantPool.withTransaction(tenant,async session=>{
   await membership(session,tenant,actor);
   const {rows:[row]}=await session.query('/*vol:opportunity:insert*/ INSERT INTO volunteer_opportunities(tenant_id,opportunity_id,name,description,location,public_slug,status,created_by_identity_id,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9) RETURNING *',[tenant,id,field.name,field.description,field.location,field.slug,field.status,actor,now()]);
   await event(session,{tenantId:tenant,actorIdentityId:actor,targetType:'opportunity',targetId:id,action:'volunteer.opportunity.created',details:{status:field.status}});
   await audit(session,{tenantId:tenant,actorIdentityId:actor,action:'volunteer.opportunity.create',targetType:'volunteer_opportunity',targetId:id});
   return mapOpportunity(row);
  });
 }

 async function createShift(input){
  const tenant=uuid(input.tenantId,'Tenant ID'),actor=uuid(input.actorIdentityId,'Actor'),id=uuid(input.shiftId??randomUUID(),'Shift ID'),field=rules.normalizeShift(input);
  return tenantPool.withTransaction(tenant,async session=>{
   await membership(session,tenant,actor);
   const {rows:[opportunity]}=await session.query('/*vol:opportunity:share*/ SELECT 1 AS ok FROM volunteer_opportunities WHERE tenant_id=$1 AND opportunity_id=$2 FOR SHARE',[tenant,field.opportunityId]);
   if(!opportunity)notFound('Volunteer opportunity was not found.');
   const {rows:[row]}=await session.query('/*vol:shift:insert*/ INSERT INTO volunteer_shifts(tenant_id,shift_id,opportunity_id,timezone,starts_at,ends_at,capacity,status,reminder_lead_minutes,reminders_enabled,created_by_identity_id,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::integer[],false,$10,$11,$11) RETURNING *',[tenant,id,field.opportunityId,field.timezone,field.startsAt,field.endsAt,field.capacity,field.status,field.leadMinutes,actor,now()]);
   await event(session,{tenantId:tenant,actorIdentityId:actor,targetType:'shift',targetId:id,action:'volunteer.shift.created',details:{opportunityId:field.opportunityId,startsAt:field.startsAt,endsAt:field.endsAt,capacity:field.capacity}});
   await audit(session,{tenantId:tenant,actorIdentityId:actor,action:'volunteer.shift.create',targetType:'volunteer_shift',targetId:id,details:{opportunityId:field.opportunityId}});
   return {...mapShift(row),opportunityName:null,reservedCount:0,waitlistedCount:0};
  });
 }

 async function reserve(input){
  return tenantPool.withTransaction(uuid(input.tenantId,'Tenant ID'),async session=>{
   await membership(session,input.tenantId,uuid(input.actorIdentityId,'Actor'));
   return reserveInSession(session,input);
  });
 }

 async function reserveInSession(session,input){
  const tenant=uuid(input.tenantId,'Tenant ID'),actor=input.actorIdentityId===null?null:uuid(input.actorIdentityId,'Actor'),shiftId=uuid(input.shiftId,'Shift ID'),profileId=uuid(input.profileId,'Profile ID'),key=input.idempotencyKey??randomUUID(),reservationId=uuid(input.reservationId??randomUUID(),'Reservation ID');

   const profile=await profileFor(session,tenant,profileId),shift=await shiftFor(session,tenant,shiftId,{lock:true});
   rules.assertActiveProfile(profile);rules.assertOpenShift(shift);
   const {rows:[existing]}=await session.query('/*vol:reservation:idempotent*/ SELECT r.*,party.display_name FROM volunteer_reservations r JOIN volunteer_profiles p ON p.tenant_id=r.tenant_id AND p.profile_id=r.profile_id JOIN parties party ON party.tenant_id=p.tenant_id AND party.party_id=p.party_id WHERE r.tenant_id=$1 AND r.idempotency_key=$2',[tenant,key]);
   if(existing){if(existing.profile_id!==profileId||existing.shift_id!==shiftId)conflict('Idempotency key belongs to a different reservation.');return mapReservation(existing);}
   const {rows:[row]}=await session.query('/*vol:reservation:insert*/ INSERT INTO volunteer_reservations(tenant_id,reservation_id,shift_id,profile_id,status,source,idempotency_key,waitlist_position,created_by_type,created_by_identity_id,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,NULL,$8,$9,$10,$10) RETURNING *',[tenant,reservationId,shiftId,profileId,input.waitlisted===true?'waitlisted':'reserved',actor?'staff':'self_service',key,actor?'staff':'volunteer',actor,now()]);
   const mapped=mapReservation(row);
   await reservationEvent(session,{tenantId:tenant,reservation:mapped,toStatus:mapped.status,type:mapped.status==='waitlisted'?'waitlisted':'signup',actorIdentityId:actor,actorType:actor?'staff':'volunteer'});
   await event(session,{tenantId:tenant,actorIdentityId:actor,actorType:actor?'staff':'volunteer',targetType:'reservation',targetId:reservationId,action:`volunteer.reservation.${mapped.status}`,details:{profileId,shiftId}});
   if(actor)await audit(session,{tenantId:tenant,actorIdentityId:actor,actorType:actor?'staff':'volunteer',action:'volunteer.reservation.create',targetType:'volunteer_reservation',targetId:reservationId,details:{profileId,shiftId,status:mapped.status}});
   return mapped;
 }

 async function cancelReservation(input){
  return tenantPool.withTransaction(uuid(input.tenantId,'Tenant ID'),async session=>{
   await membership(session,input.tenantId,uuid(input.actorIdentityId,'Actor'));
   return cancelReservationInSession(session,input);
  });
 }

 async function cancelReservationInSession(session,input){
  const tenant=uuid(input.tenantId,'Tenant ID'),actor=input.actorIdentityId===null?null:uuid(input.actorIdentityId,'Actor'),id=uuid(input.reservationId,'Reservation ID'),version=expectedVersion(input.expectedVersion),reason=String(input.reason??'').trim().slice(0,1000);
  if(reason.length<3)fail('A cancellation reason is required.');

   const current=await lockReservation(session,tenant,id);rules.assertCancelable(current);
   const {rows:[row]}=await session.query("/*vol:reservation:cancel*/ UPDATE volunteer_reservations SET status='cancelled',waitlist_position=NULL,version=version+1,updated_at=$4 WHERE tenant_id=$1 AND reservation_id=$2 AND version=$3 AND status IN ('reserved','waitlisted') RETURNING *",[tenant,id,version,now()]);
   if(!row)conflict('Reservation version conflict or no longer active. Reload and retry.');
   const mapped=mapReservation(row);await reservationEvent(session,{tenantId:tenant,reservation:current,toStatus:'cancelled',type:'cancelled',reason,actorIdentityId:actor,actorType:actor?'staff':'volunteer'});
   await event(session,{tenantId:tenant,actorIdentityId:actor,actorType:actor?'staff':'volunteer',targetType:'reservation',targetId:id,action:'volunteer.reservation.cancelled',details:{reason,previousVersion:version}});
   if(actor)await audit(session,{tenantId:tenant,actorIdentityId:actor,actorType:actor?'staff':'volunteer',action:'volunteer.reservation.cancel',targetType:'volunteer_reservation',targetId:id,details:{reason}});
   return mapped;
 }

 async function promoteReservation(input){
  const tenant=uuid(input.tenantId,'Tenant ID'),actor=uuid(input.actorIdentityId,'Actor'),id=uuid(input.reservationId,'Reservation ID'),version=expectedVersion(input.expectedVersion),reason=String(input.reason??'').trim().slice(0,1000);
  if(reason.length<3)fail('A promotion reason is required.');
  return tenantPool.withTransaction(tenant,async session=>{
   await membership(session,tenant,actor);
   const current=await lockReservation(session,tenant,id);if(current.status!=='waitlisted')conflict('Only a waitlisted reservation can be promoted.');
   const {rows:[shift]}=await session.query('/*vol:shift:promote-lock*/ SELECT capacity,status,(SELECT count(*)::int FROM volunteer_reservations r WHERE r.tenant_id=$1 AND r.shift_id=$2 AND r.status=\'reserved\') AS taken FROM volunteer_shifts WHERE tenant_id=$1 AND shift_id=$2 FOR UPDATE',[tenant,current.shiftId]);
   if(!shift||shift.status!=='open'||Number(shift.taken)>=Number(shift.capacity))conflict('No confirmed place is available.');
   const {rows:[row]}=await session.query("/*vol:reservation:promote*/ UPDATE volunteer_reservations SET status='reserved',waitlist_position=NULL,version=version+1,updated_at=$4 WHERE tenant_id=$1 AND reservation_id=$2 AND version=$3 AND status='waitlisted' RETURNING *",[tenant,id,version,now()]);
   if(!row)conflict('Reservation version conflict. Reload and retry.');
   const mapped=mapReservation(row);await reservationEvent(session,{tenantId:tenant,reservation:current,toStatus:'reserved',type:'promoted',reason,actorIdentityId:actor});
   await event(session,{tenantId:tenant,actorIdentityId:actor,targetType:'reservation',targetId:id,action:'volunteer.reservation.promoted',details:{reason}});
   await audit(session,{tenantId:tenant,actorIdentityId:actor,action:'volunteer.reservation.promote',targetType:'volunteer_reservation',targetId:id,details:{reason}});
   return mapped;
  });
 }

 async function issueAccessLink(input){
  const tenant=uuid(input.tenantId,'Tenant ID'),actor=uuid(input.actorIdentityId,'Actor'),profileId=uuid(input.profileId,'Profile ID'),id=uuid(input.accessLinkId??randomUUID(),'Access link ID'),token=input.rawToken,hash=input.tokenHash;
  if(!rules.TOKEN.test(token??'')||!/^[a-f0-9]{64}$/.test(hash??'')||tokenHash(token)!==hash)fail('A secure self-service token is required.');
  const hours=input.expiresInHours??24,maxUses=input.maxUses??10;if(!Number.isSafeInteger(hours)||hours<1||hours>168)fail('Link expiry must be between 1 and 168 hours.');if(!Number.isSafeInteger(maxUses)||maxUses<1||maxUses>100)fail('Link use limit must be between 1 and 100.');
  return tenantPool.withTransaction(tenant,async session=>{
   await membership(session,tenant,actor);if(!await profileFor(session,tenant,profileId))notFound('Volunteer profile was not found.');
   const expires=new Date(Date.parse(now())+hours*3600_000).toISOString();
   const {rows:[row]}=await session.query('/*vol:access:insert*/ INSERT INTO volunteer_access_links(tenant_id,access_link_id,profile_id,token_hash,expires_at,max_uses,issued_by_identity_id,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',[tenant,id,profileId,hash,expires,maxUses,actor,now()]);
   await event(session,{tenantId:tenant,actorIdentityId:actor,targetType:'access_link',targetId:id,action:'volunteer.access_link.issued',details:{profileId,expiresAt:expires,maxUses}});
   await audit(session,{tenantId:tenant,actorIdentityId:actor,action:'volunteer.access_link.issue',targetType:'volunteer_access_link',targetId:id,details:{profileId}});
   return {accessLinkId:row.access_link_id,profileId,token,expiresAt:row.expires_at,maxUses,useCount:0,revokedAt:null,version:Number(row.version)};
  });
 }

 async function revokeAccessLink(input){
  const tenant=uuid(input.tenantId,'Tenant ID'),actor=uuid(input.actorIdentityId,'Actor'),id=uuid(input.accessLinkId,'Access link ID'),version=expectedVersion(input.expectedVersion),reason=String(input.reason??'').trim().slice(0,1000);if(reason.length<3)fail('A revocation reason is required.');
  return tenantPool.withTransaction(tenant,async session=>{
   await membership(session,tenant,actor);
   const {rows:[row]}=await session.query('/*vol:access:revoke*/ UPDATE volunteer_access_links SET revoked_at=$4,revoked_by_identity_id=$5,revoke_reason=$6,version=version+1 WHERE tenant_id=$1 AND access_link_id=$2 AND version=$3 AND revoked_at IS NULL RETURNING *',[tenant,id,version,now(),actor,reason]);
   if(!row)conflict('Access link version conflict or already revoked.');
   await event(session,{tenantId:tenant,actorIdentityId:actor,targetType:'access_link',targetId:id,action:'volunteer.access_link.revoked',details:{reason}});
   await audit(session,{tenantId:tenant,actorIdentityId:actor,action:'volunteer.access_link.revoke',targetType:'volunteer_access_link',targetId:id,details:{reason}});
   return {accessLinkId:id,profileId:row.profile_id,revokedAt:row.revoked_at,version:Number(row.version)};
  });
 }

 async function decidedClaim(session,tenant,claimId){
  const {rows:[row]}=await session.query("/*vol:claim:decision*/ SELECT * FROM volunteer_claim_decisions WHERE tenant_id=$1 AND claim_id=$2",[tenant,claimId]);return row??null;
 }

 async function decideClaim(input){
  const tenant=uuid(input.tenantId,'Tenant ID'),actor=uuid(input.actorIdentityId,'Actor'),claimId=uuid(input.claimId,'Claim ID'),field=rules.assertClaimDecision(input),decisionId=uuid(input.decisionId??randomUUID(),'Decision ID');
  if(field.status==='approved'&&Date.parse(field.endedAt)>Date.parse(now()))fail('Approved time cannot be in the future.');
  return tenantPool.withTransaction(tenant,async session=>{
   await membership(session,tenant,actor);
   const {rows:[claim]}=await session.query('/*vol:claim:lock*/ SELECT * FROM volunteer_attendance_claims WHERE tenant_id=$1 AND claim_id=$2 FOR UPDATE',[tenant,claimId]);if(!claim)notFound('Attendance claim was not found.');if(Number(claim.version)!==expectedVersion(input.expectedVersion))conflict('Attendance claim version conflict. Reload and retry.');if(claim.status!=='claimed')conflict('The claim has already been decided.');
   const {rows:[decision]}=await session.query('/*vol:claim:decision-insert*/ INSERT INTO volunteer_claim_decisions(tenant_id,decision_id,claim_id,status,reason,decided_by_identity_id,decided_at,approved_started_at,approved_ended_at,approved_minutes) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *',[tenant,decisionId,claimId,field.status,field.reason,actor,now(),field.startedAt,field.endedAt,field.minutes]);
   let timeEntry=null;
   if(field.status==='approved'){
    const {rows:[entry]}=await session.query("/*vol:time:from-decision*/ INSERT INTO volunteer_time_entries(tenant_id,time_entry_id,profile_id,shift_id,claim_id,starts_at,ends_at,minutes,source,reason,recorded_by_identity_id,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'claim_decision',NULL,$9,$10) RETURNING *",[tenant,randomUUID(),claim.profile_id,claim.shift_id,claimId,field.startedAt,field.endedAt,field.minutes,actor,now()]);timeEntry=mapTime(entry);
   }
   await event(session,{tenantId:tenant,actorIdentityId:actor,targetType:'claim',targetId:claimId,action:`volunteer.claim.${field.status}`,details:{reason:field.reason,minutes:field.minutes}});
   await audit(session,{tenantId:tenant,actorIdentityId:actor,action:'volunteer.claim.decide',targetType:'volunteer_attendance_claim',targetId:claimId,details:{status:field.status,minutes:field.minutes}});
   return {claimId,decisionId,status:field.status,reason:field.reason,minutes:field.minutes,timeEntry,decidedAt:decision.decided_at};
  });
 }

 async function recordTime(input){
  if(input.supersedesTimeEntryId)fail('Time corrections are unavailable until retained correction-chain constraints are installed.');
  const tenant=uuid(input.tenantId,'Tenant ID'),actor=uuid(input.actorIdentityId,'Actor'),profileId=uuid(input.profileId,'Profile ID'),id=uuid(input.timeEntryId??randomUUID(),'Time entry ID'),starts=isoInstant(input.startsAt),ends=isoInstant(input.endsAt),minutes=Math.floor((Date.parse(ends)-Date.parse(starts))/60000),reason=String(input.reason??'').trim().slice(0,1000);
  if(Date.parse(ends)>Date.parse(now()))fail('Completed time cannot be in the future.');
  if(minutes<1||minutes>1440)fail('Completed time must be between 1 and 1440 minutes.');if(reason.length<3)fail('A manual time reason is required.');
  return tenantPool.withTransaction(tenant,async session=>{
   await membership(session,tenant,actor);if(!await profileFor(session,tenant,profileId))notFound('Volunteer profile was not found.');
   let shiftId=null;if(input.shiftId!==undefined&&input.shiftId!==null){shiftId=uuid(input.shiftId,'Shift ID');await shiftFor(session,tenant,shiftId);}
   const {rows:[row]}=await session.query("/*vol:time:manual*/ INSERT INTO volunteer_time_entries(tenant_id,time_entry_id,profile_id,shift_id,claim_id,starts_at,ends_at,minutes,source,reason,supersedes_time_entry_id,recorded_by_identity_id,created_at) VALUES($1,$2,$3,$4,NULL,$5,$6,$7,'manual',$8,$9,$10,$11) RETURNING *",[tenant,id,profileId,shiftId,starts,ends,minutes,reason,input.supersedesTimeEntryId?uuid(input.supersedesTimeEntryId,'Superseded time entry'):null,actor,now()]);
   await event(session,{tenantId:tenant,actorIdentityId:actor,targetType:'time_entry',targetId:id,action:'volunteer.time.recorded',details:{minutes,reason,shiftId}});
   await audit(session,{tenantId:tenant,actorIdentityId:actor,action:'volunteer.time.record',targetType:'volunteer_time_entry',targetId:id,details:{minutes,reason}});
   return mapTime(row);
  });
 }

 async function configureReminders(input){
  const tenant=uuid(input.tenantId,'Tenant ID'),actor=uuid(input.actorIdentityId,'Actor'),shiftId=uuid(input.shiftId,'Shift ID'),version=expectedVersion(input.expectedVersion),leads=input.leadMinutes;
  if(!Array.isArray(leads)||!leads.length||leads.length>5||new Set(leads).size!==leads.length||!leads.every(value=>rules.REMINDER_LEADS.includes(value)))fail('Reminder lead times are invalid.');
  return tenantPool.withTransaction(tenant,async session=>{
   await membership(session,tenant,actor);
   const shift=await shiftFor(session,tenant,shiftId,{lock:true});if(!shift)notFound('Volunteer shift was not found.');if(Number(shift.version)!==version)conflict('Volunteer shift version conflict. Reload and retry.');
   const {rows:[row]}=await session.query('/*vol:shift:reminders*/ UPDATE volunteer_shifts SET reminders_enabled=$4,reminder_lead_minutes=$5::integer[],version=version+1,updated_at=$6 WHERE tenant_id=$1 AND shift_id=$2 AND version=$3 RETURNING *',[tenant,shiftId,version,input.enabled===true,leads,now()]);if(!row)conflict('Volunteer shift version conflict. Reload and retry.');
   const configured=[];if(input.enabled===true){const {rows:active}=await session.query("/*vol:reminders:candidates*/ SELECT r.reservation_id,r.profile_id FROM volunteer_reservations r WHERE r.tenant_id=$1 AND r.shift_id=$2 AND r.status='reserved'",[tenant,shiftId]);for(const item of active)for(const lead of leads){const due=new Date(Date.parse(shift.startsAt)-lead*60000).toISOString();const {rows:[reminder]}=await session.query('/*vol:reminder:insert*/ INSERT INTO volunteer_reminders(tenant_id,reminder_id,shift_id,profile_id,reservation_id,lead_minutes,due_at,status,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9) ON CONFLICT(tenant_id,reservation_id,lead_minutes) DO UPDATE SET due_at=excluded.due_at,status=CASE WHEN volunteer_reminders.status IN (\'sent\',\'queued\') THEN volunteer_reminders.status ELSE \'pending\' END,version=volunteer_reminders.version+1,updated_at=excluded.updated_at RETURNING *',[tenant,randomUUID(),shiftId,item.profile_id,item.reservation_id,lead,due,'pending',now()]);configured.push(mapReminder(reminder));}}
   await event(session,{tenantId:tenant,actorIdentityId:actor,targetType:'shift',targetId:shiftId,action:'volunteer.reminders.configured',details:{enabled:input.enabled===true,leads}});
   await audit(session,{tenantId:tenant,actorIdentityId:actor,action:'volunteer.reminders.configure',targetType:'volunteer_shift',targetId:shiftId,details:{enabled:input.enabled===true,leads}});
   return {shift:mapShift(row),reminders:configured};
  });
 }

 

 async function consumeLink(session,hash){
  const {rows:[link]}=await session.query('/*vol:access:lookup*/ SELECT l.*,p.party_id,p.status AS profile_status,p.availability,p.background_check_status,p.background_check_on::text AS background_check_on,p.background_check_expires_on::text AS background_check_expires_on,p.emergency_contact_name,p.emergency_contact_phone,p.version AS profile_version,p.created_at AS profile_created_at,p.updated_at AS profile_updated_at,party.display_name,ARRAY(SELECT s.skill FROM volunteer_profile_skills s WHERE s.tenant_id=l.tenant_id AND s.profile_id=l.profile_id ORDER BY s.skill) AS skills FROM volunteer_access_links l JOIN volunteer_profiles p ON p.tenant_id=l.tenant_id AND p.profile_id=l.profile_id JOIN parties party ON party.tenant_id=p.tenant_id AND party.party_id=p.party_id WHERE l.token_hash=$1 AND l.scope=\'self_service\' FOR UPDATE OF l',[hash]);
  if(!link)notFound('This volunteer link is not valid.');
  if(link.revoked_at)denied('This volunteer link was revoked.');
  if(Date.parse(link.expires_at)<=Date.parse(now())||Number(link.use_count)>=Number(link.max_uses))denied('This volunteer link expired.');
  await session.query('/*vol:access:consume*/ UPDATE volunteer_access_links SET use_count=use_count+1,version=version+1 WHERE tenant_id=$1 AND access_link_id=$2 AND use_count<max_uses AND revoked_at IS NULL',[link.tenant_id,link.access_link_id]);
  return link;
 }
 async function selfView(tenant,link){
  const [profile,reservations,shifts,claims,reminders,consent]=await Promise.all([
   Promise.resolve(mapProfile({...link,status:link.profile_status,version:link.profile_version,created_at:link.profile_created_at,updated_at:link.profile_updated_at})),
   tenantPool.withTenantSession(tenant,session=>session.query('/*vol:self:reservations*/ SELECT r.* FROM volunteer_reservations r WHERE r.tenant_id=$1 AND r.profile_id=$2 ORDER BY r.created_at DESC,r.reservation_id LIMIT 50',[tenant,link.profile_id])).then(r=>r.rows.map(mapReservation)),
   tenantPool.withTenantSession(tenant,session=>session.query('/*vol:self:shifts*/ SELECT s.*,o.name AS opportunity_name,(SELECT count(*)::int FROM volunteer_reservations x WHERE x.tenant_id=$1 AND x.shift_id=s.shift_id AND x.status=\'reserved\') AS reserved_count,(SELECT count(*)::int FROM volunteer_reservations x WHERE x.tenant_id=$1 AND x.shift_id=s.shift_id AND x.status=\'waitlisted\') AS waitlisted_count FROM volunteer_shifts s JOIN volunteer_opportunities o ON o.tenant_id=s.tenant_id AND o.opportunity_id=s.opportunity_id WHERE s.tenant_id=$1 AND s.status=\'open\' ORDER BY s.starts_at,s.shift_id LIMIT 50',[tenant])).then(r=>r.rows.map(mapShift)),
   tenantPool.withTenantSession(tenant,session=>session.query('/*vol:self:claims*/ SELECT * FROM volunteer_attendance_claims WHERE tenant_id=$1 AND profile_id=$2 ORDER BY created_at DESC,claim_id LIMIT 50',[tenant,link.profile_id])).then(r=>r.rows.map(mapClaim)),
   tenantPool.withTenantSession(tenant,session=>session.query('/*vol:self:reminders*/ SELECT * FROM volunteer_reminders WHERE tenant_id=$1 AND profile_id=$2 ORDER BY due_at,reminder_id LIMIT 50',[tenant,link.profile_id])).then(r=>r.rows.map(mapReminder)),
   tenantPool.withTenantSession(tenant,session=>session.query('/*vol:self:consent*/ SELECT granted FROM volunteer_consent_events WHERE tenant_id=$1 AND profile_id=$2 AND channel=\'email\' AND purpose=\'shift_reminder\' ORDER BY at DESC,consent_event_id DESC LIMIT 1',[tenant,link.profile_id])).then(r=>({reminderConsent:r.rows[0]?.granted===true}))
  ]);
  return {scope:'This link shows only your own volunteer shifts and reservations. It never opens constituent records, giving history or other volunteers\' details.',profile,reservations,shifts,claims,reminders,...consent,expiresAt:link.expires_at,usesRemaining:Number(link.max_uses)-Number(link.use_count)-1};
 }

 async function selfService({token,tenantId}){
  if(typeof token!=='string'||!rules.TOKEN.test(token))notFound('This volunteer link is not valid.');
  const hash=tokenHash(token);
  const tenant=uuid(tenantId,'Tenant ID');
  const link=await tenantPool.withTransaction(tenant,session=>consumeLink(session,hash));
  return selfView(tenant,link);
 }

 async function lockReservation(session,tenant,id){
  const first=await reservationFor(session,tenant,id);if(!first)notFound('Reservation was not found.');
  await profileFor(session,tenant,first.profileId);
  await shiftFor(session,tenant,first.shiftId,{lock:true});
  return reservationFor(session,tenant,id,{lock:true});
 }
 async function withLink({token,tenantId},work){
  if(!rules.TOKEN.test(token??''))notFound('This volunteer link is not valid.');
  const tenant=uuid(tenantId,'Tenant ID');
  return tenantPool.withTransaction(tenant,async session=>{
   const link=await consumeLink(session,tokenHash(token));
   if(link.profile_status!=='active')denied('This volunteer profile is not active.');
   return work(session,tenant,link);
  });
 }
 async function selfReserve(input){return withLink(input,(session,tenant,link)=>reserveInSession(session,{
  tenantId:tenant,actorIdentityId:null,profileId:link.profile_id,shiftId:input.shiftId,idempotencyKey:input.idempotencyKey
 }));}
 async function selfCancel(input){return withLink(input,async(session,tenant,link)=>{
  const reservation=await reservationFor(session,tenant,uuid(input.reservationId,'Reservation ID'));
  if(!reservation||reservation.profileId!==link.profile_id)notFound('Reservation was not found.');
  return cancelReservationInSession(session,{...input,tenantId:tenant,actorIdentityId:null});
 });}
 async function selfClaim(input){return withLink(input,async(session,tenant,link)=>{
  const reservation=await lockReservation(session,tenant,uuid(input.reservationId,'Reservation ID'));
  if(reservation.profileId!==link.profile_id)notFound('Reservation was not found.');
  rules.assertClaimable(reservation,{status:link.profile_status});
  const range=rules.assertClaimDecision({status:'approved',startedAt:input.startedAt,endedAt:input.endedAt});
  if(Date.parse(range.endedAt)>Date.parse(now()))fail('Attendance cannot be claimed in the future.');
  const {rows:[existing]}=await session.query('SELECT claim_id FROM volunteer_attendance_claims WHERE tenant_id=$1 AND reservation_id=$2',[tenant,reservation.reservationId]);
  if(existing)conflict('An attendance claim already exists for this reservation.');
  const claimId=randomUUID();
  const {rows:[row]}=await session.query("INSERT INTO volunteer_attendance_claims(tenant_id,claim_id,profile_id,shift_id,reservation_id,started_at,ended_at,note,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9) RETURNING *",[tenant,claimId,link.profile_id,reservation.shiftId,reservation.reservationId,range.startedAt,range.endedAt,input.note??null,now()]);
  await event(session,{tenantId:tenant,actorType:'volunteer',actorIdentityId:null,targetType:'claim',targetId:claimId,action:'volunteer.claim.submitted',details:{reservationId:reservation.reservationId}});
  return mapClaim(row);
 });}
 async function selfConsent(input){return withLink(input,async()=>{
  denied('Reminder consent is unavailable until volunteer consent and withdrawal can be retained without a staff identity.');
 });}

 return Object.freeze({listWorkspace,createProfile,createOpportunity,createShift,reserve,cancelReservation,promoteReservation,issueAccessLink,revokeAccessLink,decideClaim,recordTime,configureReminders,selfService,selfReserve,selfCancel,selfClaim,selfConsent});
}
