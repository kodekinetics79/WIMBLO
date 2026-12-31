// Every release gives the app's script a new name, so a different name on the server means a newer release.
export function newerRelease(current,page){
 const served=/<script\b[^>]*\ssrc="(\/assets\/[^"]+\.js)"/.exec(page)?.[1];
 return Boolean(current&&served&&served!==current);
}
