// The public API (114): API keys, a short log of what each key asked for, outgoing webhooks and their delivery log.
// Webhook events are queued by triggers on the records themselves, so a change made on screen, by import or by the API
// is reported the same way, and only when an enabled webhook asks for it. A queued event holds IDs, never personal data.
// To renumber: change VERSION here and the version-pinned tests.
import {line} from './onlineGivingMigrations.js';
import {driftCheck,repin} from './partyMergeMigrations.js';

const VERSION=114;
const member=column=>`FOREIGN KEY (tenant_id,${column}) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT`;
const at=column=>`${column} timestamptz CHECK (isfinite(${column}))`;

const keys=`CREATE TABLE crm_api_keys(
  tenant_id uuid NOT NULL,
  key_id uuid NOT NULL,
  name text NOT NULL ${line('name',1,80)},
  scopes text[] NOT NULL CHECK (cardinality(scopes) BETWEEN 1 AND 40),
  key_hash text CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  created_by_identity_id uuid NOT NULL,
  creator_stamp text NOT NULL ${line('creator_stamp',1,200)},
  created_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(created_at)),
  ${at('expires_at')},
  ${at('last_used_at')},
  ${at('revoked_at')},
  revoked_by_identity_id uuid,
  PRIMARY KEY (tenant_id,key_id),
  CHECK ((revoked_at IS NULL)=(revoked_by_identity_id IS NULL)),
  ${member('created_by_identity_id')},
  ${member('revoked_by_identity_id')}
 )`;

// route is the pattern that matched, never the address asked for, so no search text or ID is kept.
const requests=`CREATE TABLE crm_api_requests(
  tenant_id uuid NOT NULL,
  request_id uuid NOT NULL,
  key_id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(at)),
  method text NOT NULL CHECK (method IN ('GET','POST','PATCH','DELETE')),
  route text NOT NULL ${line('route',1,200)},
  status integer NOT NULL CHECK (status BETWEEN 100 AND 599),
  PRIMARY KEY (tenant_id,request_id),
  FOREIGN KEY (tenant_id,key_id) REFERENCES crm_api_keys(tenant_id,key_id) ON DELETE RESTRICT
 )`;

const webhooks=`CREATE TABLE crm_webhooks(
  tenant_id uuid NOT NULL,
  webhook_id uuid NOT NULL,
  url text NOT NULL CHECK (url ~ '^https://' AND char_length(url)<=1000),
  events text[] NOT NULL CHECK (cardinality(events) BETWEEN 1 AND 40),
  enabled boolean NOT NULL DEFAULT true,
  secret_version integer NOT NULL DEFAULT 1 CHECK (secret_version>=1),
  version integer NOT NULL DEFAULT 1 CHECK (version>=1),
  consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures>=0),
  created_by_identity_id uuid NOT NULL,
  updated_by_identity_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(created_at)),
  updated_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(updated_at)),
  ${at('removed_at')},
  PRIMARY KEY (tenant_id,webhook_id),
  CHECK (removed_at IS NULL OR NOT enabled),
  ${member('created_by_identity_id')},
  ${member('updated_by_identity_id')}
 )`;

const deliveries=`CREATE TABLE crm_webhook_deliveries(
  tenant_id uuid NOT NULL,
  delivery_id uuid NOT NULL,
  webhook_id uuid NOT NULL,
  event_type text NOT NULL CHECK (event_type ~ '^[a-z_]+\\.[a-z_]+$' OR event_type='ping'),
  subject_id uuid NOT NULL,
  data jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(data)='object'),
  txid bigint NOT NULL DEFAULT txid_current(),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','failed','cancelled')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts>=0),
  ${at('next_at')} DEFAULT now(),
  response_status integer CHECK (response_status BETWEEN 100 AND 599),
  error_code text CHECK (error_code ~ '^[A-Z_]{1,40}$'),
  created_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(created_at)),
  ${at('finished_at')},
  PRIMARY KEY (tenant_id,delivery_id),
  UNIQUE (tenant_id,webhook_id,event_type,subject_id,txid),
  CHECK ((status='pending')=(next_at IS NOT NULL)),
  FOREIGN KEY (tenant_id,webhook_id) REFERENCES crm_webhooks(tenant_id,webhook_id) ON DELETE RESTRICT
 )`;

// What the person who made a key looked like at the time. A change of role or status, a new password or authenticator,
// signing out everywhere, or support ending their sessions changes it, and a key whose stamp differs is revoked for good.
// Suspending the workspace changes nothing about the person, so it does not.
const ENDED=`('session.revoked_others','platform.member.sessions_ended')`;
const stamp=`CREATE FUNCTION public.wimblo_crm_api_key_stamp(p_actor uuid) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  SELECT concat_ws(':',m.membership_id,m.version,i.security_version,(SELECT max(a.audit_id) FROM wimblo_platform.control_audit a
    WHERE a.identity_id=m.identity_id AND a.action IN ${ENDED} AND (a.tenant_id IS NULL OR a.tenant_id=m.tenant_id)))
  FROM wimblo_platform.memberships m JOIN wimblo_platform.global_identities i ON i.identity_id=m.identity_id
  WHERE m.tenant_id=public.wimblo_current_tenant() AND m.identity_id=p_actor
 $fn$`;

