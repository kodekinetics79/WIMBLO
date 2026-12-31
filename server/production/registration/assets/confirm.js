// The emailed link carries its secret in the fragment, which no server sees. Show the button that posts it: opening the link
// alone changes nothing, so a mail scanner does not use it up.
const found=/^#confirm=([A-Za-z0-9_-]{43})$/.exec(location.hash);
const form=document.getElementById('confirm'),lead=document.getElementById('lead'),problem=document.getElementById('problem'),done=document.getElementById('done');
const button=form.querySelector('button');
const failures={
 LINK_ENDED:'This link no longer works. It ends after 30 minutes. Go to the event page to register again.',
 SOLD_OUT:'No place is left at this event.'
};
if(found){
 lead.hidden=true;form.hidden=false;
 history.replaceState(null,'',location.pathname);
 button.focus();
 form.addEventListener('submit',async event=>{
  event.preventDefault();
  if(button.disabled)return;
  problem.textContent='';button.disabled=true;
  let message='Your place could not be confirmed just now. Please try again.';
  try{
   const response=await fetch('/api/register/'+form.dataset.slug+'/confirm',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:found[1]})});
   if(response.ok){form.hidden=true;done.textContent='Your place is confirmed. You are registered.';return;}
   if(response.status===429)message='Too many tries from your network. Please wait a few minutes and try again.';
   if(response.status===409){message=failures[(await response.json()).code]??message;form.hidden=true;}
  }catch{}
  button.disabled=false;problem.textContent=message;
 });
}
