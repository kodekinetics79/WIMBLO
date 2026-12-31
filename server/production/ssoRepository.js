// Single sign-on records. Control role only; every change and its audit entry commit together.
const connectionRow=row=>row?{tenantId:row.tenant_id,issuer:row.issuer,clientId:row.client_id,secretCiphertext:row.client_secret_ciphertext,enabled:row.enabled,required:row.required,version:row.version,testedAt:row.tested_at?new Date(row.tested_at).toISOString():null}:null;
const domainRow=row=>({tenantId:row.tenant_id,domain:row.domain,token:row.verification_token,verified:row.verified_at!==null});

export function createSsoRepository({pool,clock=()=>new Date()}){
 const read=(sql,args)=>pool.withAdminSession(async session=>(await session.query(sql,args)).rows);
 const transaction=fn=>pool.withAdminSession(async session=>{
  await session.query('BEGIN');
  try{const result=await fn((sql,args)=>session.query(sql,args));await session.query('COMMIT');return result;}
  catch(error){await session.query('ROLLBACK').catch(()=>{});throw error;}
 });
 const audit=(run,{tenantId,identityId=null,actorIdentityId=identityId,action,targetType='sso',targetId=tenantId,details={}})=>run(
  `INSERT INTO wimblo_platform.control_audit(tenant_id,identity_id,actor_identity_id,action,target_type,target_id,details,at)
   VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::timestamptz)`,
  [tenantId,identityId,actorIdentityId,action,targetType,targetId,JSON.stringify(details),clock()]);
 // Password sessions of the people who must now use single sign-on: not owners, address on a proven domain.
 const endPasswordSessions=(run,tenantId)=>run(
  `UPDATE wimblo_platform.opaque_sessions s SET revoked_at=$2::timestamptz
    FROM wimblo_platform.memberships m, wimblo_platform.global_identities i, wimblo_platform.sso_connections c
   WHERE s.tenant_id=$1 AND s.revoked_at IS NULL AND s.sso_tenant_id IS NULL AND m.tenant_id=s.tenant_id AND m.identity_id=s.identity_id AND m.role<>'owner'
     AND i.identity_id=s.identity_id AND c.tenant_id=s.tenant_id AND c.required
     AND EXISTS(SELECT 1 FROM wimblo_platform.sso_domains d WHERE d.tenant_id=s.tenant_id AND d.verified_at IS NOT NULL AND d.domain=split_part(i.normalized_email,'@',2))`,[tenantId,clock()]);
 // Sessions end, and second steps still pending are cancelled. Their rows stay until they expire, so that a
 // cancelled one is never mistaken for a password sign-in.
 const endSsoSessions=async(run,tenantId,identityId=null)=>{
  for(const table of ['opaque_sessions','sso_challenges'])await run(
   `UPDATE wimblo_platform.${table} SET revoked_at=$3::timestamptz WHERE ${table==='opaque_sessions'?'sso_tenant_id':'tenant_id'}=$1 AND ($2::uuid IS NULL OR identity_id=$2) AND revoked_at IS NULL`,[tenantId,identityId,clock()]);
 };
 const lockTenant=(run,tenantId)=>run('SELECT pg_advisory_xact_lock(hashtextextended($1,110))',[tenantId]);
 const removeLinks=(run,tenantId)=>run('DELETE FROM wimblo_platform.sso_identity_links WHERE tenant_id=$1',[tenantId]);

 const connection=async tenantId=>connectionRow((await read('SELECT * FROM wimblo_platform.sso_connections WHERE tenant_id=$1',[tenantId]))[0]);
 const domains=async tenantId=>(await read('SELECT * FROM wimblo_platform.sso_domains WHERE tenant_id=$1 ORDER BY domain',[tenantId])).map(domainRow);

 return Object.freeze({
  connection,domains,
  verifiedDomain:async domain=>(await read('SELECT * FROM wimblo_platform.sso_domains WHERE domain=$1 AND verified_at IS NOT NULL',[domain])).map(domainRow)[0]??null,
  links:async tenantId=>(await read(
   `SELECT l.identity_id,i.normalized_email,l.linked_at FROM wimblo_platform.sso_identity_links l JOIN wimblo_platform.global_identities i ON i.identity_id=l.identity_id
    WHERE l.tenant_id=$1 ORDER BY i.normalized_email LIMIT 500`,[tenantId])).map(row=>({identityId:row.identity_id,email:row.normalized_email,linkedAt:new Date(row.linked_at).toISOString()})),

  // The version is 0 while there is no connection yet. decide() sees the locked row and returns the new one, or null to remove it.
  writeConnection:({tenantId,actorIdentityId,action,details},decide)=>transaction(async run=>{
   await lockTenant(run,tenantId);
   const current=connectionRow((await run('SELECT * FROM wimblo_platform.sso_connections WHERE tenant_id=$1 FOR UPDATE',[tenantId])).rows[0]);
   const next=await decide(current,current?.version??0);
   if(next===null){
    await run('DELETE FROM wimblo_platform.sso_connections WHERE tenant_id=$1',[tenantId]);
    await removeLinks(run,tenantId);
    await endSsoSessions(run,tenantId);
   }else{
    await run(`INSERT INTO wimblo_platform.sso_connections(tenant_id,issuer,client_id,client_secret_ciphertext,enabled,required,version,tested_at,updated_by,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8::timestamptz,$9,$10::timestamptz)
      ON CONFLICT(tenant_id) DO UPDATE SET issuer=$2,client_id=$3,client_secret_ciphertext=$4,enabled=$5,required=$6,version=$7,tested_at=$8::timestamptz,updated_by=$9,updated_at=$10::timestamptz`,
     [tenantId,next.issuer,next.clientId,next.secretCiphertext,next.enabled,next.required,(current?.version??0)+1,next.testedAt,actorIdentityId,clock()]);
    // A different provider means different accounts: the old links would let nobody in, or the wrong person.
    if(current&&(current.issuer!==next.issuer||current.clientId!==next.clientId))await removeLinks(run,tenantId);
    if(!next.enabled)await endSsoSessions(run,tenantId);
    if(next.required)await endPasswordSessions(run,tenantId);
   }
   await audit(run,{tenantId,identityId:actorIdentityId,action,details});
  }),
  markTested:({tenantId,version,actorIdentityId})=>transaction(async run=>{
   const {rowCount}=await run('UPDATE wimblo_platform.sso_connections SET tested_at=$3::timestamptz WHERE tenant_id=$1 AND version=$2',[tenantId,version,clock()]);
   if(rowCount)await audit(run,{tenantId,identityId:actorIdentityId,action:'sso.tested'});
   return rowCount===1;
  }),

  addDomain:({tenantId,domain,token,actorIdentityId,limit})=>transaction(async run=>{
   await lockTenant(run,tenantId);
   const {rows}=await run('SELECT domain FROM wimblo_platform.sso_domains WHERE tenant_id=$1',[tenantId]);
   if(rows.some(row=>row.domain===domain))return 'exists';
   if(rows.length>=limit)return 'limit';
   await run('INSERT INTO wimblo_platform.sso_domains(tenant_id,domain,verification_token,created_at) VALUES($1,$2,$3,$4::timestamptz)',[tenantId,domain,token,clock()]);
   await audit(run,{tenantId,identityId:actorIdentityId,action:'sso.domain_added',details:{domain}});
   return 'added';
  }),
  // False when another workspace proved this domain first.
  markDomainVerified:({tenantId,domain,actorIdentityId})=>transaction(async run=>{
   await lockTenant(run,tenantId);
   await run('SELECT pg_advisory_xact_lock(hashtextextended($1,111))',[domain]);
   const {rows}=await run('SELECT tenant_id FROM wimblo_platform.sso_domains WHERE domain=$1 AND verified_at IS NOT NULL',[domain]);
   if(rows.length)return rows[0].tenant_id===tenantId;
   const {rowCount}=await run('UPDATE wimblo_platform.sso_domains SET verified_at=$3::timestamptz WHERE tenant_id=$1 AND domain=$2',[tenantId,domain,clock()]);
   if(!rowCount)return false;
   await endPasswordSessions(run,tenantId);
   await audit(run,{tenantId,identityId:actorIdentityId,action:'sso.domain_verified',details:{domain}});
   return true;
  }),
  removeDomain:({tenantId,domain,actorIdentityId})=>transaction(async run=>{
   await lockTenant(run,tenantId);
   const {rowCount}=await run('DELETE FROM wimblo_platform.sso_domains WHERE tenant_id=$1 AND domain=$2',[tenantId,domain]);
   if(!rowCount)return false;
   // With no proven domain left there is nothing to sign in with.
   const {rows}=await run('SELECT 1 FROM wimblo_platform.sso_domains WHERE tenant_id=$1 AND verified_at IS NOT NULL LIMIT 1',[tenantId]);
   if(!rows.length){
    await run('UPDATE wimblo_platform.sso_connections SET enabled=false,required=false,version=version+1,tested_at=NULL,updated_at=$2::timestamptz WHERE tenant_id=$1 AND enabled',[tenantId,clock()]);
    await endSsoSessions(run,tenantId);
   }
   await audit(run,{tenantId,identityId:actorIdentityId,action:'sso.domain_removed',details:{domain}});
   return true;
  }),

  saveSignIn:({stateHash,tenantId,browserHash,secretsCiphertext,purpose,actorIdentityId,connectionVersion,expiresAt})=>transaction(async run=>{
   await run('DELETE FROM wimblo_platform.sso_sign_ins WHERE expires_at<$1::timestamptz',[clock()]);
   await run(`INSERT INTO wimblo_platform.sso_sign_ins(state_hash,tenant_id,browser_hash,secrets_ciphertext,purpose,actor_identity_id,connection_version,expires_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8::timestamptz)`,[stateHash,tenantId,browserHash,secretsCiphertext,purpose,actorIdentityId,connectionVersion,expiresAt]);
  }),
  // Single use: the row is gone the moment it is read, and only by the browser that started it.
  takeSignIn:async({stateHash,browserHash})=>{
   const [row]=await read('DELETE FROM wimblo_platform.sso_sign_ins WHERE state_hash=$1 AND browser_hash=$2 AND expires_at>$3::timestamptz RETURNING *',[stateHash,browserHash,clock()]);
   return row?{tenantId:row.tenant_id,secretsCiphertext:row.secrets_ciphertext,purpose:row.purpose,actorIdentityId:row.actor_identity_id,connectionVersion:row.connection_version}:null;
  },

  linkedIdentity:async({tenantId,issuer,subject})=>(await read('SELECT identity_id FROM wimblo_platform.sso_identity_links WHERE tenant_id=$1 AND issuer=$2 AND subject=$3',[tenantId,issuer,subject]))[0]?.identity_id??null,
  // False when this member already belongs to another account at the provider, or that account to another member.
  link:({tenantId,identityId,issuer,subject})=>transaction(async run=>{
   const {rowCount}=await run('INSERT INTO wimblo_platform.sso_identity_links(tenant_id,identity_id,issuer,subject,linked_at) VALUES($1,$2,$3,$4,$5::timestamptz) ON CONFLICT DO NOTHING',[tenantId,identityId,issuer,subject,clock()]);
   if(rowCount){await audit(run,{tenantId,identityId,action:'sso.account_linked'});return true;}
   const {rows}=await run('SELECT 1 FROM wimblo_platform.sso_identity_links WHERE tenant_id=$1 AND identity_id=$2 AND issuer=$3 AND subject=$4',[tenantId,identityId,issuer,subject]);
   return rows.length===1;
  }),
  unlink:({tenantId,identityId,actorIdentityId})=>transaction(async run=>{
   await lockTenant(run,tenantId);
   const {rowCount}=await run('DELETE FROM wimblo_platform.sso_identity_links WHERE tenant_id=$1 AND identity_id=$2',[tenantId,identityId]);
   if(!rowCount)return false;
   await endSsoSessions(run,tenantId,identityId);
   await audit(run,{tenantId,identityId,actorIdentityId,action:'sso.account_unlinked',targetType:'identity',targetId:identityId});
   return true;
  }),
  record:event=>transaction(run=>audit(run,event)),

  saveChallenge:({challengeHash,tenantId,identityId,expiresAt,authenticatedAt,confirming})=>transaction(async run=>{
   await run("DELETE FROM wimblo_platform.sso_challenges WHERE expires_at<$1::timestamptz-interval '1 hour'",[clock()]);
   await run('INSERT INTO wimblo_platform.sso_challenges(challenge_hash,tenant_id,identity_id,expires_at,authenticated_at,confirming) VALUES($1,$2,$3,$4::timestamptz,$5::timestamptz,$6)',[challengeHash,tenantId,identityId,expiresAt,authenticatedAt,confirming]);
  }),
  challenge:async challengeHash=>{
   const [row]=await read('SELECT tenant_id,identity_id,revoked_at,authenticated_at,confirming FROM wimblo_platform.sso_challenges WHERE challenge_hash=$1',[challengeHash]);
   return row?{tenantId:row.tenant_id,identityId:row.identity_id,revoked:row.revoked_at!==null,authenticatedAt:row.authenticated_at&&new Date(row.authenticated_at),confirming:row.confirming}:null;
  }
 });
}
