// Membership status on UTC calendar days. MEMBERSHIP_STATUS_SQL states the same rule for the database reads.
// Dates are YYYY-MM-DD strings, so plain comparison orders them.
export const daysAfter=(end,day)=>Math.round((Date.parse(day)-Date.parse(end))/86400000);
export function membershipStatus({cancelled,startsOn,endsOn,graceDays},asOf){
 if(cancelled)return 'cancelled';
 if(asOf<startsOn)return 'scheduled';
 if(asOf<=endsOn)return 'active';
 return daysAfter(endsOn,asOf)<=graceDays?'grace':'lapsed';
}
export const membershipAccess=status=>status==='active'||status==='grace';
// A renewal starts the day after the last covered day, so coverage stays continuous. It stays open through the
// grace period, and on that first day even without one. Later than that needs a new enrollment.
export const renewalOpen=(endsOn,graceDays,asOf)=>daysAfter(endsOn,asOf)<=Math.max(1,graceDays);
