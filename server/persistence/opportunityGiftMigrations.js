// Major gifts, asked against given (107). A posted gift or a pledge from the same donor is linked to one opportunity, by a
// history that is only added to. A link is a label: it never changes the gift, the pledge or the opportunity. Money that
// is later refunded or voided stays linked and the reader counts what is left.
// To renumber: change VERSION here and the version-pinned tests.
import {driftCheck,repin} from './partyMergeMigrations.js';

const VERSION=107;

// record_id is the gift or the pledge, so one primary key gives each of them one history and one opportunity at a time.
// The row is also the receipt of the request that wrote it.
const links=`CREATE TABLE opportunity_gift_links(
  tenant_id uuid NOT NULL,
  record_id uuid NOT NULL,
  version integer NOT NULL CHECK (version>=1),
  linked boolean NOT NULL,
  opportunity_id uuid NOT NULL,
  gift_id uuid,
  pledge_id uuid,
  reason text,
  actor_identity_id uuid NOT NULL,
  request_id uuid NOT NULL,
  request_sha256 text NOT NULL CHECK (request_sha256 ~ '^[a-f0-9]{64}$'),
  at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(at)),
  PRIMARY KEY (tenant_id,record_id,version),
  UNIQUE (tenant_id,request_id),
  CHECK (num_nonnulls(gift_id,pledge_id)=1),
  CHECK (record_id=coalesce(gift_id,pledge_id)),
  CHECK (linked=(version%2=1)),
  CHECK (linked=(reason IS NULL)),
  CHECK (reason=btrim(reason,U&' \\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\202F\\205F\\3000')
    AND char_length(reason) BETWEEN 3 AND 500 AND reason !~ U&'[[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'),
  FOREIGN KEY (tenant_id,opportunity_id) REFERENCES opportunities(tenant_id,opportunity_id),
  FOREIGN KEY (tenant_id,gift_id) REFERENCES fundraising_gifts(tenant_id,gift_id),
  FOREIGN KEY (tenant_id,pledge_id) REFERENCES fundraising_pledges(tenant_id,pledge_id),
  FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
 )`;

const guard=`CREATE FUNCTION public.wimblo_crm_opportunity_gift_link_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 DECLARE
  actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
  asked record;
  prior record;
  fits boolean;
 BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Opportunity gift history is immutable' USING ERRCODE='42501'; END IF;
  IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
   RAISE EXCEPTION 'Opportunity gift tenant mismatch' USING ERRCODE='42501';
  END IF;
  -- A restore, run by the table's owner, loads finished history in any order.
  IF current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN NEW; END IF;
  IF NEW.actor_identity_id IS DISTINCT FROM actor OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin')
    OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='sales' AND state='enabled' FOR SHARE)
    OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='fundraising' AND state='enabled' FOR SHARE) THEN
   RAISE EXCEPTION 'Opportunity gift links require administrator and module access' USING ERRCODE='42501';
  END IF;
  IF date_trunc('milliseconds',NEW.at) IS DISTINCT FROM date_trunc('milliseconds',transaction_timestamp()) THEN
   RAISE EXCEPTION 'Use the current transaction time for opportunity gifts' USING ERRCODE='23514';
  END IF;
  IF NEW.version>1 THEN
   SELECT l.at,l.opportunity_id,l.gift_id INTO prior FROM public.opportunity_gift_links l
    WHERE l.tenant_id=NEW.tenant_id AND l.record_id=NEW.record_id AND l.version=NEW.version-1;
   IF NOT FOUND OR NEW.at<prior.at OR (NEW.gift_id IS NULL)<>(prior.gift_id IS NULL)
     OR (NOT NEW.linked AND NEW.opportunity_id<>prior.opportunity_id) THEN
    RAISE EXCEPTION 'Invalid opportunity gift revision' USING ERRCODE='23514';
   END IF;
  END IF;
  -- Only a link looks at the money: an unlink works whatever became of it.
  IF NEW.linked THEN
   SELECT o.party_id,o.currency,o.currency_scale INTO asked FROM public.opportunities o
    WHERE o.tenant_id=NEW.tenant_id AND o.opportunity_id=NEW.opportunity_id FOR SHARE;
   IF NEW.gift_id IS NOT NULL THEN
    SELECT g.status='posted' AND g.gift_type NOT IN ('fee_payment','in_kind') AND g.currency=asked.currency
      AND public.wimblo_crm_same_person(g.party_id,asked.party_id)
      -- A payment on a linked pledge is already counted there.
      AND NOT coalesce((SELECT l.linked FROM public.opportunity_gift_links l WHERE l.tenant_id=g.tenant_id AND l.record_id=g.pledge_id
        ORDER BY l.version DESC LIMIT 1),false)
     INTO fits FROM public.fundraising_gifts g WHERE g.tenant_id=NEW.tenant_id AND g.gift_id=NEW.gift_id FOR SHARE;
   ELSE
    SELECT p.currency=asked.currency AND public.wimblo_crm_same_person(p.party_id,asked.party_id)
     INTO fits FROM public.fundraising_pledges p WHERE p.tenant_id=NEW.tenant_id AND p.pledge_id=NEW.pledge_id FOR SHARE;
   END IF;
   -- Only hundredths: no stored scale, in a currency Sales counts in hundredths. The list is every one that
   -- shared/salesMoney.js does not; a test keeps the two the same.
   IF asked.currency_scale IS NOT NULL OR asked.currency IN ('AFN','ALL','BHD','BIF','CLP','COP','DJF','GNF','HUF','IDR','IQD','IRR','ISK',
     'JOD','JPY','KMF','KPW','KRW','KWD','LAK','LBP','LYD','MGA','MMK','OMR','PKR',
     'PYG','RWF','SLL','SOS','SYP','TND','UGX','VND','VUV','XAF','XOF','XPF','YER') THEN
    RAISE EXCEPTION 'Gifts and pledges cannot be linked for this currency yet' USING ERRCODE='23514';
   END IF;
   IF fits IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Only money from the same donor in the same currency can be linked' USING ERRCODE='23514';
   END IF;
  END IF;
  RETURN NEW;
 END $fn$`;

export const opportunityGiftMigrations=migration=>[
 migration(VERSION,'crm-opportunity-gifts',[
  driftCheck('opportunity gifts'),
  links,
  `CREATE INDEX opportunity_gift_links_opportunity ON opportunity_gift_links(tenant_id,opportunity_id)`,
  guard,
  `ALTER TABLE opportunity_gift_links ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE opportunity_gift_links FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY opportunity_gift_links_tenant_isolation ON opportunity_gift_links USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
  `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON opportunity_gift_links FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
  `CREATE TRIGGER opportunity_gift_link_guard BEFORE INSERT OR UPDATE OR DELETE ON opportunity_gift_links FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_opportunity_gift_link_guard()`,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_opportunity_gift_link_guard() FROM PUBLIC`,
  repin(VERSION)
 ])
];
