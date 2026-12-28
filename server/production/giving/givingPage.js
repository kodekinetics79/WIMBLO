// The public giving page. Plain HTML from the server: its script and styles are files, so the content security policy holds.
const ENTITIES={'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'};
const escape=value=>String(value).replace(/[&<>"']/g,char=>ENTITIES[char]);
const money=(minor,currency)=>new Intl.NumberFormat('en',{style:'currency',currency,currencyDisplay:'code'}).format(minor/100);

const shell=(title,body,script='')=>`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<link rel="stylesheet" href="/give/assets/give.css">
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
export const thanksPage=(slug=null)=>shell('Thank you',`<p>If you finished paying, your gift is on its way to the organization.</p>
<p>This page does not confirm the payment. Your bank or card statement shows it.</p>`+(slug===null?'':`
<p>The same amount is taken every month until you stop it. You can do that at any time: ${manage(slug)}. Stripe emails you a link to sign in.</p>`));

const often=`<fieldset class="field">
<legend>How often</legend>
<label class="choice"><input type="radio" name="frequency" value="once" checked> Once</label>
<label class="choice"><input type="radio" name="frequency" value="monthly" aria-describedby="monthly-hint"> Every month</label>
<p class="hint" id="monthly-hint">Every month: the amount is taken today and then every month until you stop it.</p>
</fieldset>
`;

export function givingPage({slug,title,currency,minimumMinor,maximumMinor,offerMonthly}){
 return shell(title,`<p>Give by card or another method on Stripe’s secure payment page. Wimblo never sees your card details.</p>
<noscript><p class="error">This page needs JavaScript to take you to the payment page. Turn it on and reload.</p></noscript>
<form id="give" novalidate data-slug="${escape(slug)}" data-minimum="${minimumMinor}" data-maximum="${maximumMinor}">
<p id="problem" class="error" role="alert"></p>
<div class="field">
<label for="amount">Amount (${escape(currency)})</label>
<p class="hint" id="amount-hint">Between ${escape(money(minimumMinor,currency))} and ${escape(money(maximumMinor,currency))}. For example 25 or 25.50.</p>
<input id="amount" name="amount" type="text" inputmode="decimal" autocomplete="off" required aria-describedby="amount-hint amount-error">
<p class="error" id="amount-error"></p>
</div>
${offerMonthly?often:''}<div class="field">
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
