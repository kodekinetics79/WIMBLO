import {estimate} from '../../shared/sms.js';
import {signInAgain} from '../../shared/signInAgain.js';

// The plain words for texting, shared by its screens.
export const REASONS=Object.freeze({no_phone:'No usable phone number',unknown:'No permission recorded',withdrawn:'Asked not to be texted',
 held:'Contact is on hold',inactive:'Person or number is not active',shared_number:'Number shared with someone already counted',
 moved:'This number is no longer on that person\'s record',restored:'Closed when the workspace was restored from a backup'});
export const STATES=Object.freeze({queued:'Waiting',attempted:'Unconfirmed',sent:'Sent',delivered:'Delivered',undelivered:'Not delivered',
 failed:'Refused by the text provider',not_sent:'Not sent, can be tried again',unconfirmed:'Unconfirmed, may have arrived',skipped:'Skipped',received:'Received'});
export const STOPPED=Object.freeze({quietHours:'Paused for quiet hours. Continue after they end.',dailyLimit:'The daily limit is reached. Continue tomorrow.',
 notSent:'The text provider asked us to wait. Continue later.',unconfirmed:'A message could not be confirmed, so sending paused. It will not be sent twice.'});
export const textingProblem=error=>signInAgain(error)||(['CONFLICT_REFUSED','CONFLICT'].includes(error?.code)&&error.message
 ||(error?.status===403?'You do not have access to texting.':error?.status===400?'Check what you entered and try again.':'Texting could not be reached. Try again.'));
export const money=micros=>micros<10_000&&micros>0?'under US$0.01':`US$${(micros/1_000_000).toFixed(2)}`;
export function costLine(body,recipients,priceMicros){
 const {segments,totalSegments,costMicros}=estimate(body,recipients,priceMicros??0);
 return `${segments} text ${segments===1?'part':'parts'} each, ${totalSegments} in all, about ${money(costMicros)}`;
}
