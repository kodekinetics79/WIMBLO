import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parsePostgresConnectionUrl} from '../persistence/databaseUrl.js';
import {cause} from './errorCause.js';
import {
 applyMigrations,
 applicationRoleGrants,
 assertSecurityDefinerOwnersBypassRls,
 controlPlaneRoleGrants,
 createPostgresPool
} from '../persistence/index.js';

const roleName=value=>decodeURIComponent(value).toLowerCase();
const roleIdentifier=value=>{
 const name=roleName(value);
 if(!/^[a-z_][a-z0-9_]{0,62}$/.test(name))misconfigured('Production migration role names must be simple lower-case identifiers.');
 return name;
};
const RUNTIME_SCHEMAS=Object.freeze(['public','wimblo_platform']);

export function runtimeRoleHardeningStatements({migration,tenant,control}){
 const owner=roleIdentifier(migration),runtimeRoles=[roleIdentifier(tenant),roleIdentifier(control)],statements=['REVOKE CREATE ON SCHEMA public FROM PUBLIC'];
 for(const schema of RUNTIME_SCHEMAS){
  statements.push(`REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA ${schema} FROM PUBLIC`);
  statements.push(`ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} IN SCHEMA ${schema} REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`);
  for(const role of runtimeRoles)statements.push(
   `REVOKE ALL PRIVILEGES ON SCHEMA ${schema} FROM ${role}`,
   `REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA ${schema} FROM ${role}`,
   `REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA ${schema} FROM ${role}`,
   `REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA ${schema} FROM ${role}`,
   `ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} IN SCHEMA ${schema} REVOKE ALL PRIVILEGES ON TABLES FROM ${role}`,
   `ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} IN SCHEMA ${schema} REVOKE ALL PRIVILEGES ON SEQUENCES FROM ${role}`,
   `ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} IN SCHEMA ${schema} REVOKE ALL PRIVILEGES ON FUNCTIONS FROM ${role}`
  );
 }
 return statements;
}

export async function assertRuntimeRoleHardening(session,{tenant,control}){
 const roles=[roleIdentifier(tenant),roleIdentifier(control)];
 const {rows:attributes}=await session.query(`SELECT requested.role_name,r.rolsuper,r.rolbypassrls,r.rolcreatedb,r.rolcreaterole,r.rolreplication
   FROM unnest($1::text[]) requested(role_name) LEFT JOIN pg_roles r ON r.rolname=requested.role_name`,[roles]);
 const unsafeAttributes=attributes.filter(row=>row.rolsuper!==false||row.rolbypassrls!==false||row.rolcreatedb!==false||row.rolcreaterole!==false||row.rolreplication!==false).map(row=>row.role_name);
 const {rows:schemas}=await session.query(`SELECT role_name,
    has_schema_privilege(role_name,'public','CREATE') OR has_schema_privilege(role_name,'wimblo_platform','CREATE') AS can_create
   FROM unnest($1::text[]) requested(role_name)`,[roles]);
 const unsafeSchemas=schemas.filter(row=>row.can_create).map(row=>row.role_name);
 const {rows:tables}=await session.query(`SELECT role_name,n.nspname||'.'||c.relname AS object_name
   FROM unnest($1::text[]) requested(role_name)
   CROSS JOIN pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname=ANY($2) AND c.relkind IN ('r','p','v','m') AND
    (has_table_privilege(role_name,c.oid,'TRUNCATE') OR has_table_privilege(role_name,c.oid,'REFERENCES') OR has_table_privilege(role_name,c.oid,'TRIGGER') OR has_table_privilege(role_name,c.oid,'MAINTAIN'))`,[roles,RUNTIME_SCHEMAS]);
 const {rows:sequences}=await session.query(`SELECT role_name,n.nspname||'.'||c.relname AS object_name
   FROM unnest($1::text[]) requested(role_name)
   CROSS JOIN pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname=ANY($2) AND c.relkind='S' AND has_sequence_privilege(role_name,c.oid,'UPDATE')`,[roles,RUNTIME_SCHEMAS]);
 // Keep this independent allowlist explicit: it must reject extra grants, not
 // merely reflect them. Signatures use oidvectortypes' canonical type names.
 const allowedFunctions={
  [roles[0]]:[
   'public.wimblo_current_tenant()',
   'wimblo_platform.active_membership(uuid,uuid)',
   'wimblo_platform.can_reverse_import(uuid,uuid)',
   'wimblo_platform.workspace_operator_actions()',
   'wimblo_platform.append_sensitive_audit(uuid,text,text,text,jsonb)',
   'wimblo_platform.membership_role(uuid,uuid)',
   'wimblo_platform.object_lifecycle_update(uuid,text,integer,text,text,boolean,date,timestamp with time zone)'
  ],
  [roles[1]]:['wimblo_platform.function_controls(uuid)','wimblo_platform.platform_set_function_control(uuid,uuid,text,text,text)','wimblo_platform.platform_workspace_members(uuid,uuid,text)','wimblo_platform.platform_member_action(uuid,text,uuid,uuid,text,text)','wimblo_platform.tenant_state(uuid)','wimblo_platform.runnable_tenant_ids()','wimblo_platform.due_tenant_ids(text[],boolean,boolean)','wimblo_platform.dead_letter_count()','wimblo_platform.lock_first_owner_workspace(uuid)','wimblo_platform.platform_workspaces(uuid)','wimblo_platform.platform_set_workspace_status(uuid,uuid,integer,text,text)']
 };
 const {rows:functions}=await session.query(`SELECT requested.role_name,n.nspname||'.'||p.proname||'('||replace(oidvectortypes(p.proargtypes),', ', ',')||')' AS signature
   FROM unnest($1::text[]) requested(role_name)
   CROSS JOIN pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE (n.nspname='wimblo_platform' OR p.oid=to_regprocedure('public.wimblo_current_tenant()'))
    AND has_function_privilege(requested.role_name,p.oid,'EXECUTE')`,[roles]);
 const unsafeFunctions=functions.filter(row=>!allowedFunctions[row.role_name]?.includes(row.signature));
 const executable=new Map(roles.map(role=>[role,new Set(functions.filter(row=>row.role_name===role).map(row=>row.signature))]));
 const missingFunctions=roles.flatMap(role=>allowedFunctions[role].filter(signature=>!executable.get(role).has(signature)).map(signature=>({role,signature})));
 const problems=[...unsafeAttributes.map(role=>`${role} role attributes`),...unsafeSchemas.map(role=>`${role} schema CREATE`),...tables.map(row=>`${row.role_name} ${row.object_name} dangerous table privilege`),...sequences.map(row=>`${row.role_name} ${row.object_name} sequence UPDATE`),...unsafeFunctions.map(row=>`${row.role_name} ${row.signature} unexpected EXECUTE`),...missingFunctions.map(row=>`${row.role} ${row.signature} required EXECUTE missing`)];
 if(problems.length)throw new Error(`Production runtime role hardening failed: ${problems.join(', ')}.`);
 return {roles:roles.length,leastPrivilege:true};
}

