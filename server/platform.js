import express from 'express';
import { installMetrics } from './prometheusMetrics.js';
import helmet from 'helmet';
import { openDatabase, databaseExists } from './persistence/openDatabase.js';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { passwordHash, verifyPassword as verify, verifyPasswordAsync } from './legacyPassword.js';
import { mkdirSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { z } from 'zod';
import {createMfaService,assertMfaEncryptionKey,mfaAccountBinding} from './mfa.js';

const LEGACY_ID = '00000000-0000-4000-8000-000000000001';
const PLATFORM_COOKIE = 'wimblo_platform_session';
const SELECTOR_COOKIE = 'wimblo_selected_tenant';
const strongPassword = z.string().min(16).max(200).refine(p => /[a-z]/.test(p) && /[A-Z]/.test(p) && /[0-9]/.test(p) && /[^a-zA-Z0-9]/.test(p), 'Strong password required');
const initialAdminSchema = z.object({ name: z.string().trim().min(1).max(250), email: z.email().max(254).transform(v => v.toLowerCase()), password: strongPassword }).strict();
const tenantSchema = z.object({ slug: z.string().min(1).max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), name: z.string().trim().min(1).max(250), plan: z.enum(['trial', 'subscription', 'dedicated']).default('trial'), aiEnabled: z.boolean().default(false), dataMode: z.enum(['synthetic', 'restricted']).default('restricted'), admin: initialAdminSchema }).strict();
// Named plan entitlements. The control plane owns the plan model; the workspace
// enforces the named seats and connectors at execution time. A plan label is an
// administrative classification, never a paid subscription: no billing provider
// is connected and no invoice, charge or provider event is ever fabricated here.
export const PLAN_ENTITLEMENTS = Object.freeze({
  trial: Object.freeze({ label: 'Trial', fullUserSeats: 4, helperSeats: 2, invitations: true, ai: false, federation: false, connectors: Object.freeze([]), historyRetentionYears: 10 }),
  subscription: Object.freeze({ label: 'Subscription', fullUserSeats: 4, helperSeats: 2, invitations: true, ai: true, federation: false, connectors: Object.freeze(['mailchimp']), historyRetentionYears: 10 }),
  dedicated: Object.freeze({ label: 'Dedicated', fullUserSeats: 25, helperSeats: 10, invitations: true, ai: true, federation: true, connectors: Object.freeze(['mailchimp', 'federation']), historyRetentionYears: 10 })
});
export const PLANS = Object.freeze(Object.keys(PLAN_ENTITLEMENTS));
export const planEntitlements = plan => { const entitlement = PLAN_ENTITLEMENTS[plan]; return entitlement ? { plan, ...entitlement, connectors: [...entitlement.connectors] } : null; };
export const planBillingState = plan => ({ plan, planLabel: PLAN_ENTITLEMENTS[plan]?.label || 'Unclassified', billingConfigured: false, billingProvider: null, subscriptionActive: false, invoices: [], charges: [], providerEvents: [], note: 'A plan label is an administrative classification of included capability. No billing provider is connected to this workspace, and Wimblo holds no invoice, charge, subscription or payment event for it.' });
const hash = value => createHash('sha256').update(value).digest('hex');
const cookieValue = (req, name) => (req.get('Cookie') || '').split(';').map(v => v.trim()).find(v => v.startsWith(name + '='))?.slice(name.length + 1);
const fail = (status, message) => { const error = new Error(message); error.status = status; throw error; };

