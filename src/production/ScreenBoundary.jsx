import React,{Suspense} from 'react';

// A screen's script or stylesheet can fail to download: a dropped connection, or a deploy that replaced the files.
// React.lazy keeps that failure, so only a page reload fetches the screen again.
export function LoadError(){
 return <section className="prod-state prod-error"><p role="alert">This screen could not be loaded. Check your connection, then reload the page.</p><button type="button" onClick={()=>window.location.reload()}>Reload</button></section>;
}

export class ScreenBoundary extends React.Component{
 state={failed:false};
 static getDerivedStateFromError(){return {failed:true};}
 render(){return this.state.failed?<LoadError/>:this.props.children;}
}

// Every lazy screen goes through this. The failure lasts until the boundary is remounted, for example by another route.
export default function ScreenSuspense({fallback,children}){
 return <ScreenBoundary><Suspense fallback={fallback}>{children}</Suspense></ScreenBoundary>;
}
