// Granting and revoking platform operators. Runs with the owner login only (scripts/platform-operator.mjs); nothing
// served by the web can do either.
import {randomUUID} from 'node:crypto';
import {hashPassword} from './passwordHash.js';

const normalize=email=>String(email??'').trim().toLowerCase();

/** Creates a new identity that belongs to no workspace, enrols its authenticator and marks it an operator. */
export async function grantOperator({pool,repository,mfa,email,displayName,password,confirmCode}){
 const address=normalize(email);
 if(!/^[^\s@]+@[^\s@]+$/.test(address))throw new Error('Enter a valid operator email address.');
 if(typeof password!=='string'||[...password].length<15)throw new Error('The operator password must be at least 15 characters.');
 const existing=await repository.findIdentityByEmail(address);
 if(existing&&(await repository.listMemberships(existing.identityId)).length)
  throw new Error('That email belongs to a workspace member. Use a separate address for platform operation.');
 // An existing identity is not reused: its password and authenticator were set by whoever created it.
 if(existing)throw new Error('That email already has an identity. Use a new address for platform operation.');
 const identityId=randomUUID();
 await repository.createIdentity({identityId,email:address,displayName:String(displayName??'').trim(),passwordHash:await hashPassword(password)});
 const enrollment=await mfa.beginEnrollment(identityId);
 // A mistyped code must not strand the address: the identity above already exists, so ask again before giving up.
 let recoveryCodes;
 for(let attempt=1;!recoveryCodes;attempt++){
  try{({recoveryCodes}=await mfa.confirmEnrollment(identityId,await confirmCode(enrollment)));}
  catch(error){if(attempt===3)throw error;}
 }
 await pool.withAdminSession(session=>session.query(
  `WITH granted AS (INSERT INTO wimblo_platform.platform_operators(identity_id) VALUES($1) RETURNING identity_id)
   INSERT INTO wimblo_platform.control_audit(identity_id,action,target_type,target_id,details)
   SELECT identity_id,'platform.operator.granted','identity',identity_id::text,'{}'::jsonb FROM granted`,[identityId]));
 return {identityId,recoveryCodes};
}

export async function revokeOperator({pool,email}){
 const {rows}=await pool.withAdminSession(session=>session.query(
  `WITH revoked AS (
     UPDATE wimblo_platform.platform_operators o SET revoked_at=now() FROM wimblo_platform.global_identities i
      WHERE i.identity_id=o.identity_id AND i.normalized_email=$1 AND o.revoked_at IS NULL RETURNING o.identity_id),
   ended AS (
     UPDATE wimblo_platform.operator_sessions s SET revoked_at=now() FROM revoked r WHERE s.identity_id=r.identity_id AND s.revoked_at IS NULL)
   INSERT INTO wimblo_platform.control_audit(identity_id,action,target_type,target_id,details)
   SELECT identity_id,'platform.operator.revoked','identity',identity_id::text,'{}'::jsonb FROM revoked RETURNING identity_id`,[normalize(email)]));
 if(!rows.length)throw new Error('No active operator has that email address.');
 return {identityId:rows[0].identity_id};
}