// Arguments: the event family, the column that identifies the record, and for gifts the word used for a new row.
// One event per webhook, record and transaction. A record created in this transaction is not also reported as updated.
// SECURITY DEFINER because the triggers exist as soon as this migration commits, before the application role is granted
// the new tables; as the caller, every write to these records would fail until then. Each statement names the tenant.
const emit=`CREATE FUNCTION public.wimblo_crm_webhook_emit() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  DECLARE r jsonb:=to_jsonb(NEW); family text:=TG_ARGV[0]; verb text:='changed'; subject uuid;
  BEGIN
   IF NOT EXISTS(SELECT 1 FROM public.crm_webhooks WHERE tenant_id=NEW.tenant_id AND enabled AND removed_at IS NULL) THEN RETURN NULL; END IF;
   subject:=(r->>TG_ARGV[1])::uuid;
   IF family='party' THEN
    SELECT CASE p.party_type WHEN 'person' THEN 'person' ELSE 'organisation' END INTO family
     FROM public.parties p WHERE p.tenant_id=NEW.tenant_id AND p.party_id=subject;
    IF family IS NULL THEN RETURN NULL; END IF;
    verb:=CASE WHEN TG_TABLE_NAME='parties' AND TG_OP='INSERT' THEN 'created' ELSE 'updated' END;
   ELSIF family='gift' THEN
    verb:=CASE WHEN TG_OP='INSERT' THEN 'recorded' ELSE 'changed' END;
   END IF;
   INSERT INTO public.crm_webhook_deliveries(tenant_id,delivery_id,webhook_id,event_type,subject_id,data)
   SELECT NEW.tenant_id,gen_random_uuid(),w.webhook_id,family||'.'||verb,subject,
     jsonb_strip_nulls(jsonb_build_object('partyId',CASE WHEN TG_ARGV[1]<>'party_id' THEN r->>'party_id' END,
      'eventId',CASE WHEN TG_ARGV[1]<>'event_id' THEN r->>'event_id' END,
      'opportunityId',r->>'opportunity_id','shiftId',CASE WHEN TG_ARGV[1]<>'shift_id' THEN r->>'shift_id' END))
   FROM public.crm_webhooks w
   WHERE w.tenant_id=NEW.tenant_id AND w.enabled AND w.removed_at IS NULL AND family||'.'||verb=ANY(w.events)
    AND NOT (verb IN ('updated','changed') AND EXISTS(SELECT 1 FROM public.crm_webhook_deliveries d
     WHERE d.tenant_id=NEW.tenant_id AND d.webhook_id=w.webhook_id AND d.subject_id=subject AND d.txid=txid_current()
      AND d.event_type IN (family||'.created',family||'.recorded')))
   ON CONFLICT (tenant_id,webhook_id,event_type,subject_id,txid) DO NOTHING;
   RETURN NULL;
  END $fn$`;

export const WEBHOOK_SOURCES=Object.freeze([
 ['parties','party','party_id'],['people','party','party_id'],['organizations','party','party_id'],['contact_points','party','party_id'],
 ['crm_households','household','household_id'],['crm_household_members','household','household_id'],
 ['membership_terms','membership','enrollment_id'],['event_sessions','event','event_id'],['event_registrations','registration','registration_id'],
 ['volunteer_shifts','volunteer_shift','shift_id'],['volunteer_signups','volunteer_signup','signup_id'],
 ['fundraising_pledges','pledge','pledge_id'],['fundraising_gifts','gift','gift_id']
]);

const TABLES=['crm_api_keys','crm_api_requests','crm_webhooks','crm_webhook_deliveries'];
const protect=table=>[
 `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
 `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
 `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
 `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`
];

export const publicApiMigrations=migration=>[
 migration(VERSION,'public-api',[
  driftCheck('the public API'),
  keys,requests,webhooks,deliveries,
  `CREATE INDEX crm_api_requests_recent ON crm_api_requests(tenant_id,at DESC,request_id)`,
  `CREATE INDEX crm_webhook_deliveries_due ON crm_webhook_deliveries(tenant_id,next_at) WHERE status='pending'`,
  `CREATE INDEX crm_webhook_deliveries_recent ON crm_webhook_deliveries(tenant_id,webhook_id,created_at DESC,delivery_id)`,
  ...TABLES.flatMap(protect),
  emit,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_webhook_emit() FROM PUBLIC`,
  stamp,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_api_key_stamp(uuid) FROM PUBLIC`,
  `CREATE INDEX control_audit_sessions_ended ON wimblo_platform.control_audit(identity_id,audit_id) WHERE action IN ${ENDED}`,
  ...WEBHOOK_SOURCES.map(([table,family,column])=>
   `CREATE TRIGGER wimblo_webhook_emit AFTER INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_webhook_emit('${family}','${column}')`),
  repin(VERSION)
 ])
];
