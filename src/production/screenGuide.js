import {isBuiltIn,lower,withArticle} from '../../shared/organizationWording.js';

// Any screen can ask for the walk-through of one job by sending this event with the task id.
export const GUIDE_EVENT='wimblo:guide';

// Plain-language help for every screen, for people who do not know the software.
// A step's `press` is the exact text on a button or tab, so the coach can point at it.
// `file` is where that text is written (`code` when the source builds it from a word),
// and tests/production-screen-guide.test.js fails if the screen is renamed.
export function screenGuide(terms){
 const word=key=>lower(terms[key].singular),many=key=>lower(terms[key].plural);
 // "a gift"; a word the organization typed itself takes the plural, so the article is never wrong.
 const a=key=>isBuiltIn(terms[key].singular)?withArticle(word(key)):many(key);
 const press=(button,file,{code,then}={})=>({text:`Press “${button}”${then?`, ${then}`:''}.`,press:button,file,code});
 const say=text=>({text});
 const task=(id,label,steps,extra={})=>({id,label,steps,writes:true,...extra});
 const look=(id,label,steps)=>({id,label,steps,writes:false});
 const fr=(tab,file='FundraisingWorkspace.jsx')=>press(tab,file,{code:`'${tab}'`});

 return {
  home:{short:'What needs doing today',about:'What needs your attention today, and the quickest way to start your usual jobs.',tasks:[]},
  people:{short:'Everyone you know',about:`Every ${word('person')} and ${word('organization')} you work with, and your history with each of them.`,tasks:[
   task('add-person',`Add ${a('person')} or ${word('organization')}`,[
    press('Add relationship','CrmWorkspace.jsx'),
    press('Create relationship','RelationshipCreate.jsx',{then:'after filling in their name and details'})]),
   look('find-person',`Find ${a('person')} or ${word('organization')}`,[
    say('Start typing their name in the search box at the top. Cmd+K or Ctrl+K takes you straight there.'),
    say('Press their name in the list to open their record.')]),
   task('add-note','Write down a note or a follow-up',[
    say(`Choose ${a('person')} from the list.`),
    press('Add a task or note','RelationshipWorkspace.jsx',{then:'on their record'})]),
   task('import-people',`Bring in ${many('person')} from a spreadsheet`,[
    press('Import CSV','CrmWorkspace.jsx'),
    say('Choose your file and check the preview. Nothing is added until you confirm.')],{imports:true})
  ]},
  directory:{short:'Saved lists of people',about:'Lists and saved searches, so you can find the same group of people again.',tasks:[]},
  work:{short:'What is due, and past work',about:'Tasks that are overdue or due in the next 30 days, and the history of one person or organization.',tasks:[]},
  texts:{short:'Replies and text campaigns',about:'Text messages people sent back, and texts to a saved audience of people who agreed to receive them.',tasks:[]},
  sales:{short:'Leads and possible deals',about:'Possible income you are following up, from first contact to a decision.',tasks:[
   task('add-lead','Record a new lead',[press('Create lead','LeadDesk.jsx',{then:'after filling in the form'})])
  ]},
  fundraising:{short:`${terms.gift.plural}, pledges and receipts`,about:`Money given to you: ${many('gift')}, promises, campaigns and receipts.`,tasks:[
   task('record-gift',`Record ${a('gift')}`,[
    press(terms.gift.plural,'FundraisingWorkspace.jsx',{code:'gifts:terms.gift.plural'}),
    press(`Record ${word('gift')}`,'FundraisingGifts.jsx',{code:'`Record ${giftWord}`'})]),
   task('record-pledge','Record a promise to give (pledge)',[fr('Pledges'),press('Record pledge','FundraisingPledges.jsx')]),
   task('add-campaign','Start a fundraising campaign',[fr('Campaigns'),press('Add campaign','FundraisingCampaigns.jsx')]),
   task('add-designation','Add a fund that money can be given to',[fr('Designations'),press('Add designation','FundraisingDesignations.jsx')])
  ]},
  grants:{short:'Applications and deadlines',about:'Grant applications, what has been awarded, and the dates you must not miss.',tasks:[
   task('new-grant','Add a grant application',[press('New grant','GrantsPipeline.jsx')])
  ]},
  service:{short:'Requests that need an answer',about:`Questions and requests from ${many('constituent')}, so none is forgotten.`,tasks:[
   task('new-case',`Record ${a('case')}`,[press(`New ${word('case')}`,'ServiceWorkspace.jsx',{code:'`New ${one}`'})])
  ]},
  payments:{short:'Online money received',about:'Card and bank payments taken online, and whether they have arrived.',tasks:[]},
  intelligence:{short:'Suggestions from your data',about:'Suggestions worked out from your records. Check each one before you act on it.',tasks:[]},
  membership:{short:'Members, plans and dues',about:`Who is ${withArticle('member')}, on which plan, and what they owe.`,tasks:[
   task('new-plan','Set up a membership plan',[
    press('Plans','MembershipWorkspace.jsx'),
    press('New plan','MembershipWorkspace.jsx')],{roles:['owner','admin']}),
   task('enroll',`Sign up ${a('member')}`,[press(`Enroll ${word('member')}`,'MembershipWorkspace.jsx',{code:'`Enroll ${member}`'})])
  ]},
  marketing:{short:'Email to your supporters',about:'Who has agreed to get email, and the messages you send them.',tasks:[
   task('new-email-campaign','Write an email campaign',[
    press('Campaigns','MarketingWorkspace.jsx'),
    press('New campaign','MarketingCampaigns.jsx')])
  ]},
  events:{short:'Events and sign-ups',about:'Your events, who is coming, and check-in on the day.',tasks:[
   task('new-event','Create an event',[press('New event','EventsWorkspace.jsx')]),
   task('register','Sign someone up for an event',[
    press('Open event','EventsWorkspace.jsx'),
    press('Register attendee','EventsWorkspace.jsx')])
  ]},
  volunteer:{short:'Volunteers and shifts',about:'Ways people can help, the shifts to fill, and the hours they give.',tasks:[
   task('new-opportunity','Ask for volunteers',[press('New opportunity','VolunteerWorkspace.jsx')]),
   task('add-shift','Add a shift to fill',[
    press('Open opportunity','VolunteerWorkspace.jsx'),
    press('Add shift','VolunteerWorkspace.jsx')])
  ]},
  reports:{short:'Lists, totals and downloads',about:'Totals and lists from your records, which you can save or download.',tasks:[]},
  audit:{short:'Who changed what',about:'A history of changes made in this workspace.',tasks:[]},
  settings:{short:'How your workspace works',about:'Your organization’s details, which features are on, and who has access.',tasks:[
   task('invite','Invite a colleague',[
    press('Review invitation','WorkspaceInvitations.jsx',{then:'after typing their email address'}),
    say('Check the details, then confirm with “Send invitation” (or “Create link”).')],{roles:['owner']})
  ]},
  'ai-help':{short:'Drafts and answers',about:'AI help that drafts notes and answers questions about Wimblo, once the owner turns it on.',tasks:[]},
  security:{short:'Your password and sign-in',about:'Your own name, password and sign-in protection.',tasks:[]},
  'accept-invitation':{short:'Join another workspace',about:'Use an invitation to join another organization’s workspace.',tasks:[]}
 };
}

// The jobs this person can actually start: only screens in their menu, no changes where they may only read,
// and nothing whose button their role is not given.
export function guideTasks(navigation,terms,{canImport=false,role}={}){
 const guide=screenGuide(terms);
 return navigation.flatMap(item=>(guide[item.key]?.tasks??[])
  .filter(task=>(!task.writes||item.writable)&&(!task.imports||canImport)&&(!task.roles||task.roles.includes(role)))
  .map(task=>({...task,screen:item.key})));
}
