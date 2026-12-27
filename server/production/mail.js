// The one transactional email Wimblo sends: an owner's invitation, through Postmark's HTTP API.
const stderrLog=line=>process.stderr.write(`${JSON.stringify(line)}\n`);

export function createInvitationMailer({apiToken,from,linkOrigin,fetch=globalThis.fetch,log=stderrLog}){
 return async({email,token,expiresAt})=>{
  const until=new Intl.DateTimeFormat('en-GB',{dateStyle:'long',timeStyle:'short',timeZone:'UTC'}).format(new Date(expiresAt));
  let status=null,errorCode=null,sent=false;
  try{
   const response=await fetch('https://api.postmarkapp.com/email',{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(10_000),
    headers:{Accept:'application/json','Content-Type':'application/json','X-Postmark-Server-Token':apiToken},
    // Click and open tracking stay off: rewriting the link would hand the token to the provider's redirector.
    body:JSON.stringify({From:from,To:email,Subject:'Your invitation to Wimblo',MessageStream:'outbound',TrackOpens:false,TrackLinks:'None',
     TextBody:`You have been invited to a Wimblo workspace.\n\nAccept the invitation:\n${linkOrigin}/#invitation=${token}\n\nThe link works once and ends on ${until} (UTC). If you did not expect this, ignore this message.\n`})
   });
   status=response.status??null;
   const reply=await response.json();
   if(Number.isInteger(reply?.ErrorCode))errorCode=reply.ErrorCode;
   sent=response.ok&&errorCode===0;
  }catch{/* The reason may quote the request, so it is not kept. */}
  if(sent)return;
  // Numbers only, so an operator can tell a bad token or sender from a suppressed address.
  log({level:'error',event:'invitation_email_failed',status,errorCode});
  throw new Error('Invitation email was not accepted.');
 };
}

export const invitationDeliveryFor=(config,options)=>
 config.mail?createInvitationMailer({...config.mail,linkOrigin:config.appOrigin,...options}):null;
