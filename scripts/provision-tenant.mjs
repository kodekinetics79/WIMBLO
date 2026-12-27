import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parsePostgresConnectionUrl} from '../server/persistence/databaseUrl.js';
import {createPostgresPool} from '../server/persistence/index.js';
import {deriveInvitationSecret,provisionTenant} from '../server/production/tenantProvisioning.js';

// Operator-run tenant provisioning. Connection settings come from the environment only (never a file), in the same way
// server/production/bootstrap.js reads them. Nothing here prints a connection string, the session secret or a password.
//
// Never type a secret on the command line: load MIGRATION_DATABASE_URL and SESSION_SECRET first (see the runbook).
//
//   NODE_ENV=production PROVISION_CONFIRM=PROVISION_TENANT \
//   PROVISION_TENANT_NAME=... PROVISION_TENANT_SLUG=... PROVISION_OWNER_EMAIL=... \
//   PROVISION_DATABASE_REGION=us-east-1 PROVISION_STORAGE_REGION=us-east-1 \
//   [PROVISION_DISPLAY_TIMEZONE] [PROVISION_DEFAULT_CURRENCY] [PROVISION_IDEMPOTENCY_KEY] \
//   [PROVISION_OPERATOR_IDENTITY_ID] [PROVISION_OPERATOR_LABEL] [SESSION_SECRET] node scripts/provision-tenant.mjs
//
// SESSION_SECRET (the web runtime's own) and PROVISION_OPERATOR_IDENTITY_ID are needed only when the owner email has no
// identity yet, because the owner is then invited and the invitation must be signed and attributed to an operator.

const optional=(env,name)=>{const value=typeof env[name]==='string'?env[name].trim():'';return value||undefined;};
const required=(env,name)=>{const value=optional(env,name);if(!value)throw new Error(`Tenant provisioning requires ${name}.`);return value;};
const redact=message=>String(message).replace(/postgres(?:ql)?:\/\/\S+/gi,'[redacted]');

export function provisionConfig(env){
 if(env.NODE_ENV!=='production'||env.PROVISION_CONFIRM!=='PROVISION_TENANT')throw new Error('Tenant provisioning requires NODE_ENV=production and PROVISION_CONFIRM=PROVISION_TENANT.');
 const url=parsePostgresConnectionUrl(env.MIGRATION_DATABASE_URL,{label:'MIGRATION_DATABASE_URL',production:true,requireCredentials:true});
 const input={
  tenantName:required(env,'PROVISION_TENANT_NAME'),slug:required(env,'PROVISION_TENANT_SLUG'),ownerEmail:required(env,'PROVISION_OWNER_EMAIL'),
  databaseRegion:required(env,'PROVISION_DATABASE_REGION'),storageRegion:required(env,'PROVISION_STORAGE_REGION')
 };
 for(const [key,name] of [['displayTimezone','PROVISION_DISPLAY_TIMEZONE'],['defaultCurrency','PROVISION_DEFAULT_CURRENCY'],['idempotencyKey','PROVISION_IDEMPOTENCY_KEY']]){
  const value=optional(env,name);if(value)input[key]=value;
 }
 const sessionSecret=typeof env.SESSION_SECRET==='string'&&env.SESSION_SECRET?env.SESSION_SECRET:null;
 return {
  connectionString:url.toString(),input,
  actor:{identityId:optional(env,'PROVISION_OPERATOR_IDENTITY_ID')??null,label:optional(env,'PROVISION_OPERATOR_LABEL')??'operator'},
  invitationSecret:sessionSecret?deriveInvitationSecret(sessionSecret):null
 };
}

export async function runProvisionTenantCli({env=process.env,poolFactory=createPostgresPool,provision=provisionTenant,write=text=>process.stdout.write(text)}={}){
 const config=provisionConfig(env);
 const pool=poolFactory({connectionString:config.connectionString,applicationName:'wimblo-tenant-provisioning',max:1,min:0});
 try{
  const result=await provision({adminPool:pool,input:config.input,actor:config.actor,invitationSecret:config.invitationSecret,clock:()=>new Date()});
  // The owner invitation token appears here exactly once, on creation; a replay cannot reproduce it.
  write(`${JSON.stringify(result)}\n`);
  return result;
 }catch(error){
  throw new Error(redact(error?.message??'Tenant provisioning failed.'));
 }finally{await pool.end();}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 runProvisionTenantCli().catch(error=>{process.stderr.write(`Wimblo tenant provisioning failed: ${error.message}\n`);process.exitCode=1;});
}
