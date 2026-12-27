// Volunteer applications, qualification types, a person's qualifications and what each opportunity requires
// (migration 93). Every table is history: rows are only added. One function decides who may hold a place.
import {driftCheck,patchFunction,repin} from './partyMergeMigrations.js';

const tables=['volunteer_applications','volunteer_qualification_types','volunteer_qualifications','volunteer_requirements'];
const label=(column,max)=>`CHECK (${column}=btrim(${column}) AND char_length(${column}) BETWEEN 1 AND ${max} AND ${column} !~ '[[:cntrl:]]')`;
const reason=`reason text CHECK (reason=btrim(reason) AND char_length(reason) BETWEEN 3 AND 500 AND reason !~ '[[:cntrl:]]')`;
const history=(table,key,columns)=>`CREATE TABLE ${table}(
  tenant_id uuid NOT NULL,
  ${columns},
  version integer NOT NULL CHECK (version>=1),
  request_id uuid NOT NULL,
  request_sha256 text NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
  actor_identity_id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,${key},version),
  UNIQUE (tenant_id,request_id),
  FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
 )`;
const typeKey='FOREIGN KEY (tenant_id,type_id,type_version) REFERENCES volunteer_qualification_types(tenant_id,type_id,version) ON DELETE RESTRICT';
const personKey='FOREIGN KEY (tenant_id,party_id) REFERENCES people(tenant_id,party_id) ON DELETE RESTRICT';

// Dates are judged on the shift's local first and last day in the workspace time zone. A record counts when its
// latest version is not a revocation. Records written before a merge count for the whole person.
const qualified=`CREATE FUNCTION public.wimblo_crm_volunteer_qualified(p_party uuid,p_opportunity uuid,p_starts timestamptz,p_ends timestamptz)
 RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 DECLARE zone text; first_day date; last_day date;
 BEGIN
  SELECT config->>'displayTimezone' INTO zone FROM wimblo_platform.tenant_modules WHERE tenant_id=public.wimblo_current_tenant() AND module_key='core';
  BEGIN
   first_day:=(p_starts AT TIME ZONE coalesce(nullif(zone,''),'UTC'))::date;
   last_day:=((p_ends-interval '1 microsecond') AT TIME ZONE coalesce(nullif(zone,''),'UTC'))::date;
  EXCEPTION WHEN invalid_parameter_value THEN
   first_day:=(p_starts AT TIME ZONE 'UTC')::date;
   last_day:=((p_ends-interval '1 microsecond') AT TIME ZONE 'UTC')::date;
  END;
  RETURN NOT EXISTS (
   SELECT 1 FROM (SELECT DISTINCT ON (r.type_id) r.type_id,r.required FROM public.volunteer_requirements r
      WHERE r.tenant_id=public.wimblo_current_tenant() AND r.opportunity_id=p_opportunity ORDER BY r.type_id,r.version DESC) need
   WHERE need.required AND NOT EXISTS (
    SELECT 1 FROM (SELECT DISTINCT ON (q.qualification_id) q.type_id,q.action,q.valid_from,q.expires_on FROM public.volunteer_qualifications q
       WHERE q.tenant_id=public.wimblo_current_tenant() AND q.party_id=ANY(public.wimblo_crm_party_group(p_party))
       ORDER BY q.qualification_id,q.version DESC) held
    WHERE held.type_id=need.type_id AND held.action<>'revoke' AND held.valid_from<=first_day
     AND (held.expires_on IS NULL OR held.expires_on>=last_day)));
 END $fn$`;

const refuse=message=>`RAISE EXCEPTION '${message}' USING ERRCODE='23514',CONSTRAINT='volunteer_qualification_conflict';`;
const activePerson=party=>`EXISTS(SELECT 1 FROM public.parties p JOIN public.people person USING(tenant_id,party_id)
       WHERE p.tenant_id=NEW.tenant_id AND p.party_id=${party} AND p.party_type='person' AND p.status='active'
        AND p.import_retired_at IS NULL AND NOT person.is_deceased FOR SHARE OF p,person)`;

