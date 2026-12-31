const form=document.getElementById('give'),button=form.querySelector('button'),problem=document.getElementById('problem');
const label=button.textContent,minimum=Number(form.dataset.minimum),maximum=Number(form.dataset.maximum);

function amountOf(text){
 const match=/^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(text.trim());
 return match?Number(match[1])*100+Number((match[2]??'').padEnd(2,'0')):null;
}
function show(id,message){
 const input=document.getElementById(id);
 document.getElementById(id+'-error').textContent=message;
 if(message)input.setAttribute('aria-invalid','true');else input.removeAttribute('aria-invalid');
 return message?input:null;
}
function busy(on){button.disabled=on;button.textContent=on?'Opening the payment page…':label;}
const failures={
 400:'Check your name, email address and amount, then try again.',
 404:'This giving page is no longer available. You have not been charged.',
 409:'This page cannot take more gifts today. You have not been charged. Please try again tomorrow.',
 429:'Too many tries from your network. You have not been charged. Please wait a few minutes.'
};

form.addEventListener('submit',async event=>{
 event.preventDefault();
 if(button.disabled)return;
 problem.textContent='';
 const amountMinor=amountOf(form.amount.value),donorName=form.donorName.value.trim(),donorEmail=form.donorEmail.value.trim();
 const wrong=[
  show('amount',amountMinor===null?'Enter an amount such as 25 or 25.50.':amountMinor<minimum||amountMinor>maximum?'Enter an amount within the limits above.':''),
  show('donorName',donorName?'':'Enter your name.'),
  show('donorEmail',/^[^\s@]+@[^\s@]+$/.test(donorEmail)?'':'Enter an email address such as name@example.org.')
 ].find(Boolean);
 if(wrong)return wrong.focus();
 busy(true);
 let message='The payment page could not be opened. You have not been charged. Please try again.';
 try{
  const response=await fetch('/api/give/'+form.dataset.slug+'/checkout',{method:'POST',headers:{'Content-Type':'application/json'},
   body:JSON.stringify({donorName,donorEmail,amountMinor,frequency:form.frequency?.value,payWith:form.elements?.payWith?.value})});
  if(response.ok){
   const {url}=await response.json();
   if(['https://checkout.stripe.com/','https://www.sandbox.paypal.com/'].some(site=>String(url).startsWith(site)))return location.assign(url);
  }
  message=failures[response.status]??message;
  if(response.status===400){
   // The server names what the payment page would not take.
   const {field,error}=await response.json();
   if(field==='donorEmail'){busy(false);return show('donorEmail',error).focus();}
   if(field)message=error;
  }
 }catch{}
 busy(false);problem.textContent=message;
});
// Coming back with the browser's Back button can restore the page as it was left.
addEventListener('pageshow',()=>busy(false));