// Hardening resets grants in RUNTIME_SCHEMAS. It does not undo role memberships, attributes, ownership or grants in
// other schemas, and the new build refuses to start over any of them. Refuse here, before the schema moves and the
// old build can no longer start either.
export async function assertMigratable(session,{tenant,control}){
 const {rows}=await session.query(
  `/*migrate:preflight*/
   WITH runtime AS (SELECT oid,rolname,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole,rolreplication FROM pg_roles WHERE rolname=ANY($1)),
   schemas AS (SELECT oid,nspname FROM pg_namespace WHERE nspname NOT IN ('pg_catalog','information_schema') AND nspname !~ '^pg_(toast|temp)')
   SELECT format('%s is a member of role %s',r.rolname,g.rolname) AS problem
     FROM runtime r JOIN pg_auth_members m ON m.member=r.oid JOIN pg_roles g ON g.oid=m.roleid
   UNION ALL
   SELECT format('%s has SUPERUSER, BYPASSRLS, CREATEDB, CREATEROLE or REPLICATION',rolname) FROM runtime
    WHERE rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication
   UNION ALL
   SELECT format('%s owns relation %s.%s',r.rolname,n.nspname,c.relname) FROM runtime r JOIN pg_class c ON c.relowner=r.oid JOIN schemas n ON n.oid=c.relnamespace
   UNION ALL
   SELECT format('%s owns function %s.%s',r.rolname,n.nspname,p.proname) FROM runtime r JOIN pg_proc p ON p.proowner=r.oid JOIN schemas n ON n.oid=p.pronamespace
   UNION ALL
   SELECT format('%s owns schema %s',r.rolname,n.nspname) FROM runtime r JOIN pg_namespace n ON n.nspowner=r.oid
   UNION ALL
   SELECT format('%s can reach relation %s.%s',r.rolname,n.nspname,c.relname)
     FROM runtime r CROSS JOIN schemas n JOIN pg_class c ON c.relnamespace=n.oid
    WHERE n.nspname<>ALL($2) AND has_schema_privilege(r.oid,n.oid,'USAGE') AND c.relkind IN ('r','p','v','m','f')
      AND NOT EXISTS(SELECT 1 FROM pg_depend d WHERE d.classid='pg_class'::regclass AND d.objid=c.oid AND d.deptype='e')
      AND (has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE') OR has_table_privilege(r.oid,c.oid,'DELETE,TRUNCATE'))
   UNION ALL
   SELECT format('%s can run definer function %s.%s',r.rolname,n.nspname,p.proname)
     FROM runtime r CROSS JOIN schemas n JOIN pg_proc p ON p.pronamespace=n.oid
    WHERE n.nspname<>ALL($2) AND has_schema_privilege(r.oid,n.oid,'USAGE') AND p.prosecdef AND has_function_privilege(r.oid,p.oid,'EXECUTE')
      AND NOT EXISTS(SELECT 1 FROM pg_depend d WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e')`,
  [[roleIdentifier(tenant),roleIdentifier(control)],RUNTIME_SCHEMAS]);
 if(rows.length)throw new Error(`Production migration refused before changing the schema: ${rows.map(row=>row.problem).join(', ')}.`);
}