const guard=`CREATE FUNCTION public.wimblo_crm_volunteer_qualification_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 DECLARE
  restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
  actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
  actor_role text; prior record; kind record;
 BEGIN
  IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
   RAISE EXCEPTION 'Volunteer tenant mismatch' USING ERRCODE='42501';
  END IF;
  -- Owner replay can load history in any order. Keys and checks still apply.
  IF restoring THEN RETURN NEW; END IF;
  actor_role:=public.wimblo_crm_customization_role(actor);
  IF actor IS DISTINCT FROM NEW.actor_identity_id OR coalesce(actor_role,'') NOT IN ('owner','admin','staff')
    OR (actor_role='staff' AND TG_TABLE_NAME IN ('volunteer_qualification_types','volunteer_requirements'))
    OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='volunteer' AND state='enabled' FOR SHARE) THEN
   RAISE EXCEPTION 'Volunteer qualification action unavailable' USING ERRCODE='42501';
  END IF;
  IF TG_TABLE_NAME='volunteer_applications' THEN
   SELECT a.version,a.party_id INTO prior FROM public.volunteer_applications a
    WHERE a.tenant_id=NEW.tenant_id AND a.application_id=NEW.application_id ORDER BY a.version DESC LIMIT 1;
   IF NEW.version<>coalesce(prior.version,0)+1 OR (NEW.version>1 AND NEW.party_id<>prior.party_id) THEN
    ${refuse('Refresh the application before continuing')}
   END IF;
   IF NEW.version=1 THEN
    IF NOT ${activePerson('NEW.party_id')} THEN ${refuse('Choose an active person')} END IF;
    IF EXISTS(SELECT 1 FROM public.volunteer_applications a WHERE a.tenant_id=NEW.tenant_id AND a.version=1
       AND a.party_id=ANY(public.wimblo_crm_party_group(NEW.party_id))
       AND NOT EXISTS(SELECT 1 FROM public.volunteer_applications d WHERE d.tenant_id=a.tenant_id AND d.application_id=a.application_id AND d.version=2)) THEN
     ${refuse('This person already has an application waiting')}
    END IF;
   END IF;
  ELSIF TG_TABLE_NAME='volunteer_qualification_types' THEN
   SELECT t.version INTO prior FROM public.volunteer_qualification_types t
    WHERE t.tenant_id=NEW.tenant_id AND t.type_id=NEW.type_id ORDER BY t.version DESC LIMIT 1;
   IF NEW.version<>coalesce(prior.version,0)+1 THEN ${refuse('Refresh the qualification type before continuing')} END IF;
   IF NEW.version=1 AND (SELECT count(*) FROM public.volunteer_qualification_types t WHERE t.tenant_id=NEW.tenant_id AND t.version=1)>=100 THEN
    ${refuse('A workspace can have at most 100 qualification types')}
   END IF;
   IF NOT NEW.active AND EXISTS(SELECT 1 FROM (SELECT DISTINCT ON (r.opportunity_id) r.required FROM public.volunteer_requirements r
       WHERE r.tenant_id=NEW.tenant_id AND r.type_id=NEW.type_id ORDER BY r.opportunity_id,r.version DESC) need WHERE need.required) THEN
    ${refuse('Remove this requirement from every opportunity first')}
   END IF;
  ELSIF TG_TABLE_NAME='volunteer_qualifications' THEN
   SELECT q.version,q.party_id,q.type_id,q.action,q.valid_from,q.expires_on INTO prior FROM public.volunteer_qualifications q
    WHERE q.tenant_id=NEW.tenant_id AND q.qualification_id=NEW.qualification_id ORDER BY q.version DESC LIMIT 1;
   IF NEW.version<>coalesce(prior.version,0)+1 OR (NEW.version=1)<>(NEW.action='verify')
     OR (NEW.version>1 AND (NEW.party_id<>prior.party_id OR NEW.type_id<>prior.type_id))
     OR (NEW.action='revoke' AND (prior.action='revoke' OR (NEW.valid_from,NEW.expires_on) IS DISTINCT FROM (prior.valid_from,prior.expires_on))) THEN
    ${refuse('Refresh the qualification before continuing')}
   END IF;
   IF NEW.action<>'revoke' THEN
    SELECT t.version,t.active INTO kind FROM public.volunteer_qualification_types t
     WHERE t.tenant_id=NEW.tenant_id AND t.type_id=NEW.type_id ORDER BY t.version DESC LIMIT 1;
    IF kind.active IS NOT TRUE OR kind.version<>NEW.type_version THEN ${refuse('This qualification type is not available')} END IF;
    IF NOT ${activePerson('(public.wimblo_crm_party_group(NEW.party_id))[1]')} THEN ${refuse('Choose an active person')} END IF;
   END IF;
   IF NEW.version=1 THEN
    IF NOT ${activePerson('NEW.party_id')} THEN ${refuse('Choose an active person')} END IF;
    IF EXISTS(SELECT 1 FROM public.volunteer_qualifications q WHERE q.tenant_id=NEW.tenant_id AND q.type_id=NEW.type_id
       AND q.party_id=ANY(public.wimblo_crm_party_group(NEW.party_id))) THEN
     ${refuse('This person already has this qualification')}
    END IF;
   END IF;
  ELSE
   SELECT r.version INTO prior FROM public.volunteer_requirements r
    WHERE r.tenant_id=NEW.tenant_id AND r.opportunity_id=NEW.opportunity_id AND r.type_id=NEW.type_id ORDER BY r.version DESC LIMIT 1;
   SELECT t.version,t.active INTO kind FROM public.volunteer_qualification_types t
    WHERE t.tenant_id=NEW.tenant_id AND t.type_id=NEW.type_id ORDER BY t.version DESC LIMIT 1;
   IF NEW.version<>coalesce(prior.version,0)+1 OR kind.version IS DISTINCT FROM NEW.type_version OR (NEW.required AND kind.active IS NOT TRUE) THEN
    ${refuse('Refresh the requirement before continuing')}
   END IF;
  END IF;
  RETURN NEW;
 END $fn$`;

