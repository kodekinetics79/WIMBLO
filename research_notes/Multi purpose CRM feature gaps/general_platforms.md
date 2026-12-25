# General multi-purpose CRM and business platforms (as of 25 Dec 2026)

**How to read the evidence tags**
- **[P-full]** primary vendor page, read in full. **[P-ext]** primary vendor page, seen only as a search extract. **[3P]** third-party page (blog, partner, review site), seen only as a search extract. **[COMP]** third party that sells a competing product.
- A local domain guard blocked full fetches of hubspot.com, odoo.com, pipedrive.com and Salesforce architect pages. Only Microsoft Learn and Zoho pages were read in full. HubSpot, Odoo, Salesforce, monday and Pipedrive detail is therefore weaker; numeric limits and prices need checking on the vendor page before being quoted publicly.

## 1. Which modules are offered, and which are table stakes for small and mid-size organisations?

### Takeaway
The common core is: contacts and companies, leads, pipeline, activities/tasks, email and calendar connection, forms, basic automation, import/export and reports. Quotes, invoices and payment links have moved into low tiers. Knowledge base, custom objects, advanced permissions and deep automation are the usual upgrade gates. Only Zoho One, Odoo and Microsoft (via Business Central) reach inventory, accounting or HR.

### Cited Findings

**Module map** (● included or native; ◐ limited, higher tier, add-on or sister product; ? not verified). Cells rest on the sources listed under the table; an unsourced cell is "?".

| Module | HubSpot | Zoho CRM / One | Odoo | Salesforce Starter / Pro | Dynamics 365 | monday CRM | Pipedrive |
|---|---|---|---|---|---|---|---|
| Contacts, companies | ● | ● | ● | ● | ● | ? | ? |
| Leads, pipeline | ● | ● | ● | ● | ● | ? | ? |
| Quotes | ● | ● Professional (CPQ) | ● | ◐ Pro only | ● | ● capped per month | ? |
| Invoices | ● | ● via Zoho Finance/Books | ● | ● 1,000 a month | ● | ● capped per month | ? |
| Payments / links | ● Starter | ? | ? | ● links | ? | ? | ? |
| Subscriptions | ● | ? | ● | ? | ? | ? | ? |
| Projects | ◐ tier unclear | ● CRM Plus / One | ● | ? | ? | ? | ◐ add-on below Premium |
| Tickets | ● | ● CRM Plus | ? | ◐ Omni-Channel in Pro | ● (Customer Service) | ? | ? |
| Knowledge base | ◐ Professional | ? | ● | ? | ● (Customer Service) | ? | ? |
| Marketing email | ● | ● | ● | ? | ? | ◐ Pro for bulk sends | ◐ Campaigns add-on |
| Forms | ● | ● web forms | ● | ? | ? | ? | ? |
| Booking | ● | ● Bigin pages | ? | ● Meetings | ? | ? | ? |
| E-signature | ? | ● Zoho Sign | ● Sign | ? | ? | ? | ? |
| Inventory | ? | ● Professional | ? | ? | ◐ Business Central (inferred) | ? | ? |
| Accounting | ? | ● Books | ● Invoicing | ? | ● Business Central (inferred) | ? | ? |