export function createPlatformApp({ rootDir, legacyDbPath, seedLegacy = true, tenantFactory, initialPlatformAdmin, mfaKey=process.env.MFA_ENCRYPTION_KEY, mfaClock=Date.now, metricsToken=process.env.METRICS_TOKEN } = {}) {
  if (!rootDir || !legacyDbPath || typeof tenantFactory !== 'function') throw new Error('Platform requires rootDir, legacyDbPath and tenantFactory.');
  const production = process.env.NODE_ENV === 'production';
  const clientEvaluation=process.env.CLIENT_EVALUATION_MODE==='true',publicDeployment=production||clientEvaluation;
  let publicOrigin;
  if (publicDeployment) { try { publicOrigin = new URL(process.env.APP_ORIGIN); } catch { throw new Error('Public platform deployment requires an HTTPS APP_ORIGIN.'); } if (publicOrigin.protocol !== 'https:' || publicOrigin.origin !== process.env.APP_ORIGIN || publicOrigin.username || publicOrigin.password) throw new Error('Public platform deployment requires an HTTPS APP_ORIGIN.'); }
  if(production&&(seedLegacy||process.env.ALLOW_DEMO==='true'||process.env.EVALUATOR_MODE==='true'))throw new Error('Production platform cannot enable demonstration seed, ALLOW_DEMO or evaluator mode.');if(production)assertMfaEncryptionKey(mfaKey);
  const root = resolve(rootDir); mkdirSync(join(root, 'tenants'), { recursive: true });
  const db = openDatabase(join(root, 'platform.sqlite'));
  if(production&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='administrators'").get()&&db.prepare('SELECT password_hash FROM administrators').all().some(a=>verify('FoundationDemo!2026',a.password_hash))){db.close();throw new Error('Demonstration platform credentials detected. Production requires reviewed real accounts.');}
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS tenants(id TEXT PRIMARY KEY,slug TEXT UNIQUE NOT NULL,name TEXT NOT NULL,plan TEXT NOT NULL,status TEXT NOT NULL,ai_enabled INTEGER NOT NULL,data_mode TEXT NOT NULL,version INTEGER NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS administrators(id TEXT PRIMARY KEY,name TEXT NOT NULL,email TEXT UNIQUE NOT NULL,password_hash TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS platform_sessions(token_hash TEXT PRIMARY KEY,admin_id TEXT NOT NULL REFERENCES administrators(id),csrf TEXT NOT NULL,expires INTEGER NOT NULL,last_seen INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS platform_audit(id INTEGER PRIMARY KEY AUTOINCREMENT,actor TEXT NOT NULL,action TEXT NOT NULL,tenant_id TEXT,at TEXT NOT NULL,details TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS platform_audit_no_update BEFORE UPDATE ON platform_audit BEGIN SELECT RAISE(ABORT,'Audit is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS platform_audit_no_delete BEFORE DELETE ON platform_audit BEGIN SELECT RAISE(ABORT,'Audit is append-only'); END;`);
  if (!db.prepare('PRAGMA table_info(tenants)').all().some(c => c.name === 'data_mode')) db.exec("ALTER TABLE tenants ADD COLUMN data_mode TEXT NOT NULL DEFAULT 'restricted'");
  for(const [name,definition] of [['mfa_verified','INTEGER NOT NULL DEFAULT 0'],['account_binding',"TEXT NOT NULL DEFAULT ''"]])if(!db.prepare('PRAGMA table_info(platform_sessions)').all().some(c=>c.name===name))db.exec(`ALTER TABLE platform_sessions ADD COLUMN ${name} ${definition}`);
  for(const [name,definition] of [['active','INTEGER NOT NULL DEFAULT 1'],['version','INTEGER NOT NULL DEFAULT 1']])if(!db.prepare('PRAGMA table_info(administrators)').all().some(c=>c.name===name))db.exec(`ALTER TABLE administrators ADD COLUMN ${name} ${definition}`);
  const tx = fn => { db.exec('BEGIN IMMEDIATE'); try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; } };
  const audit = (actor, action, tenantId, details = {}) => db.prepare('INSERT INTO platform_audit(actor,action,tenant_id,at,details) VALUES(?,?,?,?,?)').run(actor || 'system', action, tenantId || null, new Date().toISOString(), JSON.stringify(details));
  const lookup = id => db.prepare('SELECT * FROM tenants WHERE id=?').get(id);
  const publicTenant = r => ({ id: r.id, slug: r.slug, name: r.name, plan: r.plan, status: r.status, aiEnabled: Boolean(r.ai_enabled), dataMode: r.data_mode, version: r.version, createdAt: r.created_at, updatedAt: r.updated_at, entitlements: planEntitlements(r.plan), billing: planBillingState(r.plan) });
  const publicAdmin = r => ({ id: r.id, name: r.name, email: r.email, role: 'platform_admin' });
  const apps = new Map();
  const tenantPath = id => id === LEGACY_ID ? resolve(legacyDbPath) : join(root, 'tenants', id, 'workspace.sqlite');
  const getTenantApp = (tenant, initialAdmin) => {
    if (!apps.has(tenant.id)) {
      if (tenant.id !== LEGACY_ID && !initialAdmin && !databaseExists(tenantPath(tenant.id))) fail(503, 'Workspace storage is unavailable; administrator recovery is required.');
      const aiPolicy = {}; Object.defineProperties(aiPolicy, { enabled: { enumerable: true, get: () => Boolean(lookup(tenant.id)?.ai_enabled) }, aiEnabled: { enumerable: true, get: () => Boolean(lookup(tenant.id)?.ai_enabled) }, dataMode: { enumerable: true, get: () => lookup(tenant.id)?.data_mode || 'restricted' } });
      // The workspace needs its live plan and entitlements. These stay
      // non-enumerable so the existing tenant identity payload is unchanged.
      const plan = () => lookup(tenant.id)?.plan || tenant.plan;
      const tenantInfo = { slug: tenant.slug, name: tenant.name };
      Object.defineProperties(tenantInfo, { managed: { value: true }, plan: { get: plan }, entitlements: { get: () => planEntitlements(plan()) }, billing: { get: () => planBillingState(plan()) }, status: { get: () => lookup(tenant.id)?.status || 'active' } });
      apps.set(tenant.id, tenantFactory({ dbPath: tenantPath(tenant.id), seed: tenant.id === LEGACY_ID && seedLegacy, tenantId: tenant.id === LEGACY_ID ? null : tenant.id, tenantInfo, initialAdmin, aiPolicy, isTenantActive:()=>lookup(tenant.id)?.status==='active' }));
    }
    return apps.get(tenant.id);
  };
  try {
    if (!lookup(LEGACY_ID)) tx(() => { const at = new Date().toISOString(); db.prepare('INSERT INTO tenants(id,slug,name,plan,status,ai_enabled,data_mode,version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(LEGACY_ID, 'wimblo', 'Wimblo', 'dedicated', 'active', !production && seedLegacy ? 1 : 0, !production && seedLegacy ? 'synthetic' : 'restricted', 1, at, at); audit(null, 'register_legacy', LEGACY_ID); });
    if (!db.prepare('SELECT 1 FROM administrators LIMIT 1').get()) {
      const supplied = initialPlatformAdmin || (process.env.PLATFORM_ADMIN_EMAIL || process.env.PLATFORM_ADMIN_NAME || process.env.PLATFORM_ADMIN_PASSWORD ? { email: process.env.PLATFORM_ADMIN_EMAIL, name: process.env.PLATFORM_ADMIN_NAME, password: process.env.PLATFORM_ADMIN_PASSWORD } : null);
      if (supplied) { const admin = initialAdminSchema.parse(supplied);if(production&&admin.password==='FoundationDemo!2026')throw new Error('Production platform cannot use a known demonstration password.'); tx(() => { const id = randomUUID(); db.prepare('INSERT INTO administrators(id,name,email,password_hash) VALUES(?,?,?,?)').run(id, admin.name, admin.email, passwordHash(admin.password)); audit(id, 'bootstrap_platform_admin', null); }); }
    }
    if(production&&!db.prepare('SELECT 1 FROM administrators WHERE active=1 LIMIT 1').get())throw new Error('Production platform requires an active authoritative administrator and initial PLATFORM_ADMIN_EMAIL, PLATFORM_ADMIN_NAME and PLATFORM_ADMIN_PASSWORD when empty.');
    if(production&&db.prepare("SELECT 1 FROM tenants WHERE data_mode='synthetic'").get())throw new Error('Synthetic tenant configuration detected. Production requires reviewed restricted workspaces; no automatic conversion is performed.');
    getTenantApp(lookup(LEGACY_ID));
    if(production)for(const tenant of db.prepare('SELECT * FROM tenants').all())getTenantApp(tenant);
  } catch (error) { for (const child of apps.values()) child.locals.close?.(); db.close(); throw error; }
  const platformAccount=id=>{const r=db.prepare('SELECT * FROM administrators WHERE id=?').get(id);return r?{...r,role:'platform_admin'}:null;};
  const mfa=createMfaService({db,key:mfaKey,clock:mfaClock,verifyPassword:verify,getAccount:platformAccount,revokeAccountSessions:id=>db.prepare('DELETE FROM platform_sessions WHERE admin_id=?').run(id).changes,roles:['platform_admin'],issuer:'Wimblo platform',audit:(user,action,collection,id,details)=>audit(user.id,action,null,details)});
  const app = express();
  let closed = false; app.locals.close = () => { if (closed) return; closed = true; for (const child of apps.values()) child.locals.close?.(); db.close(); };
  if (process.env.TRUST_PROXY === 'true') app.set('trust proxy', 1);
  app.use(helmet());
  // Prometheus metrics: every request is measured; /metrics is bearer-token only and off unless a token is configured.
  installMetrics(app, { service: 'wimblo-platform', token: metricsToken });
  // Provider callbacks have no workspace-selector cookie. Only these exact
  // endpoints bypass JSON parsing; each child verifies raw signature and binding.
  const callbackAttempts=new Map();
  for(const provider of ['hosted-giving','marketing-responses']){
  app.post('/api/'+provider+'/webhook/:tenantId',(req,res,next)=>{
    res.set('Cache-Control','no-store');
    if(publicDeployment&&!req.secure)return res.status(403).json({error:'HTTPS required'});
    if(req.get('Origin'))return res.status(403).json({error:'Browser-origin callback denied'});
    const time=Date.now();for(const [key,value] of callbackAttempts)if(value.until<=time)callbackAttempts.delete(key);
    const key=provider+':'+(req.ip||'unknown');let rate=callbackAttempts.get(key);
    if(!rate){if(callbackAttempts.size>=1024)return res.status(429).json({error:'Callback capacity reached; retry later'});rate={count:0,until:time+60000};callbackAttempts.set(key,rate);}
    if(++rate.count>300)return res.status(429).json({error:'Callback rate exceeded; retry later'});
    if(!z.uuid().safeParse(req.params.tenantId).success)return res.status(400).json({error:'Invalid callback workspace'});
    try{
      const tenant=lookup(req.params.tenantId);
      if(!tenant||tenant.status!=='active'||!databaseExists(tenantPath(tenant.id)))return res.status(503).json({error:'Callback workspace unavailable; retry later'});
      const child=getTenantApp(tenant),original=req.url;
      req.url='/api/'+provider+'/webhook';
      child(req,res,error=>{req.url=original;next(error);});
    }catch(error){next(error);}
  });
  app.all('/api/'+provider+'/webhook',(req,res)=>res.status(404).json({error:'Use the workspace-bound callback endpoint'}));
  }
  app.get('/healthz',(req,res)=>{res.set('Cache-Control','no-store');res.status(200).json({status:'ok'});});
  app.use(express.json({ limit: '2mb' }));
  const allowed = new Set(publicDeployment ? [publicOrigin.origin] : ['http://localhost:5174', 'http://127.0.0.1:5174', 'http://localhost:5173', 'http://127.0.0.1:5173', 'http://localhost:4311', 'http://127.0.0.1:4311', 'http://localhost:4321', 'http://127.0.0.1:4321', ...(process.env.EVALUATOR_MODE === 'true' ? [`http://127.0.0.1:${process.env.PORT || 4321}`, `http://localhost:${process.env.PORT || 4321}`] : []), ...(process.env.APP_ORIGIN ? [process.env.APP_ORIGIN] : [])]);
  app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); if (publicDeployment && !req.secure) return res.status(403).json({ error: 'HTTPS required' }); const origin = req.get('Origin'); if (origin && !allowed.has(origin)) return res.status(403).json({ error: 'Origin denied' }); if (origin) { res.set('Access-Control-Allow-Origin', origin); res.set('Access-Control-Allow-Credentials', 'true'); res.set('Vary', 'Origin'); res.set('Access-Control-Allow-Headers', 'Content-Type,X-CSRF-Token'); res.set('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS'); } if (req.method === 'OPTIONS') return res.sendStatus(204); next(); });
  const cookies = { httpOnly: true, sameSite: 'strict', secure: publicDeployment, path: '/', maxAge: 8 * 3600 * 1000 };
  const router = express.Router();
  const configured = () => Boolean(db.prepare('SELECT 1 FROM administrators LIMIT 1').get());
  router.get('/config', (req, res) => res.json({ configured: configured() }));
  const attempts = new Map(); const dummyHash = passwordHash(randomBytes(32).toString('hex'));
  const rateLimit = (req, email) => { const time = Date.now(); for (const key of [`ip:${req.ip}`, `${req.ip}:${email}`]) { let value = attempts.get(key); if (!value || value.until < time) value = { count: 0, until: time + 900000 }; if (value.count >= (key.startsWith('ip:') ? 50 : 10)) fail(429, 'Too many login attempts'); value.count++; attempts.set(key, value); } if (attempts.size > 10000) for (const [key, value] of attempts) if (value.until < time) attempts.delete(key); };
  const issueSession=(candidate,res,{mfaVerified=false,expectedBinding=mfaAccountBinding({...candidate,role:'platform_admin'})}={})=>{const admin=platformAccount(candidate.id);if(!admin?.active||mfaAccountBinding(admin)!==expectedBinding)fail(401,'Platform account access changed. Sign in again');const token=randomBytes(32).toString('hex'),csrf=randomBytes(32).toString('hex'),time=Date.now();db.prepare('INSERT INTO platform_sessions(token_hash,admin_id,csrf,expires,last_seen,mfa_verified,account_binding) VALUES(?,?,?,?,?,?,?)').run(hash(token),admin.id,csrf,time+8*3600000,time,mfaVerified?1:0,mfaAccountBinding(admin));res.cookie(PLATFORM_COOKIE,token,cookies).json({user:publicAdmin(admin),csrfToken:csrf,platformCapabilities:{syntheticWorkspaceCreation:!production},...(production&&!mfaVerified?{mfaEnrollmentRequired:true,access:'MFA enrollment only'}:{})});};
  router.post('/auth/login',async(req,res)=>{const body=z.object({email:z.email().max(254),password:z.string().min(1).max(200)}).strict().parse(req.body);const email=body.email.toLowerCase();rateLimit(req,email);const raw=db.prepare('SELECT * FROM administrators WHERE email=?').get(email),admin=raw&&platformAccount(raw.id),valid=await verifyPasswordAsync(body.password,admin?.password_hash||dummyHash);if(!admin?.active||!valid)fail(401,'Invalid email or password');attempts.delete(`${req.ip}:${email}`);if(mfa.status(admin).enabled)return res.json({mfaRequired:true,...mfa.challenge(admin)});issueSession(admin,res);});
  router.post('/auth/mfa/verify',(req,res)=>{const body=z.object({challengeToken:z.string().regex(/^[a-f0-9]{64}$/),code:z.string().min(6).max(17)}).strict().parse(req.body);const result=mfa.verifyChallenge(body.challengeToken,body.code);issueSession(result.user,res,{mfaVerified:true,expectedBinding:result.accountBinding});});
  router.use((req, res, next) => { if (!configured()) return res.status(503).json({ error: 'Platform administrator is not configured. Set PLATFORM_ADMIN_EMAIL, PLATFORM_ADMIN_NAME and PLATFORM_ADMIN_PASSWORD on the server.' }); const token = cookieValue(req, PLATFORM_COOKIE); const session = token && db.prepare('SELECT * FROM platform_sessions WHERE token_hash=?').get(hash(token)); const time = Date.now(); if (!session || session.expires < time || session.last_seen < time - 1800000) { if (session) db.prepare('DELETE FROM platform_sessions WHERE token_hash=?').run(session.token_hash); return res.status(401).json({ error: 'Platform authentication required' }); } const admin = platformAccount(session.admin_id); if (!admin?.active) return res.status(401).json({ error: 'Platform authentication required' }); if(session.account_binding!==mfaAccountBinding(admin)){db.prepare('DELETE FROM platform_sessions WHERE token_hash=?').run(session.token_hash);return res.status(401).json({error:'Platform account access changed. Sign in again'});}const factor=mfa.status(admin);if(session.mfa_verified===1&&!factor.enabled){db.prepare('DELETE FROM platform_sessions WHERE token_hash=?').run(session.token_hash);return res.status(401).json({error:'Platform MFA enrollment changed. Sign in again'});}if(factor.enabled&&(!factor.available||session.mfa_verified!==1))return res.status(factor.available?401:503).json({error:'MFA-authenticated platform session required'});db.prepare('UPDATE platform_sessions SET last_seen=? WHERE token_hash=?').run(time, session.token_hash); req.platformAdmin = admin; req.platformSession = session; next(); });
  router.get('/auth/me', (req, res) => res.json({ user: publicAdmin(req.platformAdmin), csrfToken: req.platformSession.csrf,platformCapabilities:{syntheticWorkspaceCreation:!production},...(production&&req.platformSession.mfa_verified!==1?{mfaEnrollmentRequired:true,access:'MFA enrollment only'}:{}) }));
  router.use((req, res, next) => { if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || req.get('X-CSRF-Token') === req.platformSession.csrf) return next(); res.status(403).json({ error: 'Invalid CSRF token' }); });
  router.post('/auth/logout', (req, res) => { db.prepare('DELETE FROM platform_sessions WHERE token_hash=?').run(req.platformSession.token_hash); res.clearCookie(PLATFORM_COOKIE, cookies).json({ ok: true }); });
  router.get('/auth/mfa/status',(req,res)=>res.json({...mfa.status(req.platformAdmin),required:production}));
  router.post('/auth/mfa/enroll',(req,res)=>{const body=z.object({password:z.string().min(1).max(200)}).strict().parse(req.body);res.json(mfa.beginEnrollment(req.platformAdmin,body.password));});
  router.post('/auth/mfa/confirm',(req,res)=>{const body=z.object({code:z.string().regex(/^\d{6}$/)}).strict().parse(req.body);const result=mfa.confirmEnrollment(req.platformAdmin,body.code);res.clearCookie(PLATFORM_COOKIE,cookies).json(result);});
  router.post('/auth/mfa/disable',(req,res)=>{if(production)fail(403,'Production platform administrators cannot disable required MFA. Use an unused recovery code or the approved account-recovery procedure');const body=z.object({password:z.string().min(1).max(200),code:z.string().min(6).max(17)}).strict().parse(req.body);const result=mfa.disable(req.platformAdmin,body.password,body.code);res.clearCookie(PLATFORM_COOKIE,cookies).json(result);});
  router.use((req,res,next)=>{if(production&&req.platformSession.mfa_verified!==1)return res.status(403).json({error:'Platform administrator MFA enrollment and fresh MFA sign-in are required before control-plane access',mfaEnrollmentRequired:true});next();});
  const auditRows = () => db.prepare('SELECT * FROM platform_audit ORDER BY id DESC LIMIT 250').all().map(r => ({ id: r.id, actor: r.actor, action: r.action, tenantId: r.tenant_id, at: r.at, details: JSON.parse(r.details) }));
  router.get('/tenants', (req, res) => res.json({ tenants: db.prepare('SELECT * FROM tenants ORDER BY created_at,id').all().map(publicTenant), audit: auditRows() }));
  router.get('/audit', (req, res) => res.json({ audit: auditRows() }));
  const assertManagingActor=req=>{const session=db.prepare('SELECT * FROM platform_sessions WHERE token_hash=?').get(req.platformSession.token_hash),account=platformAccount(req.platformAdmin.id),time=Date.now();if(!session||session.admin_id!==req.platformAdmin.id||session.expires<time||session.last_seen<time-1800000||!account?.active||session.account_binding!==mfaAccountBinding(account))fail(401,'Platform access changed. Sign in again');const factor=mfa.status(account);if((factor.enabled&&(!factor.available||session.mfa_verified!==1))||(!factor.enabled&&session.mfa_verified===1)||(production&&session.mfa_verified!==1))fail(401,'MFA-authenticated platform access required');};
  const managedAdmin=r=>({id:r.id,name:r.name,email:r.email,role:'platform_admin',active:Boolean(r.active),version:r.version,mfaEnabled:Boolean(db.prepare('SELECT enabled FROM mfa_settings WHERE user_id=?').get(r.id)?.enabled)});
  const administrativeReason=z.string().trim().min(5).max(1000);
  router.get('/administrators',(req,res)=>res.json({administrators:db.prepare('SELECT id,name,email,active,version FROM administrators ORDER BY name,id').all().map(managedAdmin)}));
  router.post('/administrators',(req,res)=>{const body=initialAdminSchema.extend({reason:administrativeReason}).parse(req.body);if(production&&body.password==='FoundationDemo!2026')fail(403,'Production administrators cannot use a demonstration password');const administrator=tx(()=>{assertManagingActor(req);if(db.prepare('SELECT 1 FROM administrators WHERE email=?').get(body.email))fail(409,'A platform administrator with this email already exists');const id=randomUUID();db.prepare('INSERT INTO administrators(id,name,email,password_hash,active,version) VALUES(?,?,?,?,1,1)').run(id,body.name,body.email,passwordHash(body.password));const account=managedAdmin(db.prepare('SELECT * FROM administrators WHERE id=?').get(id));audit(req.platformAdmin.id,'create_platform_administrator',null,{administratorId:id,name:body.name,email:body.email,reason:body.reason,active:true,version:1});return account;});res.status(201).json({administrator,credentialDelivery:'Manual secure handoff; no message sent',...(production?{mfaEnrollmentRequired:true}:{})});});
  router.patch('/administrators/:id',(req,res)=>{const body=z.object({version:z.number().int().min(1),active:z.boolean(),reason:administrativeReason}).strict().parse(req.body);const result=tx(()=>{assertManagingActor(req);const previous=db.prepare('SELECT * FROM administrators WHERE id=?').get(req.params.id);if(!previous)fail(404,'Platform administrator not found');if(previous.version!==body.version)fail(409,'Administrator access changed; reload before saving');if(Boolean(previous.active)===body.active)fail(409,'Choose a change to administrator access');if(!body.active&&db.prepare('SELECT count(*) n FROM administrators WHERE active=1').get().n<=1)fail(409,'The last active platform administrator cannot be suspended');const updated=db.prepare('UPDATE administrators SET active=?,version=version+1 WHERE id=? AND version=?').run(body.active?1:0,previous.id,previous.version);if(updated.changes!==1)fail(409,'Administrator access changed; reload before saving');const sessionsRevoked=db.prepare('DELETE FROM platform_sessions WHERE admin_id=?').run(previous.id).changes;const challengesRevoked=db.prepare('DELETE FROM mfa_challenges WHERE user_id=?').run(previous.id).changes;const next=managedAdmin(db.prepare('SELECT * FROM administrators WHERE id=?').get(previous.id));audit(req.platformAdmin.id,body.active?'restore_platform_administrator':'suspend_platform_administrator',null,{administratorId:previous.id,reason:body.reason,previous:{active:Boolean(previous.active),version:previous.version},next:{active:next.active,version:next.version},sessionsRevoked,challengesRevoked});return {administrator:next,sessionsRevoked,challengesRevoked};});if(result.administrator.id===req.platformAdmin.id&&!result.administrator.active)res.clearCookie(PLATFORM_COOKIE,cookies);res.json(result);});

  router.post('/tenants', (req, res) => {
    const body = tenantSchema.parse(req.body); if (production && body.dataMode === 'synthetic') fail(403, 'Synthetic tenants are not permitted in the production control plane.');
    const entitlement = planEntitlements(body.plan); if (body.aiEnabled && !entitlement.ai) fail(409, `The ${entitlement.label} plan does not include AI assistance. Choose a plan that includes it, or create the workspace with AI disabled.`);
    const id = randomUUID(); let createdApp;
    try {
      const tenant = tx(() => { if (db.prepare('SELECT 1 FROM tenants WHERE slug=?').get(body.slug)) fail(409, 'Tenant slug already exists'); const at = new Date().toISOString(); db.prepare('INSERT INTO tenants(id,slug,name,plan,status,ai_enabled,data_mode,version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id, body.slug, body.name, body.plan, 'active', body.aiEnabled ? 1 : 0, body.dataMode, 1, at, at); const r = lookup(id); createdApp = getTenantApp(r, body.admin); audit(req.platformAdmin.id, 'create_tenant', id, { slug: body.slug, plan: body.plan, aiEnabled: body.aiEnabled, dataMode: body.dataMode }); return publicTenant(r); });
      res.status(201).json({ tenant });
    } catch (error) { if (createdApp) createdApp.locals.close?.(); apps.delete(id); rmSync(join(root, 'tenants', id), { recursive: true, force: true }); throw error; }
  });
  router.patch('/tenants/:id', (req, res) => { const body = z.object({ version: z.number().int().min(1), status: z.enum(['active', 'suspended']).optional(), aiEnabled: z.boolean().optional(), plan: z.enum(['trial', 'subscription', 'dedicated']).optional() }).strict().refine(v => v.status !== undefined || v.aiEnabled !== undefined || v.plan !== undefined, 'A lifecycle, plan or AI change is required').parse(req.body); const tenant = tx(() => { const old = lookup(req.params.id); if (!old) fail(404, 'Tenant not found'); if (old.version !== body.version) fail(409, 'Tenant changed; reload before saving'); const next = { status: body.status ?? old.status, aiEnabled: body.aiEnabled ?? Boolean(old.ai_enabled), plan: body.plan ?? old.plan }; const entitlement = planEntitlements(next.plan); if (next.aiEnabled && !entitlement.ai) fail(409, `The ${entitlement.label} plan does not include AI assistance. Disable AI or choose a plan that includes it.`); if (old.status === 'suspended' && next.status === 'active') {if (!databaseExists(tenantPath(old.id))) fail(503,'Workspace storage is unavailable. Restore it before resuming access.');const workspace=getTenantApp(old);workspace.locals.suppressTaskReminders?.();workspace.locals.suppressCommunicationWorkflows?.();workspace.locals.suppressTenantAdministration?.();workspace.locals.revokeAllSessions?.();} db.prepare('UPDATE tenants SET status=?,ai_enabled=?,plan=?,version=version+1,updated_at=? WHERE id=?').run(next.status, next.aiEnabled ? 1 : 0, next.plan, new Date().toISOString(), old.id); audit(req.platformAdmin.id, 'update_tenant', old.id, { previous: { status: old.status, aiEnabled: Boolean(old.ai_enabled), plan: old.plan }, next, entitlements: planEntitlements(next.plan) }); return publicTenant(lookup(old.id)); }); if (tenant.status === 'suspended' && databaseExists(tenantPath(tenant.id))) {try {const workspace=getTenantApp(lookup(tenant.id));workspace.locals.suppressTaskReminders?.();workspace.locals.suppressCommunicationWorkflows?.();workspace.locals.suppressTenantAdministration?.();workspace.locals.revokeAllSessions?.();}catch {fail(503,'Workspace suspension is committed. Pending automation suppression could not finish; retry suspension before restoring access.');}} res.json({ tenant }); });
  router.use((req, res) => res.status(404).json({ error: 'Platform endpoint not found' }));
  // Unauthenticated invitation acceptance is workspace-bound. An anonymous request
  // carries no workspace selector cookie, so the workspace is named in the path and
  // never falls back to the legacy workspace. The token still proves the request.
  app.post('/api/public/invitations/:tenantSlug/accept', (req, res, next) => {
    const slug = req.params.tenantSlug;
    if (typeof slug !== 'string' || slug.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return res.status(404).json({ error: 'Invitation workspace not found' });
    const tenant = db.prepare('SELECT * FROM tenants WHERE slug=?').get(slug);
    if (!tenant) return res.status(404).json({ error: 'Invitation workspace not found' });
    if (tenant.status !== 'active') return res.status(403).json({ error: 'Workspace is suspended' });
    if (!databaseExists(tenantPath(tenant.id))) return res.status(503).json({ error: 'Workspace storage is unavailable; retry later' });
    try { const child = getTenantApp(tenant), original = req.url; req.url = '/api/public/invitations/accept'; child(req, res, error => { req.url = original; next(error); }); } catch (error) { next(error); }
  });
  app.all('/api/public/invitations/accept', (req, res) => res.status(404).json({ error: 'Use the workspace-bound invitation acceptance endpoint' }));
  app.use('/api/platform', router);
  app.use('/api', (req, res, next) => {
    let tenant; const login = req.method === 'POST' && req.path === '/auth/login';
    if (login && req.body && Object.prototype.hasOwnProperty.call(req.body, 'tenantSlug')) { const { tenantSlug, ...credentials } = req.body; req.body = credentials; if (typeof tenantSlug !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(tenantSlug) || tenantSlug.length > 64) return res.status(401).json({ error: 'Authentication required' }); tenant = db.prepare('SELECT * FROM tenants WHERE slug=?').get(tenantSlug); }
    else { const selected = cookieValue(req, SELECTOR_COOKIE); tenant = lookup(selected === undefined ? LEGACY_ID : selected); }
    if (!tenant) return res.status(401).json({ error: 'Authentication required' });
    if (tenant.status !== 'active') return res.status(403).json({ error: 'Workspace is suspended' });
    if (login) { const json = res.json; res.json = function (payload) { if (res.statusCode >= 200 && res.statusCode < 300) res.cookie(SELECTOR_COOKIE, tenant.id, cookies); return json.call(this, payload); }; }
    const child = getTenantApp(tenant);
    // This middleware is mounted at /api; restore the prefix for the tenant application's own routes.
    const mountedUrl = req.url; req.url = '/api' + mountedUrl; child(req, res, error => { req.url = mountedUrl; next(error); });
  });
  app.use((error, req, res, next) => { if (error instanceof z.ZodError) return res.status(400).json({ error: 'Invalid input', fields: error.issues.map(i => ({ path: i.path, message: i.message })) }); if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' }); if (error.status) return res.status(error.status).json({ error: error.status === 413 ? 'Request too large' : error.message }); res.status(500).json({ error: 'Internal server error' }); });
  return app;
}
