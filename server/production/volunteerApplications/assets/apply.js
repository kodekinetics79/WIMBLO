const form=document.getElementById('apply'),button=form.querySelector('button'),problem=document.getElementById('problem'),done=document.getElementById('done');
const label=button.textContent;
const value=name=>form.elements[name].value.trim();

function show(name,message){
 const input=form.elements[name];
 document.getElementById(name+'-error').textContent=message;
 if(message)input.setAttribute('aria-invalid','true');else input.removeAttribute('aria-invalid');
 return message?input:null;
}
function busy(on){button.disabled=on;button.textContent=on?'Sending…':label;}
const failures={
 400:'Check your details, then try again.',
 404:'Applications are no longer open.',
 429:'Too many applications just now. Please try again later.'
};

form.addEventListener('submit',async event=>{
 event.preventDefault();
 if(button.disabled)return;
 problem.textContent='';done.textContent='';
 const wrong=[
  show('firstName',value('firstName')?'':'Enter your first name.'),
  show('lastName',value('lastName')?'':'Enter your last name.'),
  show('email',/^[^\s@]+@[^\s@]+$/.test(value('email'))?'':'Enter an email address such as name@example.org.'),
  show('phone',/^$|^\+?[\d(][\d ().-]{5,38}$/.test(value('phone'))&&(!value('phone')||value('phone').replace(/\D/g,'').length>=6)?'':'Enter a phone number using digits, spaces and + ( ) - only, or leave it empty.'),
  show('message',''),
  show('consent',form.elements.consent.checked?'':'Tick the box to agree before sending.')
 ].find(Boolean);
 if(wrong)return wrong.focus();
 busy(true);
 let message='Your application could not be sent. Please try again.';
 try{
  const response=await fetch('/api/volunteer-apply/'+form.dataset.slug,{method:'POST',headers:{'Content-Type':'application/json'},
   body:JSON.stringify({firstName:value('firstName'),lastName:value('lastName'),email:value('email'),phone:value('phone'),message:value('message'),consent:true})});
  if(response.ok){
   form.reset();busy(false);done.textContent='Thank you. Your application has been sent.';done.focus();
   return;
  }
  message=failures[response.status]??message;
  if(response.status===400){
   const {field,error}=await response.json();
   if(field&&form.elements[field]){busy(false);return show(field,error).focus();}
  }
 }catch{}
 busy(false);problem.textContent=message;
});
// Coming back with the browser's Back button can restore the page as it was left.
addEventListener('pageshow',()=>busy(false));
