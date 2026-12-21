// Policy decisions only. Intelligence results never enter the schema. Keep all recorded migrations stable on subsequent upgrades.
export function intelligenceMigrations(migration){
 return [
 migration(73,'intelligence-priorities',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing intelligence-priorities' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE intelligence_requests(
    tenant_id uuid NOT NULL,
    request_id uuid NOT NULL,
    actor_identity_id uuid NOT NULL,
    request_sha256 text NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
    result jsonb NOT NULL CHECK (jsonb_typeof(result)='object' AND octet_length(result::text)<=2048
      AND result @> jsonb_build_object('requestId',request_id,'replayed',false)),
    at timestamptz NOT NULL DEFAULT date_trunc('milliseconds',transaction_timestamp()) CHECK (isfinite(at) AND at=date_trunc('milliseconds',at)),
    PRIMARY KEY (tenant_id,request_id),
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
   )`,
  `CREATE TABLE intelligence_policy_events(
    tenant_id uuid NOT NULL,
    version integer NOT NULL CHECK (version>=1),
    enabled boolean NOT NULL,
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT date_trunc('milliseconds',transaction_timestamp()) CHECK (isfinite(at) AND at=date_trunc('milliseconds',at)),
    PRIMARY KEY (tenant_id,version),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES intelligence_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED
   )`,
  `CREATE FUNCTION public.wimblo_crm_intelligence_policy_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    prior record;
   BEGIN
    IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Intelligence policy history is immutable' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Intelligence tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF TG_WHEN='AFTER' THEN
     IF TG_TABLE_NAME='intelligence_requests' THEN
      IF NOT EXISTS(SELECT 1 FROM public.intelligence_policy_events e WHERE e.tenant_id=NEW.tenant_id AND e.request_id=NEW.request_id) THEN
       RAISE EXCEPTION 'Intelligence receipt requires its decision' USING ERRCODE='23514',CONSTRAINT='intelligence_policy_conflict';
      END IF;
      RETURN NULL;
     END IF;
     IF NOT EXISTS(SELECT 1 FROM public.intelligence_requests r WHERE r.tenant_id=NEW.tenant_id AND r.request_id=NEW.request_id
       AND r.actor_identity_id=NEW.actor_identity_id AND r.at=NEW.at AND r.result=jsonb_build_object(
        'requestId',NEW.request_id,'version',NEW.version,'enabled',NEW.enabled,'replayed',false)) THEN
      RAISE EXCEPTION 'Intelligence policy requires its matching receipt' USING ERRCODE='23514',CONSTRAINT='intelligence_policy_conflict';
     END IF;
     IF NOT restoring THEN RETURN NULL; END IF;
    ELSIF restoring THEN
     -- Archive snapshots may arrive out of order. Validate them at commit.
     RETURN NEW;
    ELSE
     IF NEW.actor_identity_id IS DISTINCT FROM actor OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin')
       OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='intelligence' AND state='enabled' FOR SHARE) THEN
      RAISE EXCEPTION 'Intelligence policy requires administrator access' USING ERRCODE='42501';
     END IF;
     IF NEW.at IS DISTINCT FROM date_trunc('milliseconds',transaction_timestamp()) THEN
      RAISE EXCEPTION 'Use the current transaction time for policy decisions' USING ERRCODE='23514',CONSTRAINT='intelligence_policy_conflict';
     END IF;
     IF TG_TABLE_NAME='intelligence_requests' THEN RETURN NEW; END IF;
    END IF;
    SELECT e.version,e.enabled,e.at INTO prior FROM public.intelligence_policy_events e
     WHERE e.tenant_id=NEW.tenant_id AND (NOT restoring OR e.version<NEW.version) ORDER BY e.version DESC LIMIT 1;
    IF NEW.version<>coalesce(prior.version,0)+1 OR NEW.at<prior.at OR NEW.enabled=coalesce(prior.enabled,false) THEN
     RAISE EXCEPTION 'Invalid intelligence policy revision' USING ERRCODE='23514',CONSTRAINT='intelligence_policy_conflict';
    END IF;
    RETURN NEW;
   END $fn$`,
  ...['intelligence_requests','intelligence_policy_events'].flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
   // Unbound tenant sessions support archive recovery.
   `CREATE POLICY ${table}_access ON ${table} AS RESTRICTIVE FOR SELECT USING(
     nullif(current_setting('wimblo.actor_identity_id',true),'') IS NULL OR
     current_user=(SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid='public.${table}'::regclass) OR
     ((SELECT public.wimblo_crm_customization_role(nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid)) IN (${table==='intelligence_policy_events'?"'owner','admin','staff'":"'owner','admin'"})
      AND EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=public.wimblo_current_tenant()
       AND module_key='intelligence' AND state='enabled')))`,
   `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
   `CREATE TRIGGER intelligence_guard BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_intelligence_policy_guard()`,
   `CREATE TRIGGER intelligence_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_intelligence_policy_guard()`,
   `CREATE CONSTRAINT TRIGGER intelligence_receipt AFTER INSERT ON ${table} DEFERRABLE INITIALLY DEFERRED
     FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_intelligence_policy_guard()`
  ]),
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=73 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ])
 ];
}
