import {z} from 'zod';
import {isAbsolute,resolve} from 'node:path';
import {isIP} from 'node:net';
import {BACKBLAZE_STORAGE_REGIONS,backblazeEndpoint} from '../objectStorage.js';
import {parsePostgresConnectionUrl} from '../persistence/databaseUrl.js';

// Messages here are fixed text that names settings. Never interpolate a setting's value: startup prints them.
const fail=message=>{throw Object.assign(new Error(message),{configuration:true});};
const REGIONS=new Set(['us-east-1','us-east-2','us-west-1','us-west-2','ca-central-1','ca-west-1']);
const safeName=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(value);
const bucket=value=>typeof value==='string'&&/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(value);

function neonStorageEndpoint(value){
 let url;try{url=new URL(value);}catch{fail('Neon storage requires a credential-free HTTPS branch endpoint.');}
 if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||url.pathname!=='/'||!/^br-[a-z0-9-]+\.storage\.c-[a-z0-9-]+\.(?:us-east-1|us-east-2|eu-central-1|ap-southeast-1)\.aws\.neon\.tech$/.test(url.hostname))fail('Neon storage requires a credential-free HTTPS branch endpoint.');
 return url.origin;
}

export function exactOrigin(value){
 try{
  const url=new URL(value);
  if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||url.pathname!=='/'||url.origin!==value)return null;
  return url.origin;
 }catch{return null;}
}

function databaseUrl(value){
 try{return parsePostgresConnectionUrl(value,{label:'SaaS production database URL',production:true,requireCredentials:true});}
 catch{return null;}
}

function key32(value){
 if(typeof value!=='string')return false;
 if(/^[a-f0-9]{64}$/i.test(value))return true;
 if(!/^[A-Za-z0-9+/]{43}=$/.test(value))return false;
 const bytes=Buffer.from(value,'base64');
 return bytes.length===32&&bytes.toString('base64')===value;
}

// The worker has 512 MB and the archive is built in memory, so the size limit cannot be raised past this.
export const TENANT_BACKUP_CEILING_BYTES=8*1024*1024;

function integer(env,name,{min,max,defaultValue}){
 const raw=env[name]??String(defaultValue),value=Number(raw);
 if(!Number.isSafeInteger(value)||value<min||value>max)fail(`SaaS production ${name} must be an integer between ${min} and ${max}.`);
 return value;
}

function trustedProxyCidrs(value){
 if(typeof value!=='string'||!value.trim())fail('SaaS production requires TRUSTED_PROXY_CIDRS as an explicit IP or CIDR allowlist.');
 const raw=value.split(',');
 if(raw.length>32||raw.some(entry=>!entry.trim()))fail('SaaS production TRUSTED_PROXY_CIDRS must contain between 1 and 32 IP or CIDR entries.');
 const entries=raw.map(entry=>{
  const candidate=entry.trim(),parts=candidate.split('/');
  if(parts.length>2||!parts[0])fail('SaaS production TRUSTED_PROXY_CIDRS contains an invalid IP or CIDR.');
  const version=isIP(parts[0]),maximum=version===4?32:version===6?128:0;
  if(!maximum)fail('SaaS production TRUSTED_PROXY_CIDRS contains an invalid IP or CIDR.');
  if(parts.length===1)return parts[0];
  if(!/^\d{1,3}$/.test(parts[1]))fail('SaaS production TRUSTED_PROXY_CIDRS contains an invalid IP or CIDR.');
  const prefix=Number(parts[1]);
  if(!Number.isSafeInteger(prefix)||prefix<1||prefix>maximum)fail('SaaS production TRUSTED_PROXY_CIDRS contains an unsafe or invalid CIDR prefix.');
  return `${parts[0]}/${prefix}`;
 });
 if(new Set(entries).size!==entries.length)fail('SaaS production TRUSTED_PROXY_CIDRS cannot contain duplicate entries.');
 return Object.freeze(entries);
}

const RENDER_HOSTNAME=/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.onrender\.com$/;
// A public DNS name of the owner's own: not an address literal, a local name or another Render service's address.
const customDomain=hostname=>/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(hostname)&&!/\.(?:localhost|local|internal)$|(?:^|\.)onrender\.com$/.test(hostname);

