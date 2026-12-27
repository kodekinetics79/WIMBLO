// W11: event gifts (90). An existing gift is linked to an event, one event at a time, by a history that is only added to.
// The gift itself is never changed or blocked: a gift later refunded, voided or changed to a sponsorship or a fee stays
// editable, and the reader leaves it out of the totals.
import {driftCheck,repin} from './partyMergeMigrations.js';

const links=`CREATE TABLE event_gift_links(
  tenant_id uuid NOT NULL,
  gift_id uuid NOT NULL,
  version integer NOT NULL CHECK (version>=1),
  linked boolean NOT NULL,
  event_id uuid NOT NULL,
  reason text,
  actor_identity_id uuid NOT NULL,
  request_id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(at)),
  PRIMARY KEY (tenant_id,gift_id,version),
  UNIQUE (tenant_id,request_id),
  CHECK (linked=(version%2=1)),
  CHECK (linked=(reason IS NULL)),
  CHECK (reason=btrim(reason,U&' \\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\202F\\205F\\3000')
    AND char_length(reason) BETWEEN 3 AND 500 AND reason !~ U&'[[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'),
  FOREIGN KEY (tenant_id,gift_id) REFERENCES fundraising_gifts(tenant_id,gift_id),
  FOREIGN KEY (tenant_id,event_id) REFERENCES event_sessions(tenant_id,event_id),
  FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,request_id) REFERENCES event_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED
 )`;

const guard=`CREATE FUNCTION public.wimblo_crm_event_gift_link_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 DECLARE
  actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
  restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
  prior record;
 BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Event gift history is immutable' USING ERRCODE='42501'; END IF;
  IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
   RAISE EXCEPTION 'Event gift tenant mismatch' USING ERRCODE='42501';
  END IF;
  IF TG_WHEN='AFTER' THEN
   IF NOT EXISTS(SELECT 1 FROM public.event_requests r WHERE r.tenant_id=NEW.tenant_id AND r.request_id=NEW.request_id
     AND r.actor_identity_id=NEW.actor_identity_id AND r.created_at=NEW.at AND r.result=jsonb_build_object(
      'requestId',NEW.request_id,'eventId',NEW.event_id,'giftId',NEW.gift_id,'version',NEW.version,'linked',NEW.linked,'replayed',false)) THEN
    RAISE EXCEPTION 'Event gift link requires its matching receipt' USING ERRCODE='23514',CONSTRAINT='event_ticket_conflict';
   END IF;
   IF NOT restoring THEN RETURN NULL; END IF;
  ELSIF restoring THEN
   -- A restore loads versions in any order; the deferred trigger checks them once all are present.
   RETURN NEW;
  ELSE
   IF NEW.actor_identity_id IS DISTINCT FROM actor OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin')
     OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='events' AND state='enabled' FOR SHARE)
     OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='fundraising' AND state='enabled' FOR SHARE) THEN
    RAISE EXCEPTION 'Event gift links require administrator and module access' USING ERRCODE='42501';
   END IF;
   IF date_trunc('milliseconds',NEW.at) IS DISTINCT FROM date_trunc('milliseconds',transaction_timestamp()) THEN
    RAISE EXCEPTION 'Use the current transaction time for event gifts' USING ERRCODE='23514',CONSTRAINT='event_ticket_conflict';
   END IF;
   -- The event may be open or closed. Only a link looks at the gift: an unlink works whatever became of it.
   IF NEW.linked THEN
    PERFORM 1 FROM public.fundraising_gifts WHERE tenant_id=NEW.tenant_id AND gift_id=NEW.gift_id AND status='posted'
     AND gift_type NOT IN ('fee_payment','sponsorship') FOR SHARE;
    IF NOT FOUND OR public.wimblo_crm_event_gift_in_use(NEW.gift_id) THEN
     RAISE EXCEPTION 'Only a posted gift that is no fee payment or sponsorship can be linked' USING ERRCODE='23514',CONSTRAINT='event_ticket_conflict';
    END IF;
   END IF;
  END IF;

  IF NEW.version>1 THEN
   SELECT l.at,l.event_id INTO prior FROM public.event_gift_links l
    WHERE l.tenant_id=NEW.tenant_id AND l.gift_id=NEW.gift_id AND l.version=NEW.version-1;
   IF NOT FOUND OR NEW.at<prior.at OR (NOT NEW.linked AND NEW.event_id<>prior.event_id) THEN
    RAISE EXCEPTION 'Invalid event gift revision' USING ERRCODE='23514',CONSTRAINT='event_ticket_conflict';
   END IF;
  END IF;
  RETURN NEW;
 END $fn$`;

export const eventGiftMigrations=migration=>[
 migration(90,'crm-event-gifts',[
  driftCheck('event gifts'),
  links,
  `CREATE INDEX event_gift_links_event ON event_gift_links(tenant_id,event_id)`,
  guard,
  `ALTER TABLE event_gift_links ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE event_gift_links FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY event_gift_links_tenant_isolation ON event_gift_links USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
  `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON event_gift_links FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
  `CREATE TRIGGER event_gift_link_guard BEFORE INSERT OR UPDATE OR DELETE ON event_gift_links FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_event_gift_link_guard()`,
  `CREATE CONSTRAINT TRIGGER event_gift_link_receipt AFTER INSERT ON event_gift_links DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_event_gift_link_guard()`,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_event_gift_link_guard() FROM PUBLIC`,
  repin(90)
 ])
];
