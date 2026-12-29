import {lower,resolveTerms} from '../../shared/organizationWording.js';

// One sentence per reason wimblo_crm_merge_review_v2 gives (partyMergeMigrations.js, migrations 83 to 85): what is wrong,
// then what to do. The source is the record that would be merged away. No names, ids or other record data.
// Each takes the workspace's plural word for the records' type, so a typed word never needs an article.
const SENTENCES=Object.freeze({
 NOT_ACTIVE:n=>`One of these two ${n} is not active. Set it to Active, then review again. A record that was already merged, or removed by reversing an import, cannot be merged.`,
 TYPE_MISMATCH:(n,t)=>`One record is listed under ${t.person} and the other under ${t.organization}. Only two records of the same type can be merged, so choose another duplicate.`,
 RECORD_INCOMPLETE:n=>`One of these two ${n} is missing required saved details. Leave both records as they are and ask Wimblo support to repair it.`,
 DECEASED_MISMATCH:n=>`Only one of these two ${n} is marked as deceased. Check which is right, use “Edit details” on the record that is wrong, then review again.`,
 RELATIONSHIP_ACTIVE:n=>`These two ${n} are linked to each other by an active relationship. End that relationship, then review again.`,
 PROFILE_LIMIT:n=>`Together these two ${n} have more than 50 different tags or more than 50 different lists. Remove some from either record, then review again.`,
 EVENT_REGISTRATION_CONFLICT:n=>`Both ${n} are booked on the same event, which is still open. Cancel one of the two bookings in Events, then review again.`,
 VOLUNTEER_SHIFT_CONFLICT:n=>`Both ${n} are signed up for volunteer shifts at overlapping times. Cancel one of the two signups in Volunteers, then review again.`,
 VOLUNTEER_ACCESS_ACTIVE:()=>`The source, the record you merge away, has self-service access to an open volunteer opportunity. Remove that access in Volunteers, or keep that record instead, then review again.`,
 MEMBERSHIP_OVERLAP:n=>`Both ${n} hold the same membership plan for dates that overlap. Cancel one of the two memberships in Membership, then review again.`,
 HOUSEHOLD_CONFLICT:n=>`Both ${n} are in different households. Remove one of them from their household, then review again.`,
 MEMBER_ACCESS_ACTIVE:()=>`The source, the record you merge away, has self-service membership access. Remove that access in Membership, or keep that record instead, then review again.`,
 MERGE_CHECK_INCOMPLETE:()=>'The database could not confirm that a merge would cover every kind of record. Do not merge yet; ask Wimblo support to check the database.'
});
const UNKNOWN='This merge is blocked for a reason this version of Wimblo does not recognize. Leave both records as they are and ask Wimblo support.';
const notReady=(module,n)=>`The ${module} records of these two ${n} cannot be merged yet. Leave both records as they are and ask Wimblo support.`;

// Every code the database gives is listed, known or not: a reason that is dropped would be a reason ignored.
export function mergeBlockers({codes,inventoryOk,partyType,organizationType,wording}){
 const words=resolveTerms(organizationType,wording),terms={person:lower(words.person.plural),organization:lower(words.organization.plural)};
 const noun=terms[partyType]??'records';
 let listed=(Array.isArray(codes)?codes:[]).map(String);
 // With two types, or a missing record, the deceased marks cannot be compared, and that sentence would be untrue.
 if(listed.includes('TYPE_MISMATCH')||listed.includes('RECORD_INCOMPLETE'))listed=listed.filter(code=>code!=='DECEASED_MISMATCH');
 if(inventoryOk!==true)listed.push('MERGE_CHECK_INCOMPLETE');
 if(!listed.length)listed.push('MERGE_UNAVAILABLE');
 return listed.map(code=>{
  const [,module]=/^MODULE_NOT_READY:([a-z]+)$/.exec(code)??[];
  return {code:code.slice(0,100),message:module?notReady(module,noun):Object.hasOwn(SENTENCES,code)?SENTENCES[code](noun,terms):UNKNOWN};
 });
}