export const volunteerQualificationMigrations=migration=>[
 migration(93,'volunteer-qualifications',[
  driftCheck('volunteer qualifications'),
  history('volunteer_applications','application_id',`application_id uuid NOT NULL,
  party_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('submit','approve','decline')),
  ${reason},
  CHECK (version<=2 AND (version=1)=(action='submit')),
  CHECK ((action='decline')=(reason IS NOT NULL)),
  ${personKey}`),
  history('volunteer_qualification_types','type_id',`type_id uuid NOT NULL,
  name text NOT NULL ${label('name',160)},
  active boolean NOT NULL`),
  history('volunteer_qualifications','qualification_id',`qualification_id uuid NOT NULL,
  type_id uuid NOT NULL,
  type_version integer NOT NULL,
  party_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('verify','renew','revoke')),
  valid_from date NOT NULL CHECK (valid_from BETWEEN date '0001-01-01' AND date '9999-12-31'),
  expires_on date CHECK (expires_on BETWEEN valid_from AND date '9999-12-31'),
  ${reason},
  CHECK ((action='revoke')=(reason IS NOT NULL)),
  ${typeKey},
  ${personKey}`),
  history('volunteer_requirements','opportunity_id,type_id',`opportunity_id uuid NOT NULL,
  type_id uuid NOT NULL,
  type_version integer NOT NULL,
  required boolean NOT NULL,
  FOREIGN KEY (tenant_id,opportunity_id) REFERENCES volunteer_opportunities(tenant_id,opportunity_id) ON DELETE RESTRICT,
  ${typeKey}`),
  'CREATE INDEX volunteer_qualifications_by_person ON volunteer_qualifications(tenant_id,party_id)',
  'CREATE INDEX volunteer_applications_by_person ON volunteer_applications(tenant_id,party_id)',
  'CREATE INDEX volunteer_applications_queue ON volunteer_applications(tenant_id,at DESC,application_id) WHERE version=1',
  guard,
  ...tables.flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
   `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
   `CREATE TRIGGER volunteer_qualification_guard BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_volunteer_qualification_guard()`
  ]),
  qualified,
  'REVOKE ALL ON FUNCTION public.wimblo_crm_volunteer_qualified(uuid,uuid,timestamptz,timestamptz) FROM PUBLIC',
  // Signups and promotions are refused; there is no override.
  patchFunction('public.wimblo_crm_volunteer_guard()',"IF TG_OP='INSERT' THEN NEW.queue_number:=next_number; END IF;",
   `IF NOT public.wimblo_crm_volunteer_qualified(NEW.party_id,NEW.opportunity_id,slot.starts_at,slot.ends_at) THEN
     RAISE EXCEPTION 'A required qualification is missing or not current' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
    END IF;
    IF TG_OP='INSERT' THEN NEW.queue_number:=next_number; END IF;`),
  // An unqualified person keeps their place without holding up the people behind them.
  patchFunction('public.wimblo_crm_volunteer_guard()',`NOT person.is_deceased
      ORDER BY w.queue_number`,`NOT person.is_deceased
       AND public.wimblo_crm_volunteer_qualified(w.party_id,w.opportunity_id,slot.starts_at,slot.ends_at)
      ORDER BY w.queue_number`),
  patchFunction('public.wimblo_crm_volunteer_history()','NOT person.is_deceased)) THEN',
   'NOT person.is_deceased AND public.wimblo_crm_volunteer_qualified(w.party_id,w.opportunity_id,s.starts_at,s.ends_at))) THEN'),
  patchFunction('public.wimblo_crm_import_assert_party_reversible(uuid,uuid)',
   'OR EXISTS (SELECT 1 FROM public.volunteer_self_access WHERE tenant_id=requested_tenant AND party_id=requested_party)',
   `OR EXISTS (SELECT 1 FROM public.volunteer_self_access WHERE tenant_id=requested_tenant AND party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.volunteer_applications WHERE tenant_id=requested_tenant AND party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.volunteer_qualifications WHERE tenant_id=requested_tenant AND party_id=requested_party)`),
  repin(93)
 ])
];
