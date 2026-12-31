# Text messaging

Each workspace sends from its own Twilio account. Texting is off until an owner or administrator sets it up.

## Set up a workspace

1. In Twilio, buy a number that can send SMS, or create a Messaging Service (`MG...`).
2. In the United States, register for A2P 10DLC (or verify a toll-free number) before sending. Carriers block
   unregistered traffic. Other countries have their own sender rules.
3. In Wimblo, open **Workspace settings** and save the workspace's **time zone**; texting cannot be turned on without it.
   The screen shows UTC before anything is saved, and saving UTC unchanged stores nothing: a workspace that really runs
   on UTC picks another zone, saves, picks UTC and saves again.
   Then under **Texting**, enter the account SID, auth token and number or messaging
   service SID, then turn texting on. The token is stored encrypted and is never shown again.
4. Copy the incoming-message address shown on that screen into the number's "A message comes in" webhook in Twilio,
   method HTTP POST. With a Messaging Service, set it on the service instead. Delivery-status addresses are sent with
   each message and need no setup.

The server needs `MFA_ENCRYPTION_KEY` (already required in production) and `appOrigin` set to the public HTTPS
address Twilio can reach. Webhook signatures are checked against that exact address.

## Rules Wimblo enforces

- A text is sent only to a number whose latest answer is a recorded yes. Staff record it on the person's page, with how
  they know. The database checks again at the moment of sending.
- A reply of STOP (also STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT) withdraws consent, even when texting is off.
  START (also UNSTOP) restores it. HELP gets the workspace's help reply. When Twilio's own opt-out handling reports
  what it did (`OptOutType`), Wimblo follows that and sends no second reply.
- After a STOP, or Twilio reporting an opt-out, staff cannot record a new yes. Only the person's own START can.
  Staff can still record a no.
- Changing the token or account, or clearing them, keeps the previous pair so a STOP it signs is still recorded.
  It is believed for opting out only. Clearing both and then saving another account drops the older one.
- A reply from the inbox goes only to someone who still has that number on their record, is not held, inactive or
  deceased, and has agreed.
- If Twilio reports that a number opted out (error 21610), that is recorded as a withdrawal.
- Nothing is sent during quiet hours (21:00 to 09:00 unless changed, in the **workspace's** time zone, not the
  recipient's) or above the daily limit.
- Every campaign message ends with "Reply STOP to opt out." unless the text already says "reply STOP" or "text STOP".
- A message is recorded before Twilio is called. If Twilio does not answer, it shows as unconfirmed and is never sent
  again, so check the Twilio console before resending by hand.

## Where things are

- **Person page:** consent, sending and the history with that person. Texts also appear on the timeline.
- **Texts:** replies inbox (owner, administrator, staff) and campaigns (owner, administrator, with Marketing on).
  Campaigns use saved Marketing audiences and send while the screen is open; use **Continue sending** to resume.
- **Function switches:** "Text messaging" and "Text campaigns". Turning either off stops campaigns from sending; turning them off never stops
  STOP from working.
- The cost shown is an estimate from the price per message part entered in settings. Twilio's invoice is what counts.

## Backup and restore

Backups include settings, consent, campaigns and messages. A restored workspace has **texting off**, and messages that
had not been sent are closed as skipped, so a restore sends nothing by itself. The stored token opens only on a server
with the same `MFA_ENCRYPTION_KEY`; otherwise enter it again (saving with texting off is enough to record STOPs).

Answers given after the backup was taken are not in it. Before turning texting back on, search the Twilio message log
for STOP replies since the backup date and record each as a no. A database-level restore (for example point-in-time
recovery) does not switch texting off: turn it off by hand first.

Consent law (for example TCPA, CASL, GDPR/PECR) differs by place and by message type. Confirm what your consent
wording must say before the first campaign.
