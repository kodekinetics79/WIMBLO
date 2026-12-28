import {driftCheck,repin} from './fundraisingReceiptMigrations.js';

// Platform operator realm. Operators are identities with no workspace membership, granted only with the owner login.
// The web's control role reaches workspaces through two definer functions that return or change metadata only; it has
// no grant on tenants or on any business table.
const ACTIVE_OPERATOR=`EXISTS(SELECT 1 FROM wimblo_platform.platform_operators o
     JOIN wimblo_platform.global_identities i ON i.identity_id=o.identity_id AND i.status='active'
    WHERE o.identity_id=actor AND o.revoked_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM wimblo_platform.memberships m WHERE m.identity_id=actor AND m.status='active'))`;

export const platformMigrations=migration=>[migration(92,'platform-operators',[
 driftCheck('platform operators'),
 // A trigger function that trusts NEW.tenant_id must not be attachable by anyone but its owner.
 'REVOKE ALL ON FUNCTION wimblo_platform.mirror_sensitive_event() FROM PUBLIC',
 `CREATE TABLE wimblo_platform.platform_operators(
   identity_id uuid PRIMARY KEY REFERENCES wimblo_platform.global_identities(identity_id),
   granted_at timestamptz NOT NULL DEFAULT now(),
   revoked_at timestamptz
  )`,
 `CREATE TABLE wimblo_platform.operator_sessions(
   token_hash text PRIMARY KEY CHECK (token_hash ~ '^[a-f0-9]{64}$'),
   identity_id uuid NOT NULL REFERENCES wimblo_platform.platform_operators(identity_id),
   security_version integer NOT NULL,
   expires_at timestamptz NOT NULL,
   revoked_at timestamptz
  )`,
 'REVOKE ALL ON wimblo_platform.platform_operators, wimblo_platform.operator_sessions FROM PUBLIC',
 `CREATE FUNCTION wimblo_platform.platform_workspaces(actor uuid)
  RETURNS TABLE(tenant_id uuid,name text,status text,lifecycle_version integer,created_at timestamptz,members integer,modules text[])
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
   SELECT t.tenant_id,t.name,t.status,t.lifecycle_version,t.created_at,
     (SELECT count(*)::int FROM wimblo_platform.memberships m WHERE m.tenant_id=t.tenant_id AND m.status='active'),
     ARRAY(SELECT x.module_key::text FROM wimblo_platform.tenant_modules x WHERE x.tenant_id=t.tenant_id AND x.state='enabled' ORDER BY 1)
   FROM public.tenants t WHERE ${ACTIVE_OPERATOR} ORDER BY t.name,t.tenant_id
  $fn$`,
 `CREATE FUNCTION wimblo_platform.platform_set_workspace_status(actor uuid,target uuid,expected_version integer,next_status text,reason text)
  RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
  DECLARE previous text; current_version integer;
  BEGIN
   IF NOT ${ACTIVE_OPERATOR} THEN RETURN 'refused'; END IF;
   IF reason IS NULL OR length(btrim(reason)) NOT BETWEEN 3 AND 500 THEN RETURN 'invalid'; END IF;
   SELECT t.status,t.lifecycle_version INTO previous,current_version FROM public.tenants t WHERE t.tenant_id=target FOR UPDATE;
   IF NOT FOUND THEN RETURN 'missing'; END IF;
   -- Checked again: the operator may have been revoked while this call waited for the row lock.
   IF NOT ${ACTIVE_OPERATOR} THEN RETURN 'refused'; END IF;
   IF current_version IS DISTINCT FROM expected_version THEN RETURN 'conflict'; END IF;
   -- Closing, export and deletion need retention decisions and are deliberately not offered here.
   IF (previous,next_status) NOT IN (('active','suspended'),('suspended','active'),('active','legal_hold'),('suspended','legal_hold'),('legal_hold','suspended'))
     THEN RETURN 'transition'; END IF;
   UPDATE public.tenants SET status=next_status,lifecycle_version=current_version+1 WHERE tenant_id=target;
   INSERT INTO wimblo_platform.control_audit(tenant_id,actor_identity_id,action,target_type,target_id,details)
    VALUES(target,actor,'platform.workspace.status','tenant',target::text,jsonb_build_object('from',previous,'to',next_status,'reason',btrim(reason)));
   RETURN 'updated';
  END $fn$`,
 'REVOKE ALL ON FUNCTION wimblo_platform.platform_workspaces(uuid) FROM PUBLIC',
 'REVOKE ALL ON FUNCTION wimblo_platform.platform_set_workspace_status(uuid,uuid,integer,text,text) FROM PUBLIC',
 repin(92)
])];
