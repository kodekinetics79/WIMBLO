// What an owner is told before turning AI help on. Changing what is sent means changing this text and its version,
// which turns nothing off, but the next save of the settings needs the box ticked again.
export const NOTICE_VERSION=2;
export const AI_NOTICE=Object.freeze([
 'When someone uses AI help, Wimblo sends the text needed for that request to Claude, an AI service run by Anthropic, a company in the United States.',
 'Drafting a note or email sends the person’s name, what you type, and for a thank-you the amount, date and type of their latest gift (money, goods or services, grant, fee and so on).',
 'Summaries and next steps send the person’s name, recent activity notes and their dates, task titles, status and due dates, and the amounts, dates and types of recent gifts that the person asking can already see.',
 'Finding people sends only the question. The help assistant sends only the question.',
 'Wimblo does not send the payment, password, email, phone, address or file information it holds. We try to remove email addresses and long card, account or phone numbers typed into notes, but this can miss some, and other things typed there, such as a street address, are sent: keep private details out of notes. What you type into AI help itself is sent as you type it.',
 'Anthropic keeps what is sent for 30 days for safety checks. Wimblo does not keep the text of requests or answers.',
 'AI answers can be wrong. Nothing is saved or sent until a person reads it and does it themselves.'
]);
