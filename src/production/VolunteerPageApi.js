// One paged list on screen: rows already shown stay through a failed page,
// repeats are dropped, and only the newest request may change the state.
export function createPager(fetchPage,onChange,keyOf){
  const empty={items:[],nextCursor:null,loading:false,error:null,loaded:false,added:null};
  let controller;
  const pager={state:empty,
    stop(){controller?.abort();},
    reload(){return run(null);},
    more(){
      const {loading,loaded,nextCursor}=pager.state;
      if(loading||(loaded&&!nextCursor))return Promise.resolve();
      return run(nextCursor);
    }
  };
  function set(changes){pager.state={...pager.state,...changes};onChange(pager.state);}
  async function run(cursor){
    controller?.abort();
    const current=controller=new AbortController();
    set({...(cursor?{}:{items:[],nextCursor:null,loaded:false}),loading:true,error:null,added:null});
    try{
      const page=await fetchPage(cursor,current.signal);
      if(current.signal.aborted)return;
      const seen=new Set(pager.state.items.map(keyOf)),added=page.items.filter(item=>!seen.has(keyOf(item)));
      set({items:[...pager.state.items,...added],nextCursor:page.nextCursor,loading:false,loaded:true,added:cursor?added.length:null});
    }catch(error){
      if(!current.signal.aborted)set({loading:false,error});
    }
  }
  return pager;
}
