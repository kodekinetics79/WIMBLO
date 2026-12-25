# Nonprofit and fundraising CRMs: features, rules, complaints (research date 2026-12-25)

**Method limit, read first.** Direct page fetching was blocked for every site tried (vendor sites, Blackbaud KB, irs.gov) by a domain guard on this machine. It was not bypassed. All findings come from web-search result summaries of the linked pages, not full page reads. Even where a link is a vendor help page, treat the wording as "search excerpt of", and re-check anything that will become a hard rule in code. Labels used: **[V]** excerpt of a vendor's own page; **[T]** third-party page; **[C]** competitor's page (biased); **[M]** vendor marketing claim; **[old]** source is dated.

## 1. Modules and pricing tiers per product; standard versus differentiator

### Takeaway
Core donor CRM functions are close to commodity. Vendors separate on moves management, batch entry, QuickBooks sync, automation, scheduled reports and phone support, which are commonly held back for higher tiers, and on events/auctions/P2P, wealth data and AI agents, which are commonly sold as add-ons. Little Green Light is the counter-example: every feature at every tier.

### Cited Findings

**Bloomerang**
- CRM from $125/mo, CRM + Fundraising $165/mo, Volunteer $119/mo, full Giving Platform $242/mo, all billed annually; the $40 Fundraising add-on is not sold alone; no per-seat charge (third-party check dated 2026-12-07) [T] — [AI Tools Bakery](https://aitoolsbakery.com/blog/bloomerang-pricing-2026/). Entry $125 also on [Capterra](https://www.capterra.com/p/131207/Bloomerang/pricing/); contradicted by older listings such as [ITQlick at $99](https://www.itqlick.com/bloomerang-crm/pricing) and [CostBench at $79 Starter](https://costbench.com/software/nonprofit-crm/bloomerang/).
- CRM form fees 3.2% + $0.30 card, 1.8% + $0.30 ACH (Dec 2026) [T] — [AI Tools Bakery](https://aitoolsbakery.com/blog/bloomerang-pricing-2026/)
- Data upkeep is automatic: nightly address checks, card updates, bad-email flags [T] — [AI Tools Bakery review](https://aitoolsbakery.com/blog/bloomerang-review/)
- Qgiv is now owned by Bloomerang and being rebranded Bloomerang Fundraising (text giving in the base plan; auctions and P2P are paid add-ons) [T] — [Nonprofit Point](https://nonprofitpoint.com/best-text-to-give-platforms/), [P2P comparison](https://nonprofitpoint.com/best-peer-to-peer-fundraising-software/)
- 2026 AI timeline: Penny assistant (22 Jan), report building and plain-language report editing (May), Dataro predictions on profiles plus agents flagging duplicates and formatting errors (2 Jul). AI can be switched off [V] — [CRM release notes](https://help.bloomerang.com/en/articles/16058779-2026-bloomerang-crm-release-notes), [About the Intelligent Giving Platform](https://help.bloomerang.com/en/articles/15706425-about-the-intelligent-giving-platform)

**Blackbaud Raiser's Edge NXT (RE NXT)**
- No public list price. Vendr median contract $20,417/yr (range $16,117–$33,623), but across all Blackbaud products [C] — [Gratefully](https://gratefully.io/blog/raisers-edge-alternatives)
- Price rises with constituent count regardless of features used (reviewer) — [G2](https://www.g2.com/products/blackbaud-raiser-s-edge-nxt/pricing)
- Development Agent (AI) sold to US customers since 2026-03-17 [T] — [One Hundred Nights](https://onehundrednights.com/article/virtual-engagement-officers-nonprofit/). Executives described multiyear deals billed yearly, not priced by seat or usage — [Q1 2026 earnings call, 2026-04-29](https://www.fool.com/earnings/call-transcripts/2026/04/29/blackbaud-blkb-q1-2026-earnings-transcript/). Price: $25–35k/yr estimated by One Hundred Nights (unsourced); a later review [found no public price](https://aitoolsbakery.com/blog/raisers-edge-nxt-ai/) and says basic AI Chat is included.
- Since 2026-08-04, web-view grid batch has an Opportunities column; one gift can link to several opportunities, including another constituent's, and nothing reaches the gift record until the batch is approved [V] — [Release note](https://community.blackbaud.com/discussion/86277/whats-new-in-blackbaud-raisers-edge-nxt-august-4-2026)
- Planned Gift as a gift type depends on the PlannedGiftTracker module; Stock/Property is a standard type (database-view manual) [V][old] — [Gift Records Guide](https://help.blackbaud.com/docs/0/assets/guides/re/gifts.pdf)

**Salesforce (Agentforce Nonprofit, formerly Nonprofit Cloud; and NPSP)**
- Tiers as checked October 2026: Core $70, Advanced $125, Max $285 per user/month, annual [T] — [AI Tools Bakery](https://aitoolsbakery.com/blog/salesforce-nonprofit-cloud-pricing/). Older guides still show $60/$100/$325 — [Cyntexa](https://cyntexa.com/blog/salesforce-for-nonprofits/)
- Power of Us covers an eligible organisation's first 10 Core seats; the nonprofit AI agents need Max [T] — [AI Tools Bakery](https://aitoolsbakery.com/blog/agentforce-for-nonprofits/)
- NPSP: no published retirement date found; migration optional for now; investment is going to the new product; moving is a fresh implementation, not an upgrade (Person Accounts compulsory, households become Party Relationship Groups, three NPSP soft-credit mechanisms collapse into one Gift Soft Credit object) [T] — [NPSP vs Nonprofit Cloud](https://aitoolsbakery.com/blog/npsp-vs-nonprofit-cloud/)

**Virtuous**
- Two CRM+ tiers split at $5M annual fundraising (Platform / Enterprise); quote only; no seat charge; Raise, Insights, Analytics, Volunteer and Momentum priced separately without public rates [T] — [AI Tools Bakery, Oct 2026](https://aitoolsbakery.com/blog/virtuous-crm-review/), [ERP Research, Aug 2026](https://www.erpresearch.com/erp-add-ons/nonprofit/virtuous). Third-party price guesses conflict ($199 and $325/mo) — [Smart Thoughts](https://www.smartthoughts.net/post/virtuous-crm-software-for-nonprofits-review)
- Momentum AI: ranked inbox, drafted emails, activity logged back to CRM, engagement planner for portfolios [T] — [AI Tools Bakery](https://aitoolsbakery.com/blog/virtuous-crm-review/)

**DonorPerfect**
- From $119/mo US, $149/mo Canada; price moves with tier, record count and extras [V] — [Pricing guide](https://www.donorperfect.com/fundraising-software/pricing-guide/). Third parties still quote $99 — [ERP Research](https://www.erpresearch.com/erp-add-ons/nonprofit/donorperfect/pricing)
- **Core**: max 3 users; forms, donor portals, payments, Constant Contact, chat support. **Plus**: unlimited users, crowdfunding, moves management, batch gift entry, automated alerts, SmartActions, QuickBooks, 5 scheduled reports. **Pro**: enterprise direct-mail segmentation, custom API access, phone support, 100 scheduled reports [V] — [Pricing guide](https://www.donorperfect.com/fundraising-software/pricing-guide/)
- Its ROI calculator lists 14,000 records $439/mo, 20,000 $559, 45,000 $749; plan not clearly stated [V] — [ROI page](https://www.donorperfect.com/pricing-guide/return-on-investment/)

**Neon CRM**
- Essentials $99, Impact $209, Empower $409/mo starting; vendor text on G2 says price follows organisation revenue, not contacts or users — [G2](https://www.g2.com/products/neon-one-llc-neon-crm/reviews?page=5); contradicted by [Softabase](https://softabase.com/software/crm/neon-crm), which says records.
- Membership and events modules said to add 10% each; phone/chat needs Empower or an add-on [C] — [Covey](https://coveyhq.com/vs/neon-crm/)

**Givebutter**
- $0 platform and processing cost to the nonprofit with donor tips on; tips off = 3% plus 2.9% + 30¢ card or 1.9% + 30¢ ACH; accounts opened before 2025-09-09 keep older rates [T] — [AI Tools Bakery](https://aitoolsbakery.com/blog/givebutter-pricing-2026/)
- Free: unlimited contacts, donation history, engagement timeline, AI tools. Plus (from $29/mo at 250 contacts, $79 at 1,000, $129 at 2,500, annual): workflows, tasks, texting, custom reports, data hygiene, QuickBooks Online sync — [Givebutter blog [M]](https://givebutter.com/blog/can-givebutter-replace-my-crm), [AI Tools Bakery](https://aitoolsbakery.com/blog/givebutter-pricing-2026/)
- Two proposed 2026 class actions over preselected tips and fees are reported; not independently confirmed [T] — [PaymentReview](https://paymentreview.com/reviews/givebutter/)

**Bonterra**
- Network for Good: Free (250 active contacts, 1 user, 35 AI credits/mo, 3% platform fee); Essentials (3% platform fee; price not seen); Intelligence from $325/mo annual at 1,000 contacts, no platform fee. Grant tools in all three [V] — [Pricing](https://www.bonterratech.com/network-for-good-pricing)
- EveryAction: mid-size to enterprise; fundraising, advocacy, digital, volunteers in one system; quote only [C] — [Zeffy](https://www.zeffy.com/compare/bonterra-vs-everyaction). Software Advice shows conflicting starting prices — [Software Advice](https://www.softwareadvice.com/nonprofit/everyaction-profile/)

**Little Green Light (LGL)**
- $45/mo to 2,500 records, $60 to 5,000, $75 to 10,000, $105 to 25,000, $135 to 50,000, then $15 per 10,000; same functions at every tier; no seat, setup or cancellation fee [T] — [MakerStack](https://makerstack.co/reviews/little-green-light-review/)
- Grants, volunteers, memberships and forms included; dated UI, no phone app, email and payments rely on outside tools [T] — [AI Tools Bakery](https://aitoolsbakery.com/blog/little-green-light-review/)

**Canada-relevant others**
- Keela: a competitor's comparison credits every plan with automatic CRA receipts [C] — [Communal](https://getcommunal.com/alternatives/bloomerang-alternative)
- DonorPerfect Canada: consolidated receipts run only through the batch tool and only for donors whose receipt preference is "consolidated" [V] — [Consolidated receipts video](https://www.donorperfect.com/video/end-of-year-consolidated-canadian-receipts/)

### Inferences
Feature map. "Std" = found in most products reviewed; "Tiered" = commonly present but often behind a higher plan or add-on; "Diff" = only some vendors. Classification is this researcher's judgement from the evidence in sections 1–3, not a vendor statement.

| Capability | Class | Where seen / gate |
|---|---|---|
| Constituent record, timeline, custom fields, segments | Std | All |
| Households and relationships | Std | RE, Salesforce, Bloomerang, Neon |
| Soft credits (incl. partial) | Std | RE, Salesforce, Bloomerang, Neon, LGL, Virtuous ("passthrough") |
| Tributes | Std, uneven automation | Neon links honourees by hand [old]; RE web view added late 2024 on |
| Pledges with instalments; recurring gifts | Std | All CRM-first products |
| Funds + campaign + appeal coding | Std | RE also has package |
| Online forms, donor portal | Std | DonorPerfect Core up |
| Receipts and acknowledgement letters | Std | Canadian serial/void logic is uneven |
| Batch entry with staging/approval | Tiered | DonorPerfect Plus; RE; Salesforce |
| QuickBooks Online sync | Tiered | DonorPerfect Plus; Givebutter Plus; LGL all tiers |
| Moves management / asks | Tiered | DonorPerfect Plus; RE opportunities; Virtuous asks; Bloomerang disputed |
| Workflow automation | Tiered | Virtuous strongest; Givebutter Plus; DonorPerfect Plus |
| Text giving, tap to pay, events, P2P | Tiered | Givebutter free; Bloomerang paid |
| Auctions | Diff | Givebutter, Bloomerang Fundraising |
| Engagement/generosity score, wealth data | Tiered/Diff | Bloomerang, RE, Virtuous |
| Predictive AI, agents | Diff in 2026, spreading fast | Blackbaud, Salesforce Max, Virtuous, Bloomerang, Bonterra Que |
| Grants received | Std but shallow | LGL, Bonterra, Neon; little post-award depth |
| Planned gifts | Diff | RE module, Virtuous |
| Volunteers, memberships | Tiered | LGL included; Bloomerang and Neon paid |
| Restricted-fund and grant compliance | Gap in market | Said to be missing in several products (GrantPipe, competitor) |

### Gaps
- Bonterra Essentials price, Neon price table by revenue band, Virtuous/EveryAction/RE contract prices.
- No full vendor feature matrix was readable, so absence from a tier above is not proof that a product lacks the feature.

## 2. How the features work in detail

### Takeaway
The mature pattern is staged entry (batch, dry run, approve), one legal donor per gift, separate recognition records, instalment-level pledge matching, and posted gifts locked against direct edits.

### Cited Findings

**Households and relationships**
- NPSP: a household's soft-credit field avoids simply summing members. In Salesforce's $500 example the household shows $500, or $250 when each member holds a $250 partial credit; household totals of members' soft credits need Customizable Rollups (logic only partly visible in excerpt) [V] — [Hard vs soft rollups](https://www.sforgdocs.com/npspdocs/en-gb/product_docs/ngo/npsp/install_configure_npsp/configure_npsp_features/hard_vs_soft_cred_rllps/topics/npsp-en-gb-hard-v-soft-cred-rollups)
- Neon: distribution rules can automatically soft-credit a partner; advises separate revenue and recognition totals (Dec 2026) [V] — [Household rules](https://neonone.com/resources/blog/household-giving-crm-rules/)
- RE: a relationship can carry an automatic soft-credit setting for spouse or employee; existing gifts are not changed retroactively [V] — [KB 48273](https://kb.blackbaud.com/knowledgebase/articles/Article/48273)

**Tributes**
- Neon: staff match online and imported tribute gifts to an honouree by hand, and reports omit tribute detail until they do [V][old, ~8 yrs] — [Tributes](https://support.neoncrm.com/hc/en-us/articles/218528617-Tribute-Honor-Memory-Donations)
- RE NXT: online data review gained tribute matching in June 2025 to avoid duplicate honourees and acknowledgees [V] — [June 2025 release](https://community.blackbaud.com/blogs/13/10165)

**Matching gifts**
- RE: entering an employee's gift can generate the employer's expected match as a matching-gift pledge under the company; payment type is set by linking a received gift to that open pledge; uncollected balances use a separate matching-gift write-off type; one cheque cannot cover an ordinary pledge and a matching pledge — [Gift types KB 100221 [V]](https://kb.blackbaud.com/articles/Knowledge/100221), [2018 user guide [old]](https://hf-files-oregon.s3.amazonaws.com/hdpatshelp_kb_attachments/2018/03-26/9c56f5b0-71b5-4dec-82a7-bad3ce24752a/ATS%20Guide%20To%20The%20Raiser's%20Edge.pdf). A [CiviCRM migration wiki](https://hq.megaphonetech.com/projects/commons/wiki/Exporting_Raisers_Edge_for_CiviCRM) disagrees on which record holds the match pledge.
- NPSP: one company cheque can be spread over several employees through partial soft credits [V] — [Work with matching gifts](https://www.sforgdocs.com/npspdocs/en-gb/product_docs/ngo/npsp/manage_donations/manage_other_gift_types/work_w_match_gifts/topics/npsp-en-gb-work-with-matching-gifts)

**Pledges and recurring gifts**
- LGL: schedule from frequency and start date; linking a gift to a pledge or instalment lowers what is owed; imports can match only the parent pledge, not an instalment [V] — [Pledge entry](https://help.littlegreenlight.com/article/107-pledge-entry), [Mapping pledges](https://help.littlegreenlight.com/article/295-mapping-pledges)
- Virtuous: recurring gifts match automatically on contact, date, amount and project; pledge payments are linked by staff; one gift can cover several instalments [V] — [Matching](https://support.virtuous.org/hc/en-us/articles/6265003339661-Matching-Recurring-Gift-and-Pledge-Payments-in-Gift-Entry), [Pledge payments](https://support.virtuous.org/hc/en-us/articles/360051023372-Managing-Pledge-Payments)
- Salesforce new product: invocable actions close commitments, pause schedules and manage recurring commitments; commitments carry default designations and default soft credits applied to later transactions [V] — [Actions](https://developer.salesforce.com/docs/industries/nonprofit-cloud/guide/fundraising-actions-parent.html), [Objects](https://developer.salesforce.com/docs/industries/nonprofit-cloud/guide/npc-fundraising-standard-objects.html)
- Write-off scope varies: Neon whole pledge only [old]; Blackbaud CRM chosen instalments or auto-distributed; NPSP collapses outstanding payments into one written-off entry [V] — [Neon](https://support.neoncrm.com/hc/en-us/articles/218528707-Pledges), [Blackbaud CRM](https://webfiles-sc1.blackbaud.com/files/support/helpfiles/crm/uk/40/Content/RPAddWriteOffs.html), [NPSP](https://help.salesforce.com/s/articleView?id=sfdo.npsp_manage_pledges.htm&language=en_US&type=5)

**Funds, campaigns, appeals, packages**
- RE codes a gift to campaign, fund, appeal and package; changing any of these after posting needs an adjustment [V][old] — [Gift Records Guide](https://help.blackbaud.com/docs/0/assets/guides/re/gifts.pdf)
- Salesforce: up to 50 designations per gift in the gift-entry page (10 in a flow component) [V] — [Gift entry](https://help.salesforce.com/s/articleView?id=sfdo.npc_fr_create_a_gift_entry_parent.htm&language=en_US&type=5)

**Moves management**
- RE: one opportunity record per ask, plus dated Actions and a prospect stage. Virtuous: "Gift Ask Pipeline" with custom statuses and My Portfolio. DonorPerfect: plans with up to 60 custom moves, owners and due dates (Plus/Pro). Bloomerang: sources disagree on whether it has a real ask pipeline [T] — [business-software.com](https://www.business-software.com/blog/major-gift-software/)

**Wealth, scoring, retention**
- Bloomerang Generosity Score uses DonorSearch data (capacity plus inclination); Engagement Meter has four bands from cold to on fire, fed by gift recency/frequency, email, events and volunteering [M/T] — [Bloomerang blog](https://bloomerang.com/blog/top-strategies-to-kickstart-major-gift-fundraising), [AlmaConnect](https://news.almaconnect.com/resources/donor-research-tools)
- EverTrue has owned DonorSearch since September 2025 [T] — [AI Tools Bakery](https://aitoolsbakery.com/blog/bloomerang-ai/)
- Benchmark: FEP Q2 2026 year-to-date retention 26.4% (−0.4 pt), dollars +6.6%, donors −1.6% (released 2026-10-29) — [AFP](https://afpglobal.org/news/donations-are-donors-are-down-reports-fundraising-effectiveness-project). This is a part-year, revised-method figure, not comparable with full-year rates — [Granted AI](https://grantedai.com/blog/fundraising-effectiveness-project-q2-2026-donors-down-1-6-percent). Full-year 2025 is given as 43.3% by one secondary source — [Gratefully](https://gratefully.io/blog/donor-retention-statistics)

**Text, in person, P2P, events**
- Phone-only tap to pay: Givebutter (free account) and Bloomerang (needs Bloomerang Payments; no iPads) [V] — [Givebutter](https://givebutter.com/features/tap-to-pay), [Bloomerang](https://help.bloomerang.com/en/articles/14489307-bloomerang-fundraising-mobile-app-what-is-tap-to-pay). DonorPerfect's app points to a card reader [V] — [App Store](https://apps.apple.com/us/app/donorperfect-mobile/id464194250)
- Givebutter includes auctions and P2P; inbound text giving free with five keywords, outbound texting on Plus [T] — [Nonprofit Point](https://nonprofitpoint.com/best-text-to-give-platforms/)

**Grants received**
- Neon advertises deadline tracking and reporting [M] — [Neon](https://neonone.com/resources/blog/crms-for-nonprofits/). A competitor says Neon is thin for grant-heavy organisations and that DonorPerfect and LGL lack restricted-fund compliance [C] — [GrantPipe](https://grantpipe.com/resources/best/nonprofit-crm-comparison/)

**Planned, stock, crypto, in-kind, DAF**
- Virtuous: planned gift is its own record; fulfilling gifts link back to it [V] — [Giving categories](https://support.virtuous.org/hc/en-us/articles/360050802112-What-Giving-Categories-Are-Tracked-on-a-Contact-Record)
- Stock: usual value is the high/low mean on the date received; the later sale result belongs to the charity and does not change donor credit [T] — [Zeffy](https://www.zeffy.com/blog/stock-donations). Suggested fields: ticker, shares, date received, date sold, net proceeds [T] — [Plentiful Wealth](https://plentifulwealth.com/how-small-and-medium-nonprofits-can-easily-accept-stock-donations/). Mixing gift value and proceeds breaks reconciliation [T] — [Givioly](https://givioly.com/blog/securities-and-non-cash-gift-intake-checklist-for-small-teams)
- Crypto: recorded as non-cash at fair value on receipt; coins held at a reporting date are remeasured under ASC 2023-08 [T] — [Beancount](https://beancount.io/blog/2026/07/09/nonprofit-cryptocurrency-donation-gift-acceptance-policy-guide)
- Bloomerang added automatic soft crediting for DAF gifts in 2025 [V] — [2025 recap](https://help.bloomerang.com/en/articles/13047715-2025-enhancement-recap-for-bloomerang-crm)

**Duplicates**
- RE NXT: a cleanup tool with looser matching than automatic matching; individuals and organisations cannot be merged; soft-credit transfer and deletion of the source are options, with deletion best left off until checked [V] — [Duplicate records](https://webfiles-sc1.blackbaud.com/files/support/helpfiles/rex/content/bb-duplicate-records.html), [KB 37435](https://kb.blackbaud.com/articles/Article/37435)

**Batch entry**
- Salesforce: GiftEntry is a staging record kept for audit; processing creates donor, transaction, designation and soft credit; dry run catches count mismatches and locks entries; ceiling 50,000 per batch, grid 200 rows [V] — [Processing considerations](https://help.salesforce.com/s/articleView?id=sfdo.NPC_FR_Considerations_for_Gift_Processing.htm&language=en_US&type=5)
- DonorPerfect: batch templates and locked GL codes; split details for one cheque over several funds [V] — [Batch webinar](https://www.donorperfect.com/learning-center/on-demand-webinars/batch-2/), [QBO webinar](https://www.donorperfect.com/learning-center/on-demand-webinars/donorperfect-and-quickbooks/)

**Accounting export**
- DonorPerfect to QBO: each GL code maps to an income account and optional class; a blank GL code blocks posting [V] — [QBO webinar](https://www.donorperfect.com/learning-center/on-demand-webinars/donorperfect-and-quickbooks/)
- LGL to QBO: each gift becomes a Sales Receipt; only Gift and Other Income types sync, not pledges or in-kind [V] — [QBO integration](https://help.littlegreenlight.com/article/503-quickbooks-integration)
- Posting can be per gift, daily or monthly total; RE NXT batches lapse if not posted within 29 days [T] — [Numetix](https://www.numetix.ai/resources/reconcile-donor-crm-general-ledger)
- Keep a posted flag and the QuickBooks transaction ID on the CRM gift [T] — [Connex](https://connex.digital/blog/automate-nonprofit-donations-hubspot-zapier-quickbooks/)

**Automation**
- Virtuous: site browsing, social activity, volunteering and gift timing can trigger email, text, mail task or officer follow-up; visual journey builder [T] — [Guideflow](https://www.guideflow.com/blog/nonprofit-crm-software), [CharityEngine [C]](https://charityengine.net/blog/best-nonprofit-software-solutions/)

### Inferences
- Virtuous's automatic match key (contact + date + amount + project) and Salesforce's staging/dry-run flow are the most reusable designs found.
- Post-award grant work (report due dates, spend-down, restricted balances) looks like the clearest unmet need, though the main source for that is a competitor.

### Gaps
- Not verified: claim-tracking steps for matching gifts, failed-card retry (dunning) rules, planned-gift stages, P2P team/fundraiser credit rules, reporting engines, whether scores are per household or per person.

## 3. Rules that connect records

### Takeaway
Hard credit drives revenue, receipts and the ledger; soft credit is recognition only and must never be added to it. A refund is a new reversing record, not an edit, and most vendors make staff fix the ledger separately once a gift is posted. How a refund affects pledges, receipts and soft credits is poorly documented, so a competitor should define it explicitly.

### Cited Findings

**Hard versus soft credit**
- Tax receipts and financial statements use hard credit only; soft credit is stewardship with no audit effect [T] — [Mason Consulting](https://themason-group.com/credit-where-credit-is-due/)
- RE report options for a $25 gift with one soft-credit recipient: donor only = $25; both at full amount = $50 total; both split evenly = two lines of $12.50, total $25. Each report chooses its own option [V] — [KB 41778](https://kb.blackbaud.com/articles/Article/41778)
- NPSP: household accounts leave out hard credit a contact gets through an organisational gift [V] — [Hard vs soft rollups](https://www.sforgdocs.com/npspdocs/en-gb/product_docs/ngo/npsp/install_configure_npsp/configure_npsp_features/hard_vs_soft_cred_rllps/topics/npsp-en-gb-hard-v-soft-cred-rollups). Contact totals update by nightly job unless a rollup is run [V] — [Matching gifts](https://www.sforgdocs.com/npspdocs/en-gb/product_docs/ngo/npsp/manage_donations/manage_other_gift_types/work_w_match_gifts/topics/npsp-en-gb-work-with-matching-gifts)
- Bloomerang, 2026-09-03: each soft credit is capped at the gift (or split segment) value, checked individually, not on the sum; older over-limit records fail only when edited [V] — [Release notes](https://help.bloomerang.com/en/articles/16058779-2026-bloomerang-crm-release-notes)
- Bloomerang: a soft credit used to pay down a pledge lowers the gift's *raised* total but not its *revenue*, to stop double counting [V] — [Soft credits](https://help.bloomerang.com/en/articles/12632409-add-or-edit-soft-credits)
- LGL: on a pledge, soft credit reaches the second person only as money arrives [V] — [Gift entry](https://help.littlegreenlight.com/article/99-gift-entry)

**DAF and matching gifts**
- Usual entry: sponsor (e.g. Fidelity Charitable) hard credit, advisor soft credit; thank the advisor with no receipt wording. Match: employer hard credit in its own record, employee soft credit; the employee's own gift is separate [T] — [MonkeyPod DAF](https://monkeypod.helpscoutdocs.com/article/448-how-to-record-a-donation-from-a-donor-advised-fund), [MonkeyPod soft credits](https://monkeypod.helpscoutdocs.com/article/489-learn-about-soft-credits), [LGL blog](https://www.littlegreenlight.com/blog/donor-advised-funds/). Some RE users instead hard-credit the advisor — [Doing Good Agency](https://www.doinggoodagency.com/daf_renxt/)
- Two-way automatic soft credit is a known trap: the advisor's personal gifts get credited to the DAF [T] — [AssociationSphere](https://support.associationsphere.com/support/solutions/articles/67000750570-donations-from-donor-advised-funds-using-soft-credits)

**Refund and correction**
- RE: posted gifts are locked; changes to amount or coding go through an adjustment [V][old] — [Gift Records Guide](https://help.blackbaud.com/docs/0/assets/guides/re/gifts.pdf)
- RE: returning card money and adjusting the gift are two separate steps; "Mark as Refunded" is only a label and moves no money; after a partial refund the amount kept becomes the new gift amount [V] — [KB 75287](https://kb.blackbaud.com/articles/Article/75287)
- Adjustment versus write-off: refunds and misapplied pledge payments are adjustments; balances the donor will not pay are write-offs [T] — [Prenger Solutions](https://prengersolutions.com/fundraising-insight/when-should-you-use-write-offs-vs-adjustments-in-raisers-edge-nxt/)
- Bloomerang: refund from inside the CRM updates the processor too; refund and original are two linked records; the donor is not told automatically [V] — [Refunds](https://help.bloomerang.com/en/articles/13456385-process-refund-and-edit-card-and-eft-payments), [Bulk update](https://help.bloomerang.com/en/articles/12632507-are-there-any-gifts-that-cannot-be-updated-with-a-bulk-update). Bulk delete returns no money and cannot be undone [V] — [Bulk delete](https://help.bloomerang.com/en/articles/12632672-bulk-delete-transactions)
- Virtuous: a refund needs a reason and creates a "Reversing Transaction" gift [V][possibly old] — [Managing transactions](https://support.virtuouscrm.com/en/articles/2247514-managing-transactions)
- Salesforce: a separate GiftRefund object exists [V] — [Objects](https://developer.salesforce.com/docs/industries/nonprofit-cloud/guide/npc-fundraising-standard-objects.html)
- Pledge effect: the only explicit source is an open-source CRM. Refunding 40 of 100 drops paid-to-date to 60, and a full refund turns a finished pledge Active and its instalment Scheduled again — [BarnCRM PR 520](https://github.com/Nonprofit-Collaborative/BarnCRM/pull/520)
- Ledger effect: DonorPerfect corrections after posting never reach QBO, so both systems are fixed by hand [V] — [QBO webinar](https://www.donorperfect.com/learning-center/on-demand-webinars/donorperfect-and-quickbooks/). LGL needs an unlock plus a manual QuickBooks fix [V] — [LGL](https://help.littlegreenlight.com/article/503-quickbooks-integration)
- Do not delete unfulfilled pledges; auditors use the history [T] — [business-software.com](https://www.business-software.com/blog/pledge-management-software/)

**US receipt rules**
- $250+: donor needs a written acknowledgement with cash amount or property description, whether goods/services were given, and their good-faith value (or an intangible-religious-benefit statement); due by the donor's filing date; year-end summaries may cover several gifts. No charity penalty for not issuing it — [IRS Pub. 1771, Rev. 11-2023](https://www.irs.gov/pub/irs-pdf/p1771.pdf), details partly via [Campai](https://www.campai.com/us/blog/donation-receipt/)
- Over $75 quid pro quo: charity must disclose. Trigger is the total payment: a $100 payment for a $40 ticket needs disclosure though $60 is deductible — [IRS Pub. 1771](https://www.irs.gov/pub/irs-pdf/p1771.pdf). Penalty $10 per contribution, $5,000 cap per event or mailing [T] — [Peters & Bandura CPA, Oct 2026](https://petersbandura.com/2026/10/22/donor-receipt-rules-year-end-giving-2026/)
- New for tax year 2026: non-itemisers may deduct up to $1,000 ($2,000 joint), cash only, not to DAFs; itemisers lose the first 0.5% of AGI [T] — [CPA-Fire](https://cpa-fire.com/blog/charitable-deduction-new-rules), [Manay CPA](https://www.manaycpa.com/charitable-giving-2026-changes/)
- Whether a stock receipt should show a value is disputed: no value ([The Nonprofit Guide](https://thenonprofitguide.com/questions/how-to-accept-stock-donations/)) versus mean price ([PRIDE Philanthropy](https://pridephilanthropy.com/blog/crypto-and-stock-gifts-made-simple-for-nonprofits)).

**Canada receipt rules**
- Mandatory fields include "official receipt for income tax purposes" statement, unique serial number, place and date of issue, charity name/address/registration number, donor name/address, date received, amount, advantage description and amount, eligible amount, authorised signature, CRA name and website — [Income Tax Regulations s. 3501](https://laws-lois.justice.gc.ca/eng/regulations/C.R.C.,_c._945/section-3501.html), list via [Whizi](https://whizi.io/tax/official-donation-receipt-requirements/)
- Split receipt: eligible amount = gift value − advantage value ($200 ticket − $80 benefits = $120). Ignore an advantage up to the lesser of $75 or 10%. Above 80%, donative intent is presumed absent, so no receipt [T] — [Charity Law Group](https://www.charitylawgroup.ca/charity-law-questions/guidelines-for-charitable-receipting-what-canadian-registered-charities-should-and-should-not-do), [Mercleo](https://mercleo.com/blog/cra-compliant-donation-receipts)
- Replacement: all mandatory fields, its own new serial number, the old serial number and a statement that it replaces the original; the charity's copy of the old one is kept and marked "cancelled" — [CRA](https://www.canada.ca/en/revenue-agency/services/charities-giving/charities/operating-a-registered-charity/issuing-receipts/correcting-replacing-official-donation-receipts.html), [s. 3501(4)](https://laws-lois.justice.gc.ca/eng/regulations/C.R.C.,_c._945/section-3501.html). Wrong date, cash amount, advantage or eligible amount makes a receipt spoiled (s. 3501(6)).
- Returning receipted property worth more than $50 needs a CRA filing within 90 days with a copy to the donor — [CRA CG-016](https://www.canada.ca/en/revenue-agency/services/charities-giving/charities/policies-guidance/guidance-016-qualified-donees-consequences-returning-donated-property.html)
- Vendor behaviour (Kindful, on Bloomerang's help site): users cannot control receipt sequence; a void creates no replacement automatically; voiding one gift cancels the donor's whole cumulative summary; the yearly export lists voids [V] — [CRA receipting](https://help.bloomerangkfl.com/en/articles/12696517-kindful-cra-receipting), [CRA summaries](https://help.bloomerangkfl.com/en/articles/12696399-kindful-cra-tax-summaries)
- Core Bloomerang's template reportedly fills the receipt number from the donor's account number, so two receipts could share one [T, partly the author's inference] — [SageKite](https://www.sagekite.com/blog/bloomerang-canada-outside-us)

### Inferences
Suggested rule set (synthesis, not any single vendor's documented behaviour):
1. One gift has exactly one legal donor. Sum of designation splits = gift amount. Revenue = hard credit only.
2. Each soft credit ≤ gift or split amount. Report raised, received and recognition as three separate figures; organisation totals never include soft credit.
3. A household total counts each gift once, whichever members hold hard or soft credit.
4. A refund is a linked negative record, with a reason, full or partial. It inherits the original's fund, campaign, appeal, pledge and instalment, reduces proportionally any soft credit, reopens the instalment and pledge, and updates campaign progress, retention and score inputs.
5. Receipt: US, issue a corrected acknowledgement. Canada, cancel and keep the old serial; for a partial refund issue a replacement that cites it; prompt for the return filing above $50.
6. Accounting: if unposted, drop from the batch; if posted, never edit, create a reversing line in the next open batch and keep both external IDs.
7. A write-off reduces the pledge balance only. It is not a refund, moves no cash and touches no receipt.
8. A DAF sponsor or matching company payment never yields a tax receipt to the advisor or employee.

### Gaps
- No vendor text found on what a refund does to soft credits, pledge balance (Bloomerang's article "Refund, Delete, or Edit Pledge Payments" exists but was not readable), an issued receipt, or a write-off already taken.
- Regulation text, the $75/10% and 80% tests, and US token-benefit amounts for 2026 need a direct read of CRA/IRS pages. Have a tax adviser confirm before coding.

## 4. Top complaints and why users switch

### Takeaway
Across products the repeated themes are reporting and filters that are hard to use, slow or downgraded support (especially after acquisitions), price rises and add-on charges at renewal, learning curve, and duplicates. Overall ratings are still high, so these are irritants more than universal failures.

### Cited Findings
- **RE NXT**: one customer reports a contract of about $4,700 more than doubling at auto-renewal — [G2](https://www.g2.com/products/blackbaud-raiser-s-edge-nxt/reviews). A Capterra reviewer: "we had to switch companies as soon as our contract ended" — [Capterra](https://capterra.com/p/247647/Blackbaud-Raiser-s-Edge-NXT/reviews/) (4.2 average, 416 reviews). Uncapped renewals put at 5–15% a year (Vendr data) — [business-software.com](https://www.business-software.com/nonprofit-management/raisers-edge-alternatives/). Competitors also attack the split between web and database views and contract lock-in (same source). G2's Summer 2024 grid gave it top market presence (99) and the lowest satisfaction (70) [old] — [G2 Research](https://research.g2.com/insights/g2s-summer-2024-grid-report-nonprofit-crm)
- **Bloomerang**: 4.7 from 1,287 reviews; search/filter is negative in 45% of 102 mentions, email design in 41% of 59; shared report lists are cluttered and easily overwritten — [Capterra](https://www.capterra.com/p/131207/Bloomerang/). 70% of those discussing customisation found it restrictive — [SelectHub](https://www.selecthub.com/non-profit-crm-software/bloomerang/)
- **Neon**: reporting among top cons — [G2](https://www.g2.com/products/neon-one-llc-neon-crm/reviews?qs=pros-and-cons); 7–10 day support replies and a $450 fee to move recurring donor data, single reviewers — [TrustRadius](https://www.trustradius.com/products/neon-crm/reviews/all); clunky events and ticketing — [Software Advice](https://www.softwareadvice.com/nonprofit/neoncrm-profile/reviews/)
- **Virtuous**: 4.3 from 281 reviews; slow support (10 tags) and learning curve (9); also customisation, pledge tracking, performance — [G2](https://www.g2.com/products/virtuous-crm/reviews?qs=pros-and-cons)
- **DonorPerfect**: 94% positive over 1,382 reviews; learning curve, extra cost for users/forms/automation, dated look — [Capterra](https://www.capterra.com/p/2698/DonorPerfect-Fundraising-Software/); 55% wanted cheaper or clearer add-on pricing, plus surprise logouts and manual duplicate cleanup — [SelectHub](https://www.selecthub.com/p/non-profit-crm-software/donorperfect/)
- **Bonterra**: loss of phone, chat and dedicated reps after acquisition — [Capterra](https://www.capterra.com/p/111128/Bonterra-Guided-Fundraising/reviews/?page=2) (4.6 from 935, many reviews pre-date the change). One unverified account of a $6,000 back-bill and lockout from donor data — [Software Advice](https://www.softwareadvice.com/nonprofit/network-for-good-profile/reviews/)
- **Salesforce**: admin workload and learning curve; "free" licences disputed — [Capterra](https://www.capterra.com/p/265078/Salesforceorg-Nonprofit-Cloud/reviews/). About 4.0–4.1 on G2 from 87 reviews — [G2](https://www.g2.com/compare/charitytracker-vs-salesforce-nonprofit-cloud)
- **LGL**: dated UI, no app, outside tools for email and payments — [AI Tools Bakery](https://aitoolsbakery.com/blog/little-green-light-review/)

### Inferences
- Switch triggers in the evidence are renewal price, support decline and admin burden, more than missing features.
- Cheap trust-builders: published pricing, renewal cap, full data export including recurring-payment tokens, no seat fees, filters people can read, and duplicate detection at import.

### Gaps
- No Reddit threads surfaced in two searches, so there is no first-hand r/nonprofit evidence here.
- Review excerpts are mostly undated and were not read in full. No data on how many organisations actually switch.
