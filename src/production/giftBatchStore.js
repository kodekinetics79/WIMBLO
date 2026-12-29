// Typed gift batches, kept in memory only, one per person and organization, so rows and their Idempotency-Keys survive
// leaving the screen or signing in again in the same page. Never written to browser storage.
// No imports: the app shell uses this on sign-out without loading the fundraising code.
const batches=new Map();
let watching=false;

const warn=event=>{if([...batches.values()].some(batch=>batch.unposted())){event.preventDefault();event.returnValue='';}};

export function giftBatchFor(owner,create){
  if(!owner)return create();
  if(!watching&&typeof window!=='undefined'&&window.addEventListener){watching=true;window.addEventListener('beforeunload',warn);}
  if(!batches.has(owner))batches.set(owner,create());
  return batches.get(owner);
}

// What signing out would lose: rows being sent or unconfirmed, or rows left over after others posted.
function atStake(owned){
  let posted=0,unconfirmed=0,leftover=false;
  for(const batch of owned){
    const {rows}=batch.get(),done=rows.filter(row=>row.status==='posted').length;
    posted+=done;
    unconfirmed+=rows.filter(row=>row.status==='sending'||row.status==='unknown').length;
    if(done&&batch.unposted())leftover=true;
  }
  return unconfirmed||leftover?{posted,unconfirmed}:null;
}

// Stops one person's batches, in every organization, while they sign out: nothing more is sent until release().
// Other people's batches are untouched.
export function holdGiftBatches(identityId){
  const owned=[...batches].filter(([owner])=>owner.startsWith(`${identityId}|`));
  for(const [,batch] of owned)batch.hold();
  return {
    risk:atStake(owned.map(([,batch])=>batch)),
    release(){for(const [,batch] of owned)batch.release();},
    clear(){for(const [owner] of owned)batches.delete(owner);},
  };
}
