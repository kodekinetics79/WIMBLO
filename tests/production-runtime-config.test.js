import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveSaasRuntimeConfig} from '../server/production/runtimeConfig.js';

const validEnv=()=>({
 NODE_ENV:'production',WIMBLO_RUNTIME:'saas',PROCESS_ROLE:'web',APP_ORIGIN:'https://app.wimblo.example',
 DATABASE_URL:'postgresql://wimblo_tenant_app:tenant-password@db.example.test/wimblo?sslmode=verify-full',
 CONTROL_DATABASE_URL:'postgresql://wimblo_control_app:control-password@db.example.test/wimblo?sslmode=verify-full',
 MFA_ENCRYPTION_KEY:'a'.repeat(64),SESSION_SECRET:'session-secret-with-at-least-thirty-two-characters',BACKUP_ENCRYPTION_KEY:'b'.repeat(64),
 DOCUMENT_STORAGE_PROVIDER:'s3',DOCUMENT_STORAGE_BUCKET:'wimblo-production-private',DOCUMENT_STORAGE_NAMESPACE:'production',DOCUMENT_STORAGE_PRIVATE_CONFIRMED:'true',
 BACKUP_STORAGE_BUCKET:'wimblo-production-backups',BACKUP_STORAGE_NAMESPACE:'production-backups',BACKUP_STORAGE_PRIVATE_CONFIRMED:'true',
 AWS_REGION:'us-east-1',AWS_ACCESS_KEY_ID:'SYNTHETIC_TEST_ACCESS',AWS_SECRET_ACCESS_KEY:'SYNTHETIC_TEST_SECRET',
 TRUSTED_PROXY_CIDRS:'10.0.0.0/8',DB_POOL_MAX:'10',JOB_CONCURRENCY:'4',JOB_LEASE_MS:'30000',PORT:'3000'
});

test('SaaS production requires web or worker process role and exact HTTPS origin',()=>{
 const missingRole=validEnv();delete missingRole.PROCESS_ROLE;
 assert.throws(()=>resolveSaasRuntimeConfig(missingRole,'/srv/wimblo'),{message:'SaaS production requires PROCESS_ROLE=web or worker.'});
 const badRole={...validEnv(),PROCESS_ROLE:'both'};
 assert.throws(()=>resolveSaasRuntimeConfig(badRole,'/srv/wimblo'),{message:'SaaS production requires PROCESS_ROLE=web or worker.'});
 const badOrigin={...validEnv(),APP_ORIGIN:'http://app.wimblo.example/path'};
 assert.throws(()=>resolveSaasRuntimeConfig(badOrigin,'/srv/wimblo'),{message:'SaaS production requires APP_ORIGIN to be an exact HTTPS origin.'});
 assert.equal(resolveSaasRuntimeConfig({...validEnv(),PROCESS_ROLE:'worker'},'/srv/wimblo').processRole,'worker');
});

test('SaaS production requires distinct tenant and control database URLs with TLS',()=>{
 const missing=validEnv();delete missing.DATABASE_URL;
 assert.throws(()=>resolveSaasRuntimeConfig(missing,'/srv/wimblo'),{message:'SaaS production requires DATABASE_URL and CONTROL_DATABASE_URL.'});
 const noTls={...validEnv(),DATABASE_URL:'postgresql://wimblo_tenant_app:password@db.example.test/wimblo'};
 assert.throws(()=>resolveSaasRuntimeConfig(noTls,'/srv/wimblo'),{message:'SaaS production database URLs must authenticate certificates and hostnames with sslmode=verify-full and cannot override authority host or port.'});
 const sameRole={...validEnv(),CONTROL_DATABASE_URL:'postgresql://wimblo_tenant_app:other-password@db.example.test/wimblo?sslmode=verify-full'};
 assert.throws(()=>resolveSaasRuntimeConfig(sameRole,'/srv/wimblo'),{message:'SaaS tenant and control databases require distinct runtime roles.'});
});

