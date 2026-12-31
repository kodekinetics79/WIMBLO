import React,{useRef,useState} from 'react';
import {createPager} from './VolunteerPageApi.js';
import {signInAgain} from '../../shared/signInAgain.js';

// The pager is driven by the screen: call reload() from an effect or an action.
export function usePages(fetchPage,keyOf){
 const [state,setState]=useState({items:[],nextCursor:null,loading:false,error:null,loaded:false,added:null});
 const ref=useRef(null);
 if(!ref.current){
  ref.current={fetch:fetchPage};
  ref.current.pager=createPager((cursor,signal)=>ref.current.fetch(cursor,signal),setState,keyOf);
 }
 ref.current.fetch=fetchPage;
 const {more,reload,stop}=ref.current.pager;
 return {...state,more,reload,stop};
}

const explainLoad=noun=>(status,cause)=>status===401||status===403||signInAgain(cause)?signInAgain(cause)||
 'Sign out and sign in again, then check your access to Volunteer.':'Could not load '+noun+'.';

// The button stays in the page after the last page, so keyboard focus is never
// dropped, and the status line is always present so that changes are announced.
export function LoadMore({pages,noun,one,explain=explainLoad(noun),summary=''}){
 const {nextCursor,loading,error,loaded,added,more}=pages;
 const used=useRef(false);
 if(!loaded&&!loading)used.current=false;
 if(added!==null||error)used.current=true;
 const shown=Boolean(error||(loaded&&nextCursor)||used.current);
 const idle=!loading&&(error||nextCursor);
 const status=!loaded&&!error?'Loading '+noun+'…':loading?'Loading more '+noun+'…':
  error?'':added!==null?added+' more '+(added===1?one:noun)+' added.':summary;
 return <div className="ev-info">
  <p role="status">{status}</p>
  {error?<p role="alert" className="prod-inline-error">{explain(error.status,error)}</p>:null}
  {shown?<div className="ev-actions">
   <button type="button" className="prod-secondary" aria-disabled={!idle} onClick={()=>{if(idle)more();}}>
    {error?'Retry loading '+noun:loading?'Loading…':nextCursor?'Load more '+noun:'All '+noun+' shown'}
   </button>
  </div>:null}
 </div>;
}
