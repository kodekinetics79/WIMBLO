// Journeys and database tests assert on whole records. These read every page of
// the bounded volunteer lists and put them back together. `get` returns a body.
// Reads with the signed-in page's own session.
export const pageGet=page=>url=>page.evaluate(async url=>{
  const response=await fetch(url);
  if(!response.ok)throw new Error(response.status+' '+url);
  return response.json();
},url);
// The list request itself, not the single-record check a screen makes after a save.
export const listResponse=(page,path)=>page.waitForResponse(response=>{
  const url=new URL(response.url());
  return url.pathname===path&&!url.search&&response.request().method()==='GET';
});

export async function allPages(get,url){
 const items=[];
 let cursor=null;
 do{
  const page=await get(url+(url.includes('?')?'&':'?')+'limit=100'+(cursor?'&cursor='+cursor:''));
  items.push(...page.items);cursor=page.nextCursor;
 }while(cursor);
 return items;
}
const byId=(...names)=>(a,b)=>{for(const name of names){if(a[name]!==b[name])return a[name]<b[name]?-1:1;}return 0;};

export async function fullDetail(get,path){
 const {opportunity}=await get(path);
 const shifts=await allPages(get,path+'/shifts'),signups=[];
 for(const {shiftId} of [...shifts].sort(byId('shiftId')))signups.push(...await allPages(get,path+'/shifts/'+shiftId+'/signups'));
 return {opportunity,shifts,signups,history:await allPages(get,path+'/history')};
}

export async function fullHours(get,url){
 let cursor=null,totals;
 const records=[];
 do{
  const {items,nextCursor,...sums}=await get(url+'?limit=100'+(cursor?'&cursor='+cursor:''));
  records.push(...items.map(item=>item.record).filter(Boolean));cursor=nextCursor;totals=sums;
 }while(cursor);
 return {...totals,records:records.sort(byId('shiftId','signupId'))};
}

export async function fullRules(get,url){
 return {rules:(await allPages(get,url)).map(({shiftId,version,enabled,leadMinutes})=>({shiftId,version,enabled,leadMinutes}))};
}
