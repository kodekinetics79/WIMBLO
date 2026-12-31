// Migration 111: the active workspaces that have something for the worker to do now, so an idle one costs it nothing.
// It must know every kind of work the worker does for a workspace. Work added there without a line here is never reached:
//  1. jobs of a kind this worker runs (reminders are jobs), due or left behind by a worker that died;
//  2. a job whose last attempt died, of any kind: claiming moves it to the dead letters;
//  3. scheduled reports;
//  4. notices, when a receiver is connected;
//  5. the day's backup, when backups are on: a workspace is due until the day's job exists. The key is the one
//     tenantBackupJobs.js writes.
import {driftCheck,repin} from './partyMergeMigrations.js';

export const workerDueTenantMigrations=migration=>[
 migration(111,'worker-due-tenant-boundary',[
  driftCheck('worker scheduling'),
  `CREATE FUNCTION wimblo_platform.due_tenant_ids(p_kinds text[],p_notices boolean,p_backups boolean) RETURNS TABLE(tenant_id uuid)
   LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
    SELECT t.tenant_id FROM public.tenants t WHERE t.status='active' AND (
      EXISTS(SELECT 1 FROM wimblo_platform.durable_jobs j WHERE j.tenant_id=t.tenant_id AND j.queue='default'
        AND j.state IN ('ready','retry_wait') AND j.available_at<=now() AND j.kind=ANY(p_kinds) AND j.attempts<j.max_attempts)
      OR EXISTS(SELECT 1 FROM wimblo_platform.durable_jobs j WHERE j.tenant_id=t.tenant_id AND j.queue='default'
        AND j.state='leased' AND j.lease_expires_at<=now() AND (j.kind=ANY(p_kinds) OR j.attempts>=j.max_attempts))
      OR EXISTS(SELECT 1 FROM public.crm_report_schedules s WHERE s.tenant_id=t.tenant_id AND s.status='pending' AND s.due_at<=now())
      OR p_notices AND EXISTS(SELECT 1 FROM public.crm_notices n WHERE n.tenant_id=t.tenant_id AND n.status='pending' AND n.next_at<=now())
      OR p_backups AND NOT EXISTS(SELECT 1 FROM wimblo_platform.durable_jobs j WHERE j.tenant_id=t.tenant_id
        AND j.idempotency_key='tenant-backup:'||to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD')))
    ORDER BY t.tenant_id
   $fn$`,
  `REVOKE ALL ON FUNCTION wimblo_platform.due_tenant_ids(text[],boolean,boolean) FROM PUBLIC`,
  repin(111)
 ])
];
