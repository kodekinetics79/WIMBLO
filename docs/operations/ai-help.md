# AI help

Drafts, summaries and suggestions from Claude, Anthropic's model. It never sends, saves or changes a record: a person
reads the answer and acts on it.

## Setting it up on the service

Set these on the **web** service only. The worker never calls the provider.

| Setting | Value |
|---|---|
| `ANTHROPIC_API_KEY` | Required. Unset means AI help is not available to any workspace. Keep it in the host's secret settings, never in a file. |
| `AI_MODEL` | Optional. A Claude model ID. The default is `claude-opus-5-6`. |
| `AI_MONTHLY_CEILING` | Optional. The most requests any one workspace can make in a calendar month (UTC). Default 1000, 1 to 100000. |

`render.yaml` does not set any of them; add them to the web service by hand. Schema 110 must be in place first.

Before setting the key:

- The default model needs the Anthropic organization to allow 30-day data retention. It does not work under zero data
  retention; set `AI_MODEL` to a model your agreement covers.
- Anthropic bills each request to the key's account. The ceiling limits the count of requests, not the cost in money.
  Set a spend limit in the Anthropic Console too.
- Review Anthropic's commercial terms and data-processing terms, and name Anthropic as a processor where your privacy
  notice requires it.

## Turning it on for a workspace

AI help is off for every workspace. The owner opens **AI help**, reads what is sent, ticks the box and turns it on, and
sets a monthly limit (200 to start with). Administrators and the owner see usage by month and by person. Turning it off
stops the next request. It can also be switched off per workspace with the `core.assistant` function switch.

## What it does

| Where | Action | What is sent |
|---|---|---|
| A person or organization's page | Draft a thank-you | Name, what was typed, the latest gift's amount and date |
| A person or organization's page | Draft an email | Name and what was typed |
| A person or organization's page | Summarise history, Suggest next steps | Name, up to 15 activity notes, 10 task titles, 5 gifts (amount and date) |
| Lists & views | Ask in plain words | The question only. The answer is turned into the screen's own filters, shown before they are used |
| AI help | Ask how to use Wimblo | The question and a built-in guide (`server/production/ai/helpGuide.js`); no workspace data |

The wording the owner accepts is in `shared/aiNotice.js`. If what is sent changes, change that text and its version.

## Limits on what it can see and do

- Records are read through the same services as the screens, as the signed-in person, with the same tenant isolation.
  If someone cannot see gifts, no gift is sent.
- Email addresses, numbers of nine or more digits (cards, accounts, phones) and text such as "password: ..." are
  removed from notes before sending, and notes are cut to 500 characters. This is a safety net, not a guarantee.
  Shorter phone numbers, street addresses and anything else typed into a note are sent. What a person types into the
  purpose or question boxes is sent as typed.
- Text from records is marked as untrusted data. The model has no tools, so nothing it reads can make it do anything.
  An answer can still be wrong or influenced by what a note says, which is why a person checks it.
- No SQL is produced or run from a question. Only the type, name, tag and list filters can come back.

## What is stored

- `ai_settings`: on or off, the monthly limit, the notice version and who last changed it.
- `ai_usage`: who, which action, the result, token counts and time. No request or answer text. Rows are kept and are
  part of workspace backups.
- The audit trail records each settings change (`ai.settings.changed`).

Failed requests (the provider could not be reached) do not count against the monthly limit. Refused or unusable
answers do, because they are billed. Each person can make 20 AI requests in 5 minutes.

## When something goes wrong

| Message | Cause and what to do |
|---|---|
| AI help is not set up on this service yet, or not set up correctly | No key, a rejected key, or the key lacks access to the model. Check the web service settings. |
| AI help is off | The owner has not turned it on. |
| This workspace has used all its AI help for this month | Raise the workspace limit or `AI_MONTHLY_CEILING`, or wait for the next month. |
| AI help is busy / took too long / could not be reached | Provider rate limit, overload or network. Try again. |
| AI help would not answer this request | The provider refused it. Word it differently. |
