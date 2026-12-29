// Migration 104: people waiting for a full ticket type no longer count against the whole event in the public count and the
// public sign-up, so an event cannot read as sold out while places are empty. A person waiting still counts while their
// ticket type has room, so the public never passes them. Staff registration and promotion count taken places only, as before.
import {seatHeld} from './eventRegistrationMigrations.js';
import {driftCheck,patchFunction,repin} from './partyMergeMigrations.js';

// For each ticket type: the places taken, plus those waiting for as long as the type has room for them.
const claimed=(tenant,event)=>`(SELECT coalesce(sum(greatest(q.seated,least(q.asked,y.capacity))),0)::integer FROM public.event_ticket_types y
    CROSS JOIN LATERAL (SELECT count(*) FILTER (WHERE z.status<>'waitlisted') AS seated,count(*) AS asked FROM (
      SELECT status FROM public.event_registrations
       WHERE tenant_id=y.tenant_id AND event_id=y.event_id AND ticket_type_id=y.ticket_type_id AND status<>'cancelled'
      UNION ALL SELECT status FROM public.event_online_registrations
       WHERE tenant_id=y.tenant_id AND event_id=y.event_id AND ticket_type_id=y.ticket_type_id AND ${seatHeld}) z) q
    WHERE y.tenant_id=${tenant} AND y.event_id=${event})`;
// The sign-up check. The same condition also guards a late payment, which already counts taken places only.
const signUp=total=>`SELECT * INTO held FROM public.wimblo_crm_event_online_seats(NEW.event_id,NEW.ticket_type_id,NULL);
   IF ${total}>=event.capacity`;

export const eventWaitlistCapacityMigrations=migration=>[
 migration(104,'crm-event-waitlist-capacity',[
  driftCheck('event waiting list capacity'),
  patchFunction('public.wimblo_crm_event_page(text)','e.capacity-r.total-o.total',`e.capacity-${claimed('e.tenant_id','e.event_id')}`),
  patchFunction('public.wimblo_crm_event_online_guard()',signUp('taken.total+held.total'),signUp(claimed('NEW.tenant_id','NEW.event_id'))),
  repin(104)
 ])
];
