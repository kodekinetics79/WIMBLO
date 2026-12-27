import {resolve} from 'node:path';
import {createInterface} from 'node:readline/promises';
import {pathToFileURL} from 'node:url';
import {parsePostgresConnectionUrl} from '../server/persistence/databaseUrl.js';
import {createPostgresPool} from '../server/persistence/index.js';
import {createControlRepository} from '../server/production/controlRepository.js';
import {createGlobalMfaService} from '../server/production/mfaService.js';
import {grantOperator,revokeOperator} from '../server/production/platformOperators.js';

// Grant or revoke a platform operator. Runs with the migration-owner credential; the web has no route that can do this.
//
//   NODE_ENV=production PLATFORM_CONFIRM=PLATFORM_OPERATOR OPERATOR_EMAIL=... OPERATOR_NAME=... node scripts/platform-operator.mjs grant
//
// MIGRATION_DATABASE_URL, MFA_ENCRYPTION_KEY and OPERATOR_PASSWORD come from the environment (silent prompt, see the runbook),
// never the command line. revoke needs only the confirmation, the email and the database URL.
// MFA_ENCRYPTION_KEY must be the web runtime's own, or the code will never verify there.

const redact=message=>String(message).replace(/postgres(?:ql)?:\/\/\S+/gi,'[redacted]');

export function operatorConfig(action,env){
 if(action!=='grant'&&action!=='revoke')throw new Error('Say what to do: grant or revoke.');
 if(env.NODE_ENV!=='production'||env.PLATFORM_CONFIRM!=='PLATFORM_OPERATOR')
  throw new Error('This command requires NODE_ENV=production and PLATFORM_CONFIRM=PLATFORM_OPERATOR.');
 const required=name=>{if(!env[name])throw new Error(`This command requires ${name}.`);return env[name];};
 const url=parsePostgresConnectionUrl(env.MIGRATION_DATABASE_URL,{label:'MIGRATION_DATABASE_URL',production:true,requireCredentials:true});
 const base={action,connectionString:url.toString(),email:required('OPERATOR_EMAIL')};
 return action==='revoke'?base:{...base,displayName:required('OPERATOR_NAME'),password:required('OPERATOR_PASSWORD'),mfaKey:required('MFA_ENCRYPTION_KEY')};
}

async function run(action,env=process.env){
 const config=operatorConfig(action,env);
 const pool=createPostgresPool({connectionString:config.connectionString,applicationName:'wimblo-platform-operator',max:2,min:0});
 const terminal=createInterface({input:process.stdin,output:process.stderr});
 try{
  if(action==='revoke'){await revokeOperator({pool,email:config.email});process.stdout.write('Operator revoked and signed out.\n');return;}
  const repository=createControlRepository({pool});
  const {recoveryCodes}=await grantOperator({pool,repository,mfa:createGlobalMfaService({repository,key:config.mfaKey}),
   email:config.email,displayName:config.displayName,password:config.password,
   confirmCode:async({otpauthUrl})=>{
    process.stderr.write(`Add this to an authenticator app, then type the code it shows:\n${otpauthUrl}\n`);
    return (await terminal.question('Code: ')).trim();
   }});
  process.stdout.write(`Operator granted. Recovery codes, shown once:\n${recoveryCodes.join('\n')}\n`);
 }catch(error){
  throw new Error(redact(error?.message??'The operator command failed.'));
 }finally{terminal.close();await pool.end();}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 run(process.argv[2]).catch(error=>{process.stderr.write(`Wimblo platform operator command failed: ${error.message}\n`);process.exitCode=1;});
}
