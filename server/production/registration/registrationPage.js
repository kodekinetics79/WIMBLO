// The public registration page. Plain HTML from the server, in the look of the giving page.
import {escape,shell} from '../giving/givingPage.js';

const money=ticket=>new Intl.NumberFormat('en',{style:'currency',currency:ticket.currency,currencyDisplay:'code'}).format(ticket.priceMinor/10**ticket.currencyScale);
// The browser does not say the event's time zone, so it is shown in UTC and said so.
const when=value=>new Intl.DateTimeFormat('en',{dateStyle:'full',timeStyle:'short',timeZone:'UTC'}).format(new Date(value))+' UTC';
const page=(title,body,script='')=>shell(title,body,script,'/register/assets/give.css');

const choice=ticket=>`<label class="choice"><input type="radio" name="ticket" value="${escape(ticket.ticketTypeId)}" data-price="${ticket.priceMinor}"${ticket.available>0?'':' disabled'}> ${escape(ticket.name)}: ${ticket.priceMinor?escape(money(ticket)):'Free'}${ticket.available>0?'':' <span class="hint">Sold out</span>'}</label>`;

export const unavailableRegistrationPage=()=>page('Registration is not open','<p>Check the address, or ask the organization that gave it to you.</p>');
export const registeredPage=()=>page('Thank you',`<p>If you finished paying, your registration is on its way to the organization.</p>
<p>This page does not confirm the payment. Your bank or card statement shows it.</p>`);

export const confirmPlacePage=({slug})=>page('Confirm your place',`<noscript><p class="error">This page needs JavaScript to confirm your place. Turn it on and open the link in your email again.</p></noscript>
<p id="lead">Open the link in the email we sent you to confirm your place.</p>
<form id="confirm" data-slug="${escape(slug)}" hidden>
<p>Press the button to keep your place at the event.</p>
<button type="submit">Confirm my place</button>
</form>
<p id="problem" class="error" role="alert"></p>
<p id="done" role="status"></p>
<p><a href="/register/${escape(slug)}">Go to the event page</a></p>`,'<script src="/register/assets/confirm.js" defer></script>\n');

export function registrationPage({slug,name,location,startsAt,endsAt,tickets,confirmsByEmail=false}){
 const open=tickets.some(ticket=>ticket.available>0);
 return page(name,`<p>${escape(when(startsAt))} to ${escape(when(endsAt))}${location?'<br>'+escape(location):''}</p>
${open?'':'<p>This event is sold out.</p>\n'}<noscript><p class="error">This page needs JavaScript to register you. Turn it on and reload.</p></noscript>
<form id="register" novalidate data-slug="${escape(slug)}">
<p id="problem" class="error" role="alert"></p>
<p id="done" role="status"></p>
<fieldset class="field" aria-describedby="ticket-error">
<legend>Ticket</legend>
${tickets.map(choice).join('\n')}
<p class="error" id="ticket-error"></p>
</fieldset>
<div class="field">
<label for="name">Your name</label>
<input id="name" name="name" type="text" autocomplete="name" maxlength="200" required aria-describedby="name-error">
<p class="error" id="name-error"></p>
</div>
<div class="field">
<label for="email">Your email address</label>
<input id="email" name="email" type="email" autocomplete="email" maxlength="254" required aria-describedby="email-error">
<p class="error" id="email-error"></p>
</div>
<p class="hint">The organization holding the event receives your name and email address. Paid tickets are paid on Stripe’s secure page; Wimblo never sees your card details.</p>
${confirmsByEmail&&tickets.some(ticket=>ticket.priceMinor===0)?'<p class="hint">For a free ticket we email you a link. Your place is confirmed when you use it.</p>\n':''}<button type="submit"${open?'':' disabled'}>Register</button>
</form>`,'<script src="/register/assets/register.js" defer></script>\n');
}
