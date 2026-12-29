// Migration 105: a platform operator sets each function of a workspace to read-only or off; no row means on. Nobody is
// granted the table: the web's control role reads and writes it through two definer functions, and the workspace's own
// database role cannot reach it at all.
import {driftCheck,repin} from './fundraisingReceiptMigrations.js';

const ACTIVE_OPERATOR=`EXISTS(SELECT 1 FROM wimblo_platform.platform_operators o
     JOIN wimblo_platform.global_identities i ON i.identity_id=o.identity_id AND i.status='active'
    WHERE o.identity_id=actor AND o.revoked_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM wimblo_platform.memberships m WHERE m.identity_id=actor AND m.status='active'))`;

export const functionControlMigrations=migration=>[migration(105,'platform-function-controls',[
 driftCheck('function controls'),
 `CREATE TABLE wimblo_platform.tenant_function_controls(
   tenant_id uuid NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
   function_key text NOT NULL CHECK (function_key ~ '^[a-z]+\\.[a-z]+$'),
   mode text NOT NULL CHECK (mode IN ('read_only','off')),
   updated_by uuid NOT NULL REFERENCES wimblo_platform.global_identities(identity_id),
   updated_at timestamptz NOT NULL DEFAULT now(),
   PRIMARY KEY (tenant_id,function_key)
  )`,
 'REVOKE ALL ON wimblo_platform.tenant_function_controls FROM PUBLIC',
 `CREATE FUNCTION wimblo_platform.function_controls(target uuid) RETURNS TABLE(function_key text,mode text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
   SELECT c.function_key,c.mode FROM wimblo_platform.tenant_function_controls c WHERE c.tenant_id=target
  $fn$`,
 `CREATE FUNCTION wimblo_platform.platform_set_function_control(actor uuid,target uuid,key text,next_mode text,reason text)
  RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
  DECLARE previous text;
  BEGIN
   IF NOT ${ACTIVE_OPERATOR} THEN RETURN 'refused'; END IF;
   IF reason IS NULL OR length(btrim(reason)) NOT BETWEEN 3 AND 500 OR next_mode IS NULL OR next_mode NOT IN ('on','read_only','off')
     THEN RETURN 'invalid'; END IF;
   PERFORM 1 FROM public.tenants t WHERE t.tenant_id=target FOR UPDATE;
   IF NOT FOUND THEN RETURN 'missing'; END IF;
   -- Checked again: the operator may have been revoked while this call waited for the row lock.
   IF NOT ${ACTIVE_OPERATOR} THEN RETURN 'refused'; END IF;
   SELECT c.mode INTO previous FROM wimblo_platform.tenant_function_controls c WHERE c.tenant_id=target AND c.function_key=key;
   previous:=coalesce(previous,'on');
   IF previous=next_mode THEN RETURN 'updated'; END IF;
   IF next_mode='on' THEN
     DELETE FROM wimblo_platform.tenant_function_controls c WHERE c.tenant_id=target AND c.function_key=key;
   ELSE
     INSERT INTO wimblo_platform.tenant_function_controls(tenant_id,function_key,mode,updated_by) VALUES(target,key,next_mode,actor)
      ON CONFLICT (tenant_id,function_key) DO UPDATE SET mode=EXCLUDED.mode,updated_by=EXCLUDED.updated_by,updated_at=now();
   END IF;
   INSERT INTO wimblo_platform.control_audit(tenant_id,actor_identity_id,action,target_type,target_id,details)
    VALUES(target,actor,'platform.function.control','tenant',target::text,
     jsonb_build_object('function',key,'from',previous,'to',next_mode,'reason',btrim(reason)));
   RETURN 'updated';
  END $fn$`,
 'REVOKE ALL ON FUNCTION wimblo_platform.function_controls(uuid) FROM PUBLIC',
 'REVOKE ALL ON FUNCTION wimblo_platform.platform_set_function_control(uuid,uuid,text,text,text) FROM PUBLIC',
 repin(105)
])];