- HubSpot: basic ticketing, shared inbox, meetings, forms and email start on Free with branding; payments start at Starter; knowledge base needs Professional (cap 2,000 articles in one knowledge base; two outlier sources claim a basic Starter version). [P-ext + 3P, 2026] — [HubSpot Starter page](https://www.hubspot.com/products/crm/starter), [Service Hub guide](https://clonepartner.com/blog/ultimate-guide-hubspot-service-hub-2026)
- Zoho CRM: Free (3 users) has contacts, workflow, import, standard reports. Standard adds mail and calendar integration, web forms, forecasting, multiple pipelines and custom modules. Professional adds inventory management, CPQ, customer portals, process management. Enterprise adds approval processes on this page, sandbox and field-level encryption. [P-full, read 25 Dec 2026] — [Zoho CRM pricing](https://www.zoho.com/crm/zohocrm-pricing.html). Note the approval claim is superseded, see section 3.
- Zoho One: 50+ apps (vendor claim); US$37 per employee per month if every employee is licensed (first year only) or US$90 per user flexible. [P-full, 25 Dec 2026] — [Zoho](https://www.zoho.com/crm/zohocrm-pricing.html)
- Bigin (Zoho's small-business CRM) puts booking pages, forms, payment links, Zoho Sign, and stage-transition rules in cheap tiers, and limits by records (500 free, 50,000, 100,000, 1 million) and automations (3, 30, 50, 100). [P-full, 25 Dec 2026] — [Zoho](https://www.zoho.com/crm/zohocrm-pricing.html)
- Salesforce suites: Starter has 0 custom objects, 25 custom fields per object; Pro has 50 and 100; both list 5 flows per type and 1,000 invoices a month. [P-ext, undated] — [Salesforce Help](https://help.salesforce.com/s/articleView?id=xcloud.easy_help_features.htm&type=5). Leads, accounts, opportunities, reports, payment links in both; quotes, forecasting, AppExchange and sandbox in Pro only. [3P] — [TwoPir](https://twopirconsulting.com/blog/salesforce-starter-suite-vs-salesforce-pro-suite-which-salesforce-solution-wins/)
- Dynamics: Sales covers lead, opportunity, quote, order and invoice; the auditable Customer Service tables include case ("incident"), queue, contract and knowledge article. [P-full, 8 Oct 2026] — [Microsoft Learn](https://learn.microsoft.com/en-us/power-platform/admin/manage-dataverse-auditing)
- monday CRM quotes and invoices per month: 20 Basic, 50 Standard, 250 Pro. Email sync starts at Standard; templates, sequences and bulk sends at Pro. [3P/COMP, late 2026] — [WorkManagementHub](https://workmanagementhub.com/monday-com-crm-review-2026/), [Bigin](https://www.bigin.com/crm-reviews/monday-crm.html)
- Pipedrive: Projects is a paid add-on on Lite and Growth, included in Premium and Ultimate; no custom objects at any tier. [3P, 2026] — [FluidCRM](https://fluidcrm.io/blog/pipedrive-pricing/), [SaaSProbe](https://saasprobe.com/compare/pipedrive-vs-salesforce/)
- What reviewers rate as important (CRM category, ratings as of 7 Jan 2026): contact management 91%, activity dashboard 86%, customizable fields, pipeline management and sales reports 85% each. [P-ext] — [Capterra](https://www.capterra.com/resources/12-crm-features-and-why-you-need-them/). For small business, calendar/reminders heads the most-valued list. [P-ext] — [Capterra small business](https://www.capterra.com/small-business-crm-software/s/small-businesses/)

**Prices (US list, volatile; third-party pages checked Oct–Dec 2026 unless noted)**
- HubSpot: Starter $20 a seat list; Sales or Service Professional $90 annual / $100 monthly a seat plus $1,500 onboarding; Marketing Professional $800–890 a month with 3 seats and 2,000 marketing contacts plus $3,000 onboarding. — [Gigabit](https://gigabit.agency/insights/hubspot-pricing/), [Michael Reimer](https://michaelreimer.ai/blog/hubspot-pricing/)
- Odoo: Standard $31.10, Custom $61.00 per user yearly billing after the first-year discount. Both include all apps; Studio, external API, multi-company and non-Odoo-Online hosting need Custom. (checked 10 Nov 2026) — [Gigabit](https://gigabit.agency/insights/odoo-pricing/)
- Salesforce: Starter $25; Pro $100, annual contract. (Nov 2026) — [meetergo](https://meetergo.com/en/magazine/salesforce-small-business-cost)
- Dynamics 365 Sales: Professional $65, Enterprise $105, Premium $150; Business Central Essentials $80, Premium $110. — [o365hq](https://o365hq.com/blog/dynamics-365-pricing-guide-2026-sales-customer-service-field-service-business-central)
- monday CRM: $12 / $17 / $28 a seat annual, three-seat minimum. — [WorkManagementHub](https://workmanagementhub.com/monday-com-crm-review-2026/), [Bigin, COMP](https://www.bigin.com/crm-reviews/monday-crm.html)
- Pipedrive: $14 / $39 / $59 / $79 a seat annual; one source shows lower figures for three plans. — [Superdupr](https://superdupr.com/blog/pipedrive-pricing); contradicted by [Gain.io](https://gain.io/blog/pipedrive-pricing)

### Inferences
- **Table stakes:** contacts/companies, leads or intake, one or more pipelines, tasks and activity timeline, email and calendar connection, forms, custom fields, import/export, dashboards, simple automation, roles.
- **Expected soon after:** quotes, invoices, payment links, tickets, booking, documents.
- **Differentiators, not table stakes:** accounting ledger, inventory, HR. Vendors that offer them do so as whole suites. For a CRM, a clean connection to accounting is the safer first step.
- One database with every app included (Odoo) and separate apps joined by sync (Zoho) are opposite designs. Section 5 shows the sync design produces the visible failures.

### Gaps
- HR modules were not researched beyond Zoho One's app count; no page listing HR in Odoo or Zoho was read.
- "?" cells mean not checked, not absent. Pipedrive and monday have more modules than shown.
- HubSpot Projects object tier not confirmed.

## 2. How are records modelled and linked across modules?

### Takeaway
The strongest platforms treat a link as data with its own type, label, limits and delete/ownership rules. That, plus switchable objects and renameable labels, is what lets one app fit many organisations.

### Cited Findings

**Typed and labelled links**
- HubSpot association types are either HubSpot-defined (Primary, unlabelled) or user-defined. Labels can be paired, with a different name in each direction (`label` and `inverseLabel`). [P-ext] — [HubSpot schema guide 2026-03](https://developers.hubspot.com/docs/api-reference/2026-03/crm/associations/associations-schema/guide)
- Label cap per object pair: 10 in HubSpot's 2026-03 guide; 50 in two newer third-party guides. Unresolved. — [HubSpot](https://developers.hubspot.com/docs/api-reference/2026-03/crm/associations/associations-schema/guide); contradicted by [Triotech](https://triotechsystems.com/blog/association-labels-in-hubspot-a-guide-for-developers/)
- Admins can cap how many records may be linked, per object pair and per label, and per direction (for example one billing contact per deal). [P-ext] — [HubSpot Community](https://community.hubspot.com/t/introducing-custom-association-limits-for-associations-api/113288)
- Writing labels through the API overwrites the existing set; callers must resend labels they want to keep. [3P] — [Triotech](https://triotechsystems.com/blog/association-labels-in-hubspot-a-guide-for-developers/)
- Microsoft separates formal relationships (1:N, N:N; reportable, structural) from informal "connections" with roles (spouse, former employer). [P-full, 15 Sep 2026] — [Microsoft Learn](https://learn.microsoft.com/en-us/power-apps/maker/data-platform/create-edit-entity-relationships)
- Zoho many-to-many: a multi-select lookup, with an optional linking module so each association is its own record. Listed for Enterprise. [P-ext] — [Zoho field types](https://help.zoho.com/portal/en/kb/crm/customize-crm-account/customizing-fields/articles/types-of-fields), [Zoho use case](https://help.zoho.com/portal/en/kb/crm/use-case/articles/associate-a-contact-with-multiple-companies-or-accounts)

**What happens to linked records** (Dataverse, [P-full, 15 Sep 2026] — [Microsoft Learn](https://learn.microsoft.com/en-us/power-apps/maker/data-platform/create-edit-entity-relationships))
- Every 1:N link declares behaviour for assign, reparent, share, unshare, delete and merge. Delete options: Cascade All, Remove Link, or Restrict. Others: cascade all, active only, same-owner only, or none.
- A table can have only one parental (cascading) relationship path, to prevent multi-parent conflicts.
- A cascade is not re-run on a parent already running a cascade.
- Changing cascade settings leaves old inherited access behind, so a cleanup job is needed.
- Leak to avoid: anyone who can see a record with a lookup can see the linked record's name, even without permission to that record.

**Custom and switchable objects**
- HubSpot ships ready-made objects an admin can activate: Appointments, Courses, Listings, Services. A Super Admin activates them in the data model screen, and their API works only after activation. Custom objects are Enterprise only. [P-ext] — [HubSpot KB](https://knowledge.hubspot.com/object-settings/use-the-object-library), [Object APIs](https://developers.hubspot.com/docs/guides/crm/using-object-apis)
- Custom module/table caps: Zoho 10 Standard, 25 Professional, 200 Enterprise, 500 Ultimate [3P, Nov 2026] — [Zoho Partners Directory](https://zohopartnersdirectory.com/answers/zoho-crm-editions-explained/). Salesforce 0 Starter, 50 Pro [P-ext] — [Salesforce Help](https://help.salesforce.com/s/articleView?id=xcloud.easy_help_features.htm&type=5). Dynamics Sales Professional 15 custom tables, Enterprise unlimited [3P] — [Flectic](https://flectic.com/learn/sales-professional-vs-enterprise). Pipedrive none [3P] — [SaaSProbe](https://saasprobe.com/compare/pipedrive-vs-salesforce/).

**Industry templates**
- Odoo publishes industry packages that install a set of apps with settings preconfigured. The nonprofit package covers fundraising, volunteers, events, memberships and petitions, and depends on Studio, Subscriptions, CRM, Website, Events, Email Marketing, Sign, Documents, Project, Invoicing and Knowledge. Needs Enterprise. [P-ext] — [Odoo Apps](https://apps.odoo.com/apps/modules/19.0/non_profit_organization), [odoo/industry on GitHub](https://github.com/odoo/industry)
- Odoo advises loading demo data only on a throwaway database; localisation is separate. [P-ext] — [Odoo Apps](https://apps.odoo.com/apps/modules/20.0/bar_industry)

**Terminology per organisation**
- Salesforce: rename tabs, objects and field labels; only display text changes, API names stay. Some standard objects cannot be renamed; setup pages, help and standard report names keep old words. It also asks whether a word starts with a vowel sound, for "a/an". [P-ext] — [Rename labels](https://help.salesforce.com/s/articleView?language=en_US&id=platform.customize_rename.htm&type=5), [Considerations](https://help.salesforce.com/s/articleView?id=platform.customize_rename_considerations.htm&language=en_US&type=5)
- Zoho: administrators rename standard modules; Zoho's own example turns Accounts into "Advisors" and Contacts into "Clients". The record-name field label can be changed only on custom modules. [P-ext] — [Zoho FAQ](https://help.zoho.com/portal/en/kb/crm/faqs/customization/articles/faqs-modules), [Custom fields](https://help.zoho.com/portal/en/kb/crm/customize-crm-account/customizing-fields/articles/use-custom-fields)
- HubSpot: contacts, companies, deals and tickets can be relabelled; internal IDs do not change. [3P] — [Insidea](https://insidea.com/blog/hubspot/kb/how-to-rename-hubspot-crm-objects-contacts-deals-and-more)

**Unified timeline**
- HubSpot: an activity is auto-linked only to records already associated when it is logged. Older history is added to a new deal through an explicit "Add timeline activity" choice with a time range. [P-ext] — [HubSpot KB](https://knowledge.hubspot.com/records/associate-activities-with-records)
- Leads do not inherit activity logged on their contact or company, so lead workflows do not fire from it. [3P, forum, ~early 2026] — [HubSpot Community](https://community.hubspot.com/t/activities-are-not-logged-to-leads/145199)

**Weak form: mirrored boards**
- monday links boards with Connect Boards columns (caps per board by plan: 1, 5, 20 boards) and mirror columns. Mirrors cannot be used in workflow triggers or conditions, and chaining fails at a fourth board. [3P citing monday docs, read 15 Nov 2026] — [Task Rhino](https://www.taskrhino.ca/monday-com-automations/cross-board-limitations/). An older source says two hops only. — [Till Freitag](https://till-freitag.com/en/blog/monday-item-sync-boards-en)

### Inferences
- Minimum link model: `from`, `to`, link type, label each way, primary flag, optional max count, start/end date, and a declared rule for delete, merge and reassign.
- Keep internal names fixed and make labels a per-organisation display layer covering singular, plural and article. Apply it to emails, exports, help and reports too, since Salesforce's gaps are exactly there.
- Ready-made objects that switch on (HubSpot) plus a bundle that switches on several with settings (Odoo) is a cheaper path to "multi-purpose" than a full custom-object builder.
- The timeline should be computed through links with a clear rule, rather than copied at log time, or history goes missing when links are added late.

### Gaps
- No primary source for HubSpot custom object numeric limits; third parties give 10, 20, 100 and 200 depending on plan.

## 3. How do automation, approvals and loop protection work?

### Takeaway
Shared pattern: trigger, conditions, actions, with re-entry off by default. Loop protection is the least standardised part. The best-documented designs are Microsoft's depth cap with a time window and Salesforce's "run only when the record changes to meet the conditions".

### Cited Findings
- HubSpot: a record goes through a workflow once by default; re-enrolment needs a switch plus chosen triggers, and an active record must finish first. In non-contact workflows an unenrolment trigger both removes a record and blocks its entry. Manual unenrolment does not stop a later return. [P-ext] — [Create workflows](https://knowledge.hubspot.com/workflows/create-workflows), [Unenrolment triggers](https://knowledge.hubspot.com/articles/kcs_article/workflows/set-unenrollment-triggers-in-company-deal-ticket-quote-based-workflows), [Manual unenrolment](https://knowledge.hubspot.com/workflows/manually-unenroll-objects-from-workflows)
- HubSpot blocks a deal-cloning workflow from acting on the deal it just created ("skipped to prevent an infinite loop"), but a user got round it with two alternating workflows. [3P forum] — [HubSpot Community](https://community.hubspot.com/t5/Sales-Hub-Tools/Problem-with-cloning-deal-through-workflow-infinite-loop/td-p/1107979)
- Microsoft: platform depth counter stops nested automation at a default of 8 within one hour. [P-ext] — [Microsoft Learn](https://learn.microsoft.com/en-us/dotnet/api/microsoft.xrm.sdk.iexecutioncontext.depth?view=dataverse-sdk-latest). One blog says some environments allow 16. — [ippu-biz](https://ippu-biz.com/en/development/powerplatform/dataverse/dataverse-functions/)
- Power Automate row trigger: choose create/update/delete, table, scope (user, business unit, child units, organisation), columns and a row filter. It fires even when the new value equals the old one; lookup columns cannot be used in the column filter; it does not fire on relationship changes (1:N or N:N). Each action can run as flow owner, record owner or the user who made the change. [P-full, 29 Oct 2026] — [Microsoft Learn](https://learn.microsoft.com/en-us/power-automate/dataverse/create-update-delete-trigger)
- Salesforce: recommends "only when a record is updated to meet the condition requirements" or comparing `$Record` with `$RecordPrior`, and field comparison over static flags. [P-ext] — [Salesforce Architects](https://architect.salesforce.com/docs/architect/decision-guides/guide/record-triggered.html). Flows on one object can be ordered 1–2,000. [3P] — [DreamInForce](https://www.dreaminforce.com/advanced-salesforce-trigger-architecture-and-order-of-execution-guide/)
- Zoho approvals: now available in Standard and Professional, and Enterprise/Zoho One raised to 20 active processes per module; old-UI users are moved on 15 Feb 2027. [P-full] — [Zoho announcement](https://help.zoho.com/portal/en/community/topic/approval-processes-now-in-standard-and-professional). Zoho's pricing page still lists approvals under Enterprise. — [Zoho pricing](https://www.zoho.com/crm/zohocrm-pricing.html)
- Zoho workflow rules per module (active): Standard 30 (15), Professional 80 (40), Enterprise 125 (75). Blueprints (enforced stage processes): 3 Professional, 50 Enterprise. [3P, Nov 2026] — [Zoho Partners Directory](https://zohopartnersdirectory.com/answers/zoho-crm-editions-explained/), [GrowthPulse](https://www.growthpulsemedia.co.za/zoho-crm-blueprint-south-africa/)
- Zoho gap: a record inside a Blueprint cannot enter an approval; workaround is to end the Blueprint first. [3P, Aug 2026] — [Clixlogix](https://www.clixlogix.com/zoho-crm-approval-process-2026/)
- Quotas are a pricing lever. monday: 0, 250, 25,000 actions a month; a worked example has a five-person Standard team running out about day 19. — [WorkManagementHub](https://workmanagementhub.com/monday-com-crm-review-2026/), [Superdupr](https://superdupr.com/blog/monday-pricing). Pipedrive: 0, 50, 150, 250 active automations per company. — [FluidCRM](https://fluidcrm.io/blog/pipedrive-pricing/)

### Inferences
- Copy: off-by-default re-entry; fire on real value change; carry an origin and depth on every automated write; stop at a small depth inside a time window; skip records the same rule created; show the stop in a run log.
- Improve on Microsoft: let link added/removed be a trigger. It matters for memberships, households and event attendance.
- Approvals should be a step usable inside any process, not a separate engine that conflicts with stages.

### Gaps
- HubSpot's exact re-enrolment triggers and per-record 24-hour cap were not confirmed from a HubSpot page.

## 4. How does record conversion work, from lead to deal to quote to invoice to payment?

### Takeaway
Good conversion creates or matches records, maps fields, keeps the source record, and links each step to the last. Failures come where a step can be done outside the chain.

### Cited Findings
- **Dynamics lead qualification** — each of account, contact and opportunity can be created automatically or by the seller (create, use existing, or none). Duplicate rules run in both modes. Up to 5 opportunities per lead. [P-full, 29 May 2026] — [Microsoft Learn](https://learn.microsoft.com/en-us/dynamics365/sales/define-lead-qualification-experience)
- The lead stays as a closed record and can be reactivated; its notes show on the opportunity; the opportunity stores `originatingleadid`; a process flow follows only one of several opportunities. Duplicate rules can block qualification altogether. Duplicate leads use fuzzy matching (similar name plus company or email domain) and exact email/phone. [P-full, 26 Oct 2026] — [Lead FAQ](https://learn.microsoft.com/en-us/dynamics365/sales/faq-lead)
- **Dynamics quote** — prefilled from the opportunity including products; prices follow the price list while draft, lock when activated, stay fixed when closed. An accepted quote becomes an order; otherwise it is closed as revised, cancelled or lost. One currency for the header and all lines. [P-full, 13 Mar 2026] — [Microsoft Learn](https://learn.microsoft.com/en-us/dynamics365/sales/create-edit-quote-sales)
- **Odoo** — duplicate leads surface through a button; conversion offers merge; the oldest record survives and absorbs the others. [P-ext, v19] — [Convert leads](https://www.odoo.com/documentation/19.0/applications/sales/crm/acquire_leads/convert.html), [Merge similar](https://www.odoo.com/documentation/19.0/applications/sales/crm/pipeline/merge_similar.html). A quote made inside the opportunity is linked; one made in the Sales app is not. [3P, v16] — [Binovo](https://binovo.es/en/odoo-features/odoo-crm/)
- **Odoo sale to delivery** — each service product decides what confirming an order creates: nothing, a task, a project, or both. Its invoicing policy decides what is billable: prepaid, timesheets, milestones, or manual delivered quantity. Milestone invoices are still created by hand. [3P, v18–19] — [Cybrosys](https://www.cybrosys.com/blog/overview-of-service-invoicing-policies-in-odoo-19), [Odoo 16 docs mirror](https://ekodo.es/doc/applications/sales/sales/invoicing/milestone.html)
- **HubSpot** — only a quote's first payment links to the deal directly; renewals reach it through the subscription. A setting decides whether an accepted quote creates a contract or a subscription. Invoices per billing cycle are a toggle. [P-ext, ~Oct 2026] — [HubSpot KB](https://knowledge.hubspot.com/payments/collect-payments). A workflow "Convert to Invoice" action creates a draft. [3P] — [Vantage Point](https://vantagepoint.io/blog/hs/automate-invoice-creation-hubspot-workflow-based-invoicing)
- **HubSpot lead to deal** — a deal created by hand reportedly cannot be linked back to its lead unless the stage is stepped back and re-advanced. [3P forum, ~2025] — [HubSpot Community](https://community.hubspot.com/t5/HubSpot-Ideas/Flexible-Deal-Association-with-Lead-Records/idi-p/954119)
- Attaching a new deal moves a contact at "Lead" to "Opportunity"; an existing "Customer" keeps its stage. [P-ext] — [HubSpot KB](https://knowledge.hubspot.com/object-settings/manage-how-lifecycle-stages-sync-between-objects)

### Inferences
- Conversion should be one all-or-nothing operation that is safe to retry, with match-or-create, visible field mapping, back-links at every step, and a way to link afterwards.
- Freeze prices at send, not at draft. Every invoice and payment, including renewals, should reach the originating deal or agreement by one query.
- The same chain generalises: enquiry → application → agreement → schedule → receipt, with only labels changed.

### Gaps
- Not verified: whether HubSpot payment updates deal amount or stage; whether activities on a HubSpot lead follow to the deal.

## 5. APIs, webhooks, import/export, email/calendar sync and marketplaces: what matters and what breaks?

### Takeaway
Sync between separately stored copies is the main source of duplicates and lost links. Vendors document the limits plainly.

### Cited Findings
- **Zoho CRM to Books**, same vendor, still a sync [P-full, read 25 Dec 2026] — [Zoho Books help](https://www.zoho.com/us/books/help/integrations/crm-integration.html):
  - New customers, vendors and items copy every two hours; transactions made in the Zoho Finance module sync instantly.
  - Matching is by account name against customer display name, with Clone, Overwrite or Skip.
  - CRM's own native quotes, orders and invoices do not sync to Books.
  - Deleting in CRM does not delete in Books. Deleting the integration permanently removes the record mapping.
  - Once a quote or invoice is marked Sent, later CRM changes stop triggering actions on it.
- Users report merge loops: merging in one app recreated the duplicate in the other. [3P forum, undated] — [Zoho Community](https://help.zoho.com/portal/en/community/topic/my-contacts-get-duplicated-in-crm-and-books)
- **HubSpot webhooks**: batches of under 100 [P-ext] — [HubSpot docs](https://developers.hubspot.com/docs/api-reference/latest/webhooks/guide). Five-second timeout per batch, up to 10 retries over about a day, one failure resends the whole batch, order not guaranteed. [3P] — [AppNigma](https://appnigma.ai/blogs/hubspot-webhooks-implementation-guide/). HubSpot reportedly says `eventId` is not guaranteed unique. — [AnyHook](https://anyhook.net/blog/hubspot-webhook-out-of-order); contradicted by guides that use it as the key, e.g. [Inventive HQ](https://inventivehq.com/blog/hubspot-webhooks-guide)
- **HubSpot dedupe**: contacts by email, companies by domain; companies created by API skip the domain check. Merges are permanent, give a new record ID by default, and end active workflow enrolments. Blank ID cells in an import create new records. [3P citing HubSpot, 2026] — [Zielab](https://ziellab.com/post/crm-audit-duplicate-contacts-broken-associations-guide), [Quill](https://www.tryquill.com/blog/hubspot-import-problems), [Elefante](https://elefanterevops.com/blog/hubspot-deduplication)
- **Email sync privacy**: Salesforce capture is reportable only with "Sync Email as Salesforce Activity" on, which then uses normal sharing rules. — [ClonePartner](https://clonepartner.com/blog/lightning-sync-to-einstein-activity-capture-the-2026-migration-guide). In Pipedrive only the mailbox owner can open a private thread, and synced mail is missing from the native export. — [ClonePartner](https://clonepartner.com/blog/preserving-email-history-threads-activity-logs-in-a-crm-migration) [3P]
- **API as a paid gate**: Odoo's inbound external API needs the Custom plan. [3P] — [iVenture](https://iventureteam.com/blog/odoo-pricing/). Zoho Free allows 5,000 API calls a day and 10 exports. [P-full] — [Zoho](https://www.zoho.com/crm/zohocrm-pricing.html). Salesforce AppExchange starts at Pro. [3P] — [TwoPir](https://twopirconsulting.com/blog/salesforce-starter-suite-vs-salesforce-pro-suite-which-salesforce-solution-wins/)

### Inferences
- Webhooks need a truly unique event ID, a per-record sequence number, per-event results, replay, and a visible failure list. This is a cheap way to beat HubSpot.
- Merges should keep the old ID as a working alias and publish a "merged" event.
- Imports need a preview, a match key per object, link columns, an error file and undo.
- Email sync needs per-message or per-contact privacy from the first release.

### Gaps
- Marketplace size, review rules and calendar conflict handling were not researched.

## 6. Permissions and audit

### Takeaway
Three layers are standard: what you can do, which records you can see, which fields you can see. Record and field rules, and full change history, are usually upper-tier.

### Cited Findings
- HubSpot: scope per object is all, team, own or none; team scope needs Professional. [3P] — [Automation Strategists](https://automationstrategists.com/blog/hubspot-user-roles-permissions/). Field permissions and Sensitive Data are put at Enterprise by one partner; another is vaguer. Starter's log covers logins and security events; property history starts at Professional. — [Campaign Creators](https://www.campaigncreators.com/blog/how-to-set-up-hubspot-as-a-crm-for-local-government), [Cronyx](https://www.cronyxdigital.com/blog/financial-services-hubspot-compliance)
- Dataverse audit logs create, update, delete, sharing changes, N:N link and unlink, role changes and deletion of audit logs, with old and new values. It is set at environment, table and column level; default retention is forever; new retention applies only to new entries. [P-full, 8 Oct 2026] — [Microsoft Learn](https://learn.microsoft.com/en-us/power-platform/admin/manage-dataverse-auditing)
- It does not log reads or exports (a separate Purview feature does) or schema changes. Renaming a choice label rewrites how old audit entries read unless a setting is on. A privileged user can delete one record's history, intended for data-deletion requests. Same source.
- Salesforce Pro caps: 10 permission sets, 3 custom profiles. [3P] — [HyphenX](https://hyphenxsolutions.com/Blog/salesforce-for-startups-first-90-days/)

### Inferences
- Audit link changes as well as field changes, store the label as it was at the time, and log exports. Including this in the base plan would stand out.

### Gaps
- No source settled whether access to one HubSpot record extends to linked records.

## 7. Reporting

### Takeaway
Cross-object reporting works through the links, so its quality depends on link quality. It is commonly gated and a frequent complaint.

### Cited Findings
- HubSpot: the first source chosen becomes primary and the rest join through associations, so one company can appear in several rows and inflate totals. Non-table charts cap at 1,000 unique rows. [3P, checked HubSpot docs 24 Nov 2026] — [NBH](https://www.nbh.co/learn/hubspot-custom-report-builder-guide-to-data-sources-proving-roi/)
- The custom report builder starts at Professional. — [Superwork](https://www.superwork.co/blog/hubspot-reporting). Scheduled dashboard emails (daily, weekly, monthly): one guide says all paid plans, another Professional and up. — [AI Growth Agent](https://aigrowthagent.co/articles/hubspot-reporting-features-2026/)
- Attribution tier conflicts: Enterprise only per one source, multi-touch from Professional per another. — [Improvado](https://improvado.io/blog/hubspot-reporting); contradicted by [Superwork](https://www.superwork.co/blog/hubspot-reporting) (which guide holds which position was seen only in a combined extract; check before quoting)
- Pipedrive: about 180 Capterra reviews complain about reporting, the largest theme in one count; users fall back to spreadsheets for cross-object questions. [3P] — [Delveant](https://delveant.com/blog/pipedrive-reviews/)
- Dynamics Sales Professional is limited to 5 reports, charts or dashboards. [3P citing the Oct 2026 licensing guide] — [Flectic](https://flectic.com/learn/sales-professional-vs-enterprise)

### Inferences
- Count each primary record once by default and warn when a join multiplies money. Offer first-touch and last-touch source before any multi-touch model.
- Scheduled reports should apply the recipient's permissions at send time.

### Gaps
- Reporting in Zoho, Odoo and monday was not checked in depth.

## 8. AI: used features versus marketing

### Takeaway
Use concentrates in help placed inside existing work: drafting, summaries, field filling. Agents are mostly sold and trialled. The best controls are a review step, an attributed log, a training opt-out and a spending cap.

### Cited Findings
- 19% of reps used AI built into their CRM, while all but 8% used AI somewhere (HubSpot survey, 2025, quoted second-hand). Salesforce's 2026 report claims 87% of sales organisations use AI and 54% of sellers have used agents. **Vendor surveys.** — [CRM Full Form](https://crmfullform.com/blog/crm-statistics-2026/)
- Skode (vendor-type research, 2,400 users, Jan–Mar 2026): 64% trial; daily habits form around tools inside existing work, separate AI screens are ignored. — [Skode](https://skode.ai/research/ai-crm-adoption-2026/)
- Buyers of HubSpot Breeze and Salesforce Agentforce described as still largely evaluating. [3P, weak] — [Nordics CRM](https://nordicscrm.com/crm-stats-2026/)
- Data quality is the limit: 76% of 602 users said under half their CRM records are accurate and complete (Validity, 2025, second-hand). — [Landbase](https://www.landbase.com/blog/crm-statistics)
- HubSpot controls: model training on customer data reportedly on by default, with a Super Admin opt-out that is logged. — [Vantage Point](https://vantagepoint.io/blog/hs/hubspot-ai-model-training-customer-data-opt-out-guide), [CIOPages](https://www.ciopages.com/footnotes/hubspot)
- Approval and agent logging conflict: one source describes a default "Review before running" switch and audit cards; another found no such checkpoint. — [Superwork](https://www.superwork.co/blog/hubspot-breeze-agents); contradicted by [Triumphoid](https://triumphoid.com/hubspot-breeze-ai-agents/)
- AI is metered: HubSpot customer agent 50 credits per resolved conversation; $10 per 1,000 extra credits; overage on by default for credit packs bought since 16 Sep 2026. [3P] — [RevOps HQ](https://revopshq.com/blog/hubspot-breeze), [Gigabit](https://gigabit.agency/insights/hubspot-pricing/)
- Predictive scoring needs volume: Dynamics requires at least 40 qualified and 40 disqualified leads. [P-full, 26 Oct 2026] — [Microsoft Learn](https://learn.microsoft.com/en-us/dynamics365/sales/faq-lead)

### Inferences
- Build first: record summary, draft reply, duplicate suggestions, field extraction, plain-language report. All as suggestions a person accepts, logged as AI-made, no training by default.
- Many small organisations will not reach the volume for predictive scoring; rule-based scoring suits them better.

### Gaps
- No independent usage rate for individual features was found.

## 9. What do users complain about most, and which failures come from weak links?

### Takeaway
Cost jumps, complexity and set-up effort, slow support, weak reporting, and sync or duplicate problems. Most data complaints trace to records stored twice or steps done outside the chain. Review evidence shows themes, not frequency.

### Cited Findings
- **Cost jumps and contracts:** HubSpot about 1.5 on Trustpilot (1,165 reviews, Sept 2026) against about 4.4 on G2 and 4.5 on Capterra; the anger is mostly billing and contracts. No mid-term downgrade; removing excess marketing contacts does not lower the bill before renewal. [3P] — [StartupOwl](https://startupowl.com/reviews/hubspot), [Contractor Tool Stack](https://contractortoolstack.com/software/hubspot/), [Trustpilot](https://www.trustpilot.com/review/hubspot.com?page=5)
- **Implementation and support:** Odoo is polarised (3.0, 45% five-star, 44% one-star, Dec 2026, second-hand); 2026 reviewers report cost overruns, upgrade fees and unanswered tickets. — [OpsMavix](https://opsmavix.com/blog/odoo-disadvantages/), [Trustpilot UK](https://uk.trustpilot.com/review/odoo.com)
- **Support and suite joins:** Zoho One support rated 3.6/5; some reviewers say linking its apps takes more manual work than expected, others praise integration. — [Opusite, likely COMP](https://www.opusite.com/blog/zoho-alternatives), [Capterra](https://www.capterra.com.au/reviews/166175/zoho-one)
- **Complexity:** Salesforce reviews repeat difficulty, dependence on an administrator and rising cost. [3P] — [VersusStack](https://www.versusstack.com/salesforce-vs-pipedrive)
- **Ceilings:** Pipedrive add-ons can more than double a Lite bill; no custom objects. — [Delveant](https://delveant.com/blog/pipedrive-reviews/)

**Failures caused by weak links between modules**

| Failure | Seen in | Root cause |
|---|---|---|
| Merge in one app recreates a duplicate in the other | [Zoho CRM/Books](https://help.zoho.com/portal/en/community/topic/my-contacts-get-duplicated-in-crm-and-books) | Two copies matched by name, merges not shared |
| Native CRM invoices never reach accounting | [Zoho](https://www.zoho.com/us/books/help/integrations/crm-integration.html) | Two parallel document modules |
| Quote not tied to its opportunity | [Odoo 16](https://binovo.es/en/odoo-features/odoo-crm/) | Step can start outside the chain |
| Deal cannot be tied to its lead | [HubSpot](https://community.hubspot.com/t5/HubSpot-Ideas/Flexible-Deal-Association-with-Lead-Records/idi-p/954119) | Link made only by one automated path |
| Activity missing on related record | [HubSpot](https://community.hubspot.com/t/activities-are-not-logged-to-leads/145199) | Links fixed at log time |
| Automation cannot see linked data | [monday](https://www.taskrhino.ca/monday-com-automations/cross-board-limitations/) | Mirrors are display only |
| Automation does not fire when a link changes | [Microsoft](https://learn.microsoft.com/en-us/power-automate/dataverse/create-update-delete-trigger) | No relationship trigger |
| Integrations break after a merge | [HubSpot](https://elefanterevops.com/blog/hubspot-deduplication) | New ID, no alias by default |
| Totals inflated in cross-object reports | [HubSpot](https://www.nbh.co/learn/hubspot-custom-report-builder-guide-to-data-sources-proving-roi/) | Join multiplies rows |

### Inferences
Checks a multi-purpose app should pass, in priority order:
1. One person or organisation record used by every module; no per-module copies.
2. Any record can be linked to its source later, not just at creation.
3. Timeline follows links in both directions, within permissions.
4. Adding or removing a link can trigger automation and is audited.
5. From any payment, one path back to the original enquiry, and the reverse.
6. Merge keeps old IDs working and moves links, files, history and running automations.
7. Switching a module off hides it but keeps its data and links.

### Gaps
- Reddit and G2 threads were not returned directly; those points are second-hand.
- Many review pages are run by competitors or affiliates; frequency of complaints cannot be measured from them.
