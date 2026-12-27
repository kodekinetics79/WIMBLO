// The transactional emails Wimblo sends, through Postmark's HTTP API: an owner's invitation and a password reset link.
const stderrLog=line=>process.stderr.write(`${JSON.stringify(line)}\n`);

function createMailer({apiToken,from,linkOrigin,subject,event,failure,textFor,fetch=globalThis.fetch,log=stderrLog}){
 return async({email,token,expiresAt})=>{
  const until=new Intl.DateTimeFormat('en-GB',{dateStyle:'long',timeStyle:'short',timeZone:'UTC'}).format(new Date(expiresAt));
  let status=null,errorCode=null,sent=false;
  try{
   const response=await fetch('https://api.postmarkapp.com/email',{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(10_000),
    headers:{Accept:'application/json','Content-Type':'application/json','X-Postmark-Server-Token':apiToken},
    // Click and open tracking stay off: rewriting the link would hand the token to the provider's redirector.
    body:JSON.stringify({From:from,To:email,Subject:subject,MessageStream:'outbound',TrackOpens:false,TrackLinks:'None',
     TextBody:textFor({linkOrigin,token,until:`${until} (UTC)`})})
   });
   status=response.status??null;
   const reply=await response.json();
   if(Number.isInteger(reply?.ErrorCode))errorCode=reply.ErrorCode;
   sent=response.ok&&errorCode===0;
  }catch{/* The reason may quote the request, so it is not kept. */}
  if(sent)return;
  // Numbers only, so an operator can tell a bad token or sender from a suppressed address.
  log({level:'error',event,status,errorCode});
  throw new Error(failure);
 };
}

export const createInvitationMailer=options=>createMailer({...options,subject:'Your invitation to Wimblo',
 event:'invitation_email_failed',failure:'Invitation email was not accepted.',
 textFor:({linkOrigin,token,until})=>`You have been invited to a Wimblo workspace.\n\nAccept the invitation:\n${linkOrigin}/#invitation=${token}\n\nThe link works once and ends on ${until}. If you did not expect this, ignore this message.\n`});

export const createPasswordResetMailer=options=>createMailer({...options,subject:'Reset your Wimblo password',
 event:'password_reset_email_failed',failure:'Password reset email was not accepted.',
 textFor:({linkOrigin,token,until})=>`Someone asked to reset the password of the Wimblo account for this address.\n\nChoose a new password:\n${linkOrigin}/#reset=${token}\n\nThe link works once and ends on ${until}. Two-step verification still applies when you sign in. If you did not ask for this, ignore this message: your password has not changed.\n`});

const deliveryFor=create=>(config,options)=>config.mail?create({...config.mail,linkOrigin:config.appOrigin,...options}):null;
export const invitationDeliveryFor=deliveryFor(createInvitationMailer);
export const passwordResetDeliveryFor=deliveryFor(createPasswordResetMailer);
