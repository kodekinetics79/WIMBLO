import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parsePostgresConnectionUrl} from '../server/persistence/databaseUrl.js';
import {createPostgresPool} from '../server/persistence/index.js';
import {assertControlPlaneRole} from '../server/persistence/roles.js';
import {createControlRepository} from '../server/production/controlRepository.js';
import {hashPassword} from '../server/production/passwordHash.js';
import {createPasswordResets,derivePasswordResetSecret} from '../server/production/passwordReset.js';
import {exactOrigin} from '../server/production/runtimeConfig.js';

// Operator-run password reset. Follow docs/operations/WIMBLO-CRM-RUNBOOK.md and check who is asking BEFORE running it.
// Connection settings come from the environment only. The link is printed once and only its digest is stored.
// Never type a secret on the command line: load CONTROL_DATABASE_URL and SESSION_SECRET first (see the runbook).
//
//   NODE_ENV=production RESET_PASSWORD_CONFIRM=RESET_PASSWORD APP_ORIGIN=https://... \
//   RESET_PASSWORD_EMAIL=... RESET_PASSWORD_OPERATOR_LABEL=... \
//   [RESET_PASSWORD_OPERATOR_IDENTITY_ID] [RESET_PASSWORD_ACTION=issue|cancel] \
//   [RESET_PASSWORD_WITHOUT_TWO_STEP=ALLOW_ACCOUNT_WITHOUT_TWO_STEP] node scripts/reset-password.mjs

const optional=(env,name)=>{const value=typeof env[name]==='string'?env[name].trim():'';return value||undefined;};
const required=(env,name)=>{const value=optional(env,name);if(!value)throw new Error(`Password reset requires ${name}.`);return value;};
const redact=message=>String(message).replace(/postgres(?:ql)?:\/\/\S+/gi,'[redacted]').replace(/#reset=\S+/g,'#reset=[redacted]');

export function resetPasswordConfig(env){
 if(env.NODE_ENV!=='production'||env.RESET_PASSWORD_CONFIRM!=='RESET_PASSWORD')throw new Error('Password reset requires NODE_ENV=production and RESET_PASSWORD_CONFIRM=RESET_PASSWORD.');
 const url=parsePostgresConnectionUrl(env.CONTROL_DATABASE_URL,{label:'CONTROL_DATABASE_URL',production:true,requireCredentials:true});
 const action=optional(env,'RESET_PASSWORD_ACTION')??'issue';
 if(action!=='issue'&&action!=='cancel')throw new Error('RESET_PASSWORD_ACTION must be issue or cancel.');
 const withoutTwoStep=optional(env,'RESET_PASSWORD_WITHOUT_TWO_STEP');
 if(withoutTwoStep!==undefined&&withoutTwoStep!=='ALLOW_ACCOUNT_WITHOUT_TWO_STEP')throw new Error('RESET_PASSWORD_WITHOUT_TWO_STEP accepts only ALLOW_ACCOUNT_WITHOUT_TWO_STEP.');
 const sessionSecret=typeof env.SESSION_SECRET==='string'?env.SESSION_SECRET:'';
 if(Buffer.byteLength(sessionSecret,'utf8')<32)throw new Error('Password reset requires SESSION_SECRET, the web runtime’s own secret.');
 const linkOrigin=exactOrigin(required(env,'APP_ORIGIN'));
 if(!linkOrigin)throw new Error('APP_ORIGIN must be the exact HTTPS origin people sign in at.');
 return {
  connectionString:url.toString(),action,allowWithoutTwoStep:withoutTwoStep!==undefined,
  secret:derivePasswordResetSecret(sessionSecret),linkOrigin,
  email:required(env,'RESET_PASSWORD_EMAIL'),
  actor:{identityId:optional(env,'RESET_PASSWORD_OPERATOR_IDENTITY_ID')??null,label:required(env,'RESET_PASSWORD_OPERATOR_LABEL')}
 };
}

export async function runResetPasswordCli({env=process.env,poolFactory=createPostgresPool,assertRole=assertControlPlaneRole,
 resets=({pool,secret,linkOrigin})=>createPasswordResets({repository:createControlRepository({pool}),secret,linkOrigin,passwordHash:hashPassword}),
 write=text=>process.stdout.write(text)}={}){
 const config=resetPasswordConfig(env);
 const pool=poolFactory({connectionString:config.connectionString,applicationName:'wimblo-password-reset',max:1,min:0});
 try{
  // The control role only: this command must not be able to read tenant business data or change the schema.
  await pool.withAdminSession(assertRole);
  const service=resets({pool,secret:config.secret,linkOrigin:config.linkOrigin});
  const result=config.action==='cancel'
   ?await service.cancel({email:config.email,actor:config.actor})
   :await service.issue({email:config.email,actor:config.actor,allowWithoutTwoStep:config.allowWithoutTwoStep});
  // The link appears here exactly once. It cannot be shown again; running the command again replaces it.
  write(`${JSON.stringify(result)}\n`);
  return result;
 }catch(error){
  throw new Error(redact(error?.message??'Password reset failed.'));
 }finally{await pool.end();}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 runResetPasswordCli().catch(error=>{process.stderr.write(`Wimblo password reset failed: ${error.message}\n`);process.exitCode=1;});
}
