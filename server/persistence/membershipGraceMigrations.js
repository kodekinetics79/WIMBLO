// Membership grace periods and dues due dates (migration 92). Grace is a plan setting kept with each plan version,
// so a term keeps the grace it was sold with. Status stays derived: nothing about lapsing is stored.
import {driftCheck,patchFunction,repin} from './partyMergeMigrations.js';

// The grace days of the plan version a guard row refers to.
const grace=term=>`(SELECT g.grace_days FROM public.membership_plans g WHERE g.tenant_id=NEW.tenant_id AND g.plan_id=${term}.plan_id AND g.version=${term}.plan_version)`;

// A READ ONLY transaction can neither write nor lock rows, so it has nothing to queue for. These three functions are
// reached by row security and payment status, so without this a read-only report cannot run them at all.
const readOnly=`current_setting('transaction_read_only')='on'`;
// The same check as the locking one below it, without the row locks PostgreSQL refuses in a read-only transaction.
const actorQuery=(column,target,actor,roles)=>`IF ${readOnly} THEN
     SELECT m.${column} INTO ${target} FROM public.tenants t
      JOIN wimblo_platform.memberships m ON m.tenant_id=t.tenant_id
      JOIN wimblo_platform.global_identities i ON i.identity_id=m.identity_id AND i.status='active'
      JOIN wimblo_platform.tenant_modules c ON c.tenant_id=t.tenant_id AND c.module_key='core'
      WHERE t.tenant_id=public.wimblo_current_tenant() AND t.status='active' AND m.identity_id=${actor} AND m.status='active'
        AND m.role ${roles} AND c.state='enabled';
     RETURN ${target};
    END IF;
    PERFORM public.wimblo_crm_write_gate();`;

export const membershipGraceMigrations=migration=>[
 migration(92,'membership-grace-and-dues-dates',[
  driftCheck('membership grace periods'),
  'ALTER TABLE membership_plans ADD COLUMN grace_days integer NOT NULL DEFAULT 0 CHECK (grace_days BETWEEN 0 AND 90)',
  'ALTER TABLE membership_dues ADD COLUMN due_on date CHECK (due_on BETWEEN date \'0001-01-01\' AND date \'9999-12-31\')',
  // Dues rows are immutable. Only this backfill of the new column runs with the row guard off.
  'ALTER TABLE membership_dues DISABLE TRIGGER membership_dues_guard',
  // The merge write gate is a statement trigger that needs a tenant, so the backfill runs one tenant at a time.
  `DO $ddl$ DECLARE scope uuid; previous text:=current_setting('wimblo.tenant_id',true);
    BEGIN
     FOR scope IN SELECT DISTINCT tenant_id FROM public.membership_dues ORDER BY 1 LOOP
      PERFORM set_config('wimblo.tenant_id',scope::text,true);
      UPDATE public.membership_dues d SET due_on=t.starts_on FROM public.membership_terms t
       WHERE d.tenant_id=scope AND t.tenant_id=d.tenant_id AND t.enrollment_id=d.enrollment_id AND t.version=d.term_version;
     END LOOP;
     PERFORM set_config('wimblo.tenant_id',COALESCE(previous,''),true);
    END $ddl$`,
  'ALTER TABLE membership_dues ENABLE TRIGGER membership_dues_guard',
  'ALTER TABLE membership_dues ALTER COLUMN due_on SET NOT NULL',
  // A decision without its own due date is due when its term starts.
  patchFunction('public.wimblo_crm_membership_dues_guard()',"IF NEW.status='assessed' THEN",`IF NEW.due_on IS NULL THEN
     SELECT s.starts_on INTO NEW.due_on FROM public.membership_terms s
      WHERE s.tenant_id=NEW.tenant_id AND s.enrollment_id=NEW.enrollment_id AND s.version=NEW.term_version;
    END IF;
    IF NEW.status='assessed' THEN`),
  patchFunction('public.wimblo_crm_membership_guard()','(NEW.name,NEW.description,NEW.active) IS NOT DISTINCT FROM (prior.name,prior.description,prior.active)',
   '(NEW.name,NEW.description,NEW.active,NEW.grace_days) IS NOT DISTINCT FROM (prior.name,prior.description,prior.active,prior.grace_days)'),
  patchFunction('public.wimblo_crm_membership_guard()','event_day>prior.ends_on+1',`event_day-prior.ends_on>greatest(1,${grace('prior')})`),
  patchFunction('public.wimblo_crm_membership_self_guard()','event_day NOT BETWEEN term.effective_start AND term.ends_on',
   `event_day<term.effective_start OR event_day-term.ends_on>${grace('term')}`),
  patchFunction('public.wimblo_crm_write_gate()','BEGIN',`BEGIN
    IF ${readOnly} THEN RETURN; END IF;`),
  patchFunction('public.wimblo_crm_customization_role(uuid)','PERFORM public.wimblo_crm_write_gate();',
   actorQuery('role','actor_role','p_actor',"IN('owner','admin','staff','viewer')")),
  patchFunction('public.wimblo_crm_event_helper_version(uuid)','PERFORM public.wimblo_crm_write_gate();',
   actorQuery('version','active_version','p_identity',"='helper'")),
  repin(92)
 ])
];
