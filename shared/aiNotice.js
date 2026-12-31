// What an owner is told before turning AI help on. Changing what is sent means changing this text and its version,
// which turns nothing off but is shown again the next time the settings are saved.
export const NOTICE_VERSION=1;
export const AI_NOTICE=Object.freeze([
 'When someone uses AI help, Wimblo sends the text needed for that request to Claude, an AI service run by Anthropic, a company in the United States.',
 'Drafting a note or email sends the person’s name, what you type, and for a thank-you the amount and date of their latest gift.',
 'Summaries and next steps send the person’s name, recent activity notes, task titles and recent gift amounts and dates that the person asking can already see.',
 'Finding people sends only the question. The help assistant sends only the question.',
 'Wimblo does not send the payment, password, email, phone, address or file information it holds. Email addresses and long card, account or phone numbers typed into notes are removed, but other things typed there, such as a street address, are sent: keep private details out of notes.',
 'Anthropic keeps what is sent for 30 days for safety checks. Wimblo does not keep the text of requests or answers.',
 'AI answers can be wrong. Nothing is saved or sent until a person reads it and does it themselves.'
]);
