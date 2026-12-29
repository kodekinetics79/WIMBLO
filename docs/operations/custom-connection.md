# Send donations to Wimblo from another system

A payment gateway, a form tool or a website that Wimblo has no connector for can send its donations in. Each one waits under Payments, Online giving, in "Reported by another system". Wimblo does not check that the money arrived. Nothing becomes a gift, reaches the books or gets a receipt until an owner or administrator records it, and the gift's reference then reads "Reported by" with the system and its ID.

## Before you start

- Core, Payments and Fundraising are on, and Fundraising has its currency set.
- An owner issues a credential under Workspace connection. It is shown once and works for 90 days. Rotating or revoking it stops the old one at once.
- The owner then chooses **Allow donations** there. Without it the credential only reads, and donations get 403. Every new credential starts without it, so allow it again after rotating.
- The same credential also reads active relationship summaries. Keep it on a server, never in a web page or an app.

## The request

`POST https://<your Wimblo address>/api/v1/donations`, at most 8192 bytes of JSON, with exactly these fields:

| Field | Value |
| --- | --- |
| `id` | The other system's ID for this donation: 1 to 100 printable ASCII characters, no spaces |
| `source` | The name of the other system, up to 80 characters. Staff see it. Keep it the same for every donation |
| `donorName` | Up to 200 characters |
| `donorEmail` | An email address |
| `amountMinor` | A whole number of hundredths: 25.00 is `2500` |
| `currency` | The workspace's currency, such as `USD` |
| `paymentMethod` | `credit_card`, `ach`, `check` or `cash` |
| `donatedAt` | Date, time and offset, such as `2026-12-28T15:04:05Z`. Not before 2000 or in the future |

| Header | Value |
| --- | --- |
| `Wimblo-Key` | The credential without its last full stop and what follows it |
| `Wimblo-Timestamp` | The current Unix time in seconds. It may differ from Wimblo's clock by 5 minutes |
| `Wimblo-Signature` | HMAC-SHA256 of the timestamp, a full stop and the exact body, keyed with the whole credential, in lowercase hexadecimal |

## Example

Node.js, with the address in `WIMBLO_URL` and the credential in `WIMBLO_CREDENTIAL`:

```js
import {createHmac} from 'node:crypto';

const credential = process.env.WIMBLO_CREDENTIAL;
const body = JSON.stringify({
  id: 'txn-1001', source: 'Acme Forms', donorName: 'Sam Lee', donorEmail: 'sam@example.org',
  amountMinor: 2500, currency: 'USD', paymentMethod: 'credit_card', donatedAt: '2026-12-28T15:04:05Z'
});
const timestamp = String(Math.floor(Date.now() / 1000));
const response = await fetch(process.env.WIMBLO_URL + '/api/v1/donations', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Wimblo-Key': credential.slice(0, credential.lastIndexOf('.')),
    'Wimblo-Timestamp': timestamp,
    'Wimblo-Signature': createHmac('sha256', credential).update(timestamp + '.' + body).digest('hex')
  },
  body
});
console.log(response.status, await response.json());
```

Sign the text you send. If a library writes the JSON again after signing, the signature no longer matches.

## Answers

| Status | Meaning | What to do |
| --- | --- | --- |
| 201 | Taken. `donationId` is Wimblo's ID | Nothing |
| 200 | Already taken, with the same details (`replayed` is true). `status` is `dismissed` if staff chose not to record it | Nothing |
| 400 `DONATION_INVALID` | A field is missing, extra or wrong. `field` names it when it can | Correct it |
| 401 `INVALID_CREDENTIAL` | The credential, signature or time is wrong, or the credential was rotated, revoked or has expired | Check the clock and the credential |
| 403 `DONATIONS_NOT_ALLOWED` | The credential is right, but it may not send donations | Ask an owner to allow it under Workspace connection |
| 409 `DONATION_CONFLICT` | This `id` and `source` were sent before with other details. The first report stands | Ask staff to compare the two |
| 413 | The body is too large | Send only the fields above |
| 429 | More than 120 requests from one address in 5 minutes | Wait as long as `Retry-After` says, then send again |
| 503 `DONATIONS_UNAVAILABLE` | A module is off, Fundraising has no currency, or Wimblo is busy | Send again later |

If no answer comes, sign the same donation with a new timestamp and send it again. It is kept only once.

A report cannot be changed or withdrawn, and a refund in the other system does not reach Wimblo. Staff dismiss a wrong report, which keeps it for good and also covers the same donation sent again, or correct the gift under Fundraising.
