// Migration 112: a giving page's daily limit counts gifts that were paid, and unpaid ones only for the hour after they
// started. Anyone can start a checkout and leave, so counting every start for a day let a stranger close the page.
// The count still runs behind the workspace write gate, so gifts that arrive together cannot pass the limit.
import {driftCheck,patchFunction,repin} from './partyMergeMigrations.js';

const donations=at=>`AND d.monthly_id IS NULL AND d.reserved_at>${at}-interval '24 hours')`;
const monthly=at=>`AND m.started_at>${at}-interval '24 hours')>=page.daily_limit`;
const paidOrRecent=(name,at)=>[
 patchFunction(name,donations(at),`AND d.monthly_id IS NULL AND d.reserved_at>${at}-interval '24 hours'
     AND (d.status<>'reserved' OR d.reserved_at>${at}-interval '1 hour'))`),
 patchFunction(name,monthly(at),`AND m.started_at>${at}-interval '24 hours'
     AND (m.state<>'started' OR m.started_at>${at}-interval '1 hour'))>=page.daily_limit`)
];

export const givingDailyLimitMigrations=migration=>[
 migration(112,'giving-daily-limit-paid-or-recent',[
  driftCheck('the giving daily limit'),
  ...paidOrRecent('public.wimblo_crm_online_donation_guard()','NEW.reserved_at'),
  ...paidOrRecent('public.wimblo_crm_monthly_gift_guard()','NEW.started_at'),
  repin(112)
 ])
];