function trustedNetwork(env,appOrigin){
 if(env.PROCESS_ROLE!=='web')return Object.freeze({trustedProxyCidrs:Object.freeze([])});
 if(env.TRUSTED_PROXY_PROVIDER){
  if(env.TRUSTED_PROXY_PROVIDER!=='render')fail('SaaS production trusted proxy provider is invalid.');
  if(env.TRUSTED_PROXY_CIDRS)fail('SaaS production Render proxy mode cannot be combined with TRUSTED_PROXY_CIDRS.');
  const origin=new URL(appOrigin);
  // Render sets RENDER and RENDER_EXTERNAL_HOSTNAME itself. The latter stays the onrender.com name when a custom domain is added.
  const external=env.RENDER_EXTERNAL_HOSTNAME;
  if(env.RENDER!=='true'||external!==origin.hostname&&!(RENDER_HOSTNAME.test(external??'')&&customDomain(origin.hostname)))fail('SaaS production Render proxy mode requires RENDER=true and a RENDER_EXTERNAL_HOSTNAME that APP_ORIGIN matches, or an onrender.com hostname with a custom APP_ORIGIN domain.');
  return Object.freeze({trustedProxyProvider:'render',trustedProxyCidrs:Object.freeze([])});
 }
 return Object.freeze({trustedProxyCidrs:trustedProxyCidrs(env.TRUSTED_PROXY_CIDRS)});
}

function rejectedLegacySetting(env){
 if(['CLIENT_EVALUATION_MODE','DEMO_MODE','ALLOW_DEMO','ENABLE_ACCEPTANCE'].some(key=>env[key]===true||String(env[key]||'').toLowerCase()==='true'))return true;
 if(typeof env.CLIENT_EVALUATION_DATA_DIR==='string'&&env.CLIENT_EVALUATION_DATA_DIR.trim())return true;
 return ['sync-postgres','sync','worker-thread'].includes(String(env.PERSISTENCE_DRIVER||'').toLowerCase());
}

