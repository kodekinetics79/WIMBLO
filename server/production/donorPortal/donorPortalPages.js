// The donor's pages. Plain HTML from the server, styled like the giving page, so the content security policy holds.
import {escape,shell} from '../giving/givingPage.js';

const money=(minor,currency)=>new Intl.NumberFormat('en',{style:'currency',currency,currencyDisplay:'code'}).format(minor/100);
// Giving may be off, so the shared styles are served under the portal's own path.
const portalPage=(title,body,script='')=>shell(title,body,script,'/donor/assets/give.css');

export const missingPortalPage=()=>portalPage('This donor page is not available','<p>Check the address, or ask the organization that gave it to you.</p>');

export const signInPage=({name,slug},{problem=''}={})=>portalPage(name,`<p>See your gifts and receipts. Enter the email address you give with and we will send you a link to sign in. There is no password.</p>
<p id="problem" class="error" role="alert">${escape(problem)}</p>
<form method="post" action="/donor/${escape(slug)}/link">
<div class="field">
<label for="email">Your email address</label>
<input id="email" name="email" type="email" autocomplete="email" maxlength="254" required>
</div>
<button type="submit">Email me a sign-in link</button>
</form>
<form id="finish" method="post" action="/donor/${escape(slug)}/session" hidden>
<input type="hidden" name="token">
<p>Your link is ready.</p>
<button type="submit">Sign in</button>
</form>
<noscript><p class="error">Opening an emailed link needs JavaScript. Turn it on and open the link again.</p></noscript>`,'<script src="/donor/assets/portal.js" defer></script>\n');

export const linkSentPage=({name,slug})=>portalPage(name,`<p>Check your email. If this address is on our records, a sign-in link is on its way. It works once and ends after 15 minutes.</p>
<p>Nothing after a few minutes? Check your spam folder, then wait 15 minutes and ask again. If it still does not arrive, contact ${escape(name)}.</p>
<p><a href="/donor/${escape(slug)}">Back</a></p>`);
export const badLinkPage=({name,slug})=>portalPage(name,`<p role="alert">This sign-in link has been used or has ended.</p>
<p><a href="/donor/${escape(slug)}">Ask for a new link</a></p>`);
export const failedPage=({name,slug},message)=>portalPage(name,`<p role="alert">${escape(message)}</p>
<p><a href="/donor/${escape(slug)}">Back</a></p>`);

const list=(items,empty)=>items.length?`<ul>${items.join('')}</ul>`:`<p>${empty}</p>`;
const post=(action,label)=>`<form method="post" action="${escape(action)}"><button type="submit">${escape(label)}</button></form>`;
const STATE={active:'Every month',failing:'Every month. The last payment did not go through.',stopped:'Stopped'};

export function dashboardPage({name,slug},data){
 const at=`/donor/${slug}`;
 const monthly=data.monthly.map(gift=>`<li><p>${escape(money(gift.amountMinor,gift.currency))}, ${escape(gift.title)}. ${STATE[gift.state]}</p>${gift.state!=='stopped'&&data.canStopMonthly
  ?post(`${at}/monthly/${gift.monthlyId}/stop`,`Stop the ${money(gift.amountMinor,gift.currency)} monthly gift`):''}${gift.state!=='stopped'&&!data.canStopMonthly?`<p class="hint">To stop it, contact ${escape(name)}.</p>`:''}</li>`);
 const gifts=data.gifts.map(gift=>`<li>${escape(gift.date)}: ${escape(money(gift.amountMinor,gift.currency))}${gift.refunded?' (refunded)':''}</li>`);
 const receipts=data.receipts.map(r=>`<li><a href="${escape(`${at}/receipts/${r.kind}/${r.id}.pdf`)}">Receipt ${escape(r.number)}</a> ${escape(money(r.amountMinor,r.currency))}, ${r.year?`for ${escape(r.year)}`:`issued ${escape(r.issuedOn)}`}</li>`);
 const choices=data.emails&&[data.emails.canAllow&&`Yes applies to ${data.email}.`,data.emails.canStop&&'Stop applies to every email address we have for you.'].filter(Boolean).join(' ');
 const emails=data.emails?`<p>${data.emails.held?`${escape(name)} has marked your record "do not contact".`
   :data.emails.allowed?'You agreed to get email from us.':data.emails.stopped?'You asked us not to email you.':'You have not told us whether we may email you.'}</p>
${choices?`<p class="hint">${escape(choices)}</p>\n`:''}${data.emails.canAllow?post(`${at}/email/allow`,'Yes, email me'):''}${data.emails.canStop?post(`${at}/email/stop`,'Stop emailing me'):''}`
  :`<p>Contact ${escape(name)} to change your email choices.</p>`;
 return portalPage(name,`<p>Signed in as <strong>${escape(data.email)}</strong></p>
${post(`${at}/sign-out`,'Sign out')}
<h2>Monthly gifts</h2>
${list(monthly,'You have no monthly gifts here.')}
<h2>Your giving</h2>
${data.known?list(gifts,'No gifts are recorded yet.'):`<p>We cannot match this address to one giving record. Contact ${escape(name)} to see your history and receipts.</p>`}
${data.known?`<h2>Receipts</h2>\n${list(receipts,'No receipts have been issued yet.')}`:''}
<h2>Email</h2>
${emails}
<p class="hint">A gift made online appears here once ${escape(name)} has recorded it.</p>`);
}
