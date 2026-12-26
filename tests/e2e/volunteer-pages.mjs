import assert from 'node:assert/strict';
import {noOverflow} from './core-journey.mjs';
import {button,checkPanel,navigate,runWorkspace} from './core-workspace-browser.mjs';

const root='/api/volunteer/opportunities';
const total=60,first=50;

async function seed(page){
 const statuses=await page.evaluate(async({root,total})=>{
  const me=await (await fetch('/api/auth/me')).json();
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  const statuses=[];
  for(let i=1;i<=total;i++){
   const body={requestId:crypto.randomUUID(),name:'Paged opportunity '+i,location:'Garden entrance',description:'Paging journey.'};
   statuses.push((await fetch(root,{method:'POST',headers,body:JSON.stringify(body)})).status);
  }
  return statuses;
 },{root,total});
 assert.deepEqual(statuses,Array(total).fill(201));
}

const focused=page=>page.evaluate(()=>document.activeElement?.textContent);

// The first page fails once: the retry button keeps focus through the single page that follows.
async function firstPageRetry(page,mobile){
 await page.route(url=>url.pathname===root,route=>route.abort('failed'),{times:1});
 await navigate(page,mobile,'Volunteer');
 const retry=button(page,'Retry loading opportunities');
 await retry.focus();
 await page.keyboard.press('Enter');
 await page.getByText('No opportunities yet',{exact:true}).waitFor();
 assert.equal(await focused(page),'All opportunities shown');
}

async function exercise(page,viewer,account,mobile){
 await firstPageRetry(page,mobile);
 await seed(page);
 await button(page,'Refresh opportunities').press('Enter');
 const list=page.getByRole('list',{name:'Volunteer opportunities',exact:true}),rows=list.getByRole('listitem');
 const more=button(page,'Load more opportunities');
 await more.waitFor();
 assert.equal(await rows.count(),first);
 const shown=await rows.allInnerTexts();

 // The next page fails once: the rows stay, focus stays, and retry is offered.
 await page.route(url=>url.pathname===root&&url.searchParams.has('cursor'),route=>route.abort('failed'),{times:1});
 await more.focus();
 await page.keyboard.press('Enter');
 await page.getByRole('alert').filter({hasText:'Could not load opportunities.'}).waitFor();
 assert.equal(await rows.count(),first);
 assert.equal(await focused(page),'Retry loading opportunities');
 await noOverflow(page);

 await page.keyboard.press('Enter');
 const added=total-first;
 await page.getByRole('status').filter({hasText:added+' more opportunities added.'}).waitFor();
 assert.equal(await rows.count(),total);
 assert.deepEqual((await rows.allInnerTexts()).slice(0,first),shown);
 assert.equal(new Set(await rows.allInnerTexts()).size,total);
 assert.equal(await focused(page),'All opportunities shown');
 await checkPanel(page,button(page,'All opportunities shown').locator('xpath=../..'));
 return {firstPageRetried:true,paged:true,failedLoadKeptRows:true,retried:true,announced:true,focusKept:true,keyboard:true,noOverflow:true};
}

export function runVolunteerPages(options){
 return runWorkspace(options,exercise,{includeVolunteer:true});
}
