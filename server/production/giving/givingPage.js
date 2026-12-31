// The public giving page. Plain HTML from the server: its script and styles are files, so the content security policy holds.
const ENTITIES={'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'};
export const escape=value=>String(value).replace(/[&<>"']/g,char=>ENTITIES[char]);
const money=(minor,currency)=>new Intl.NumberFormat('en',{style:'currency',currency,currencyDisplay:'code'}).format(minor/100);

export const shell=(title,body,script='',css='/give/assets/give.css')=>`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<link rel="stylesheet" href="${css}">
${script}</head>
<body>
<main>
<h1>${escape(title)}</h1>
${body}
</main>
</body>
</html>
`;

export const unavailablePage=()=>shell('This giving page is not available','<p>Check the address, or ask the organization that gave it to you.</p>');
export const manageDownPage=()=>shell('Monthly gifts cannot be opened just now','<p>Nothing about your gift has changed. Please try again in a few minutes, or ask the organization to stop it for you.</p>');
const manage=slug=>`<a href="/give/${escape(encodeURIComponent(slug))}/manage">Manage or stop a monthly gift</a>`;
// With a slug for someone who chose to give every month.
export const thanksPage=(slug=null,provider='stripe')=>shell('Thank you',`<p>If you finished paying, your gift is on its way to the organization.</p>
<p>This page does not confirm the payment. Your bank or card statement shows it.</p>`+(slug===null?'':`
<p>The same amount is taken every month until you stop it. You can do that at any time: ${manage(slug)}. ${provider==='paypal'?'You sign in to your PayPal account there.':'Stripe emails you a link to sign in.'}</p>`));

export const unfinishedPage=slug=>shell('Your gift is not finished',`<p>PayPal did not confirm the payment. Check your PayPal account before you try again.</p>
<p><a href="/give/${escape(encodeURIComponent(slug))}">Back to the giving page</a></p>`);
export const manageChoicePage=slug=>{
 const address=`/give/${escape(encodeURIComponent(slug))}/manage`;
 return shell('Manage a monthly gift',`<p>How did you give?</p>
<p><a href="${address}?with=card">By card</a></p>
<p><a href="${address}?with=paypal">With PayPal</a></p>`);
};

const payWith=`<fieldset class="field">
<legend>Pay with</legend>
<label class="choice"><input type="radio" name="payWith" value="card" checked> Card or another method (Stripe)</label>
<label class="choice"><input type="radio" name="payWith" value="paypal"> PayPal</label>
</fieldset>
`;
const intro={stripe:'Give by card or another method on Stripe’s secure payment page. Wimblo never sees your card details.',
 paypal:'Give with PayPal on PayPal’s own page. Wimblo never sees your payment details.',
 both:'Give by card or with PayPal on a secure payment page. Wimblo never sees your payment details.'};

const often=`<fieldset class="field">
<legend>How often</legend>
<label class="choice"><input type="radio" name="frequency" value="once" checked> Once</label>
<label class="choice"><input type="radio" name="frequency" value="monthly" aria-describedby="monthly-hint"> Every month</label>
<p class="hint" id="monthly-hint">Every month: the amount is taken today and then every month until you stop it.</p>
</fieldset>
`;

export function givingPage({slug,title,currency,minimumMinor,maximumMinor,offerMonthly,providers=['stripe']}){
 const both=providers.length>1;
 return shell(title,`<p>${intro[both?'both':providers[0]]}</p>
<noscript><p class="error">This page needs JavaScript to take you to the payment page. Turn it on and reload.</p></noscript>
<form id="give" novalidate data-slug="${escape(slug)}" data-minimum="${minimumMinor}" data-maximum="${maximumMinor}">
<p id="problem" class="error" role="alert"></p>
<div class="field">
<label for="amount">Amount (${escape(currency)})</label>
<p class="hint" id="amount-hint">Between ${escape(money(minimumMinor,currency))} and ${escape(money(maximumMinor,currency))}. For example 25 or 25.50.</p>
<input id="amount" name="amount" type="text" inputmode="decimal" autocomplete="off" required aria-describedby="amount-hint amount-error">
<p class="error" id="amount-error"></p>
</div>
${offerMonthly?often:''}${both?payWith:''}<div class="field">
<label for="donorName">Your name</label>
<input id="donorName" name="donorName" type="text" autocomplete="name" maxlength="200" required aria-describedby="donorName-error">
<p class="error" id="donorName-error"></p>
</div>
<div class="field">
<label for="donorEmail">Your email address</label>
<input id="donorEmail" name="donorEmail" type="email" autocomplete="email" maxlength="254" required aria-describedby="donorEmail-error">
<p class="error" id="donorEmail-error"></p>
</div>
<p class="hint">The organization you are giving to receives your name and email address with your gift.</p>
<button type="submit">Continue to payment</button>
</form>
<p>${manage(slug)}</p>`,'<script src="/give/assets/give.js" defer></script>\n');
}

// The unsubscribe page shares the look. Giving may be off, so its styles are served under its own path.
const unsubscribeShell=(title,body)=>shell(title,body,'','/unsubscribe/assets/give.css');
export const unsubscribePage=({senderName})=>unsubscribeShell('Stop these emails?',`<p>You will get no more campaign emails from ${escape(senderName)} at this address. Receipts and answers to your own questions can still reach you.</p>
<form method="post"><button type="submit">Stop emailing me</button></form>`);
export const unsubscribedPage=({senderName})=>unsubscribeShell('You are unsubscribed',`<p>${escape(senderName)} will not send campaign emails to this address any more. A message that was already on its way may still arrive.</p>`);
export const unsubscribeMissingPage=()=>unsubscribeShell('This link does not work','<p>Check that you opened the whole link, or reply to the email and ask to be taken off the list.</p>');
