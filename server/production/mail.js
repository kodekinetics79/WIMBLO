// The transactional emails Wimblo sends, through Postmark's HTTP API: invitations, password reset links and donation receipts.
const stderrLog=line=>process.stderr.write(`${JSON.stringify(line)}\n`);

function createMailer({apiToken,from,event,failure,compose,fetch=globalThis.fetch,log=stderrLog}){
 return async message=>{
  let status=null,errorCode=null,sent=false;
  try{
   const response=await fetch('https://api.postmarkapp.com/email',{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(10_000),
    headers:{Accept:'application/json','Content-Type':'application/json','X-Postmark-Server-Token':apiToken},
    // Click and open tracking stay off: rewriting a link would hand its token to the provider's redirector.
    body:JSON.stringify({From:from,To:message.email,MessageStream:'outbound',TrackOpens:false,TrackLinks:'None',...compose(message)})
   });
   status=response.status??null;
   const reply=await response.json();
   if(Number.isInteger(reply?.ErrorCode))errorCode=reply.ErrorCode;
   sent=response.ok&&errorCode===0;
  }catch{/* The reason may quote the request, so it is not kept. */}
  if(sent)return;
  // Numbers only, so an operator can tell a bad token or sender from a suppressed address.
  log({level:'error',event,status,errorCode});
  // Only a clear no counts as refused. Without one the message may still arrive.
  throw Object.assign(new Error(failure),{refused:(errorCode!==null&&errorCode!==0)||(status>=400&&status<500),errorCode});
 };
}

// An email whose point is one single-use link with an end time.
const createLinkMailer=({linkOrigin,subject,textFor,...options})=>createMailer({...options,compose:({token,expiresAt})=>{
 const until=new Intl.DateTimeFormat('en-GB',{dateStyle:'long',timeStyle:'short',timeZone:'UTC'}).format(new Date(expiresAt));
 return {Subject:subject,TextBody:textFor({linkOrigin,token,until:`${until} (UTC)`})};
}});

export const createInvitationMailer=options=>createLinkMailer({...options,subject:'Your invitation to Wimblo',
 event:'invitation_email_failed',failure:'Invitation email was not accepted.',
 textFor:({linkOrigin,token,until})=>`You have been invited to a Wimblo workspace.\n\nAccept the invitation:\n${linkOrigin}/#invitation=${token}\n\nThe link works once and ends on ${until}. If you did not expect this, ignore this message.\n`});

export const createPasswordResetMailer=options=>createLinkMailer({...options,subject:'Reset your Wimblo password',
 event:'password_reset_email_failed',failure:'Password reset email was not accepted.',
 textFor:({linkOrigin,token,until})=>`Someone asked to reset the password of the Wimblo account for this address.\n\nChoose a new password:\n${linkOrigin}/#reset=${token}\n\nThe link works once and ends on ${until}. Two-step verification still applies when you sign in. If you did not ask for this, ignore this message: your password has not changed.\n`});

// A donor's sign-in link for one organization's portal.
export const createDonorLinkMailer=({linkOrigin,...options})=>createMailer({...options,event:'donor_link_email_failed',failure:'Donor sign-in email was not accepted.',
 compose:({token,organizationName,slug})=>{
  const name=String(organizationName).replace(/\s+/g,' ').trim();
  return {Subject:`Your sign-in link for ${name}`,
   TextBody:`Sign in to see your gifts and receipts from ${name}:\n${linkOrigin}/donor/${slug}#signin=${token}\n\nThe link works once and ends after 15 minutes. If you did not ask for this, ignore this message.\n`};
 }});

// The link that confirms a free place at an event. Nothing the registrant typed is repeated: anyone can type anything.
export const createRegistrationLinkMailer=({linkOrigin,...options})=>createMailer({...options,event:'registration_link_email_failed',failure:'Registration email was not accepted.',
 compose:({token,eventName,slug})=>{
  const name=String(eventName).replace(/\s+/g,' ').trim();
  return {Subject:`Confirm your place: ${name}`,
   TextBody:`Someone used this address to register for ${name}.\n\nConfirm the place:\n${linkOrigin}/register/${slug}/confirm#confirm=${token}\n\nThe link ends after 30 minutes, and the place is then given to someone else. If you did not register, ignore this message.\n`};
 }});

// A donation receipt, sent on behalf of the organization that issued it. The PDF has no handwritten signature.
export const createReceiptMailer=options=>createMailer({...options,event:'receipt_email_failed',failure:'Receipt email was not accepted.',
 compose:({organizationName,receiptNumber,content,filename})=>{
  const name=String(organizationName).replace(/\s+/g,' ').trim();
  return {Subject:`Receipt ${receiptNumber} from ${name}`,
   TextBody:`${name} sent you the attached receipt ${receiptNumber}.\n\nThis emailed copy is not signed. It is for your records. If something on it is wrong, contact ${name}.\n`,
   Attachments:[{Name:filename,Content:content.toString('base64'),ContentType:'application/pdf'}]};
 }});

// One campaign message, on the broadcast stream. The link in the text and in the header is the recipient's own.
export const createCampaignMailer=({linkOrigin,stream,...options})=>createMailer({...options,event:'campaign_email_failed',failure:'Campaign email was not accepted.',
 compose:({subject,body,senderName,postalAddress,replyTo,token})=>{
  const link=`${linkOrigin}/unsubscribe/${token}`;
  return {From:`"${senderName}" <${options.from}>`,ReplyTo:replyTo,MessageStream:stream,Subject:subject,
   TextBody:`${body}\n\n--\n${senderName}\n${postalAddress}\n\nYou get this because you agreed to email from ${senderName}. To stop, open this link:\n${link}\n`,
   Headers:[{Name:'List-Unsubscribe',Value:`<${link}>`},{Name:'List-Unsubscribe-Post',Value:'List-Unsubscribe=One-Click'}]};
 }});
export const campaignDeliveryFor=(config,options)=>config.campaignMail?createCampaignMailer({...config.campaignMail,linkOrigin:config.appOrigin,...options}):null;

const deliveryFor=create=>(config,options)=>config.mail?create({...config.mail,linkOrigin:config.appOrigin,...options}):null;
export const invitationDeliveryFor=deliveryFor(createInvitationMailer);
export const passwordResetDeliveryFor=deliveryFor(createPasswordResetMailer);
export const receiptDeliveryFor=deliveryFor(createReceiptMailer);
export const donorLinkDeliveryFor=deliveryFor(createDonorLinkMailer);
export const registrationLinkDeliveryFor=deliveryFor(createRegistrationLinkMailer);
