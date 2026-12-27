// The one transactional email Wimblo sends: an owner's invitation, through Postmark's HTTP API.
const accepted=async response=>response.ok&&(await response.json()).ErrorCode===0;

export function createInvitationMailer({apiToken,from,linkOrigin,fetch=globalThis.fetch}){
 return async({email,token,expiresAt})=>{
  const until=new Intl.DateTimeFormat('en-GB',{day:'numeric',month:'long',year:'numeric',timeZone:'UTC'}).format(new Date(expiresAt));
  let sent=false;
  try{
   sent=await accepted(await fetch('https://api.postmarkapp.com/email',{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(10_000),
    headers:{Accept:'application/json','Content-Type':'application/json','X-Postmark-Server-Token':apiToken},
    // Click and open tracking stay off: rewriting the link would hand the token to the provider's redirector.
    body:JSON.stringify({From:from,To:email,Subject:'Your invitation to Wimblo',MessageStream:'outbound',TrackOpens:false,TrackLinks:'None',
     TextBody:`You have been invited to a Wimblo workspace.\n\nAccept the invitation:\n${linkOrigin}/#invitation=${token}\n\nThe link works once and ends on ${until} (UTC). If you did not expect this, ignore this message.\n`})
   }));
  }catch{/* The reason may quote the request, so it is not kept. */}
  if(!sent)throw new Error('Invitation email was not accepted.');
 };
}
