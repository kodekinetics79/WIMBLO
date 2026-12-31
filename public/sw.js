// Wimblo's only offline behaviour: a plain "you're offline" page instead of the browser's error.
// It keeps these three public files and nothing else. No screen, script, API reply or personal data is stored,
// so there is nothing to go stale after a release and nothing to clear at sign-out.
const CACHE='wimblo-offline-v1-dddeaf20';
const FILES=['/offline.html','/offline.css','/icons/icon-192.png'];
const PAGES=['/','/platform'];

self.addEventListener('install',event=>event.waitUntil((async()=>{
 await (await caches.open(CACHE)).addAll(FILES.map(path=>new Request(path,{cache:'reload'})));
 await self.skipWaiting();
})()));

self.addEventListener('activate',event=>event.waitUntil((async()=>{
 for(const name of await caches.keys())if(name!==CACHE)await caches.delete(name);
 await self.clients.claim();
})()));

self.addEventListener('fetch',event=>{
 const {request}=event,url=new URL(request.url);
 if(request.method!=='GET'||url.origin!==self.location.origin)return;
 // The server is always asked first. The kept copy answers only when it cannot be reached.
 if(request.mode==='navigate'&&PAGES.includes(url.pathname))event.respondWith(fetch(request).catch(()=>caches.match('/offline.html')));
 else if(FILES.slice(1).includes(url.pathname))event.respondWith(fetch(request).catch(()=>caches.match(request)));
});
