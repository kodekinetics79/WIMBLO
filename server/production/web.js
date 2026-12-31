import {createClamAvDocumentScanner} from './crmDocumentScanner.js';
import {createCrmDocumentStoreFactory} from './crmDocumentStorage.js';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {resolveSaasRuntimeConfig} from './runtimeConfig.js';
import {poolFromEnv,controlPoolFromEnv} from '../persistence/index.js';
import {createProductionApp} from './app.js';
import {invitationDeliveryFor,passwordResetDeliveryFor,campaignDeliveryFor,receiptDeliveryFor,donorLinkDeliveryFor,registrationLinkDeliveryFor} from './mail.js';
import {certifyProductionPools} from './startupChecks.js';
import {createObjectStorageFromEnv} from '../objectStorage.js';
import {createBackupStorageFromEnv} from '../backupStorage.js';
import {fatal} from './errorCause.js';

const closeServer=server=>new Promise((resolveClose,reject)=>{if(!server?.close)return resolveClose();let settled=false;const done=error=>{if(settled)return;settled=true;error?reject(error):resolveClose();};const result=server.close(done);if(result&&typeof result.then==='function')result.then(()=>done(),done);});

export async function startWebRuntime({config,app,pools=[],listen,verify=async()=>{}}={}){
 if(config?.processRole!=='web')throw new Error('SaaS web entrypoint requires the web process role.');
 if(typeof listen!=='function')throw new TypeError('SaaS web entrypoint requires an HTTP listener factory.');
 let poolClose;const closePools=()=>poolClose??=Promise.allSettled(pools.map(pool=>pool.end()));let server;
 try{await verify();server=await listen(app);}catch(error){await closePools();throw error;}
 let closed=false;return {server,async close(){if(closed)return;closed=true;try{await closeServer(server);}finally{await closePools();}}};
}

export async function certifyWebDependencies({tenantPool,controlPool,documentStorage,backupStorage,documentsOff=false,certifyPools=certifyProductionPools}={}){
 if(!documentsOff&&typeof documentStorage?.verifyReadiness!=='function'||typeof backupStorage?.verifyReadiness!=='function')throw new Error('SaaS web requires configured document and backup storage verification.');
 const database=await certifyPools({tenantPool,controlPool});
 const documents=documentsOff?null:await documentStorage.verifyReadiness();
 const backups=await backupStorage.verifyReadiness();
 return {database,documents,backups};
}

// The storage factories refuse settings with fixed 503 text; anything else they throw stays unmarked.
const storageFrom=(factory,env)=>{try{return factory(env);}catch(error){if(error?.status===503)error.configuration=true;throw error;}};

// Documents never go off silently: say which settings are missing, by name only.
export function documentsOffNotice(config){
 if(config.objectStorage?.provider==='none')return 'Wimblo documents: uploads and downloads are off because DOCUMENT_STORAGE_PROVIDER=none.\n';
 const storage=[!config.documentEncryptionKey&&'DOCUMENT_ENCRYPTION_KEY',!config.documentResidencyConfirmed&&'DATA_RESIDENCY_CONFIRMED=true'].filter(Boolean);
 const missing=[...storage,!config.documentScanner&&'a file scanner (CLAMAV_SOCKET_PATH, or CLAMAV_HOST with CLAMAV_PORT)'].filter(Boolean);
 return missing.length?`Wimblo documents: ${storage.length?'uploads and downloads are':'uploads are'} off. Missing: ${missing.join('; ')}.\n`:null;
}

// The second argument lets tests stand in the database and the buckets; production passes nothing.
export async function main(env=process.env,{createDocumentStorage=createObjectStorageFromEnv,createBackupStorage=createBackupStorageFromEnv,certifyPools=certifyProductionPools}={}){
 const config=resolveSaasRuntimeConfig(env,process.cwd()),overrides={max:config.limits.dbPoolMax};
 const notice=documentsOffNotice(config);if(notice)process.stdout.write(notice);
 const tenantPool=poolFromEnv(env,overrides),controlPool=controlPoolFromEnv(env,overrides),documentsOff=config.objectStorage.provider==='none',documentStorage=documentsOff?null:storageFrom(createDocumentStorage,env),backupStorage=storageFrom(createBackupStorage,env),objectStoreForTenant=createCrmDocumentStoreFactory({config,tenantPool,documentStorage}),app=createProductionApp({config,controlPool,tenantPool,objectStoreForTenant,scanDocument:config.documentScanner?createClamAvDocumentScanner(config.documentScanner):null,deliverInvitation:invitationDeliveryFor(config),deliverPasswordReset:passwordResetDeliveryFor(config),deliverReceipt:receiptDeliveryFor(config),deliverCampaign:campaignDeliveryFor(config),deliverDonorLink:donorLinkDeliveryFor(config),deliverRegistrationLink:registrationLinkDeliveryFor(config)});
 const runtime=await startWebRuntime({config,app,pools:[controlPool,tenantPool],verify:()=>certifyWebDependencies({tenantPool,controlPool,documentStorage,backupStorage,documentsOff,certifyPools}),listen:value=>new Promise((resolveListen,reject)=>{const server=value.listen(config.http.port,config.http.host,()=>resolveListen(server));server.once('error',reject);})});
 const shutdown=()=>runtime.close().catch(error=>{process.stderr.write(fatal('Wimblo web shutdown failed',error));process.exitCode=1;});process.once('SIGTERM',shutdown);process.once('SIGINT',shutdown);
 return runtime;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)main().catch(error=>{process.stderr.write(fatal('Wimblo web startup failed',error));process.exitCode=1;});