export function resolveSaasRuntimeConfig(env=process.env,root=process.cwd()){
 if(env.NODE_ENV!=='production'||env.WIMBLO_RUNTIME!=='saas')fail('SaaS runtime requires NODE_ENV=production and WIMBLO_RUNTIME=saas.');
 if(!['web','worker'].includes(env.PROCESS_ROLE))fail('SaaS production requires PROCESS_ROLE=web or worker.');
 const appOrigin=exactOrigin(env.APP_ORIGIN);
 if(!appOrigin)fail('SaaS production requires APP_ORIGIN to be an exact HTTPS origin.');
 // Owner invitation links are off unless set. The link is built from APP_ORIGIN, never from a request header.
 if(env.INVITATION_DELIVERY&&!['link','email'].includes(env.INVITATION_DELIVERY))fail('SaaS production INVITATION_DELIVERY must be unset, link or email.');
 const invitationDelivery=env.INVITATION_DELIVERY||null;
 let mail=null;
 if(invitationDelivery==='email'){
  if(!/^[\x21-\x7e]+$/.test(env.POSTMARK_SERVER_TOKEN??'')||env.POSTMARK_SERVER_TOKEN==='POSTMARK_API_TEST'||!z.string().email().safeParse(env.MAIL_FROM).success)fail('SaaS production INVITATION_DELIVERY=email requires POSTMARK_SERVER_TOKEN and MAIL_FROM.');
  mail=Object.freeze({apiToken:env.POSTMARK_SERVER_TOKEN,from:env.MAIL_FROM});
 }
 // Campaign email is off unless set, and never uses the transactional stream. Only the web process sends.
 let campaignMail=null;
 if(env.CAMPAIGN_EMAIL_DELIVERY&&env.CAMPAIGN_EMAIL_DELIVERY!=='email')fail('SaaS production CAMPAIGN_EMAIL_DELIVERY must be unset or email.');
 if(env.PROCESS_ROLE==='web'&&env.CAMPAIGN_EMAIL_DELIVERY==='email'){
  if(!/^[\x21-\x7e]+$/.test(env.POSTMARK_SERVER_TOKEN??'')||env.POSTMARK_SERVER_TOKEN==='POSTMARK_API_TEST'||!z.string().email().safeParse(env.CAMPAIGN_EMAIL_FROM).success||
     !/^[a-z0-9][a-z0-9_-]{0,29}$/.test(env.CAMPAIGN_EMAIL_STREAM??'')||env.CAMPAIGN_EMAIL_STREAM==='outbound')
   fail('SaaS production CAMPAIGN_EMAIL_DELIVERY=email requires POSTMARK_SERVER_TOKEN, CAMPAIGN_EMAIL_FROM and CAMPAIGN_EMAIL_STREAM (a broadcast stream, not outbound).');
  campaignMail=Object.freeze({apiToken:env.POSTMARK_SERVER_TOKEN,from:env.CAMPAIGN_EMAIL_FROM,stream:env.CAMPAIGN_EMAIL_STREAM});
 }
 // Online giving is off unless both keys are set, and takes Stripe test keys only. The worker never talks to Stripe.
 let giving=null;
 if(env.PROCESS_ROLE==='web'&&(env.STRIPE_TEST_SECRET_KEY||env.STRIPE_TEST_WEBHOOK_SECRET)){
  if(!/^sk_test_\w+$/.test(env.STRIPE_TEST_SECRET_KEY??'')||!/^whsec_\w+$/.test(env.STRIPE_TEST_WEBHOOK_SECRET??''))fail('SaaS production online giving requires STRIPE_TEST_SECRET_KEY (a Stripe test key) and STRIPE_TEST_WEBHOOK_SECRET together, or neither.');
  // Off by default: without its webhook events a monthly gift would be charged and never reach Wimblo.
  if(!['','on','off'].includes(env.GIVING_MONTHLY??''))fail('SaaS production GIVING_MONTHLY must be on or off.');
  giving=Object.freeze({secretKey:env.STRIPE_TEST_SECRET_KEY,webhookSecret:env.STRIPE_TEST_WEBHOOK_SECRET,monthly:env.GIVING_MONTHLY==='on'});
 }
 // PayPal uses each charity's own app keys, entered in the workspace, so there is no key here: only the switch. Sandbox is
 // the one value, and the only PayPal address the code knows.
 let paypalGiving=null;
 if(env.PROCESS_ROLE==='web'&&!['','off'].includes(env.PAYPAL_GIVING??'')){
  if(env.PAYPAL_GIVING!=='sandbox')fail('SaaS production PAYPAL_GIVING must be sandbox or off.');
  if(!['','on','off'].includes(env.GIVING_MONTHLY??''))fail('SaaS production GIVING_MONTHLY must be on or off.');
  paypalGiving=Object.freeze({monthly:env.GIVING_MONTHLY==='on'});
 }
 // AI help is off unless this service has its own Anthropic key. Only the web process calls the provider.
 let ai=null;
 if(env.PROCESS_ROLE==='web'&&env.ANTHROPIC_API_KEY){
  if(!/^[\x21-\x7e]+$/.test(env.ANTHROPIC_API_KEY)||env.AI_MODEL&&!/^claude-[a-z0-9-]{1,60}$/.test(env.AI_MODEL))fail('SaaS production AI help requires a single-line ANTHROPIC_API_KEY and, if set, a Claude AI_MODEL.');
  ai=Object.freeze({apiKey:env.ANTHROPIC_API_KEY,model:env.AI_MODEL||null,monthlyCeiling:integer(env,'AI_MONTHLY_CEILING',{min:1,max:100000,defaultValue:1000})});
  }
 // QuickBooks is off unless all three are set, and the client talks to Intuit's sandbox only.
 let quickbooks=null;
 const quickbooksValues=[env.QUICKBOOKS_SANDBOX_CLIENT_ID,env.QUICKBOOKS_SANDBOX_CLIENT_SECRET,env.QUICKBOOKS_TOKEN_KEY];
 if(env.PROCESS_ROLE==='web'&&quickbooksValues.some(Boolean)){
  if(!quickbooksValues.every(value=>/^[\x21-\x7e]+$/.test(value??''))||!key32(env.QUICKBOOKS_TOKEN_KEY))fail('SaaS production QuickBooks requires QUICKBOOKS_SANDBOX_CLIENT_ID, QUICKBOOKS_SANDBOX_CLIENT_SECRET and a 32-byte QUICKBOOKS_TOKEN_KEY together, or none.');
  const bytes=value=>Buffer.from(value,/^[a-f0-9]{64}$/i.test(value)?'hex':'base64');
  if([env.MFA_ENCRYPTION_KEY,env.BACKUP_ENCRYPTION_KEY,env.DOCUMENT_ENCRYPTION_KEY].some(value=>value&&key32(value)&&bytes(value).equals(bytes(env.QUICKBOOKS_TOKEN_KEY))))fail('SaaS production QUICKBOOKS_TOKEN_KEY must be separate from the other encryption keys.');
  quickbooks=Object.freeze({clientId:env.QUICKBOOKS_SANDBOX_CLIENT_ID,clientSecret:env.QUICKBOOKS_SANDBOX_CLIENT_SECRET,tokenKey:env.QUICKBOOKS_TOKEN_KEY});
 }
 if(!env.DATABASE_URL||!env.CONTROL_DATABASE_URL)fail('SaaS production requires DATABASE_URL and CONTROL_DATABASE_URL.');
 const tenantUrl=databaseUrl(env.DATABASE_URL),controlUrl=databaseUrl(env.CONTROL_DATABASE_URL);
 if(!tenantUrl||!controlUrl)fail('SaaS production database URLs must authenticate certificates and hostnames with sslmode=verify-full and cannot override authority host or port.');
 if(tenantUrl.username.toLowerCase()===controlUrl.username.toLowerCase())fail('SaaS tenant and control databases require distinct runtime roles.');
 if(rejectedLegacySetting(env))fail('SaaS production rejects evaluator, demo, temporary-storage and synchronous PostgreSQL settings.');
 if(env.DOCUMENT_ENCRYPTION_KEY!==undefined){
  if(!key32(env.DOCUMENT_ENCRYPTION_KEY))fail('SaaS production DOCUMENT_ENCRYPTION_KEY must be a valid 32-byte key.');
  const decode=value=>Buffer.from(value,/^[a-f0-9]{64}$/i.test(value)?'hex':'base64');
  if([env.MFA_ENCRYPTION_KEY,env.BACKUP_ENCRYPTION_KEY].some(value=>key32(value)&&decode(value).equals(decode(env.DOCUMENT_ENCRYPTION_KEY))))fail('SaaS production DOCUMENT_ENCRYPTION_KEY must be separate from MFA and backup encryption keys.');
 }
 if(!key32(env.MFA_ENCRYPTION_KEY))fail('SaaS production requires a valid 32-byte MFA_ENCRYPTION_KEY.');
 if(typeof env.SESSION_SECRET!=='string'||Buffer.byteLength(env.SESSION_SECRET,'utf8')<32)fail('SaaS production requires SESSION_SECRET with at least 32 bytes.');
 if(!key32(env.BACKUP_ENCRYPTION_KEY))fail('SaaS production requires a valid 32-byte BACKUP_ENCRYPTION_KEY.');
 // Documents are off only when "none" is chosen by name; nothing else turns them off.
 const documentsOff=env.DOCUMENT_STORAGE_PROVIDER==='none';
 if(!documentsOff&&env.DOCUMENT_STORAGE_PROVIDER!=='s3')fail('SaaS production requires DOCUMENT_STORAGE_PROVIDER=s3, or none to turn documents off. Documents cannot be stored with any other provider.');
 if(documentsOff){
  if(env.DOCUMENT_STORAGE_BUCKET)fail('SaaS production DOCUMENT_STORAGE_PROVIDER=none cannot be combined with DOCUMENT_STORAGE_BUCKET.');
  if(['CLAMAV_SOCKET_PATH','CLAMAV_HOST','CLAMAV_PORT','CLAMAV_TIMEOUT_MS'].some(name=>env[name]!==undefined))fail('SaaS production DOCUMENT_STORAGE_PROVIDER=none cannot be combined with CLAMAV settings.');
  if(!env.BACKUP_STORAGE_PROVIDER)fail('SaaS production requires BACKUP_STORAGE_PROVIDER when DOCUMENT_STORAGE_PROVIDER=none.');
 }else if(!bucket(env.DOCUMENT_STORAGE_BUCKET)||!safeName(env.DOCUMENT_STORAGE_NAMESPACE)||env.DOCUMENT_STORAGE_PRIVATE_CONFIRMED!=='true'||!REGIONS.has(env.AWS_REGION))fail('SaaS production requires verified private document storage in an approved region.');
 const storageProvider=env.DOCUMENT_STORAGE_PROVIDER,backupProvider=env.BACKUP_STORAGE_PROVIDER||storageProvider,backblaze=backupProvider==='b2';
 // Backblaze has its own region names, which must be given as the backup's own region.
 const backupRegion=backblaze?env.BACKUP_AWS_REGION:env.BACKUP_AWS_REGION||env.AWS_REGION;
 if(!bucket(env.BACKUP_STORAGE_BUCKET)||!safeName(env.BACKUP_STORAGE_NAMESPACE)||env.BACKUP_STORAGE_PRIVATE_CONFIRMED!=='true'||!(backblaze?BACKBLAZE_STORAGE_REGIONS.includes(backupRegion):REGIONS.has(backupRegion)))fail('SaaS production requires verified private backup storage in an approved region.');
 // Backup credentials are one complete pair from one source; half a pair must not borrow the other half.
 if(Boolean(env.BACKUP_AWS_ACCESS_KEY_ID)!==Boolean(env.BACKUP_AWS_SECRET_ACCESS_KEY))fail('SaaS production requires BACKUP_AWS_ACCESS_KEY_ID and BACKUP_AWS_SECRET_ACCESS_KEY together, or neither.');
 if(backblaze&&!env.BACKUP_AWS_ACCESS_KEY_ID)fail('SaaS production Backblaze backups require their own BACKUP_AWS_ACCESS_KEY_ID and BACKUP_AWS_SECRET_ACCESS_KEY.');
 // With documents off only backups use storage, so their own pair is enough.
 if(!(documentsOff&&env.BACKUP_AWS_ACCESS_KEY_ID)&&!(env.AWS_ACCESS_KEY_ID&&env.AWS_SECRET_ACCESS_KEY))fail('SaaS production requires server-only object storage credentials.');
 if(env.AWS_ENDPOINT_URL||env.BACKUP_AWS_ENDPOINT_URL)fail('SaaS production object storage cannot use a generic custom endpoint.');
 if(!['s3','neon','b2'].includes(backupProvider))fail('SaaS production backup storage provider is invalid.');
 const backupEndpoint=backupProvider==='neon'?neonStorageEndpoint(env.BACKUP_AWS_ENDPOINT_URL_S3):backblaze?backblazeEndpoint(backupRegion):null;
 if(env.AWS_ENDPOINT_URL_S3||backupProvider!=='neon'&&env.BACKUP_AWS_ENDPOINT_URL_S3)fail('Native S3 or Backblaze production storage cannot use a custom endpoint.');
 if(typeof root!=='string'||!isAbsolute(resolve(root)))fail('SaaS production requires an absolute application root.');
 const cookieName=env.SESSION_COOKIE_NAME||'wimblo_session';
 if(!/^[A-Za-z][A-Za-z0-9_]{2,63}$/.test(cookieName))fail('SaaS production session cookie name is invalid.');
 const network=trustedNetwork(env,appOrigin);
 const limits=Object.freeze({
  dbPoolMax:integer(env,'DB_POOL_MAX',{min:1,max:50,defaultValue:10}),
  jobConcurrency:integer(env,'JOB_CONCURRENCY',{min:1,max:32,defaultValue:4}),
  jobLeaseMs:integer(env,'JOB_LEASE_MS',{min:5000,max:300000,defaultValue:30000}),
  // Idle worker poll: a longer interval lets a scale-to-zero database sleep between jobs (cost), at the price of slower pickup.
  jobIdlePollMs:integer(env,'JOB_IDLE_POLL_MS',{min:250,max:60000,defaultValue:1000})
 });
 // Daily workspace backups are off unless switched on by name. The limit is the row size above which a backup is not started.
 if(![undefined,'','true','false'].includes(env.TENANT_BACKUP_ENABLED))fail('SaaS production TENANT_BACKUP_ENABLED must be true, false or unset.');
 // The limit is only read while backups are on, so a bad value cannot stop a service that makes none. Empty means the default.
 const backupsOn=env.TENANT_BACKUP_ENABLED==='true';
 const tenantBackup=Object.freeze({enabled:backupsOn,maxBytes:integer(backupsOn?{TENANT_BACKUP_MAX_BYTES:env.TENANT_BACKUP_MAX_BYTES||undefined}:{},'TENANT_BACKUP_MAX_BYTES',{min:1024,max:TENANT_BACKUP_CEILING_BYTES,defaultValue:5*1024*1024})});
 const http=Object.freeze({host:'0.0.0.0',port:integer(env,'PORT',{min:1,max:65535,defaultValue:3000})});
 const objectStorage=documentsOff?Object.freeze({provider:'none'}):Object.freeze({
  provider:storageProvider,bucket:env.DOCUMENT_STORAGE_BUCKET,namespace:env.DOCUMENT_STORAGE_NAMESPACE,region:env.AWS_REGION,endpoint:null,privateConfirmed:true,
  credentials:Object.freeze({accessKeyId:env.AWS_ACCESS_KEY_ID,secretAccessKey:env.AWS_SECRET_ACCESS_KEY,...(env.AWS_SESSION_TOKEN?{sessionToken:env.AWS_SESSION_TOKEN}:{})})
 });
 let documentScanner=null;
 if(env.CLAMAV_SOCKET_PATH!==undefined||env.CLAMAV_HOST!==undefined||env.CLAMAV_PORT!==undefined){
  if(env.CLAMAV_SOCKET_PATH!==undefined){
   if(!isAbsolute(env.CLAMAV_SOCKET_PATH)||env.CLAMAV_SOCKET_PATH.includes('\0')||env.CLAMAV_HOST!==undefined||env.CLAMAV_PORT!==undefined)fail('SaaS document scanner requires an absolute CLAMAV_SOCKET_PATH or loopback host and port.');
   documentScanner={socketPath:env.CLAMAV_SOCKET_PATH};
  }else{
   if(!['127.0.0.1','::1'].includes(env.CLAMAV_HOST)||env.CLAMAV_PORT===undefined)fail('SaaS document scanner CLAMAV_HOST must be a literal loopback address with CLAMAV_PORT.');
   documentScanner={host:env.CLAMAV_HOST,port:integer(env,'CLAMAV_PORT',{min:1,max:65535,defaultValue:3310})};
  }
  documentScanner=Object.freeze({...documentScanner,timeoutMs:integer(env,'CLAMAV_TIMEOUT_MS',{min:1,max:30000,defaultValue:5000})});
 }
 const publicMetadata=()=>Object.freeze({mode:'saas',processRole:env.PROCESS_ROLE,appOrigin,cookieName,objectStorage:Object.freeze(documentsOff?{provider:'none'}:{provider:storageProvider,region:env.AWS_REGION,privateConfirmed:true}),http,limits});
 return Object.freeze({
  mode:'saas',root:resolve(root),processRole:env.PROCESS_ROLE,appOrigin,invitationDelivery,mail,campaignMail,giving,quickbooks,paypalGiving,ai,cookieName,
  tenantDatabaseUrl:env.DATABASE_URL,controlDatabaseUrl:env.CONTROL_DATABASE_URL,
  documentScanner,documentEncryptionKey:env.DOCUMENT_ENCRYPTION_KEY||null,documentResidencyConfirmed:env.DATA_RESIDENCY_CONFIRMED==='true',tenantBackup,
  mfaEncryptionKey:env.MFA_ENCRYPTION_KEY,sessionSecret:env.SESSION_SECRET,backupEncryptionKey:env.BACKUP_ENCRYPTION_KEY,
  objectStorage,backupStorage:Object.freeze({provider:backupProvider,bucket:env.BACKUP_STORAGE_BUCKET,namespace:env.BACKUP_STORAGE_NAMESPACE,region:backupRegion,endpoint:backupEndpoint,privateConfirmed:true}),network,
  http,limits,publicMetadata
 });
}
