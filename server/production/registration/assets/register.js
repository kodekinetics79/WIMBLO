const form=document.getElementById('register'),button=form.querySelector('button'),problem=document.getElementById('problem'),done=document.getElementById('done');
const label=button.textContent,closed=button.disabled,first=form.querySelector('input[name=ticket]');
// One key for one set of details, so a second click or a retry cannot hold a second place.
let asked='',requestKey='';

function show(id,input,message){
 document.getElementById(id+'-error').textContent=message;
 if(message)input.setAttribute('aria-invalid','true');else input.removeAttribute('aria-invalid');
 return message?input:null;
}
function busy(on){button.disabled=on||closed;button.textContent=on?'Registering…':label;}
const failures={
 400:'Check your name, email address and ticket, then try again.',
 404:'Registration is no longer open. You have not been charged.',
 409:'That ticket is no longer available. You have not been charged. Reload the page to see what is left.',
 429:'Too many registrations from your network or email address. You have not been charged. Please wait and try again later.'
};

form.addEventListener('submit',async event=>{
 event.preventDefault();
 if(button.disabled)return;
 problem.textContent='';done.textContent='';
 const ticket=form.querySelector('input[name=ticket]:checked:not(:disabled)'),name=form.elements.name.value.trim(),email=form.email.value.trim();
 const wrong=[
  show('ticket',first,ticket?'':'Choose a ticket.'),
  show('name',form.elements.name,name?'':'Enter your name.'),
  show('email',form.email,/^[^\s@]+@[^\s@]+$/.test(email)?'':'Enter an email address such as name@example.org.')
 ].find(Boolean);
 if(wrong)return wrong.focus();
 const details={ticketTypeId:ticket.value,name,email};
 if(JSON.stringify(details)!==asked){asked=JSON.stringify(details);requestKey=crypto.randomUUID();}
 busy(true);
 let message='Your registration could not be completed. You have not been charged. Please try again.';
 try{
  const response=await fetch('/api/register/'+form.dataset.slug+'/checkout',{method:'POST',headers:{'Content-Type':'application/json'},
   body:JSON.stringify({requestKey,...details})});
  if(response.ok){
   const {url,status}=await response.json();
   if(status==='confirmed'){form.reset();busy(false);asked='';done.textContent='You are registered.';return;}
   if(status==='check_email'){
    form.reset();busy(false);asked='';
    done.textContent='Almost done. We sent a link to '+email+'. Open it within 30 minutes to confirm your place. If it does not arrive, look in your spam folder or register again.';
    return;
   }
   if(String(url).startsWith('https://checkout.stripe.com/'))return location.assign(url);
  }
  message=failures[response.status]??message;
  // Refused: the next try is a new registration. Anything else keeps the key, so it cannot hold a second place.
  if(response.status===400||response.status===409)asked='';
  if(response.status===400){
   const {code,field,error}=await response.json();
   if(field==='email'){busy(false);return show('email',form.email,error).focus();}
   if(code==='NOT_STARTED')message=error;
  }
 }catch{}
 busy(false);problem.textContent=message;
});
// Coming back with the browser's Back button can restore the page as it was left.
addEventListener('pageshow',()=>busy(false));