test('SaaS production rejects evaluator demo temporary storage and sync-postgres driver flags',()=>{
 for(const changes of [
  {CLIENT_EVALUATION_MODE:'true'},
  {DEMO_MODE:'true'},
  {ALLOW_DEMO:'true'},
  {CLIENT_EVALUATION_DATA_DIR:'/tmp/wimblo-client-evaluation-forbidden'},
  {PERSISTENCE_DRIVER:'sync-postgres'}
 ])assert.throws(()=>resolveSaasRuntimeConfig({...validEnv(),...changes},'/srv/wimblo'),{message:'SaaS production rejects evaluator, demo, temporary-storage and synchronous PostgreSQL settings.'});
});

test('resolved metadata never exposes database URLs keys or secret values',()=>{
 const env=validEnv(),config=resolveSaasRuntimeConfig(env,'/srv/wimblo'),serialized=JSON.stringify(config.publicMetadata());
 assert.deepEqual(config.publicMetadata(),{
  mode:'saas',processRole:'web',appOrigin:'https://app.wimblo.example',cookieName:'wimblo_session',
  objectStorage:{provider:'s3',region:'us-east-1',privateConfirmed:true},
  http:{host:'0.0.0.0',port:3000},
  limits:{dbPoolMax:10,jobConcurrency:4,jobLeaseMs:30000,jobIdlePollMs:1000}
 });
 for(const secret of [env.DATABASE_URL,env.CONTROL_DATABASE_URL,env.MFA_ENCRYPTION_KEY,env.SESSION_SECRET,env.BACKUP_ENCRYPTION_KEY,env.AWS_ACCESS_KEY_ID,env.AWS_SECRET_ACCESS_KEY,env.DOCUMENT_STORAGE_BUCKET,env.BACKUP_STORAGE_BUCKET])assert.doesNotMatch(serialized,new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
});

test('SaaS listener settings are validated before process composition',()=>{
 const config=resolveSaasRuntimeConfig(validEnv(),'/srv/wimblo');assert.deepEqual(config.http,{host:'0.0.0.0',port:3000});
 for(const port of ['0','65536','invalid'])assert.throws(()=>resolveSaasRuntimeConfig({...validEnv(),PORT:port},'/srv/wimblo'),/PORT must be an integer between 1 and 65535/);
});

test('SaaS production accepts only an attested Render edge profile without a wildcard proxy range',()=>{
 const env={...validEnv(),TRUSTED_PROXY_CIDRS:undefined,TRUSTED_PROXY_PROVIDER:'render',RENDER:'true',RENDER_EXTERNAL_HOSTNAME:'app.wimblo.example'};
 assert.deepEqual(resolveSaasRuntimeConfig(env,'/srv/wimblo').network,{trustedProxyProvider:'render',trustedProxyCidrs:[]});
 for(const changes of [
  {RENDER:undefined},
  {RENDER:'false'},
  {RENDER_EXTERNAL_HOSTNAME:undefined},
  {RENDER_EXTERNAL_HOSTNAME:'other.wimblo.example'},
  {TRUSTED_PROXY_PROVIDER:'unknown'}
 ])assert.throws(()=>resolveSaasRuntimeConfig({...env,...changes},'/srv/wimblo'),/trusted proxy|Render/i);
});

test('Render mode starts on a custom https domain while Render itself attests the platform',()=>{
 const env={...validEnv(),APP_ORIGIN:'https://crm.example.org',TRUSTED_PROXY_CIDRS:undefined,TRUSTED_PROXY_PROVIDER:'render',RENDER:'true',RENDER_EXTERNAL_HOSTNAME:'wimblo-saas-web.onrender.com'};
 assert.deepEqual(resolveSaasRuntimeConfig(env,'/srv/wimblo').network,{trustedProxyProvider:'render',trustedProxyCidrs:[]});
 assert.equal(resolveSaasRuntimeConfig({...env,APP_ORIGIN:'https://wimblo-saas-web.onrender.com'},'/srv/wimblo').appOrigin,'https://wimblo-saas-web.onrender.com');
 for(const changes of [
  {RENDER:undefined},
  {RENDER:'1'},
  {RENDER_EXTERNAL_HOSTNAME:undefined},
  {RENDER_EXTERNAL_HOSTNAME:'crm.example.org.evil.test'},
  {RENDER_EXTERNAL_HOSTNAME:'evil.onrender.com.evil.test'},
  {RENDER_EXTERNAL_HOSTNAME:'.onrender.com'},
  {APP_ORIGIN:'https://onrender.com'},
  // Another Render service's address, an address literal or a local name is not a custom domain.
  {APP_ORIGIN:'https://someone-else.onrender.com'},
  {APP_ORIGIN:'https://203.0.113.10'},
  {APP_ORIGIN:'https://[2001:db8::1]'},
  {APP_ORIGIN:'https://localhost'},
  {APP_ORIGIN:'https://intranet'},
  {APP_ORIGIN:'https://crm.localhost'},
  {APP_ORIGIN:'https://crm.internal'},
  {APP_ORIGIN:'https://crm.local'},
  {TRUSTED_PROXY_CIDRS:'10.0.0.0/8'}
 ])assert.throws(()=>resolveSaasRuntimeConfig({...env,...changes},'/srv/wimblo'),/trusted proxy|Render/i,JSON.stringify(changes));
 assert.throws(()=>resolveSaasRuntimeConfig({...env,APP_ORIGIN:'http://crm.example.org'},'/srv/wimblo'),/exact HTTPS origin/);
});

test('a document storage provider that cannot hold documents is refused at start-up, for web and worker',()=>{
 const neon={DOCUMENT_STORAGE_PROVIDER:'neon',BACKUP_STORAGE_PROVIDER:'neon',AWS_ENDPOINT_URL_S3:'https://br-production.storage.c-11.us-east-1.aws.neon.tech'};
 for(const PROCESS_ROLE of ['web','worker'])assert.throws(()=>resolveSaasRuntimeConfig({...validEnv(),...neon,PROCESS_ROLE},'/srv/wimblo'),{message:'SaaS production requires DOCUMENT_STORAGE_PROVIDER=s3, or none to turn documents off. Documents cannot be stored with any other provider.'});
});

test('SaaS production accepts Neon backup storage only with its credential-free branch endpoint',()=>{
 const env={
  ...validEnv(),
  BACKUP_STORAGE_PROVIDER:'neon',
  BACKUP_AWS_ENDPOINT_URL_S3:'https://br-production.storage.c-11.us-east-1.aws.neon.tech'
 };
 const config=resolveSaasRuntimeConfig(env,'/srv/wimblo');
 assert.equal(config.objectStorage.provider,'s3');
 assert.equal(config.objectStorage.endpoint,null);
 assert.equal(config.backupStorage.provider,'neon');
 assert.equal(config.backupStorage.endpoint,env.BACKUP_AWS_ENDPOINT_URL_S3);
 assert.equal(JSON.stringify(config.publicMetadata()).includes('storage.c-11'),false);
 for(const changes of [
  {BACKUP_AWS_ENDPOINT_URL_S3:undefined},
  {BACKUP_AWS_ENDPOINT_URL_S3:'http://unsafe.example.test'},
  {BACKUP_AWS_ENDPOINT_URL_S3:'https://key:secret@example.test'}
 ])assert.throws(()=>resolveSaasRuntimeConfig({...env,...changes},'/srv/wimblo'),/Neon storage requires a credential-free HTTPS branch endpoint/);
});

test('idle job polling interval defaults to one second, is configurable, and refuses values outside 250 to 60000 ms',()=>{
 assert.equal(resolveSaasRuntimeConfig(validEnv(),'/srv/wimblo').limits.jobIdlePollMs,1000);
 assert.equal(resolveSaasRuntimeConfig({...validEnv(),JOB_IDLE_POLL_MS:'30000'},'/srv/wimblo').limits.jobIdlePollMs,30000);
 for(const bad of ['249','60001','1.5','abc'])assert.throws(()=>resolveSaasRuntimeConfig({...validEnv(),JOB_IDLE_POLL_MS:bad},'/srv/wimblo'),/JOB_IDLE_POLL_MS/);
});

test('document encryption uses a separately configured key and never public metadata',()=>{
 const env=validEnv();assert.equal(resolveSaasRuntimeConfig(env,'/srv/wimblo').documentEncryptionKey,null);
 for(const key of ['bad',env.MFA_ENCRYPTION_KEY,env.BACKUP_ENCRYPTION_KEY])assert.throws(()=>resolveSaasRuntimeConfig({...env,DOCUMENT_ENCRYPTION_KEY:key},'/srv/wimblo'),/DOCUMENT_ENCRYPTION_KEY/);
 const key='c'.repeat(64),config=resolveSaasRuntimeConfig({...env,DOCUMENT_ENCRYPTION_KEY:key},'/srv/wimblo');
 assert.equal(config.documentEncryptionKey,key);assert.equal(JSON.stringify(config.publicMetadata()).includes(key),false);
});

test('document scanner is optional but configured endpoints must be local and bounded',()=>{
 const env=validEnv();assert.equal(resolveSaasRuntimeConfig(env,'/srv/wimblo').documentScanner,null);
 assert.deepEqual(resolveSaasRuntimeConfig({...env,CLAMAV_SOCKET_PATH:'/run/clamav/clamd.sock'},'/srv/wimblo').documentScanner,{socketPath:'/run/clamav/clamd.sock',timeoutMs:5000});
 assert.deepEqual(resolveSaasRuntimeConfig({...env,CLAMAV_HOST:'127.0.0.1',CLAMAV_PORT:'3310'},'/srv/wimblo').documentScanner,{host:'127.0.0.1',port:3310,timeoutMs:5000});
 for(const bad of [{CLAMAV_SOCKET_PATH:'relative.sock'},{CLAMAV_HOST:'scanner.example',CLAMAV_PORT:'3310'},{CLAMAV_HOST:'127.0.0.1'},{CLAMAV_HOST:'127.0.0.1',CLAMAV_PORT:'0'},{CLAMAV_SOCKET_PATH:'/run/clamd.sock',CLAMAV_HOST:'127.0.0.1'},{CLAMAV_SOCKET_PATH:'/run/clamd.sock',CLAMAV_TIMEOUT_MS:'30001'}])assert.throws(()=>resolveSaasRuntimeConfig({...env,...bad},'/srv/wimblo'),/scanner|CLAMAV/);
 const configured=resolveSaasRuntimeConfig({...env,CLAMAV_SOCKET_PATH:'/run/clamav/clamd.sock'},'/srv/wimblo');assert.equal(JSON.stringify(configured.publicMetadata()).includes('/run/clamav'),false);
});

test('SaaS invitation links are an explicit setting, off when unset, and need the exact HTTPS origin',()=>{
 assert.equal(resolveSaasRuntimeConfig(validEnv(),'/srv/wimblo').invitationDelivery,null);
 assert.equal(resolveSaasRuntimeConfig({...validEnv(),INVITATION_DELIVERY:''},'/srv/wimblo').invitationDelivery,null);
 assert.equal(resolveSaasRuntimeConfig({...validEnv(),INVITATION_DELIVERY:'link'},'/srv/wimblo').invitationDelivery,'link');
 for(const INVITATION_DELIVERY of ['mail','true','LINK'])assert.throws(()=>resolveSaasRuntimeConfig({...validEnv(),INVITATION_DELIVERY},'/srv/wimblo'),{message:'SaaS production INVITATION_DELIVERY must be unset, link or email.'});
 for(const APP_ORIGIN of ['http://app.wimblo.example','http://localhost:3000',undefined])assert.throws(()=>resolveSaasRuntimeConfig({...validEnv(),INVITATION_DELIVERY:'link',APP_ORIGIN},'/srv/wimblo'),{message:'SaaS production requires APP_ORIGIN to be an exact HTTPS origin.'});
});

const documentsOff=()=>{
 const env={...validEnv(),DOCUMENT_STORAGE_PROVIDER:'none',BACKUP_STORAGE_PROVIDER:'s3'};
 for(const name of ['DOCUMENT_STORAGE_BUCKET','DOCUMENT_STORAGE_NAMESPACE','DOCUMENT_STORAGE_PRIVATE_CONFIRMED'])delete env[name];
 return env;
};
const BOTH_CHOICES={message:'SaaS production requires DOCUMENT_STORAGE_PROVIDER=s3, or none to turn documents off. Documents cannot be stored with any other provider.'};

test('documents can be turned off by name, for web and worker, with no document bucket',()=>{
 for(const PROCESS_ROLE of ['web','worker']){
  const config=resolveSaasRuntimeConfig({...documentsOff(),PROCESS_ROLE},'/srv/wimblo');
  assert.deepEqual(config.objectStorage,{provider:'none'});
  assert.deepEqual(config.publicMetadata().objectStorage,{provider:'none'});
  assert.equal(config.backupStorage.provider,'s3');
 }
});

test('documents are never off by default, by typo or with a provider that cannot hold them',()=>{
 for(const value of [undefined,'','None','off','s3 ','neon'])assert.throws(()=>resolveSaasRuntimeConfig({...documentsOff(),DOCUMENT_STORAGE_PROVIDER:value},'/srv/wimblo'),BOTH_CHOICES,String(value));
});

test('backups do not inherit documents-off and keep every check',()=>{
 for(const value of [undefined,''])assert.throws(()=>resolveSaasRuntimeConfig({...documentsOff(),BACKUP_STORAGE_PROVIDER:value},'/srv/wimblo'),{message:'SaaS production requires BACKUP_STORAGE_PROVIDER when DOCUMENT_STORAGE_PROVIDER=none.'});
 assert.throws(()=>resolveSaasRuntimeConfig({...documentsOff(),BACKUP_STORAGE_PROVIDER:'none'},'/srv/wimblo'),/backup storage provider is invalid/);
 for(const change of [{BACKUP_STORAGE_BUCKET:undefined},{BACKUP_STORAGE_NAMESPACE:undefined},{BACKUP_STORAGE_PRIVATE_CONFIRMED:'yes'},{AWS_REGION:'eu-west-1'}])
  assert.throws(()=>resolveSaasRuntimeConfig({...documentsOff(),...change},'/srv/wimblo'),/verified private backup storage/);
 assert.throws(()=>resolveSaasRuntimeConfig({...documentsOff(),AWS_ACCESS_KEY_ID:undefined},'/srv/wimblo'),/server-only object storage credentials/);
 assert.throws(()=>resolveSaasRuntimeConfig({...documentsOff(),DOCUMENT_ENCRYPTION_KEY:'b'.repeat(64)},'/srv/wimblo'),/separate from MFA and backup/);
});

test('documents-off refuses a document bucket or scanner setting it would ignore',()=>{
 assert.throws(()=>resolveSaasRuntimeConfig({...documentsOff(),DOCUMENT_STORAGE_BUCKET:'wimblo-production-private'},'/srv/wimblo'),{message:'SaaS production DOCUMENT_STORAGE_PROVIDER=none cannot be combined with DOCUMENT_STORAGE_BUCKET.'});
 for(const name of ['CLAMAV_SOCKET_PATH','CLAMAV_HOST','CLAMAV_PORT','CLAMAV_TIMEOUT_MS'])
  assert.throws(()=>resolveSaasRuntimeConfig({...documentsOff(),[name]:'1'},'/srv/wimblo'),{message:'SaaS production DOCUMENT_STORAGE_PROVIDER=none cannot be combined with CLAMAV settings.'},name);
});

test('documents-off asks only for the credentials and region backups use, while s3 documents stay strict',()=>{
 const own={BACKUP_AWS_ACCESS_KEY_ID:'SYNTHETIC_BACKUP_ACCESS',BACKUP_AWS_SECRET_ACCESS_KEY:'SYNTHETIC_BACKUP_SECRET',BACKUP_AWS_REGION:'us-east-1'};
 const none={AWS_REGION:undefined,AWS_ACCESS_KEY_ID:undefined,AWS_SECRET_ACCESS_KEY:undefined};
 const neon={BACKUP_STORAGE_PROVIDER:'neon',BACKUP_AWS_ENDPOINT_URL_S3:'https://br-production.storage.c-11.us-east-1.aws.neon.tech'};
 for(const backups of [{},neon])assert.doesNotThrow(()=>resolveSaasRuntimeConfig({...documentsOff(),...none,...own,...backups},'/srv/wimblo'));
 assert.throws(()=>resolveSaasRuntimeConfig({...documentsOff(),...none,...own,BACKUP_AWS_SECRET_ACCESS_KEY:undefined},'/srv/wimblo'),/together, or neither/);
 assert.throws(()=>resolveSaasRuntimeConfig({...documentsOff(),...none,BACKUP_AWS_REGION:'us-east-1'},'/srv/wimblo'),/server-only object storage credentials/);
 assert.throws(()=>resolveSaasRuntimeConfig({...documentsOff(),...none,...own,BACKUP_AWS_REGION:undefined},'/srv/wimblo'),/verified private backup storage/);
 assert.throws(()=>resolveSaasRuntimeConfig({...validEnv(),...none,...own},'/srv/wimblo'),/verified private document storage/);
 assert.throws(()=>resolveSaasRuntimeConfig({...validEnv(),...none,...own,AWS_REGION:'us-east-1'},'/srv/wimblo'),/server-only object storage credentials/);
});

test('a half backup credential pair is refused with documents on or off',()=>{
 const message='SaaS production requires BACKUP_AWS_ACCESS_KEY_ID and BACKUP_AWS_SECRET_ACCESS_KEY together, or neither.';
 for(const base of [validEnv(),documentsOff()])for(const half of ['BACKUP_AWS_ACCESS_KEY_ID','BACKUP_AWS_SECRET_ACCESS_KEY'])
  assert.throws(()=>resolveSaasRuntimeConfig({...base,[half]:'SYNTHETIC_HALF'},'/srv/wimblo'),{message},half);
});

test('emailed invitations need a provider token and a sender address, and are the only mode that reads them',()=>{
 const mail={POSTMARK_SERVER_TOKEN:'synthetic-postmark-token',MAIL_FROM:'no-reply@wimblo.example'};
 const on=resolveSaasRuntimeConfig({...validEnv(),...mail,INVITATION_DELIVERY:'email'},'/srv/wimblo');
 assert.equal(on.invitationDelivery,'email');
 assert.deepEqual(on.mail,{apiToken:'synthetic-postmark-token',from:'no-reply@wimblo.example'});
 assert.equal(resolveSaasRuntimeConfig({...validEnv(),...mail},'/srv/wimblo').mail,null);
 assert.ok(!JSON.stringify(on.publicMetadata()).includes('synthetic-postmark-token'));
 for(const missing of [{POSTMARK_SERVER_TOKEN:''},{MAIL_FROM:''},{MAIL_FROM:'not-an-address'},{MAIL_FROM:'a@b.example\r\nBcc: x@y.example'},{MAIL_FROM:'a,b@c.example'},{MAIL_FROM:'a@b.example,'},{POSTMARK_SERVER_TOKEN:' '},{POSTMARK_SERVER_TOKEN:'POSTMARK_API_TEST'}])
  assert.throws(()=>resolveSaasRuntimeConfig({...validEnv(),...mail,...missing,INVITATION_DELIVERY:'email'},'/srv/wimblo'),{message:'SaaS production INVITATION_DELIVERY=email requires POSTMARK_SERVER_TOKEN and MAIL_FROM.'});
});

test('online giving is off without its keys and refuses anything but Stripe test keys',()=>{
 const keys={STRIPE_TEST_SECRET_KEY:'sk_test_abc123',STRIPE_TEST_WEBHOOK_SECRET:'whsec_abc123'},read=over=>resolveSaasRuntimeConfig({...validEnv(),...over},'/srv/wimblo');
 for(const off of [{},{STRIPE_TEST_SECRET_KEY:'',STRIPE_TEST_WEBHOOK_SECRET:''}])assert.equal(read(off).giving,null);
 const on=read(keys);
 assert.deepEqual(on.giving,{secretKey:keys.STRIPE_TEST_SECRET_KEY,webhookSecret:keys.STRIPE_TEST_WEBHOOK_SECRET,monthly:false});
 // Monthly gifts wait for the operator to say that the webhook endpoint has their events.
 for(const [GIVING_MONTHLY,monthly] of [['on',true],['off',false],['',false]])assert.equal(read({...keys,GIVING_MONTHLY}).giving.monthly,monthly);
 for(const GIVING_MONTHLY of ['true','1','ON',' on'])assert.throws(()=>read({...keys,GIVING_MONTHLY}),error=>error.configuration===true&&/GIVING_MONTHLY/.test(error.message));
 assert.doesNotMatch(JSON.stringify(on.publicMetadata()),/sk_test|whsec/);
 for(const bad of [{STRIPE_TEST_WEBHOOK_SECRET:undefined},{STRIPE_TEST_SECRET_KEY:undefined},{STRIPE_TEST_SECRET_KEY:'sk_live_abc123'},{STRIPE_TEST_SECRET_KEY:'rk_test_abc123'},{STRIPE_TEST_WEBHOOK_SECRET:'abc123'}])
  assert.throws(()=>read({...keys,...bad}),error=>error.configuration===true&&!/abc123/.test(error.message));
 // Only the web process talks to Stripe.
 assert.equal(read({...keys,PROCESS_ROLE:'worker'}).giving,null);
});

test('PayPal giving is off unless switched on, and the sandbox is the only value',()=>{
 const read=over=>resolveSaasRuntimeConfig({...validEnv(),...over},'/srv/wimblo');
 for(const PAYPAL_GIVING of [undefined,'','off'])assert.equal(read({PAYPAL_GIVING}).paypalGiving,null);
 assert.deepEqual(read({PAYPAL_GIVING:'sandbox'}).paypalGiving,{monthly:false});
 assert.deepEqual(read({PAYPAL_GIVING:'sandbox',GIVING_MONTHLY:'on'}).paypalGiving,{monthly:true});
 for(const over of [{PAYPAL_GIVING:'live'},{PAYPAL_GIVING:'on'},{PAYPAL_GIVING:'sandbox',GIVING_MONTHLY:'yes'}])
  assert.throws(()=>read(over),error=>error.configuration===true);
 assert.equal(read({PAYPAL_GIVING:'sandbox',PROCESS_ROLE:'worker'}).paypalGiving,null);
});

test('campaign email is off unless set in full, and never uses the transactional stream',()=>{
 const read=over=>resolveSaasRuntimeConfig({...validEnv(),...over},'/srv/wimblo');
 const on={CAMPAIGN_EMAIL_DELIVERY:'email',POSTMARK_SERVER_TOKEN:'synthetic-postmark-token',CAMPAIGN_EMAIL_FROM:'news@wimblo.example',CAMPAIGN_EMAIL_STREAM:'broadcast'};
 for(const off of [{},{...on,CAMPAIGN_EMAIL_DELIVERY:''},{...on,CAMPAIGN_EMAIL_DELIVERY:undefined}])assert.equal(read(off).campaignMail,null);
 assert.deepEqual(read(on).campaignMail,{apiToken:on.POSTMARK_SERVER_TOKEN,from:on.CAMPAIGN_EMAIL_FROM,stream:'broadcast'});
 assert.throws(()=>read({...on,CAMPAIGN_EMAIL_DELIVERY:'on'}),/CAMPAIGN_EMAIL_DELIVERY/);
 for(const bad of [{POSTMARK_SERVER_TOKEN:''},{POSTMARK_SERVER_TOKEN:'POSTMARK_API_TEST'},{CAMPAIGN_EMAIL_FROM:''},{CAMPAIGN_EMAIL_FROM:'a@b.example\r\nBcc: x@y.example'},
  {CAMPAIGN_EMAIL_STREAM:''},{CAMPAIGN_EMAIL_STREAM:'outbound'},{CAMPAIGN_EMAIL_STREAM:'a b'}])
  assert.throws(()=>read({...on,...bad}),/broadcast stream, not outbound/);
});

test('AI help stays off without a key, reads only web service settings, and never publishes the key',()=>{
 const read=extra=>resolveSaasRuntimeConfig({...validEnv(),...extra},'/srv/wimblo');
 assert.equal(read({}).ai,null);
 assert.equal(read({PROCESS_ROLE:'worker',ANTHROPIC_API_KEY:'sk-test-not-real'}).ai,null);
 const config=read({ANTHROPIC_API_KEY:'sk-test-not-real'});
 assert.deepEqual(config.ai,{apiKey:'sk-test-not-real',model:null,monthlyCeiling:1000});
 assert.equal(JSON.stringify(config.publicMetadata()).includes('sk-test'),false);
 assert.equal(read({ANTHROPIC_API_KEY:'sk-test-not-real',AI_MODEL:'claude-sonnet-5-6',AI_MONTHLY_CEILING:'50'}).ai.monthlyCeiling,50);
 for(const extra of [{ANTHROPIC_API_KEY:'has space'},{AI_MODEL:'other-model'},{AI_MONTHLY_CEILING:'0'}])
  assert.throws(()=>read({ANTHROPIC_API_KEY:'sk-test-not-real',...extra}),error=>error.configuration===true);
});

test('QuickBooks sandbox settings are all or none, with a key of their own, on the web process only',()=>{
 const set={QUICKBOOKS_SANDBOX_CLIENT_ID:'client-id',QUICKBOOKS_SANDBOX_CLIENT_SECRET:'client-secret',QUICKBOOKS_TOKEN_KEY:'c'.repeat(64)};
 assert.equal(resolveSaasRuntimeConfig(validEnv(),'/srv/wimblo').quickbooks,null);
 assert.deepEqual(resolveSaasRuntimeConfig({...validEnv(),...set},'/srv/wimblo').quickbooks,{clientId:'client-id',clientSecret:'client-secret',tokenKey:'c'.repeat(64)});
 assert.equal(resolveSaasRuntimeConfig({...validEnv(),...set,PROCESS_ROLE:'worker'},'/srv/wimblo').quickbooks,null);
 for(const changes of [{QUICKBOOKS_TOKEN_KEY:undefined},{QUICKBOOKS_SANDBOX_CLIENT_SECRET:undefined},{QUICKBOOKS_TOKEN_KEY:'short'}])
  assert.throws(()=>resolveSaasRuntimeConfig({...validEnv(),...set,...changes},'/srv/wimblo'),/QuickBooks requires/);
 assert.throws(()=>resolveSaasRuntimeConfig({...validEnv(),...set,QUICKBOOKS_TOKEN_KEY:'b'.repeat(64)},'/srv/wimblo'),/separate from the other encryption keys/);
});
