// Typed gift batches, kept in memory only, one per person and organization, so rows and their Idempotency-Keys survive
// leaving the screen or signing in again in the same page. Never written to browser storage.
// No imports: the app shell clears this on sign-out without loading the fundraising code.
const batches=new Map();
let watching=false;

const warn=event=>{if([...batches.values()].some(batch=>batch.unposted())){event.preventDefault();event.returnValue='';}};

export function giftBatchFor(owner,create){
  if(!owner)return create();
  if(!watching&&typeof window!=='undefined'&&window.addEventListener){watching=true;window.addEventListener('beforeunload',warn);}
  if(!batches.has(owner))batches.set(owner,create());
  return batches.get(owner);
}

export function clearGiftBatches(){
  for(const batch of batches.values())batch.stop();
  batches.clear();
}
