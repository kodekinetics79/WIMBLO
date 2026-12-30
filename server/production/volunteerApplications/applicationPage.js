// The public "apply to volunteer" page. Plain HTML from the server, in the look of the giving page.
import {escape,shell} from '../giving/givingPage.js';

const page=(title,body,script='')=>shell(title,body,script,'/volunteer-apply/assets/give.css');

export const unavailableApplicationPage=()=>page('Applications are not open','<p>Check the address, or ask the organization that gave it to you.</p>');

const input=(name,label,attributes,hint='')=>`<div class="field">
<label for="${name}">${label}</label>
${hint?`<p class="hint" id="${name}-hint">${hint}</p>\n`:''}<input id="${name}" name="${name}" ${attributes} aria-describedby="${hint?`${name}-hint `:''}${name}-error">
<p class="error" id="${name}-error"></p>
</div>`;

export function applicationPage({slug,name}){
 return page(`Volunteer with ${name}`,`<p>Tell us who you are and we will be in touch.</p>
<noscript><p class="error">This page needs JavaScript to send your application. Turn it on and reload.</p></noscript>
<form id="apply" method="post" novalidate data-slug="${escape(slug)}">
<p id="problem" class="error" role="alert"></p>
<p id="done" role="status" tabindex="-1"></p>
${input('firstName','First name','type="text" autocomplete="given-name" maxlength="80" required')}
${input('lastName','Last name','type="text" autocomplete="family-name" maxlength="100" required')}
${input('email','Your email address','type="email" autocomplete="email" maxlength="254" required')}
${input('phone','Phone (optional)','type="tel" autocomplete="tel" maxlength="40"')}
<div class="field">
<label for="message">Message (optional)</label>
<p class="hint" id="message-hint">For example, when you are free or what you would like to help with.</p>
<textarea id="message" name="message" rows="4" maxlength="1000" aria-describedby="message-hint message-error"></textarea>
<p class="error" id="message-error"></p>
</div>
<div class="field">
<label class="choice" for="consent"><input type="checkbox" id="consent" name="consent" required aria-describedby="consent-error"> I agree that ${escape(name)} may keep these details and contact me about volunteering.</label>
<p class="error" id="consent-error"></p>
</div>
<button type="submit">Send application</button>
</form>`,'<script src="/volunteer-apply/assets/apply.js" defer></script>\n');
}
