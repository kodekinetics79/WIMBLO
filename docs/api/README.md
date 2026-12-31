# Wimblo CRM API

Version 1. JSON over HTTPS, under `https://<your Wimblo address>/api/v1`.
The machine-readable description is [openapi.json](openapi.json) (OpenAPI 3.1), also served at `/api/v1/openapi.json`.

## Keys

An owner or administrator makes a key under Settings, "Connect other software". The key is shown once; Wimblo keeps only a hash.

```
curl https://<address>/api/v1/people -H "Authorization: Bearer wmk1...."
```

- Send the key from a server. A request that carries a browser cookie is refused, and browsers on other sites cannot call the API.
- A key acts as the person who made it. It stops working when it expires, is turned off, or that person is no longer an active owner or administrator.
- A key is turned off for good when its maker's role or access changes (a promotion counts too), when their password or sign-in verification changes, or when they choose to sign out everywhere. Make a new one afterwards. Suspending the whole workspace only pauses its keys.
- What a key changes is recorded against the person who made it, with the key's ID.
- A workspace can have 25 keys that are not turned off.

### Scopes

`people`, `organisations`, `households`, `memberships`, `events`, `volunteers`, `pledges` each have `.read` and `.write`. `gifts` has `gifts.read` only. A `.write` scope also reads.

The API cannot record, change, refund or delete money. A pledge is a promise, not a payment. To report a donation taken elsewhere, use the workspace connection's `POST /api/v1/donations`, where a person checks it before it becomes a gift.

## Answers

A single record is `{"data": {...}}`. A list is `{"data": [...], "nextCursor": "..."}`.

### Paging

Lists take `limit` (1 to 100, default 50) and `cursor`. Pass back `nextCursor` unchanged, with the same filters, until it is `null`. A cursor works only for the list, filters and workspace it came from. `/memberships` and `/membership-plans` have pages of 25; `/memberships` takes no `limit`.

`/people` and `/organisations` take `updatedAfter` (an ISO 8601 time) to fetch what changed. Searching by name or email is not offered, so that personal details never travel in web addresses. Records folded into another by a merge leave the list; reading one by ID answers with `"merged": true`.

### Errors

`{"error": "...", "code": "..."}`, sometimes with `fields`, the names of the fields at fault. Values you sent are never repeated.

| Status | Codes | Meaning |
| --- | --- | --- |
| 400 | `INVALID_INPUT`, `IDEMPOTENCY_KEY_REQUIRED` | Check the request. Unknown fields are refused. |
| 401 | `INVALID_CREDENTIAL` | Missing, wrong, expired or turned-off key. |
| 403 | `INSUFFICIENT_SCOPE`, `FUNCTION_OFF`, `FUNCTION_READ_ONLY`, `MODULE_UNAVAILABLE` and others | The key, or the workspace's settings, do not allow this. |
| 404 | `NOT_FOUND` | No such record in this workspace. |
| 409 | `CONFLICT`, `CONFLICT_REFUSED`, `PARTY_MERGED` | A rule refused it, for example a duplicate email, or the record changed since you read it. |
| 429 | `RATE_LIMITED` | Wait the number of seconds in `Retry-After`. |
| 503 | | Try again later. |

### Limits

Each key may make 120 requests a minute, and each network address 600. Bodies are limited to 64 KB.

## Creating safely

Every `POST` that creates something needs an `Idempotency-Key` header holding a new UUID. For people, organisations, contact details, households and pledges that UUID becomes the new record's ID; for memberships, events and volunteering it identifies the request. If you get no answer, send the same request with the same key: nothing is made twice.

## Changing safely

Changes need the `version` you last read, as `expectedVersion`. If someone changed the record meanwhile you get 409: read it again and decide. Corrections to people and organisations also need a `reason` of at least 10 characters, which is kept in the record's history.

An email or phone number can be what someone signs in with, so the API never adds, corrects, restores or makes primary either one on a record that already exists; staff do that on screen. A new person or organisation may be created with them, and a key may still retire one.

Internal notes, staff reasons and staff identities are left out of every answer.

Duplicate rules: an email or phone number that is already on another record is refused. A person with the same name as an existing one is added only if you send an email or phone number that tells them apart. Two organisations cannot share a name.

## Switches and modules

If an owner or the platform turns a function off or read-only, or a module is off or suspended, the API follows the screen: a suspended module can still be read. "Outside connections" off stops the whole API and holds back webhooks. Whatever the switches say, an owner or administrator can still see keys and webhooks, turn off a key, and turn off or remove a webhook.

## Webhooks

An owner or administrator adds up to 10 web addresses and chooses the events: `person.created`, `person.updated`, `organisation.created`, `organisation.updated`, `household.changed`, `membership.changed`, `event.changed`, `registration.changed`, `volunteer_shift.changed`, `volunteer_signup.changed`, `pledge.changed`, `gift.recorded`, `gift.changed`.

The address must be `https://` on port 443 or 8443, with a public domain name. Addresses that resolve to private, local or reserved networks are refused each time a message is sent, and redirects are not followed.

```
POST /your/path
Content-Type: application/json
Wimblo-Event: person.created
Wimblo-Delivery: 5b0c...
Wimblo-Signature: t=1767139200,v1=6f1a...

{"id":"5b0c...","type":"person.created","createdAt":"2026-12-31T00:00:00.000Z","workspaceId":"...","data":{"id":"..."}}
```

Messages carry IDs only. Read the record with your key. `data` may also hold `partyId`, `eventId`, `opportunityId` or `shiftId`.

### Checking the signature

Compute HMAC-SHA256, using the whole `whsec_...` secret as the key, over the value of `t`, a full stop and the exact body bytes. Compare it with `v1` in constant time, and refuse a `t` more than five minutes old.

```js
import {createHmac,timingSafeEqual} from 'node:crypto';
function genuine(secret,header,rawBody){
 const [,t,v1]=/^t=(\d+),v1=([0-9a-f]{64})$/.exec(header)??[];
 if(!t||Math.abs(Date.now()/1000-Number(t))>300)return false;
 return timingSafeEqual(Buffer.from(v1,'hex'),createHmac('sha256',secret).update(`${t}.${rawBody}`).digest());
}
```

### Delivery and retries

- Answer with any 2xx within 10 seconds. Anything else is a failure. Messages for one workspace are sent side by side, a few at a time, and sending to slow addresses never holds up other work.
- At most 3 test messages can be waiting for one address.
- A failed message is tried again after 1 minute, 5 minutes, 30 minutes, 2 hours, 6 hours, 12 hours and 24 hours, then marked failed. It can be sent again from the delivery log.
- After 20 failures in a row the webhook is turned off.
- Delivery is at least once and not in order. Use `id` to ignore repeats, and read the record to learn its current state.
- The log keeps 30 days.

**Sending needs the background worker** (`PROCESS_ROLE=worker`, `Wimblo_CRM_Worker` in `render.yaml`). Changes are queued as they happen, but nothing leaves until the worker runs. The API itself needs only the web service.

After a restore from backup, keys do not work and webhooks are off: make new keys, and turn webhooks on again.