// This product's own fixed text, naming settings and never their values: safe to print anywhere.
const misconfigured=message=>{throw Object.assign(new Error(message),{configuration:true});};

function migrationConfig(env){
 if(env.NODE_ENV!=='production')misconfigured('Production migration requires NODE_ENV=production.');
 const urls={
  migration:parsePostgresConnectionUrl(env.MIGRATION_DATABASE_URL,{label:'MIGRATION_DATABASE_URL',production:true,requireCredentials:true,invalid:misconfigured}),
  tenant:parsePostgresConnectionUrl(env.DATABASE_URL,{label:'DATABASE_URL',production:true,requireCredentials:true,invalid:misconfigured}),
  control:parsePostgresConnectionUrl(env.CONTROL_DATABASE_URL,{label:'CONTROL_DATABASE_URL',production:true,requireCredentials:true,invalid:misconfigured})
 };
 const roles=Object.fromEntries(Object.entries(urls).map(([key,url])=>[key,roleIdentifier(url.username)]));
 if(new Set(Object.values(roles)).size!==3)misconfigured('Production migration requires three distinct database roles.');
 const target=url=>`${url.hostname.toLowerCase()}:${url.port||'5432'}${decodeURIComponent(url.pathname)}`;
 if(new Set(Object.values(urls).map(target)).size!==1)misconfigured('Production migration URLs must use the same database authority and name.');
 return {urls,roles};
}

export async function runProductionMigration({
 env=process.env,
 poolFactory=createPostgresPool,
 apply=applyMigrations,
 hardenRoles=runtimeRoleHardeningStatements,
 applicationGrants=applicationRoleGrants,
 controlGrants=controlPlaneRoleGrants,
 verifyOwners=assertSecurityDefinerOwnersBypassRls,
 verifyPrivileges=assertRuntimeRoleHardening
}={}){
 const {urls,roles}=migrationConfig(env);
 const pool=poolFactory({connectionString:urls.migration.toString(),applicationName:'wimblo-production-migration',max:1,min:0});
 try{
  return await pool.withAdminSession(async session=>{
   await assertMigratable(session,roles);
   const migration=await apply(session);
   // One transaction: the live app must never see the moment between the blanket revokes and the grants, and a
   // failed grant or check must leave its access as it was.
   await session.query('BEGIN');
   let ownership,privileges;
   try{
    for(const statement of hardenRoles(roles))await session.query(statement);
    for(const statement of [...applicationGrants(roles.tenant),...controlGrants(roles.control)])await session.query(statement);
    ownership=await verifyOwners(session);
    privileges=await verifyPrivileges(session,roles);
    await session.query('COMMIT');
   }catch(error){
    await session.query('ROLLBACK').catch(()=>{});
    throw error;
   }
   return {
    schemaVersion:migration.currentVersion,
    appliedVersions:migration.applied.map(entry=>entry.version),
    tenantRole:roles.tenant,
    controlRole:roles.control,
    securityDefinerFunctions:ownership.functions,
    runtimeRolesVerified:privileges.roles
   };
  });
 }finally{await pool.end();}
}

// A GitHub Actions log of a public repository is public, and error messages can name the host and roles or quote
// rows. There, print versions, identifiers and fixed text only. Run the command locally to see the full message.
const publicLog=env=>env.GITHUB_ACTIONS==='true';
export const successReport=(result,env=process.env)=>publicLog(env)?{schemaVersion:result.schemaVersion,appliedVersions:result.appliedVersions}:result;
export function failureLine(error,env=process.env){
 const prefix='Wimblo production migration failed: ';
 if(!publicLog(env)||error.configuration===true)return `${prefix}${error.message}\n`;
 const stage=/^(Migration \d+ \([\w-]+\)|Production migration refused before changing the schema|Production runtime role hardening failed)/.exec(error.message)?.[0];
 return `${prefix}${stage?`${stage} `:''}${JSON.stringify({errorClass:'Error',...cause(error)})}\n`;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 runProductionMigration().then(result=>process.stdout.write(`${JSON.stringify(successReport(result))}\n`)).catch(error=>{process.stderr.write(failureLine(error));process.exitCode=1;});
}
