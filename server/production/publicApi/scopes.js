// What an API key may be allowed to do, and what a webhook may be told about. Shared with the settings screen.
export const SCOPES=Object.freeze([
 'people.read','people.write','organisations.read','organisations.write','households.read','households.write',
 'memberships.read','memberships.write','events.read','events.write','volunteers.read','volunteers.write',
 'pledges.read','pledges.write','gifts.read'
]);
export const WEBHOOK_EVENTS=Object.freeze([
 'person.created','person.updated','organisation.created','organisation.updated','household.changed','membership.changed',
 'event.changed','registration.changed','volunteer_shift.changed','volunteer_signup.changed','pledge.changed','gift.recorded','gift.changed'
]);
